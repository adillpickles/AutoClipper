"""The Mac app's launcher (packaging/macos/mac_launcher.py), with small stand-ins for uv and the
two servers, so its setup, repair and clean-up run here without a Mac."""

import contextlib
import json
import os
import re
import socket
import sys
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any

import mac_launcher
import pytest
from fastapi.testclient import TestClient
from mac_launcher import Launcher, LaunchError, Paths, Session, Stage
from pydantic import SecretStr

from autoclipper.api.app import API_PREFIX, create_app
from autoclipper.api.service import MockService, SampleMedia

MACOS = Path(__file__).parents[2] / "packaging" / "macos"

UV = """
import json, sys, time
from pathlib import Path
venv, plan_file, extras = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:]
plan = json.loads(plan_file.read_text())
step = plan["uv"].pop(0) if plan["uv"] else "ok"
plan["runs"].append(["captions" if extras else "plain", venv.exists()])
plan_file.write_text(json.dumps(plan))
if step == "hang":
    (venv / "bin").mkdir(parents=True)
    time.sleep(60)
if step != "ok":
    sys.exit(step)
(venv / "bin").mkdir(parents=True, exist_ok=True)
(venv / "bin" / "python").write_text("installed")
print("Prepared 3 packages in 1ms")
"""

SERVER = """
import hmac, json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
kind, port, instance = sys.argv[1], int(sys.argv[2]), sys.argv[3]
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(401 if self.path.endswith("/health") else 200)
        self.send_header("X-AutoClipper-Instance", instance)
        challenge = self.headers.get("X-AutoClipper-Readiness-Challenge")
        if challenge:
            key = os.environ["AUTOCLIPPER_DESKTOP_SESSION_TOKEN"].encode()
            proof = hmac.digest(key, f"readiness:{challenge}".encode(), "sha256").hex()
            self.send_header("X-AutoClipper-Readiness-Proof", proof)
        self.end_headers()
        if self.path == "/crash":
            os._exit(3)
    def log_message(self, *args):
        pass
print("serving", kind, flush=True)
try:
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
except OSError:
    sys.exit("address already in use")  # What both real servers say, on every system.
server.serve_forever()
"""


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _listening(origin: str) -> bool:
    with socket.socket() as probe:
        probe.settimeout(2)
        return probe.connect_ex(("127.0.0.1", int(origin.rsplit(":", 1)[1]))) == 0


class Mac:
    """A pretend app bundle and home folder, and what the window saw."""

    def __init__(self, root: Path) -> None:
        self.paths = Paths(root / "Resources", root / "data", root / "logs")
        app = self.paths.resources / "app"
        for name in ("web/server.js", "version.txt", "pyproject.toml", "uv.lock"):
            (app / name).parent.mkdir(parents=True, exist_ok=True)
            (app / name).write_text(name)
        (app / ".python-version").write_text("3.12")
        (app / "setup-size.txt").write_text("download_bytes=1000\n")
        python = self.paths.resources / "python" / "bin" / "python3.12"
        python.parent.mkdir(parents=True)
        python.write_text("python")
        (self.paths.resources / "build-id.txt").write_text("build-1\n")
        (self.paths.resources / "python-id.txt").write_text("python-1\n")
        self.paths.logs.mkdir()
        self.plan_file = root / "plan.json"
        self.stubs = root / "stubs"
        self.stubs.mkdir()
        (self.stubs / "uv.py").write_text(UV)
        (self.stubs / "server.py").write_text(SERVER)
        self.events: list[dict[str, Any]] = []
        self.page_answers = True
        self.plan()
        self.launcher = self.open()

    def open(self) -> Launcher:
        return Launcher(self.paths, web_port=_free_port(), api_port=_free_port(), emit=self.show)

    def show(self, event: dict[str, Any]) -> None:
        """The window: its setup page fades out as soon as it may."""
        self.events.append(event)
        if event["event"] == "ready" and self.page_answers:
            threading.Timer(0.01, self.launcher.page_left).start()

    def plan(self, *uv: str) -> None:
        """How the next runs of uv end: ``ok`` (the default), ``hang`` or an error text."""
        self.plan_file.write_text(json.dumps({"uv": uv, "runs": []}))

    @property
    def runs(self) -> list[list[Any]]:
        """uv's runs since `plan`: with or without captions, and whether a venv was there."""
        text = self.plan_file.read_text()  # Empty for a moment while a run writes it.
        return json.loads(text)["runs"] if text else []

    def wait_for(self, *kinds: str, after: int = 0) -> dict[str, Any]:
        """The first event of these `kinds` after the first `after` events."""
        return self.until(
            lambda: next((e for e in self.events[after:] if e["event"] in kinds), None)
        )

    def wait_until_ready(self, after: int = 0) -> dict[str, Any]:
        """The ``open`` event. An error instead fails with the launcher's own log."""
        event = self.wait_for("open", "error", after=after)
        assert event["event"] == "open", (self.paths.logs / "launcher.log").read_text()
        return event

    def until[T](self, check: Callable[[], T | None]) -> T:
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            found = check()
            if found:
                return found
            time.sleep(0.02)
        log = self.paths.logs / "launcher.log"
        raise AssertionError(f"{self.events[-3:]}\n{log.read_text() if log.exists() else ''}")


@pytest.fixture
def mac(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Mac]:
    mac = Mac(tmp_path)

    def uv_command(paths: Paths, *, captions: bool) -> list[str]:
        extra = ["captions"] if captions else []
        stub = str(mac.stubs / "uv.py")
        return [sys.executable, stub, str(paths.venv), str(mac.plan_file), *extra]

    def backend_command(paths: Paths, port: int, instance: str, *, mock: bool) -> list[str]:
        return [sys.executable, str(mac.stubs / "server.py"), "api", str(port), instance]

    def web_environment(
        environ: Mapping[str, str], port: int, origin: str, instance: str
    ) -> dict[str, str]:
        return dict(environ) | {"STUB_PORT": str(port), "STUB_INSTANCE": instance}

    def web_command(paths: Paths) -> list[str]:
        code = (
            "import os, sys; sys.argv[1:] = ['web', os.environ['STUB_PORT'], "
            f"os.environ['STUB_INSTANCE']]; exec(open({str(mac.stubs / 'server.py')!r}).read())"
        )
        return [sys.executable, "-c", code]

    # The real check runs in the installed Python; here, in this one.
    real_spawn = Launcher._spawn

    def spawn(self: Launcher, command: list[str], **options: object) -> object:
        if command[0] == str(mac.paths.python):
            command = [sys.executable, *command[1:]]
        return real_spawn(self, command, **options)  # type: ignore[arg-type]

    monkeypatch.setattr(mac_launcher, "uv_command", uv_command)
    monkeypatch.setattr(mac_launcher, "backend_command", backend_command)
    monkeypatch.setattr(mac_launcher, "web_command", web_command)
    monkeypatch.setattr(mac_launcher, "web_environment", web_environment)
    monkeypatch.setattr(Launcher, "_spawn", spawn)
    for name in ("QUICK_CHECK", "FULL_CHECK", "CAPTIONS_CHECK"):
        monkeypatch.setattr(mac_launcher, name, "json")
    monkeypatch.setattr(mac_launcher, "RETRY_DELAY_S", 0.01)
    yield mac
    mac.launcher.stop()


# --- Setup, start, repair and stop --------------------------------------------------------------


def test_the_first_start_sets_up_once_and_closing_stops_both_servers(mac: Mac) -> None:
    mac.launcher.start()
    origins = mac.wait_until_ready()["origins"]

    assert mac.runs == [["captions", False]]
    progress = [event for event in mac.events if event["event"] == "progress"]
    assert {event["heading"] for event in progress} == {"Getting things ready"}
    percents = [event["percent"] for event in progress]
    assert percents == sorted(percents)
    # Nothing is downloaded yet, and the bar says so.
    assert percents[0] == 0
    assert next(e["percent"] for e in progress if ": 0 of" in e["status"]) <= 1
    assert percents[-1] == 100
    assert [event["event"] for event in mac.events[-2:]] == ["ready", "open"]
    assert all(_listening(origin) for origin in origins)

    mac.launcher.stop()
    assert not any(_listening(origin) for origin in origins)

    # The next start finds everything there, and has nothing to say before the app opens.
    mac.launcher, seen = mac.open(), len(mac.events)
    mac.launcher.start()
    mac.wait_until_ready(after=seen)
    assert len(mac.runs) == 1
    assert [event["event"] for event in mac.events[seen:]] == ["open"]


@pytest.mark.parametrize(("word", "kept"), [("seen", "intro"), ("skip", "skipped")])
def test_nobody_is_greeted_twice(mac: Mac, word: str, kept: str) -> None:
    """Closed in the middle of the download, after the welcome: the next one only carries on."""
    mac.plan("hang")
    mac.launcher.start()
    assert mac.wait_for("progress")["intro"] is True
    mac.launcher.intro_over(word)
    mac.until(lambda: mac.runs)
    mac.launcher.stop()

    mac.launcher, seen = mac.open(), len(mac.events)
    mac.launcher.start()
    opened = mac.wait_until_ready(after=seen)

    progress = [event for event in mac.events[seen:] if event["event"] == "progress"]
    assert {event["intro"] for event in progress} == {False}
    assert {event["heading"] for event in progress} == {"Getting things ready"}
    assert opened["intro"] == kept  # The app's own welcome starts after the greeting.

    # Until the window has shown the app, it's told on every start. Then it knows by itself.
    for told in (kept, None):
        mac.launcher.stop()
        mac.launcher, seen = mac.open(), len(mac.events)
        mac.launcher.start()
        assert mac.wait_until_ready(after=seen)["intro"] == told
        mac.launcher.app_opened()


def test_someone_who_has_used_the_app_is_not_greeted_by_an_update(mac: Mac) -> None:
    mac.launcher.start()
    mac.wait_until_ready()
    mac.launcher.app_opened()
    mac.launcher.stop()
    # An update that was cut short leaves no stamp, like a setup that never was.
    mac.paths.stamp.unlink()

    mac.launcher, seen = mac.open(), len(mac.events)
    mac.launcher.start()
    mac.wait_until_ready(after=seen)

    progress = [event for event in mac.events[seen:] if event["event"] == "progress"]
    assert {(event["heading"], event["intro"]) for event in progress} == {
        ("Updating AutoClipper", False)
    }


def test_the_app_opens_when_the_setup_page_never_answers(
    mac: Mac, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(mac_launcher, "LEAVE_PAGE_TIMEOUT_S", 0.1)
    mac.page_answers = False
    mac.launcher.start()

    mac.wait_until_ready()
    assert "opening the app anyway" in (mac.paths.logs / "launcher.log").read_text()


def test_a_setup_cut_short_starts_over_from_an_empty_folder(mac: Mac) -> None:
    mac.plan("hang")
    mac.launcher.start()
    mac.until(lambda: mac.runs and mac.paths.venv.exists())
    mac.launcher.stop()
    assert not mac.paths.stamp.exists()

    mac.launcher = mac.open()
    mac.launcher.start()
    mac.wait_until_ready()
    assert mac.runs[-1] == ["captions", False]


def test_no_connection_says_so_and_try_again_finishes(mac: Mac) -> None:
    mac.plan(*["error: Failed to fetch https://pypi.org: dns error"] * 2)
    mac.launcher.start()
    error = mac.wait_for("open", "error")

    assert error["heading"] == "Couldn't set up AutoClipper"
    assert "phone hotspot" in error["message"]
    assert error["action"] == "retry"
    assert len(mac.runs) == 2  # Once more after a dropped connection, not over and over.

    mac.launcher.start()
    assert mac.wait_for("open")


def test_a_dropped_connection_never_shows_less_downloaded(
    mac: Mac, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = mac.paths.resources / "app"
    (app / "setup-size.txt").write_text(f"download_bytes={100 * 1024**2}\n")
    unpacked = 3 * 1024**2  # What a downloaded MB takes in uv's cache.
    cache_sizes = iter([0, 60 * unpacked])

    def folder_bytes(folder: Path) -> int:
        # Empty, then 60 MB in, then 20 MB: uv throws away the files the dropped connection cut.
        return next(cache_sizes, 20 * unpacked) if folder == mac.paths.uv_cache else 0

    monkeypatch.setattr(mac_launcher, "folder_bytes", folder_bytes)
    mac.plan("error: Failed to fetch https://pypi.org: dns error", "ok")
    mac.launcher.start()
    mac.wait_until_ready()

    shown = [e["status"] for e in mac.events if "Downloading" in e.get("status", "")]
    assert len(mac.runs) == 2
    assert {status.partition(": ")[2] for status in shown} == {"60 of 100 MB"}


def test_a_broken_install_is_downloaded_again_by_itself(mac: Mac) -> None:
    mac.plan("error: Failed to install: lightgbm.whl is corrupt")
    old_download = mac.paths.uv_cache / "damaged"
    old_download.parent.mkdir(parents=True)
    old_download.write_text("")

    mac.launcher.start()

    mac.wait_until_ready()
    assert len(mac.runs) == 2
    assert not old_download.exists()


def test_autoclipper_opens_without_captions_when_only_they_fail(mac: Mac) -> None:
    mac.plan(*["error: Failed to build ctranslate2"] * 2)
    mac.launcher.start()

    mac.wait_until_ready()
    assert [kind for kind, _ in mac.runs] == ["captions", "captions", "plain"]
    assert json.loads(mac.paths.stamp.read_text())["captions"] is False


def test_components_that_no_longer_load_are_repaired_on_the_next_start(
    mac: Mac, monkeypatch: pytest.MonkeyPatch
) -> None:
    mac.launcher.start()
    mac.wait_for("open")
    mac.launcher.stop()
    monkeypatch.setattr(mac_launcher, "QUICK_CHECK", "no_such_module")

    mac.launcher, seen = mac.open(), len(mac.events)
    mac.launcher.start()

    mac.wait_until_ready(after=seen)
    assert mac.events[seen]["heading"] == "Updating AutoClipper"
    assert mac.runs[-1] == ["captions", False]


def test_repair_stops_the_servers_and_installs_again(mac: Mac) -> None:
    mac.launcher.start()
    first = mac.wait_for("open")["origins"]
    seen = len(mac.events)

    mac.launcher.start(repair=True)

    mac.wait_until_ready(after=seen)
    assert len(mac.runs) == 2
    assert mac.events[-1]["origins"] == first  # The same ports, so the page keeps its settings.


def test_a_new_version_of_the_sources_is_copied_without_a_setup(mac: Mac) -> None:
    mac.launcher.start()
    mac.wait_for("open")
    mac.launcher.stop()
    (mac.paths.resources / "app" / "web" / "server.js").write_text("new")
    (mac.paths.resources / "build-id.txt").write_text("build-2\n")

    mac.launcher, seen = mac.open(), len(mac.events)
    mac.launcher.start()

    mac.wait_until_ready(after=seen)
    assert (mac.paths.app / "web" / "server.js").read_text() == "new"
    assert len(mac.runs) == 1


def test_a_full_disk_is_said_before_the_download(mac: Mac, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mac_launcher, "free_bytes", lambda _: 100 * 1024**2)
    mac.launcher.start()

    message = mac.wait_for("open", "error")["message"]
    assert "0.5 GB" in message
    assert "0.1 GB" in message
    assert mac.runs == []


def test_ports_another_program_uses_are_passed_over(mac: Mac) -> None:
    with socket.socket() as other:
        other.bind(("127.0.0.1", 0))
        other.listen()
        taken = other.getsockname()[1]
        mac.launcher = Launcher(mac.paths, web_port=taken, api_port=_free_port(), emit=mac.show)
        mac.launcher.start()
        event = mac.wait_for("open", "error")

    assert event["event"] == "open"
    assert f"http://127.0.0.1:{taken}" not in event["origins"]


def test_a_server_that_stops_offers_a_repair(mac: Mac) -> None:
    mac.launcher.start()
    web, api = mac.wait_for("open")["origins"]
    mac_launcher._get(f"{api}/crash", {}, 5)

    error = mac.wait_for("error")

    assert error["heading"] == "AutoClipper stopped"
    assert error["action"] == "repair"
    mac.until(lambda: not _listening(web))


def test_the_end_of_the_windows_pipe_stops_everything(mac: Mac) -> None:
    closed = threading.Event()

    def commands() -> Iterator[str]:
        closed.wait(40)
        yield from ()

    mac.paths.data.mkdir()
    window = threading.Thread(
        target=mac_launcher.run, args=(mac.launcher, mac.paths.data, commands())
    )
    window.start()
    origins = mac.wait_until_ready()["origins"]
    closed.set()
    window.join(20)

    assert not window.is_alive()
    assert not any(_listening(origin) for origin in origins)


@pytest.mark.skipif(sys.platform == "win32", reason="AutoClipper.app's lock uses fcntl")
def test_a_second_launcher_waits_its_turn(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mac_launcher, "LOCK_TIMEOUT_S", 0.1)
    with mac_launcher.only_one(tmp_path):
        with (
            pytest.raises(LaunchError) as raised,
            mac_launcher.only_one(tmp_path),
        ):
            pass
        assert "already open" in raised.value.friendly
    with mac_launcher.only_one(tmp_path):
        pass


# --- Messages and Copy details ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "kind"),
    [
        ("error: No space left on device (os error 28)", "disk"),
        ("Operation not permitted (os error 1)", "blocked"),
        ("dlopen: code signature in <x.so> not valid for use", "blocked"),
        ("client error (Connect): invalid peer certificate: UnknownIssuer", "certificate"),
        ("Failed to fetch: https://pypi.org/simple/numpy/", "network"),
        ("Connection refused (os error 61)", "network"),
        ("Library not loaded: @rpath/libomp.dylib (os error 6)", "other"),
    ],
)
def test_failures_are_told_apart(text: str, kind: str) -> None:
    assert mac_launcher.classify_failure(text) == kind


@pytest.mark.parametrize("stage", ["setup", "server", "open"])
@pytest.mark.parametrize("detail", ["(os error 28)", "(os error 1)", "dns error", "Traceback"])
def test_messages_are_short_and_say_what_to_do(stage: Stage, detail: str) -> None:
    message = mac_launcher.friendly_message(stage, detail)

    assert len(message) <= 200
    assert detail not in message
    assert re.search(r"[Cc]hoose|open AutoClipper again", message)


def test_copied_details_hide_the_users_name_keys_and_logins(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text("TWITCH_CLIENT_ID=abcdef123456\nTWITCH_CLIENT_SECRET='s3cret-value'\n")
    text = (
        "/Users/jane.doe/Library/x failed\n/Users/other person/y\n/Users/Shared/z\n"
        "proxy http://jane:pw@proxy.school.edu:80\nid abcdef123456 and s3cret-value\n"
        'AUTOCLIPPER_API_TOKEN="t0k3n" Authorization: Bearer abc.def\n'
    )

    hidden = mac_launcher.hide_private_text(text, Path("/Users/jane.doe"), env_file)

    for private in ("jane", "other person", "pw@", "abcdef", "s3cret", "t0k3n", "abc.def"):
        assert private not in hidden
    assert "/Users/Shared/z" in hidden
    assert "proxy.school.edu" in hidden


def test_details_keep_the_end_of_a_long_error() -> None:
    details = mac_launcher.format_details("0.2.0", "setup: x", "a" * 9000 + "THE END", 1024**3)

    assert details.startswith("AutoClipper 0.2.0\nmacOS ")
    assert "Free space: 1.0 GB" in details
    assert details.endswith("THE END")
    assert len(details) < 4300


# --- Files and environments ---------------------------------------------------------------------


@pytest.mark.parametrize("before", [None, "TWITCH_CLIENT_ID=mine\n", "A=1\n{salt}=\nB=2\n"])
def test_the_settings_file_gets_a_salt_and_keeps_the_users_lines(
    tmp_path: Path, before: str | None
) -> None:
    path = tmp_path / ".env"
    if before is not None:
        path.write_text(before.format(salt=mac_launcher.SALT_VARIABLE))
    mac_launcher.ensure_env_file(path)
    made = path.read_text()
    mac_launcher.ensure_env_file(path)

    assert path.read_text() == made
    salts = re.findall(rf"^{mac_launcher.SALT_VARIABLE}=([0-9a-f]{{64}})$", made, re.MULTILINE)
    assert len(salts) == 1
    for line in (before or "TWITCH_CLIENT_SECRET=\n").format(salt="").splitlines():
        assert line in made or line == "="
    if sys.platform != "win32":
        assert path.stat().st_mode & 0o777 == 0o600


def test_a_copy_of_a_read_only_app_can_be_replaced(tmp_path: Path) -> None:
    source, target = tmp_path / "app", tmp_path / "copy"
    (source / "folder").mkdir(parents=True)
    (source / "folder" / "file").write_text("x")
    (source / "folder" / "file").chmod(0o444)
    (source / "folder").chmod(0o555)
    try:
        mac_launcher.replace_folder(source, target)
        mac_launcher.replace_folder(source, target)
        assert (target / "folder" / "file").read_text() == "x"
    finally:
        (source / "folder").chmod(0o755)
        (source / "folder" / "file").chmod(0o644)


def test_the_users_own_python_and_uv_settings_are_left_out(tmp_path: Path) -> None:
    paths = Paths(tmp_path / "r", tmp_path / "d", tmp_path / "l")
    theirs = {
        "PYTHONPATH": "x",
        "UV_INDEX_URL": "x",
        "VIRTUAL_ENV": "x",
        "DYLD_INSERT_LIBRARIES": "x",
    }

    for env in (
        mac_launcher.python_environment(paths, theirs | {"HOME": "/Users/a"}),
        mac_launcher.uv_environment(paths, theirs | {"HOME": "/Users/a"}),
        mac_launcher.web_environment(theirs | {"HOME": "/Users/a"}, 1, "o", "i"),
    ):
        assert env["HOME"] == "/Users/a"
        assert not theirs.keys() & env.keys()


def test_the_backend_gets_an_openmp_library_without_going_through_a_shell(tmp_path: Path) -> None:
    paths = Paths(tmp_path / "r", tmp_path / "Application Support", tmp_path / "l")

    folders = mac_launcher.python_environment(paths, {})["DYLD_LIBRARY_PATH"]
    assert Path(folders) == mac_launcher.openmp_folder(paths.venv) or os.name == "nt"
    command = mac_launcher.backend_command(paths, 5, "id", mock=False)
    assert command[0] == str(paths.python)
    assert command[1] == "-c"


def test_an_intel_mac_with_captions_uses_one_openmp_library(tmp_path: Path) -> None:
    ours = mac_launcher.openmp_folder(tmp_path)
    captions = ours.parents[1] / "ctranslate2" / ".dylibs"
    ours.mkdir(parents=True)
    (ours / "libomp.dylib").write_text("sklearn's")
    mac_launcher.share_openmp(tmp_path)  # Apple silicon: nothing to share.
    assert (ours / "libomp.dylib").read_text() == "sklearn's"

    captions.mkdir(parents=True)
    (captions / "libiomp5.dylib").write_text("captions'")
    try:
        mac_launcher.share_openmp(tmp_path)
    except OSError:
        pytest.skip("this Windows account can't make links")
    assert (ours / "libomp.dylib").read_text() == "captions'"


def test_setup_runs_again_for_another_chip_folder_or_lock_file(
    mac: Mac, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ids = {mac_launcher.environment_id(mac.paths)}
    ids.add(
        mac_launcher.environment_id(Paths(mac.paths.resources, tmp_path / "new", mac.paths.logs))
    )
    monkeypatch.setattr(mac_launcher.platform, "machine", lambda: "another chip")
    ids.add(mac_launcher.environment_id(mac.paths))
    (mac.paths.resources / "app" / "uv.lock").write_text("newer")
    ids.add(mac_launcher.environment_id(mac.paths))

    assert len(ids) == 4


# --- Agreement with the backend, the window and the page ----------------------------------------


def test_the_real_backend_accepts_the_proof_and_the_sign_in_page(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session = Session("http://127.0.0.1:47301", "http://127.0.0.1:47300", "t" * 64)
    app = create_app(
        MockService(
            samples=SampleMedia(tmp_path / "sample.mp4"),
            output_dir=tmp_path,
            step_s=0,
            auto_export_top=0,
        ),
        cors_origins=(session.web_origin,),
        instance_id="ours",
        desktop_session_token=SecretStr(session.token),
    )
    with TestClient(app, base_url=session.api_origin, follow_redirects=False) as client:

        def get(
            url: str, headers: dict[str, str], _: float
        ) -> tuple[int, Mapping[str, str], bytes]:
            answer = client.get(url, headers=headers)
            return answer.status_code, answer.headers, answer.content

        monkeypatch.setattr(mac_launcher, "_get", get)
        assert mac_launcher.backend_ready(session, "ours")
        with pytest.raises(mac_launcher.PortTakenError):
            mac_launcher.backend_ready(session, "someone else's")
        assert not mac_launcher.jobs_active(session)

        fields = dict(re.findall(r'name="(\w+)" value="([^"]+)"', session.sign_in_page()))
        answer = client.post("/desktop-session", data=fields, headers={"Origin": "null"})
        assert answer.status_code == 303
        assert answer.headers["location"].rstrip("/") == session.web_origin
        assert client.get(f"{API_PREFIX}/jobs").status_code == 200


def test_the_window_and_the_page_use_the_launchers_words() -> None:
    launcher = (MACOS / "mac_launcher.py").read_text(encoding="utf-8")
    window = "".join(path.read_text(encoding="utf-8") for path in MACOS.glob("*.swift"))
    page = (MACOS.parent / "setup.html").read_text(encoding="utf-8")

    sent = set(re.findall(r'launcher\.send\("(\w+)"\)', window))
    assert sent == {"repair", "logs", "opened"}
    from_page = {"seen", "skip", "continue", "retry", "repair", "copy", "logs"}
    for word in (*sent, *from_page, "quit"):
        assert f'"{word}"' in launcher
    for word in from_page:
        assert f'"{word}"' in page
    # The page closes its window itself, without the launcher.
    assert '"close"' in window
    assert "show(" in window
    assert "function show(event)" in page
    for file in ("mac_launcher.py", "setup.html", "python/bin/python3.12"):
        assert file in window


def test_the_window_moves_by_the_documented_rule() -> None:
    """The web app's tests press on the pages with the same rule (web/e2e/window.spec.ts)."""
    docs = MACOS.parents[1] / "docs" / "development" / "windows-download.md"
    rule = re.search(r"nearest of these: `([^`]+)`", docs.read_text(encoding="utf-8"))
    window = (MACOS / "AppWindow.swift").read_text(encoding="utf-8")
    pressed = re.search(r'closest\?\.\((.*?)\)\?\.matches\("\.window-drag"\)', window, re.DOTALL)

    assert rule is not None
    assert pressed is not None
    assert "".join(re.findall(r"'([^']*)'", pressed[1])) == rule[1]


def test_the_checks_and_the_backend_use_the_shared_openmp_library(
    mac: Mac, monkeypatch: pytest.MonkeyPatch
) -> None:
    """LightGBM can't load without it, and nothing else here would notice."""
    shared: list[Path] = []
    monkeypatch.setattr(mac_launcher, "share_openmp", shared.append)
    spawned: list[tuple[list[str], dict[str, str]]] = []
    spawn = Launcher._spawn

    def record(self: Launcher, command: list[str], **options: Any) -> object:  # noqa: ANN401
        spawned.append((command, options["env"]))
        return spawn(self, command, **options)

    monkeypatch.setattr(Launcher, "_spawn", record)
    mac.launcher.start()
    mac.wait_until_ready()

    assert shared == [mac.paths.venv]
    python = str(mac.paths.python)
    environments = [env for command, env in spawned if command[0] == python or "api" in command]
    assert len(environments) == 3  # Two checks and the backend.
    folder = str(mac_launcher.openmp_folder(mac.paths.venv))
    assert all(env.get("DYLD_LIBRARY_PATH") == folder for env in environments)


def test_the_servers_are_gone_before_the_next_autoclipper_may_start(
    mac: Mac, monkeypatch: pytest.MonkeyPatch
) -> None:
    still_running: list[bool] = []

    @contextlib.contextmanager
    def only_one(data: Path) -> Iterator[None]:
        yield
        still_running.extend(_listening(origin) for origin in mac.events[-1]["origins"])

    monkeypatch.setattr(mac_launcher, "only_one", only_one)

    def commands() -> Iterator[str]:
        mac.wait_until_ready()
        yield "quit"

    mac.paths.data.mkdir()
    mac_launcher.run(mac.launcher, mac.paths.data, commands())

    assert still_running == [False, False]


def test_a_program_that_outlives_its_log_is_still_read(tmp_path: Path) -> None:
    log = (tmp_path / "closed.log").open("w")
    log.close()

    command = [sys.executable, "-c", "print('one'); print('two')"]
    child = mac_launcher.ChildProcess(command, cwd=tmp_path, env=os.environ, log=log)
    while child.exit_code is None:
        time.sleep(0.02)

    assert child.tail == "one\ntwo"
    child.stop()
