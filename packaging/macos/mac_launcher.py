"""What AutoClipper.app runs behind its window: first-launch setup, both servers, and cleanup.

The window (`AutoClipperApp.swift`) starts this file with the Python inside the app and talks to it
over pipes, one line at a time:

- stdout, one JSON object per line. ``progress``, ``error``, ``copied`` and ``ready`` are for the
  setup page (``packaging/setup.html``; docs/development/windows-download.md lists their fields),
  which the window shows as soon as one comes. ``open`` is for the window: the sign-in page, the
  two origins and how the welcome ended. A normal start sends nothing before it.
- stdin, one word per line: the setup page's words, ``opened`` once the window shows the app, and
  ``quit``. The end of stdin means the window is gone, however it ended, so everything stops.

Only the standard library is available here. The app itself is never written to: macOS may run it
from a read-only copy, and it can be moved. Python and the app's sources are copied to
``~/Library/Application Support/AutoClipper/runtime``, where setup also puts the packages.
"""

import argparse
import contextlib
import hashlib
import hmac
import html
import json
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from email.message import Message
from pathlib import Path
from typing import IO, Any, Final, Literal

# The Windows app's ports. They stay the same so the page's saved layout does too, and change
# only when another program uses them.
DEFAULT_WEB_PORT: Final = 47300
DEFAULT_API_PORT: Final = 47301
MAX_START_ATTEMPTS: Final = 3
# A slow Mac can need minutes the first time; a server that crashed is noticed at once.
READY_TIMEOUT_S: Final = 300.0
CHECK_TIMEOUT_S: Final = 180.0
STOP_TIMEOUT_S: Final = 5.0
LOCK_TIMEOUT_S: Final = 20.0
AWAKE_POLL_S: Final = 30.0
# The setup page finishes its welcome and fades out first. The app opens after this long anyway.
LEAVE_PAGE_TIMEOUT_S: Final = 40.0

# uv retries a dropped connection for about half a minute itself, then setup runs it once more.
RETRY_DELAY_S: Final = 5.0
# After this long without a single byte, a second run would only double the wait.
SILENT_NETWORK_S: Final = 60.0

# Setup's disk use (packages and uv's cache) per downloaded byte, rounded up, and the room it
# always wants.
DISK_BYTES_PER_DOWNLOADED_BYTE: Final = 4.0
MINIMUM_FREE_BYTES: Final = 500 * 1024 * 1024
# uv unpacks what it downloads; its cache grows about this much per downloaded byte.
UNPACKED_BYTES_PER_DOWNLOADED_BYTE: Final = 3.0
DEFAULT_DOWNLOAD_BYTES: Final = 255 * 1024 * 1024

QUICK_CHECK: Final = "autoclipper, fastapi, uvicorn"
FULL_CHECK: Final = "autoclipper, fastapi, uvicorn, cv2, lightgbm, polars, pyarrow, sklearn"
CAPTIONS_CHECK: Final = "autoclipper, lightgbm, faster_whisper"

# Finder starts apps with 256 open files at most, which a long analysis can go over.
OPEN_FILES: Final = 10240
MAX_ERROR_LENGTH: Final = 4000
TOKEN_VARIABLE: Final = "AUTOCLIPPER_DESKTOP_SESSION_TOKEN"
SALT_VARIABLE: Final = "AUTOCLIPPER_CHAT_HASH_SALT"
ENV_TEMPLATE: Final = f"""\
# AutoClipper settings
# Paste your Twitch app's keys after the = signs, save, then reopen AutoClipper.
# Get them at https://dev.twitch.tv/console/apps
TWITCH_CLIENT_ID=
TWITCH_CLIENT_SECRET=

# Made by AutoClipper. Leave it as it is.
{SALT_VARIABLE}=
"""

# Settings for the user's own Python, uv, Node.js or libraries that would confuse the app's.
_USER_TOOL_VARIABLES: Final = frozenset({"VIRTUAL_ENV", "CONDA_PREFIX", "NODE_OPTIONS"})
_USER_TOOL_PREFIXES: Final = ("PYTHON", "UV_", "DYLD_")

# How the first setup's welcome ended, by the setup page's word for it. The web app reads the same.
INTRO_WORDS: Final = {"seen": "intro", "skip": "skipped"}

type Failure = Literal["disk", "blocked", "certificate", "network", "other"]
type Stage = Literal["setup", "server", "window", "open"]


# --- What went wrong ----------------------------------------------------------------------------


class LaunchError(Exception):
    """A failure to show. Its text goes behind Copy details; `friendly` is the one on screen."""

    def __init__(self, stage: Stage, detail: str, friendly: str | None = None) -> None:
        super().__init__(detail)
        self.stage: Stage = stage
        self.friendly = friendly or friendly_message(stage, detail)


class PortTakenError(Exception):
    """Another program answered on, or holds, a port picked for a server."""


class CancelledError(Exception):
    """The window closed, or a repair replaced this start."""


def classify_failure(text: str) -> Failure:
    """The kind of failure in uv's or macOS' error text."""
    lower = text.lower()
    if any(part in lower for part in ("no space left", "disk full", "(os error 28)")):
        return "disk"
    if any(
        part in lower
        for part in (
            "permission denied",
            "operation not permitted",
            "code signature",
            "(os error 1)",
            "(os error 13)",
        )
    ):
        return "blocked"
    if "invalid peer certificate" in lower or "certificate verify failed" in lower:
        return "certificate"
    if any(
        part in lower
        for part in (
            "failed to download",
            "failed to fetch",
            "error sending request",
            "dns error",
            "timed out",
            "connection reset",
            "connection closed",
        )
    ) or re.search(r"\(os error (?:50|51|54|60|61|64|65)\)", lower):
        return "network"
    return "other"


def friendly_message(stage: Stage, detail: str) -> str:
    """One or two plain sentences for the window: what happened and what to do."""
    failure = classify_failure(detail)
    if failure == "disk":
        return "Your Mac ran out of free space. Free up some space, then choose Try again."
    if stage == "setup":
        if failure == "blocked":
            return (
                "macOS or a security app is blocking AutoClipper's files. "
                "Restart your Mac and open AutoClipper again."
            )
        if failure == "certificate":
            return (
                "This network is blocking AutoClipper's download. "
                "Use another one, such as a phone hotspot, then choose Try again."
            )
        if failure == "network":
            return (
                "AutoClipper couldn't download its components. Check your internet connection, "
                "then choose Try again. If websites open in your browser, try another network, "
                "such as a phone hotspot."
            )
        return (
            "AutoClipper couldn't finish setting up. Choose Try again. "
            "If it fails again, choose Copy details and send them to us."
        )
    if stage == "server":
        return "AutoClipper's server stopped. Choose Repair to set it up again."
    return (
        "AutoClipper ran into a problem while starting. Choose Try again. "
        "If it fails again, choose Copy details and send them to us."
    )


# --- Copy details -------------------------------------------------------------------------------

_SECRET_NAME: Final = re.compile(r"SECRET|TOKEN|PASSWORD|KEY|CLIENT_ID|SALT", re.IGNORECASE)
_SECRET_SETTING: Final = re.compile(
    r"([\w-]*(?:secret|token|password|api[_-]?key|client_id|authorization|salt|ticket)[\w-]*"
    r"[\"']?\s*[=:]\s*[\"']?)(?:bearer\s+)?[^\s\"'&,;]+",
    re.IGNORECASE,
)
_URL_LOGIN: Final = re.compile(r"://[^/\s@]+@")
_USER_FOLDER: Final = re.compile(r"/Users/(?!Shared\b)[^/:\"'\r\n]+")


def hide_private_text(text: str, home: Path, env_file: Path) -> str:
    """`text` without the user's folder name, the keys in their settings file, or logins."""
    for value in _secret_values(env_file):
        text = text.replace(value, "[hidden]")
    text = _URL_LOGIN.sub("://[hidden]@", text)
    text = _SECRET_SETTING.sub(r"\1[hidden]", text)
    text = re.sub(re.escape(str(home)), "~", text, flags=re.IGNORECASE)
    return _USER_FOLDER.sub("~", text)


def _secret_values(env_file: Path) -> list[str]:
    try:
        lines = env_file.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []  # No settings file yet: settings named in the text are still hidden.
    pairs = (line.partition("=") for line in lines)
    values = ((name, value.strip().strip("\"'")) for name, _, value in pairs)
    return [value for name, value in values if len(value) >= 6 and _SECRET_NAME.search(name)]


def format_details(version: str, step: str, error: str, free_bytes: int | None) -> str:
    """What Copy details copies. Hide private text in `error` first: the cut could split a name."""
    error = error.strip()
    if len(error) > MAX_ERROR_LENGTH:
        error = "..." + error[-MAX_ERROR_LENGTH:]
    free = "unknown" if free_bytes is None else format_gigabytes(free_bytes)
    return (
        f"AutoClipper {version}\n"
        f"macOS {platform.mac_ver()[0] or 'unknown'} ({platform.machine()})\n"
        f"Step: {step}\nFree space: {free}\nError: {error}"
    )


# --- Files --------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Paths:
    """Where things are: `resources` inside the app (read-only), the rest in the user's Library."""

    resources: Path
    data: Path
    logs: Path

    @property
    def runtime(self) -> Path:
        """Everything setup makes. Deleting this folder only costs another setup."""
        return self.data / "runtime"

    @property
    def app(self) -> Path:
        """The copy of AutoClipper's sources, settings files and web app."""
        return self.runtime / "app"

    @property
    def python_home(self) -> Path:
        """The copy of the app's Python."""
        return self.runtime / "python"

    @property
    def venv(self) -> Path:
        """AutoClipper's installed packages."""
        return self.runtime / "venv"

    @property
    def uv_cache(self) -> Path:
        """What uv downloaded, kept so a repair works offline."""
        return self.runtime / "uv-cache"

    @property
    def python(self) -> Path:
        """The Python that has AutoClipper's packages."""
        return self.venv / "bin" / "python"

    @property
    def stamp(self) -> Path:
        """Written last by setup: says which build it finished for."""
        return self.runtime / "setup.json"

    @property
    def intro(self) -> Path:
        """How the welcome ended (`INTRO_WORDS`), so that nobody is greeted twice."""
        return self.data / "app-window" / "intro.txt"

    @property
    def opened(self) -> Path:
        """There once the window has shown the app. From then on a setup is an update."""
        return self.data / "app-window" / "opened"

    @property
    def env_file(self) -> Path:
        """The user's settings and Twitch keys."""
        return self.data / ".env"


def folder_bytes(folder: Path) -> int:
    """The size of the files in `folder`, ignoring any that disappear meanwhile."""
    total = 0
    for root, _, names in os.walk(folder):
        for name in names:
            with contextlib.suppress(OSError):
                total += (Path(root) / name).lstat().st_size
    return total


def format_gigabytes(size: float) -> str:
    """`size` bytes as ``1.2 GB``."""
    return f"{size / 1024**3:.1f} GB"


def free_bytes(folder: Path) -> int | None:
    """Free space on the disk holding `folder`, or None when macOS won't say."""
    try:
        return shutil.disk_usage(folder).free
    except OSError:
        return None


def remove_folder(folder: Path) -> None:
    """Delete a folder setup made. A link is only unlinked: what it points at isn't ours."""
    if folder.is_symlink():
        folder.unlink()
    elif folder.exists():
        shutil.rmtree(folder)


def replace_folder(source: Path, target: Path) -> None:
    """Copy `source` to `target` so that `target` is always the old copy, the new one or gone."""
    fresh = target.with_name(target.name + ".new")
    remove_folder(fresh)
    shutil.copytree(source, fresh, symlinks=True)
    # The app may be read-only. The copy mustn't be, or it couldn't be replaced next time.
    for root, _, names in os.walk(fresh):
        for path in (Path(root), *(Path(root) / name for name in names)):
            if not path.is_symlink():
                path.chmod(path.stat().st_mode | (0o700 if path.is_dir() else 0o200))
    remove_folder(target)
    fresh.replace(target)


def write_private(path: Path, text: str) -> None:
    """Write a file only its owner can read, replacing the old one in one step."""
    fresh = path.with_name(path.name + ".new")
    fresh.unlink(missing_ok=True)
    with os.fdopen(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
        file.write(text.encode())
    fresh.replace(path)


def ensure_env_file(path: Path) -> None:
    """Create the settings file, or add the chat salt to one that has none."""
    text = path.read_text(encoding="utf-8-sig") if path.exists() else ENV_TEMPLATE
    salt = re.compile(rf"^\s*(?:export\s+)?{SALT_VARIABLE}\s*=[ \t]*(.*)$", re.MULTILINE)
    match = salt.search(text)
    if match is not None and match[1].strip(" \t\r\"'"):
        path.chmod(0o600)
        return
    line = f"{SALT_VARIABLE}={secrets.token_hex(32)}"
    if match is not None:
        text = text[: match.start()] + line + text[match.end() :]
    else:
        text = text.rstrip("\n") + f"\n{line}\n"
    write_private(path, text)


# --- What to run --------------------------------------------------------------------------------


def clean_environment(environ: Mapping[str, str]) -> dict[str, str]:
    """The user's environment without settings meant for their own Python, uv or Node.js."""
    return {
        name: value
        for name, value in environ.items()
        if name not in _USER_TOOL_VARIABLES and not name.startswith(_USER_TOOL_PREFIXES)
    }


def openmp_folder(venv: Path) -> Path:
    """Scikit-learn's folder with the OpenMP library."""
    return venv / "lib" / "python3.12" / "site-packages" / "sklearn" / ".dylibs"


def python_environment(paths: Paths, environ: Mapping[str, str]) -> dict[str, str]:
    """The environment AutoClipper's Python needs.

    LightGBM's Mac package expects Homebrew's ``libomp.dylib``. Scikit-learn brings the same
    library, so point macOS' loader at that one. Not with ``DYLD_FALLBACK_LIBRARY_PATH``: a Mac
    that has Homebrew's would then load both, and two in one process make it stop.
    """
    return clean_environment(environ) | {
        "PYTHONUTF8": "1",
        "PYTHONUNBUFFERED": "1",
        "DYLD_LIBRARY_PATH": str(openmp_folder(paths.venv)),
    }


def share_openmp(venv: Path) -> None:
    """Leave one OpenMP library on Intel Macs, where captions bring a second one.

    Two in one process make it stop with "OMP: Error #15". CTranslate2's copy (Intel's build of
    the same library) has every function the others use. Apple silicon's CTranslate2 has none.
    """
    captions_copy = venv.joinpath(
        "lib", "python3.12", "site-packages", "ctranslate2", ".dylibs", "libiomp5.dylib"
    )
    shared = openmp_folder(venv) / "libomp.dylib"
    if captions_copy.exists():
        # Unlink first: the file may be shared with uv's cache.
        shared.unlink(missing_ok=True)
        shared.symlink_to(captions_copy)


def uv_environment(paths: Paths, environ: Mapping[str, str]) -> dict[str, str]:
    """The environment for the app's uv: everything it makes stays in `Paths.runtime`."""
    return clean_environment(environ) | {
        "UV_PROJECT_ENVIRONMENT": str(paths.venv),
        "UV_CACHE_DIR": str(paths.uv_cache),
        "UV_PYTHON_DOWNLOADS": "never",
        "UV_NO_CONFIG": "1",
        # School and work networks that inspect traffic add their certificate to the Keychain.
        "UV_SYSTEM_CERTS": "1",
        "NO_COLOR": "1",
    }


def uv_command(paths: Paths, *, captions: bool) -> list[str]:
    """Install the locked packages with the app's own Python."""
    return [
        str(paths.resources / "uv" / "uv"),
        "sync",
        "--locked",
        "--no-dev",
        *(("--extra", "captions") if captions else ()),
        "--python",
        str(paths.python_home / "bin" / "python3.12"),
    ]


def backend_command(paths: Paths, api_port: int, instance_id: str, *, mock: bool) -> list[str]:
    """Start the backend.

    Not with ``venv/bin/autoclipper``: "Application Support" has a space, so that script starts
    through ``/bin/sh``, and macOS removes ``DYLD_`` settings from programs /bin/sh starts.
    """
    configs = paths.app / "configs"
    return [
        str(paths.python),
        "-c",
        "from autoclipper.cli import app; app(prog_name='autoclipper')",
        "serve",
        "--host=127.0.0.1",
        f"--port={api_port}",
        f"--jobs={'mock' if mock else 'pipeline'}",
        f"--lexicon={configs / 'lexicon.yaml'}",
        f"--ranking-rules={configs / 'ranking.yaml'}",
        f"--channels={configs / 'channels.yaml'}",
        f"--allowed-hosts=127.0.0.1:{api_port},localhost:{api_port}",
        f"--instance-id={instance_id}",
        "--desktop",
    ]


def web_command(paths: Paths) -> list[str]:
    """Start the web app, from its own folder."""
    return [str(paths.resources / "node" / "node"), "server.js"]


def web_environment(
    environ: Mapping[str, str], web_port: int, api_origin: str, instance_id: str
) -> dict[str, str]:
    """The environment for the web app's Node.js server."""
    return clean_environment(environ) | {
        "HOSTNAME": "127.0.0.1",
        "PORT": str(web_port),
        "NODE_ENV": "production",
        "NEXT_TELEMETRY_DISABLED": "1",
        "AUTOCLIPPER_RUNTIME_API_ORIGIN": api_origin,
        "AUTOCLIPPER_RUNTIME_API_MODE": "http",
        "AUTOCLIPPER_RUNTIME_INSTANCE_ID": instance_id,
        "AUTOCLIPPER_RUNTIME_DESKTOP_SESSION": "1",
    }


# --- Signing in ---------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Session:
    """One start's origins and secret. The inputs signed here match `api.desktop_session`."""

    api_origin: str
    web_origin: str
    token: str

    def _sign(self, message: str) -> str:
        return hmac.digest(self.token.encode(), message.encode(), "sha256").hex()

    def proof(self, challenge: str) -> str:
        """What our own backend answers to `challenge`."""
        return self._sign(f"readiness:{challenge}")

    def sign_in_page(self) -> str:
        """A page that trades a ticket, good once and for 90 seconds, for the session cookie."""
        payload = f"{int(time.time()) + 90}.{secrets.token_hex(16)}"
        ticket = f"{payload}.{self._sign(f'bootstrap:{payload}')}"
        return (
            '<!doctype html><meta charset="utf-8">'
            '<meta name="referrer" content="no-referrer"><title>AutoClipper</title>'
            "<style>html{background:#0e0e10}</style>"
            f'<form method="post" action="{html.escape(self.api_origin)}/desktop-session">'
            f'<input type="hidden" name="ticket" value="{ticket}">'
            f'<input type="hidden" name="destination" value="{html.escape(self.web_origin)}">'
            "</form><script>document.forms[0].submit()</script>"
        )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


# No proxy: macOS' proxy settings would otherwise apply to our own servers too.
_LOCAL: Final = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _get(
    url: str, headers: Mapping[str, str], timeout_s: float
) -> tuple[int, Message, bytes] | None:
    """One GET to our own servers: status, headers and body, or None when nothing answered."""
    try:
        request = urllib.request.Request(url, headers=dict(headers))
        with _LOCAL.open(request, timeout=timeout_s) as answer:
            return answer.status, answer.headers, answer.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.headers, b""
    except (OSError, ValueError):
        return None
    except Exception:  # http.client's errors: something answered, but not in HTTP.
        return 0, Message(), b""


def backend_ready(session: Session, instance_id: str) -> bool:
    """Whether our backend answers. It proves itself without being sent the token.

    Raises:
        PortTakenError: Another program answered.
    """
    challenge = secrets.token_hex(16)
    answer = _get(
        f"{session.api_origin}/api/v1/health", {"X-AutoClipper-Readiness-Challenge": challenge}, 5
    )
    if answer is None:
        return False
    status, headers, _ = answer
    proof = headers.get("X-AutoClipper-Readiness-Proof") or ""
    if (
        status == 401
        and headers.get("X-AutoClipper-Instance") == instance_id
        and hmac.compare_digest(proof, session.proof(challenge))
    ):
        return True
    raise PortTakenError("Another program answered on the backend's port.")


def web_ready(session: Session, instance_id: str) -> bool:
    """Whether our web server answers.

    Raises:
        PortTakenError: Another program answered.
    """
    answer = _get(f"{session.web_origin}/runtime-config.js", {}, 5)
    if answer is None:
        return False
    status, headers, _ = answer
    ours = headers.get("X-AutoClipper-Instance") == instance_id
    if status == 200 and ours:
        return True
    if ours or status >= 500:
        return False
    raise PortTakenError("Another program answered on the web server's port.")


def pick_port(preferred: int, avoid: Iterable[int] = ()) -> int:
    """`preferred`, or a nearby free port when another program (or `avoid`) has it."""
    taken = set(avoid)
    for port in (preferred, *range(preferred + 2, preferred + 41), 0):
        if port in taken or port > 65535:
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            if sys.platform != "win32":
                # As the servers do, or a port closed seconds ago looks taken.
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
            return probe.getsockname()[1]
    raise LaunchError("open", "No free port for AutoClipper on this Mac.")


# --- Setup --------------------------------------------------------------------------------------


def read_sizes(app: Path) -> int:
    """The bytes setup downloads, as the build recorded them."""
    try:
        text = (app / "setup-size.txt").read_text(encoding="utf-8")
        return int(dict(line.split("=", 1) for line in text.splitlines())["download_bytes"])
    except (OSError, ValueError, KeyError):
        return DEFAULT_DOWNLOAD_BYTES


def build_id(resources: Path) -> str:
    """Identifies this build of the app: its sources have to be copied when it changes."""
    return (resources / "build-id.txt").read_text(encoding="utf-8").strip()


def environment_id(paths: Paths) -> str:
    """Identifies what the packages were installed for: setup runs again when it changes.

    The chip and the folder count too: a Mac's files can be moved to a new Mac or user name.
    """
    digest = hashlib.sha256(f"1|{platform.machine()}|{paths.runtime}|".encode())
    digest.update((paths.resources / "python-id.txt").read_bytes())
    for name in ("version.txt", "pyproject.toml", "uv.lock", ".python-version"):
        digest.update((paths.resources / "app" / name).read_bytes())
    return digest.hexdigest()


def read_stamp(paths: Paths) -> dict[str, Any]:
    """What the last finished setup recorded; empty when there is none."""
    try:
        stamp = json.loads(paths.stamp.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return stamp if isinstance(stamp, dict) else {}


def read_intro(paths: Paths) -> str | None:
    """How the welcome ended, or None when it isn't over yet."""
    try:
        saved = paths.intro.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return saved if saved in INTRO_WORDS.values() else None


def space_message(needed: float, free: int | None) -> str | None:
    """The sentence to show when setup doesn't fit, or None when it does."""
    if free is None or free >= needed:
        return None
    return (
        f"AutoClipper needs about {format_gigabytes(needed)} of free space to set up, and this "
        f"Mac has {format_gigabytes(free)}. Free up some space, then choose Try again."
    )


# --- Running it all -----------------------------------------------------------------------------


class ChildProcess:
    """A program in a process group of its own, its output logged and its last lines kept."""

    def __init__(
        self,
        command: Sequence[str],
        *,
        cwd: Path,
        env: Mapping[str, str],
        log: IO[str],
        on_line: Callable[[str], None] | None = None,
    ) -> None:
        self._log = log
        self._on_line = on_line
        self._tail: deque[str] = deque(maxlen=60)
        self._process = subprocess.Popen(
            command,
            cwd=cwd,
            env=dict(env),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self) -> None:
        assert self._process.stdout is not None
        for line in self._process.stdout:
            self._tail.append(line.rstrip())
            # A start that is cut short closes the log before this program has ended.
            with contextlib.suppress(ValueError):
                self._log.write(line)
                self._log.flush()
            if self._on_line is not None:
                self._on_line(line)

    @property
    def exit_code(self) -> int | None:
        """The exit code, or None while it runs."""
        return self._process.poll()

    @property
    def tail(self) -> str:
        """The end of what it printed."""
        if self.exit_code is not None:
            self._reader.join(2)
        return "\n".join(line for line in tuple(self._tail) if line)

    def stop(self) -> None:
        """End it and everything it started, such as FFmpeg: ask first, then force."""
        self._signal(force=False)
        with contextlib.suppress(subprocess.TimeoutExpired):
            self._process.wait(STOP_TIMEOUT_S)
        # Also when it ended by itself: something it started may still run.
        self._signal(force=True)
        self._process.wait()
        self._reader.join(2)
        if self._process.stdout is not None and not self._reader.is_alive():
            self._process.stdout.close()

    def _signal(self, *, force: bool) -> None:
        if sys.platform == "win32":  # For the tests: AutoClipper.app only runs on a Mac.
            self._process.kill()
            return
        # macOS says "not permitted", not "no such process", for a group that has ended.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(self._process.pid, signal.SIGKILL if force else signal.SIGTERM)


class Launcher:
    """Starts AutoClipper, reports to the window, and stops everything it started."""

    def __init__(
        self,
        paths: Paths,
        *,
        web_port: int = DEFAULT_WEB_PORT,
        api_port: int = DEFAULT_API_PORT,
        mock: bool = False,
        emit: Callable[[dict[str, Any]], None],
    ) -> None:
        self._paths = paths
        self._ports = (web_port, api_port)
        self._mock = mock
        self._send = emit
        self._cancel = threading.Event()
        self._worker: threading.Thread | None = None
        self._children: list[ChildProcess] = []
        self._children_lock = threading.Lock()
        self._step = "opening AutoClipper"
        self._percent = 0
        self._details = ""
        # The setup page is showing; it has faded out; it greets someone new.
        self._page_open = False
        self._page_left = threading.Event()
        self._greets = False

    # Commands from the window.

    def start(self, *, repair: bool = False) -> None:
        """Set up if needed and start the servers, after stopping whatever runs now."""
        self.stop()
        self._cancel = threading.Event()
        self._percent = 0
        self._worker = threading.Thread(target=self._run, args=(repair,), daemon=True)
        self._worker.start()

    def stop(self) -> None:
        """Stop the servers and any setup, and wait until they're gone."""
        self._cancel.set()
        self._stop_children()
        if self._worker is not None:
            self._worker.join()
            self._worker = None

    def copy_details(self) -> None:
        """Put the last error's details on the clipboard."""
        subprocess.run(["/usr/bin/pbcopy"], input=self._details.encode(), check=False)
        self._send({"event": "copied"})

    def intro_over(self, word: str) -> None:
        """Remember that the welcome was seen or skipped."""
        self._note(self._paths.intro, INTRO_WORDS[word])

    def page_left(self) -> None:
        """The setup page has faded out."""
        self._page_left.set()

    def app_opened(self) -> None:
        """The window shows the app."""
        if not self._paths.opened.exists():
            self._note(self._paths.opened, "")

    def _note(self, file: Path, text: str) -> None:
        try:
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text, encoding="utf-8")
        except OSError as error:
            self.log(f"Couldn't write {file.name}: {error}")

    def open_logs(self) -> None:
        """Show the logs folder in Finder."""
        subprocess.run(["/usr/bin/open", str(self._paths.logs)], check=False)

    # One start, on its own thread.

    def _run(self, repair: bool) -> None:
        try:
            self._start_app(repair)
        except CancelledError:
            pass
        except Exception as error:
            self._stop_children()
            if self._cancel.is_set():
                return
            if not isinstance(error, LaunchError):
                stage: Stage = "setup" if self._step.startswith("setup") else "open"
                error = LaunchError(stage, f"{type(error).__name__}: {error}")
            self.show_error(error)
        finally:
            self._stop_children()

    def _start_app(self, repair: bool) -> None:
        self._step = "creating the settings file"
        self._paths.data.mkdir(parents=True, exist_ok=True)
        ensure_env_file(self._paths.env_file)

        stamp = read_stamp(self._paths)
        self._greets = not (stamp or self._paths.opened.exists())
        ready = not repair and stamp.get("environment") == environment_id(self._paths)
        if ready:
            self._step = "setup: updating AutoClipper"
            self._update_app(stamp)
            self._step = "checking the components"
            if self._page_open:
                self._progress("Checking AutoClipper...", 20)
            problem = self._check(QUICK_CHECK)
            if problem is not None:
                self.log(f"The components failed their check; repairing them. {problem}")
                ready = False
        if not ready:
            self._set_up()
        self._serve()

    def _update_app(self, stamp: dict[str, Any]) -> None:
        build = build_id(self._paths.resources)
        if stamp.get("build") != build or not (self._paths.app / "web" / "server.js").is_file():
            replace_folder(self._paths.resources / "app", self._paths.app)
            self._write_stamp(stamp | {"build": build})

    def _write_stamp(self, stamp: dict[str, Any]) -> None:
        write_private(self._paths.stamp, json.dumps(stamp))

    def _set_up(self) -> None:
        """Install the packages, always from an empty folder.

        uv takes an interrupted or damaged folder for a finished one. What it downloaded before
        comes from its cache; if the result doesn't work, the second try downloads it all again.
        """
        paths = self._paths
        self._step = "setup: checking free space"
        self._progress("Preparing setup...", 0)
        download = read_sizes(paths.resources / "app")
        needed = max(
            MINIMUM_FREE_BYTES,
            download * DISK_BYTES_PER_DOWNLOADED_BYTE - folder_bytes(paths.runtime),
        )
        message = space_message(needed, free_bytes(paths.data))
        if message is not None:
            raise LaunchError("setup", f"Setup needs {format_gigabytes(needed)} free.", message)

        captions = False
        with self._open_log("setup.log") as log:
            for last_try in (False, True):
                self._step = "setup: copying AutoClipper's files"
                # The stamp goes first, so a setup interrupted from here on starts over.
                paths.stamp.unlink(missing_ok=True)
                remove_folder(paths.venv)
                if last_try:
                    remove_folder(paths.uv_cache)
                replace_folder(paths.resources / "app", paths.app)
                replace_folder(paths.resources / "python", paths.python_home)
                try:
                    captions = self._install(download, log, last_try=last_try)
                    break
                except LaunchError as error:
                    self._raise_if_cancelled()
                    if last_try or classify_failure(str(error)) != "other":
                        raise
                    self.log(f"Setup failed; downloading everything again. {error}")
        self._write_stamp(
            {
                "environment": environment_id(paths),
                "build": build_id(paths.resources),
                "captions": captions,
            }
        )
        self.log(f"Setup finished (captions: {captions}).")

    def _install(self, download: int, log: IO[str], *, last_try: bool) -> bool:
        """Install and check the packages. Returns whether captions work.

        Captions are the one part AutoClipper opens without, but only once a second try failed.
        """
        self._step = "setup: downloading the components"
        captions = True
        problem = self._uv_sync(download, log, captions=True)
        if problem is not None:
            if not last_try or classify_failure(problem) != "other":
                raise LaunchError("setup", f"uv sync failed: {problem}")
            self.log(f"Installing without captions. {problem}")
            captions = False
            problem = self._uv_sync(download, log, captions=False)
            if problem is not None:
                raise LaunchError("setup", f"uv sync failed: {problem}")
        share_openmp(self._paths.venv)

        self._step = "setup: checking the components"
        self._progress("Checking the components. This can take a few minutes...", 87)
        problem = self._check(FULL_CHECK, log)
        if problem is not None:
            raise LaunchError("setup", f"The components didn't load: {problem}")
        if captions:
            problem = self._check(CAPTIONS_CHECK, log)
            if problem is not None and not last_try:
                raise LaunchError("setup", f"Captions didn't load: {problem}")
            if problem is not None:
                self.log(f"Captions don't load on this Mac. {problem}")
                captions = False
        return captions

    def _uv_sync(self, download: int, log: IO[str], *, captions: bool) -> str | None:
        """Run ``uv sync``, once more after a dropped connection. Returns the error, or None."""
        cache = self._paths.uv_cache
        cache.mkdir(parents=True, exist_ok=True)
        before = folder_bytes(cache)
        started = time.monotonic()
        installing = threading.Event()
        most = 0.0

        def watch(line: str) -> None:
            if re.match(r"\s*(Prepared|Installed)\s+\d+\s+package", line):
                installing.set()

        def show_download() -> None:
            nonlocal most
            if installing.is_set():
                self._progress("Installing AutoClipper...", 80)
                return
            grown = (folder_bytes(cache) - before) / UNPACKED_BYTES_PER_DOWNLOADED_BYTE
            # Hold the last 1% back until uv says the downloads finished.
            # uv drops half a file when the connection does; what's shown never goes back.
            most = share = min(0.99, max(most, grown / download))
            total = round(download / 1024**2)
            status = f"Downloading AutoClipper: {int(share * total)} of {total} MB"
            self._progress(status, 1 + int(share * 75))

        command = uv_command(self._paths, captions=captions)
        for attempt in (1, 2):
            log.write(f"> {' '.join(command)}\n")
            env = uv_environment(self._paths, os.environ)
            uv = self._spawn(command, cwd=self._paths.app, env=env, log=log, on_line=watch)
            while uv.exit_code is None:
                show_download()
                self._wait(1)
            self._raise_if_cancelled()
            problem = uv.tail
            self._forget(uv)
            if uv.exit_code == 0:
                return None
            silent = time.monotonic() - started > SILENT_NETWORK_S and folder_bytes(cache) <= before
            if attempt == 2 or classify_failure(problem) != "network" or silent:
                return problem or f"exit code {uv.exit_code}"
            self.log("The download failed; trying it once more.")
            self._progress("The connection dropped. Trying again...", self._percent)
            self._wait(RETRY_DELAY_S)
        raise AssertionError("unreachable")

    def _check(self, modules: str, log: IO[str] | None = None) -> str | None:
        """Import `modules` with AutoClipper's Python. Returns the error, or None.

        A failure counts only when it happens twice: a security app can hold a file just as it's
        opened. A Mac too slow to finish isn't a broken install.
        """
        if not self._paths.python.exists():
            return f"{self._paths.python} is missing"
        if log is None:
            with self._open_log("setup.log", append=True) as own_log:
                return self._check(modules, own_log)
        problem = None
        for attempt in (1, 2):
            check = self._spawn(
                [str(self._paths.python), "-c", f"import {modules}"],
                cwd=self._paths.app,
                env=python_environment(self._paths, os.environ),
                log=log,
            )
            deadline = time.monotonic() + CHECK_TIMEOUT_S
            while check.exit_code is None and time.monotonic() < deadline:
                self._wait(0.1)
            self._raise_if_cancelled()
            code, problem = check.exit_code, check.tail
            self._forget(check)
            if code is None:
                self.log("The components were still loading after 3 minutes; carrying on.")
                return None
            if code == 0:
                return None
            problem = f"exit code {code}: {problem}"
            if attempt == 1:
                self._wait(RETRY_DELAY_S)
        return problem

    def _serve(self) -> None:
        """Start both servers, sign the window in, and stay until one stops."""
        self._step = "starting AutoClipper"
        if self._page_open:
            self._progress("Starting AutoClipper...", 90)
        used: list[int] = []
        with self._open_log("backend.log") as api_log, self._open_log("web.log") as web_log:
            while True:
                web_port = pick_port(self._ports[0], used)
                api_port = pick_port(self._ports[1], (*used, web_port))
                used += [web_port, api_port]
                self.log(f"Starting on ports {web_port} (web) and {api_port} (API).")
                try:
                    session, backend, web = self._start_servers(
                        web_port, api_port, api_log, web_log
                    )
                    break
                except PortTakenError as error:
                    self._stop_children()
                    self.log(f"{error} Trying other ports.")
                    if len(used) == 2 * MAX_START_ATTEMPTS:
                        raise LaunchError("open", str(error)) from None
            self._step = "running"
            self.log("Ready.")
            if self._page_open:
                self._leave_page()
            self._send(
                {
                    "event": "open",
                    # Made last: its ticket is only good for 90 seconds.
                    "page": session.sign_in_page(),
                    "origins": [session.web_origin, session.api_origin],
                    # The app knows by itself once it has opened.
                    "intro": None if self._paths.opened.exists() else read_intro(self._paths),
                }
            )
            self._watch(session, backend, web)

    def _leave_page(self) -> None:
        """Let the setup page finish its welcome and fade out."""
        self._progress("Ready.", 100)
        self._page_left.clear()
        self._send({"event": "ready"})
        deadline = time.monotonic() + LEAVE_PAGE_TIMEOUT_S
        while not self._page_left.wait(0.05):
            self._raise_if_cancelled()
            if time.monotonic() > deadline:
                self.log("The setup page didn't finish; opening the app anyway.")
                break
        self._page_open = False

    def _start_servers(
        self, web_port: int, api_port: int, api_log: IO[str], web_log: IO[str]
    ) -> tuple[Session, ChildProcess, ChildProcess]:
        api_origin, web_origin = f"http://127.0.0.1:{api_port}", f"http://127.0.0.1:{web_port}"
        session = Session(api_origin, web_origin, secrets.token_hex(32))
        instance_id = secrets.token_hex(12)
        api_env = python_environment(self._paths, os.environ) | {
            "AUTOCLIPPER_CORS_ORIGINS": web_origin,
            TOKEN_VARIABLE: session.token,
            "AUTOCLIPPER_TOOLS_DIR": str(self._paths.data / "tools"),
        }
        backend = self._spawn(
            backend_command(self._paths, api_port, instance_id, mock=self._mock),
            cwd=self._paths.data,
            env=api_env,
            log=api_log,
        )
        web = self._spawn(
            web_command(self._paths),
            cwd=self._paths.app / "web",
            env=web_environment(os.environ, web_port, api_origin, instance_id),
            log=web_log,
        )

        deadline = time.monotonic() + READY_TIMEOUT_S
        api_ok = web_ok = False
        while not (api_ok and web_ok):
            for name, server in (("backend", backend), ("web", web)):
                if server.exit_code is not None:
                    tail = server.tail
                    if "address already in use" in tail.lower() or "EADDRINUSE" in tail:
                        raise PortTakenError(f"The {name} server's port is taken.")
                    raise LaunchError(
                        "server", f"The {name} server exited with code {server.exit_code}.\n{tail}"
                    )
            if time.monotonic() > deadline:
                name, late = ("web", web) if api_ok else ("backend", backend)
                raise LaunchError(
                    "server",
                    f"The {name} server didn't answer.\n{late.tail}",
                    "AutoClipper took too long to start. Choose Repair to set it up again.",
                )
            api_ok = api_ok or backend_ready(session, instance_id)
            web_ok = web_ok or web_ready(session, instance_id)
            self._wait(0.25)
        # Load the first page once, so the window opens on a warm server.
        _get(f"{web_origin}/", {}, 15)
        return session, backend, web

    def _watch(self, session: Session, backend: ChildProcess, web: ChildProcess) -> None:
        """Until a server stops: keep the Mac awake while there are streams to analyze."""
        awake: ChildProcess | None = None
        next_poll = 0.0
        with self._open_log("caffeinate.log") as log:
            while True:
                for name, server in (("backend", backend), ("web", web)):
                    if server.exit_code is not None:
                        code, tail = server.exit_code, server.tail
                        raise LaunchError("server", f"The {name} server exited ({code}).\n{tail}")
                if time.monotonic() >= next_poll:
                    next_poll = time.monotonic() + AWAKE_POLL_S
                    working = jobs_active(session)
                    if working and awake is None and sys.platform == "darwin":
                        command = ["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())]
                        awake = self._spawn(command, cwd=Path("/"), env=os.environ, log=log)
                    elif not working and awake is not None:
                        self._forget(awake)
                        awake = None
                self._wait(1)

    # Helpers.

    def _spawn(
        self,
        command: Sequence[str],
        *,
        cwd: Path,
        env: Mapping[str, str],
        log: IO[str],
        on_line: Callable[[str], None] | None = None,
    ) -> ChildProcess:
        # Under the lock, so stopping can't miss a program that is just being started.
        with self._children_lock:
            self._raise_if_cancelled()
            child = ChildProcess(command, cwd=cwd, env=env, log=log, on_line=on_line)
            self._children.append(child)
            return child

    def _forget(self, child: ChildProcess) -> None:
        child.stop()
        with self._children_lock:
            if child in self._children:
                self._children.remove(child)

    def _stop_children(self) -> None:
        with self._children_lock:
            children, self._children = self._children, []
        stoppers = [threading.Thread(target=child.stop) for child in children]
        for stopper in stoppers:
            stopper.start()
        for stopper in stoppers:
            stopper.join()

    def _wait(self, seconds: float) -> None:
        if self._cancel.wait(seconds):
            raise CancelledError

    def _raise_if_cancelled(self) -> None:
        if self._cancel.is_set():
            raise CancelledError

    def _progress(self, status: str, percent: int) -> None:
        self._percent = max(self._percent, percent)  # A second download never pulls the bar back.
        self._page_open = True
        self._send(
            {
                "event": "progress",
                "heading": "Getting things ready" if self._greets else "Updating AutoClipper",
                "status": status,
                "percent": self._percent,
                "intro": self._greets and read_intro(self._paths) is None,
            }
        )

    def show_error(self, error: LaunchError) -> None:
        """Show `error` in the window and keep its details for Copy details."""
        self.log(f"Failed while {self._step}: {error}")
        paths = self._paths
        hidden = hide_private_text(str(error), Path.home(), paths.env_file)
        try:
            version = (paths.resources / "app" / "version.txt").read_text(encoding="utf-8").strip()
        except OSError:
            version = "unknown"
        self._details = format_details(version, self._step, hidden, free_bytes(paths.data))
        headings: dict[Stage, str] = {
            "setup": "Couldn't set up AutoClipper",
            "server": "AutoClipper stopped",
        }
        self._page_open = True
        self._send(
            {
                "event": "error",
                "heading": headings.get(error.stage, "Couldn't start AutoClipper"),
                "message": error.friendly,
                "action": "repair" if error.stage == "server" else "retry",
                "details": True,
                "logs": True,
            }
        )

    def _open_log(self, name: str, *, append: bool = False) -> IO[str]:
        return (self._paths.logs / name).open("a" if append else "w", encoding="utf-8")

    def log(self, message: str) -> None:
        """Add a line to launcher.log."""
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with contextlib.suppress(OSError), self._open_log("launcher.log", append=True) as log:
            log.write(f"{stamp} {message}\n")


def jobs_active(session: Session) -> bool:
    """Whether an analysis is running or waiting."""
    answer = _get(
        f"{session.api_origin}/api/v1/jobs/active-counts",
        {"Authorization": f"Bearer {session.token}"},
        5,
    )
    try:
        counts = json.loads(answer[2]) if answer is not None and answer[0] == 200 else {}
        return counts.get("running", 0) + counts.get("queued", 0) > 0
    except ValueError:
        return False


# --- Starting this file -------------------------------------------------------------------------


@contextlib.contextmanager
def only_one(data: Path) -> Any:  # noqa: ANN401 - contextmanager wraps the generator
    """Hold the app data folder's lock, waiting for an AutoClipper that is still closing.

    Raises:
        LaunchError: Another AutoClipper has the folder.
    """
    if sys.platform == "win32":  # For the tests: AutoClipper.app only runs on a Mac.
        yield
        return
    import fcntl

    with (data / "launcher.lock").open("w") as lock:
        deadline = time.monotonic() + LOCK_TIMEOUT_S
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise LaunchError(
                        "open",
                        "launcher.lock is held by another AutoClipper.",
                        "AutoClipper is already open. Close it, then choose Try again.",
                    ) from None
                time.sleep(0.25)
        yield


def allow_more_open_files() -> None:
    """Raise Finder's low limit for the servers, which inherit it."""
    if sys.platform == "win32":  # For the tests: AutoClipper.app only runs on a Mac.
        return
    import resource

    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    wanted = OPEN_FILES if hard == resource.RLIM_INFINITY else min(OPEN_FILES, hard)
    if soft != resource.RLIM_INFINITY and soft < wanted:
        resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))


def parse_arguments(arguments: Sequence[str]) -> argparse.Namespace:
    """The options, for running the app from Terminal."""
    library = Path.home() / "Library"
    parser = argparse.ArgumentParser(prog="AutoClipper", description="Open AutoClipper.")
    parser.add_argument("--resources", type=Path, required=True, help=argparse.SUPPRESS)
    parser.add_argument("--web-port", type=int, default=DEFAULT_WEB_PORT)
    parser.add_argument("--api-port", type=int, default=DEFAULT_API_PORT)
    parser.add_argument(
        "--data-dir", type=Path, default=library / "Application Support" / "AutoClipper"
    )
    parser.add_argument("--logs-dir", type=Path, default=library / "Logs" / "AutoClipper")
    parser.add_argument("--mock", action="store_true", help="Sample jobs instead of real ones.")
    return parser.parse_args(arguments)


def run(launcher: Launcher, data: Path, commands: Iterable[str]) -> None:
    """Follow the window's commands until it closes, then stop everything."""
    actions: dict[str, Callable[[], None]] = {
        "retry": launcher.start,
        "repair": lambda: launcher.start(repair=True),
        "copy": launcher.copy_details,
        "logs": launcher.open_logs,
        "seen": lambda: launcher.intro_over("seen"),
        "skip": lambda: launcher.intro_over("skip"),
        "continue": launcher.page_left,
        "opened": launcher.app_opened,
    }
    lines = iter(commands)
    while True:
        try:
            with only_one(data):
                try:
                    launcher.start()
                    for line in lines:
                        command = line.strip()
                        if command == "quit":
                            break
                        if command in actions:
                            actions[command]()
                finally:
                    # Before the lock goes: the next AutoClipper must not meet these servers.
                    launcher.stop()
            return
        except LaunchError as error:
            launcher.show_error(error)
            if not _wait_for_retry(lines, actions):
                return


def _wait_for_retry(lines: Iterable[str], actions: Mapping[str, Callable[[], None]]) -> bool:
    for line in lines:
        command = line.strip()
        if command in {"retry", "repair"}:
            return True
        if command == "quit":
            return False
        if command in actions:
            actions[command]()
    return False


def main(arguments: Sequence[str]) -> None:
    """Run AutoClipper behind the window that started this process."""
    options = parse_arguments(arguments)
    paths = Paths(options.resources.resolve(), options.data_dir.resolve(), options.logs_dir)
    paths.data.mkdir(parents=True, exist_ok=True)
    paths.logs.mkdir(parents=True, exist_ok=True)
    allow_more_open_files()

    output_lock = threading.Lock()

    def emit(event: dict[str, Any]) -> None:
        # The window may already be gone; the end of stdin says so and stops everything.
        with output_lock, contextlib.suppress(OSError, ValueError):
            sys.stdout.write(json.dumps(event) + "\n")
            sys.stdout.flush()

    def quit_now(*_: object) -> None:
        raise SystemExit(0)

    # Logging out, or Ctrl+C in Terminal: `run` still stops the servers.
    signal.signal(signal.SIGTERM, quit_now)
    signal.signal(signal.SIGINT, quit_now)
    launcher = Launcher(
        paths, web_port=options.web_port, api_port=options.api_port, mock=options.mock, emit=emit
    )
    launcher.log(f"AutoClipper opened from {paths.resources}.")
    run(launcher, paths.data, sys.stdin)
    launcher.log("AutoClipper closed.")


if __name__ == "__main__":
    main(sys.argv[1:])
