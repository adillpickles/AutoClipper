"""Build the Windows AutoClipper-Setup.exe installer from committed files at HEAD."""

import argparse
import hashlib
import io
import os
import re
import shutil
import subprocess
import tempfile
import tomllib
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any
from zipfile import ZipFile

UV_VERSION = "0.13.1"
UV_URL = (
    f"https://github.com/astral-sh/uv/releases/download/{UV_VERSION}/uv-x86_64-pc-windows-msvc.zip"
)
UV_SHA256 = "3b2661a463a5baea7f5076ea2b25ab71d77f36a6c0d809e5350651792f80a672"

NODE_VERSION = "24.23.0"
NODE_URL = f"https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-win-x64.zip"
NODE_SHA256 = "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772"

# Microsoft's WebView2 SDK: AutoClipper.Window.dll is built against it and ships its two managed
# assemblies, the x64 loader and its license. The runtime itself comes with Windows 11.
WEBVIEW2_VERSION = "1.0.4370.26"
WEBVIEW2_URL = (
    "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/"
    f"{WEBVIEW2_VERSION}/microsoft.web.webview2.{WEBVIEW2_VERSION}.nupkg"
)
WEBVIEW2_SHA256 = "1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4"
WEBVIEW2_FILES = {
    "lib/net462/Microsoft.Web.WebView2.Core.dll": "Microsoft.Web.WebView2.Core.dll",
    "lib/net462/Microsoft.Web.WebView2.WinForms.dll": "Microsoft.Web.WebView2.WinForms.dll",
    "runtimes/win-x64/native/WebView2Loader.dll": "WebView2Loader.dll",
    "LICENSE.txt": "WebView2-LICENSE.txt",
    "NOTICE.txt": "WebView2-NOTICE.txt",
}
WEBVIEW2_REFERENCES = (
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
)

INSTALLER_FILENAME = "AutoClipper-Setup.exe"
MAX_RECOMMENDED_MB = 150.0

APP_FILES = (
    ".env.example",
    ".python-version",
    "LICENSE",
    "README.md",
    "configs/channels.yaml",
    "configs/lexicon.yaml",
    "configs/ranking.yaml",
    "configs/speech_keywords.yaml",
    "pyproject.toml",
    "uv.lock",
)
PYTHON_TREES = {
    "src/autoclipper": {".py", ".html"},
}
ROOT_FILES = {
    "LICENSE": "LICENSE",
    "packaging/windows/AutoClipper.ico": "AutoClipper.ico",
    "packaging/windows/README.txt": "README.txt",
    "packaging/setup.html": "setup.html",
}
LAUNCHER_SOURCES = (
    "packaging/windows/launcher/LauncherLogic.cs",
    "packaging/windows/launcher/SetupLogic.cs",
    "packaging/windows/launcher/NativeMethods.cs",
    "packaging/windows/launcher/ChildProcess.cs",
    "packaging/windows/launcher/BrowserSession.cs",
    "packaging/windows/launcher/InstancePipe.cs",
    "packaging/windows/launcher/SetupForm.cs",
    "packaging/windows/launcher/SetupScreen.cs",
    "packaging/windows/launcher/WindowHost.cs",
    "packaging/windows/launcher/Program.cs",
)
# AutoClipper's own main window, the only part built against the WebView2 SDK.
WINDOW_SOURCES = (
    "packaging/windows/launcher/AppWindowLogic.cs",
    "packaging/windows/launcher/AppWindow.cs",
    "packaging/windows/launcher/WindowFrame.cs",
)
WINDOW_ASSEMBLY = "AutoClipper.Window.dll"
WINDOW_REFERENCES = ("System.Windows.Forms.dll", "System.Drawing.dll")
LAUNCHER_REFERENCES = (
    "System.Windows.Forms.dll",
    "System.Drawing.dll",
    "System.Core.dll",
    "System.Management.dll",
)
INNO_SCRIPT = "packaging/windows/AutoClipper.iss"

WEB_FILES = (
    "web/.nvmrc",
    "web/next.config.ts",
    "web/package-lock.json",
    "web/package.json",
    "web/tsconfig.json",
)
WEB_TREES = {
    "web/public": {".ico", ".jpg", ".jpeg", ".png", ".svg", ".webp", ".woff2"},
    "web/src": {".css", ".json", ".png", ".svg", ".ts", ".tsx"},
}

EXCLUDED_DIRS = {
    "artifacts",
    "data",
    "dist",
    "node_modules",
    "notes",
    "tests",
    "__pycache__",
    ".next",
    ".venv",
}
VERSION = re.compile(r"v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)")
PRIVATE_SETTINGS = {
    "TWITCH_CLIENT_ID",
    "TWITCH_CLIENT_SECRET",
    "AUTOCLIPPER_CHAT_HASH_SALT",
    "AUTOCLIPPER_TITLE_LLM_API_KEY",
    "AUTOCLIPPER_DESKTOP_SESSION_TOKEN",
}
STRIPPED_WEB_ENV = (
    "NEXT_PUBLIC_API_ORIGIN",
    "NEXT_PUBLIC_API_MODE",
    "NEXT_PUBLIC_DESKTOP_APP",
    "AUTOCLIPPER_RUNTIME_API_ORIGIN",
    "AUTOCLIPPER_RUNTIME_API_MODE",
    "AUTOCLIPPER_RUNTIME_INSTANCE_ID",
    "AUTOCLIPPER_RUNTIME_DESKTOP_SESSION",
    "AUTOCLIPPER_DESKTOP_SESSION_TOKEN",
    "AUTOCLIPPER_SAMPLE_URL",
    "AUTOCLIPPER_SAMPLE_DIR",
)
# The purple mark from site/assets/icon.svg, in its 32-unit coordinates: a rounded tile and
# three dark bars ((x, y, width, height), opacity).
LOGO_UNITS = 32.0
LOGO_TILE = (167, 139, 250)
LOGO_TILE_RADIUS = 8.0
LOGO_BAR_RADIUS = 2.0
LOGO_INK = (14, 14, 16)
LOGO_BARS = (
    ((7.0, 15.0, 4.0, 10.0), 0.55),
    ((14.0, 7.0, 4.0, 18.0), 1.0),
    ((21.0, 12.0, 4.0, 13.0), 0.55),
)
# Wizard artwork in pixels at 100%, 125%, 150%, 175% and 200% scaling. Inno Setup picks the
# variant that fits its welcome-page side panel (164 x 314 at 100%), so each is a full panel
# with the mark centred. The header's square (55 x 55 at 100%) gets the mark with a margin so
# its rounded corners aren't clipped.
WIZARD_SIDE_PANELS = ((164, 314), (205, 393), (246, 471), (287, 550), (328, 628))
WIZARD_SIDE_LOGO_SHARE = 0.55
WIZARD_HEADER_SIZES = (55, 69, 83, 96, 110)
WIZARD_HEADER_LOGO_SHARE = 0.72


@dataclass(frozen=True, slots=True)
class WheelTarget:
    """The computer an app is installed on: what ``uv sync`` picks its packages for."""

    markers: dict[str, str]
    platform_tag: re.Pattern[str]


WINDOWS_TARGET = WheelTarget(
    markers={
        "sys_platform": "win32",
        "platform_system": "Windows",
        "platform_machine": "AMD64",
        "os_name": "nt",
        "implementation_name": "cpython",
        "platform_python_implementation": "CPython",
    },
    platform_tag=re.compile(r"win_amd64"),
)


@dataclass(frozen=True, slots=True)
class PinnedDownload:
    """A pinned, SHA-256-verified archive fetched during Windows packaging."""

    name: str
    version: str
    url: str
    sha256: str


UV_ARCHIVE = PinnedDownload(name="uv", version=UV_VERSION, url=UV_URL, sha256=UV_SHA256)
NODE_ARCHIVE = PinnedDownload(name="node", version=NODE_VERSION, url=NODE_URL, sha256=NODE_SHA256)
WEBVIEW2_PACKAGE = PinnedDownload(
    name="webview2", version=WEBVIEW2_VERSION, url=WEBVIEW2_URL, sha256=WEBVIEW2_SHA256
)


def parse_version(version: str) -> str:
    """Validate a release version such as ``v0.1.0`` and return its normalized SemVer string."""
    matched = VERSION.fullmatch(version)
    if not matched:
        raise ValueError("Expected a version like v0.1.0 or v0.1.0-rc.1.")
    return matched[1]


def _matches_tree(name: str, trees: dict[str, set[str]]) -> bool:
    path = PurePosixPath(name)
    for tree, suffixes in trees.items():
        if path.is_relative_to(tree):
            relative = path.relative_to(tree)
            return (
                all(not part.startswith(".") for part in relative.parts)
                and EXCLUDED_DIRS.isdisjoint(part.lower() for part in relative.parts)
                and path.suffix.lower() in suffixes
                and ".test." not in path.name
            )
    return False


def _marker_applies(marker: str | None, target: WheelTarget) -> bool:
    """Evaluate a ``uv.lock`` dependency marker for CPython 3.12 on ``target``.

    Handles the ``==``/``!=`` comparisons joined by ``and``/``or`` that the lock uses; anything
    else counts as true, so an unusual marker can only overestimate the download.
    """
    if not marker or "(" in marker:
        return True
    for alternative in marker.split(" or "):
        if all(_marker_clause(clause.strip(), target) for clause in alternative.split(" and ")):
            return True
    return False


def _marker_clause(clause: str, target: WheelTarget) -> bool:
    for op in ("==", "!="):
        name, sep, value = clause.partition(f" {op} ")
        if sep:
            actual = target.markers.get(name.strip())
            if actual is None:
                return True
            matches = value.strip().strip("'\"") == actual
            return matches if op == "==" else not matches
    return True


def _wheel_rank(filename: str, target: WheelTarget) -> int | None:
    """How well a wheel fits CPython 3.12 on ``target`` (lower is better), or None."""
    parts = filename.removesuffix(".whl").split("-")
    if len(parts) < 5:
        return None
    python_tags, abi_tags, platform_tags = (set(tag.split(".")) for tag in parts[-3:])
    if any(target.platform_tag.fullmatch(tag) for tag in platform_tags):
        platform_rank = 0
    elif "any" in platform_tags:
        platform_rank = 1
    else:
        return None
    if "cp312" in python_tags and abi_tags & {"cp312", "none"}:
        return platform_rank
    if "abi3" in abi_tags and any(
        tag.startswith("cp3") and tag[3:].isdigit() and int(tag[3:]) <= 12 for tag in python_tags
    ):
        return platform_rank
    if python_tags & {"py3", "py312"} and "none" in abi_tags:
        return platform_rank + 2
    return None


def expected_download_bytes(
    lock_text: str,
    extras: tuple[str, ...] = ("captions",),
    *,
    target: WheelTarget = WINDOWS_TARGET,
) -> int:
    """Sum the archive sizes ``uv sync --no-dev`` downloads on ``target``, from ``uv.lock``.

    The launcher shows first-launch progress against this total. It follows the root project's
    dependencies plus ``extras``, picks the best-matching wheel (or the sdist) for each
    package and skips the root project itself.
    """
    lock = tomllib.loads(lock_text)
    packages: dict[str, list[dict[str, Any]]] = {}
    for package in lock.get("package", []):
        packages.setdefault(package["name"], []).append(package)
    roots = [
        package
        for entries in packages.values()
        for package in entries
        if "editable" in package.get("source", {}) or "virtual" in package.get("source", {})
    ]
    if not roots:
        raise ValueError("uv.lock has no editable or virtual root project.")
    root = roots[0]

    # A dependency names its version when the lock has several, one per platform.
    pending: list[tuple[str, str | None, tuple[str, ...]]] = []

    def _queue(deps: list[dict[str, Any]]) -> None:
        for dep in deps:
            if _marker_applies(dep.get("marker"), target):
                pending.append((dep["name"], dep.get("version"), tuple(dep.get("extra", ()))))

    _queue(root.get("dependencies", []))
    for extra in extras:
        _queue(root.get("optional-dependencies", {}).get(extra, []))

    seen: set[tuple[str, str]] = set()
    total = 0
    while pending:
        name, version, dep_extras = pending.pop()
        for package in packages.get(name, []):
            if version is not None and package.get("version") != version:
                continue
            key = (name, package.get("version", ""))
            if key not in seen:
                seen.add(key)
                ranked = [
                    (rank, int(wheel.get("size", 0)))
                    for wheel in package.get("wheels", [])
                    if (rank := _wheel_rank(PurePosixPath(wheel.get("url", "")).name, target))
                    is not None
                ]
                if ranked:
                    total += min(ranked)[1]
                elif "sdist" in package:
                    total += int(package["sdist"].get("size", 0))
                _queue(package.get("dependencies", []))
            for extra in dep_extras:
                _queue(package.get("optional-dependencies", {}).get(extra, []))
    return total


def write_setup_sizes(app_dir: Path, target: WheelTarget = WINDOWS_TARGET) -> None:
    """Write ``setup-size.txt``: the bytes the first launch downloads, for its progress bar.

    ``captions_download_bytes`` is what the optional captions extra adds; the launcher counts
    against it when someone retries captions on their own.
    """
    lock_text = (app_dir / "uv.lock").read_text(encoding="utf-8")
    total = expected_download_bytes(lock_text, target=target)
    captions = total - expected_download_bytes(lock_text, extras=(), target=target)
    (app_dir / "setup-size.txt").write_text(
        f"download_bytes={total}\ncaptions_download_bytes={captions}\n",
        encoding="utf-8",
        newline="\n",
    )


def _inside_rounded_rect(
    px: float, py: float, rect: tuple[float, float, float, float], radius: float
) -> bool:
    x, y, w, h = rect
    dx = max(abs(px - (x + w / 2)) - (w / 2 - radius), 0.0)
    dy = max(abs(py - (y + h / 2)) - (h / 2 - radius), 0.0)
    return dx * dx + dy * dy <= radius * radius


def render_logo_bmp(size: int, samples: int = 3, *, canvas: tuple[int, int] | None = None) -> bytes:
    """Draw AutoClipper's purple mark (``site/assets/icon.svg``) as a 32-bit premultiplied BMP.

    The installer wizard shows it on its welcome/finish pages and in its header; pixels outside
    the rounded tile are transparent, so it sits on the light or dark wizard alike. With
    ``canvas=(width, height)`` the ``size``-pixel mark is centred on a transparent canvas, so the
    welcome page's tall side panel shows the whole mark instead of cropping it.
    """
    logo = _render_logo_rows(size, samples)
    width, height = canvas or (size, size)
    left, top = (width - size) // 2, (height - size) // 2
    blank = bytes(width * 4)
    rows: list[bytes] = []
    for y in range(height - 1, -1, -1):  # BMP rows run bottom-up
        if top <= y < top + size:
            rows.append(bytes(left * 4) + logo[y - top] + bytes((width - left - size) * 4))
        else:
            rows.append(blank)
    pixels = b"".join(rows)
    header_size = 14 + 40
    file_header = b"BM" + (header_size + len(pixels)).to_bytes(4, "little") + bytes(4)
    file_header += header_size.to_bytes(4, "little")
    info = (
        (40).to_bytes(4, "little")
        + width.to_bytes(4, "little", signed=True)
        + height.to_bytes(4, "little", signed=True)
        + (1).to_bytes(2, "little")
        + (32).to_bytes(2, "little")
        + bytes(4)  # BI_RGB
        + len(pixels).to_bytes(4, "little")
        + (2835).to_bytes(4, "little") * 2
        + bytes(8)
    )
    return file_header + info + pixels


def _render_logo_rows(size: int, samples: int) -> list[bytes]:
    """Return the mark's premultiplied BGRA rows, top row first."""
    scale = LOGO_UNITS / size
    rows: list[bytes] = []
    step = 1 / samples
    for row in range(size):
        out = bytearray()
        for col in range(size):
            r = g = b = a = 0.0
            for sy in range(samples):
                for sx in range(samples):
                    ux = (col + (sx + 0.5) * step) * scale
                    uy = (row + (sy + 0.5) * step) * scale
                    if not _inside_rounded_rect(
                        ux, uy, (0, 0, LOGO_UNITS, LOGO_UNITS), LOGO_TILE_RADIUS
                    ):
                        continue
                    color = LOGO_TILE
                    for bar_rect, opacity in LOGO_BARS:
                        if _inside_rounded_rect(ux, uy, bar_rect, LOGO_BAR_RADIUS):
                            color = tuple(
                                round(c * (1 - opacity) + ink * opacity)
                                for c, ink in zip(color, LOGO_INK, strict=True)
                            )
                    r, g, b, a = r + color[0], g + color[1], b + color[2], a + 1
            count = samples * samples
            # Premultiplied BGRA: each channel already scaled by coverage.
            out += bytes(
                (round(b / count), round(g / count), round(r / count), round(255 * a / count))
            )
        rows.append(bytes(out))
    return rows


def wizard_image_files() -> dict[str, list[tuple[int, tuple[int, int]]]]:
    """Return each wizard image name's (mark size, canvas) variants, smallest scaling first."""
    side = [
        (round(width * WIZARD_SIDE_LOGO_SHARE), (width, height))
        for width, height in WIZARD_SIDE_PANELS
    ]
    header = [
        (round(size * WIZARD_HEADER_LOGO_SHARE), (size, size)) for size in WIZARD_HEADER_SIZES
    ]
    return {"wizard-image": side, "wizard-small": header}


def write_wizard_images(wizard_dir: Path) -> None:
    """Write the installer's wizard artwork, one file per Windows scaling level."""
    wizard_dir.mkdir(parents=True, exist_ok=True)
    for name, variants in wizard_image_files().items():
        for index, (size, canvas) in enumerate(variants, start=1):
            (wizard_dir / f"{name}-{index}.bmp").write_bytes(render_logo_bmp(size, canvas=canvas))


def validate_env_template(contents: bytes) -> None:
    """Raise ``ValueError`` if any secret setting in ``.env.example`` has a non-empty value."""
    for line in contents.decode("utf-8-sig").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        key, sep, value = stripped.removeprefix("export ").partition("=")
        if sep and key.strip().upper() in PRIVATE_SETTINGS and value.strip():
            raise ValueError(f"Leave {key.strip()} empty in the committed .env.example.")


def _git_archive_bytes(repo: Path, paths: tuple[str, ...]) -> bytes:
    result = subprocess.run(
        ["git", "archive", "--format=zip", "HEAD", "--", *paths],
        cwd=repo,
        check=True,
        stdout=subprocess.PIPE,
    )
    return result.stdout


def stage_app_sources(
    repo: Path,
    version: str,
    staging_dir: Path,
    *,
    root_files: dict[str, str] = ROOT_FILES,
    target: WheelTarget = WINDOWS_TARGET,
) -> None:
    """Export committed Python/config/root packaging files at ``HEAD`` into ``staging_dir``."""
    normalized = parse_version(version)
    archive_paths = tuple(dict.fromkeys((*APP_FILES, *root_files, *PYTHON_TREES)))
    raw_zip = _git_archive_bytes(repo, archive_paths)

    app_dir = staging_dir / "app"
    staging_dir.mkdir(parents=True, exist_ok=True)
    app_dir.mkdir(parents=True, exist_ok=True)

    with ZipFile(io.BytesIO(raw_zip)) as source:
        for entry in source.infolist():
            name = entry.filename
            if entry.is_dir():
                continue
            contents = source.read(entry)
            if name == ".env.example":
                validate_env_template(contents)

            if name in APP_FILES or _matches_tree(name, PYTHON_TREES):
                app_target = app_dir / name
                app_target.parent.mkdir(parents=True, exist_ok=True)
                app_target.write_bytes(contents)

            if name in root_files:
                root_rel = root_files[name]
                root_target = staging_dir / root_rel
                root_target.parent.mkdir(parents=True, exist_ok=True)
                out_bytes = contents
                if root_rel.endswith(".txt"):
                    out_bytes = contents.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
                root_target.write_bytes(out_bytes)

    (app_dir / "version.txt").write_text(f"{normalized}\n", encoding="utf-8", newline="\n")
    write_setup_sizes(app_dir, target)


def export_web_sources(repo: Path, dest_dir: Path) -> Path:
    """Export only committed ``web/`` build files at ``HEAD`` into ``dest_dir/web``."""
    archive_paths = tuple(dict.fromkeys((*WEB_FILES, *WEB_TREES)))
    raw_zip = _git_archive_bytes(repo, archive_paths)
    dest_dir.mkdir(parents=True, exist_ok=True)

    with ZipFile(io.BytesIO(raw_zip)) as source:
        for entry in source.infolist():
            name = entry.filename
            if entry.is_dir():
                continue
            if name not in WEB_FILES and not _matches_tree(name, WEB_TREES):
                continue
            target = dest_dir / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(source.read(entry))

    return dest_dir / "web"


def assemble_standalone_web(web_project_dir: Path, target_web_dir: Path) -> None:
    """Copy a Next.js standalone build plus ``.next/static`` and ``public`` without symlinks."""
    standalone_dir = web_project_dir / ".next" / "standalone"
    server_js = standalone_dir / "server.js"
    if not server_js.is_file():
        raise FileNotFoundError(
            f"Expected Next.js standalone server at {server_js}. "
            "Build web/ with AUTOCLIPPER_STANDALONE=1."
        )

    if target_web_dir.exists():
        shutil.rmtree(target_web_dir)

    # symlinks=False dereferences any Windows junction points so the bundle is fully relocatable.
    # Source maps hold full sources and are only a debugging aid: leave them out of every tree.
    ignore_source_maps = shutil.ignore_patterns("*.map")
    shutil.copytree(
        standalone_dir,
        target_web_dir,
        symlinks=False,
        ignore=ignore_source_maps,
    )

    static_src = web_project_dir / ".next" / "static"
    if static_src.is_dir():
        shutil.copytree(
            static_src,
            target_web_dir / ".next" / "static",
            symlinks=False,
            dirs_exist_ok=True,
            ignore=ignore_source_maps,
        )

    public_src = web_project_dir / "public"
    if public_src.is_dir():
        shutil.copytree(
            public_src,
            target_web_dir / "public",
            symlinks=False,
            dirs_exist_ok=True,
            ignore=ignore_source_maps,
        )


def build_standalone_web(repo: Path, work_dir: Path, target_web_dir: Path) -> None:
    """Export committed ``web/`` source, run ``npm ci`` + standalone build, and stage output."""
    web_src = export_web_sources(repo, work_dir / "web-export")
    npm_cmd = shutil.which("npm.cmd") or shutil.which("npm")
    if npm_cmd is None:
        raise FileNotFoundError("npm was not found on PATH; install Node.js 24 LTS to build web/.")

    env = os.environ.copy()
    for key in STRIPPED_WEB_ENV:
        env.pop(key, None)
    env["AUTOCLIPPER_STANDALONE"] = "1"
    env["NEXT_TELEMETRY_DISABLED"] = "1"

    subprocess.run([npm_cmd, "ci"], cwd=web_src, env=env, check=True)
    subprocess.run([npm_cmd, "run", "build"], cwd=web_src, env=env, check=True)
    assemble_standalone_web(web_src, target_web_dir)


def sha256_file(path: Path) -> str:
    """Return the lowercase hex SHA-256 digest of ``path``."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_pinned_download(spec: PinnedDownload, cache_dir: Path) -> Path:
    """Download ``spec`` into ``cache_dir`` (reusing a valid cached copy) and verify SHA-256."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    filename = PurePosixPath(spec.url).name
    target = cache_dir / f"{spec.name}-{spec.version}-{filename}"
    if target.is_file():
        if sha256_file(target) == spec.sha256.lower():
            return target
        target.unlink()

    partial = target.with_suffix(target.suffix + ".part")
    try:
        with urllib.request.urlopen(spec.url, timeout=120) as response, partial.open("wb") as out:
            shutil.copyfileobj(response, out)
        actual = sha256_file(partial)
        if actual != spec.sha256.lower():
            raise ValueError(
                f"{spec.name} {spec.version} SHA-256 mismatch: expected {spec.sha256}, got {actual}"
            )
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)
    return target


def extract_zip_member(archive_path: Path, filename: str, dest_path: Path) -> Path:
    """Extract the first zip member whose basename matches ``filename`` to ``dest_path``."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    lower = filename.lower()
    with ZipFile(archive_path) as zf:
        for member in zf.infolist():
            if member.is_dir():
                continue
            if PurePosixPath(member.filename).name.lower() == lower:
                dest_path.write_bytes(zf.read(member))
                return dest_path
    raise FileNotFoundError(f"{filename} was not found inside {archive_path}.")


def stage_bundled_runtimes(
    staging_dir: Path,
    *,
    cache_dir: Path,
    uv_exe: Path | None = None,
    node_exe: Path | None = None,
) -> None:
    """Place bundled ``uv.exe`` and portable ``node.exe`` into ``staging_dir/runtime/``."""
    uv_target = staging_dir / "runtime" / "uv" / "uv.exe"
    node_target = staging_dir / "runtime" / "node" / "node.exe"
    uv_target.parent.mkdir(parents=True, exist_ok=True)
    node_target.parent.mkdir(parents=True, exist_ok=True)

    if uv_exe is not None:
        if not uv_exe.is_file():
            raise FileNotFoundError(f"uv executable not found: {uv_exe}")
        shutil.copy2(uv_exe, uv_target)
    else:
        uv_zip = ensure_pinned_download(UV_ARCHIVE, cache_dir)
        extract_zip_member(uv_zip, "uv.exe", uv_target)

    if node_exe is not None:
        if not node_exe.is_file():
            raise FileNotFoundError(f"node executable not found: {node_exe}")
        shutil.copy2(node_exe, node_target)
        license_candidate = node_exe.parent / "LICENSE"
        if license_candidate.is_file():
            shutil.copy2(license_candidate, node_target.parent / "LICENSE")
    else:
        node_zip = ensure_pinned_download(NODE_ARCHIVE, cache_dir)
        extract_zip_member(node_zip, "node.exe", node_target)
        extract_zip_member(node_zip, "LICENSE", node_target.parent / "LICENSE")


def stage_webview2_sdk(
    staging_dir: Path, *, cache_dir: Path, nupkg: Path | None = None
) -> list[Path]:
    """Copy the WebView2 SDK files the app window needs next to ``AutoClipper.exe``.

    Uses the pinned, SHA-256-checked NuGet package unless ``nupkg`` points at a local copy.
    Returns the staged managed assemblies to compile ``AutoClipper.Window.dll`` against.
    """
    if nupkg is not None:
        if not nupkg.is_file():
            raise FileNotFoundError(f"WebView2 package not found: {nupkg}")
        package = nupkg
    else:
        package = ensure_pinned_download(WEBVIEW2_PACKAGE, cache_dir)
    staging_dir.mkdir(parents=True, exist_ok=True)
    with ZipFile(package) as zf:
        names = set(zf.namelist())
        for member, target in WEBVIEW2_FILES.items():
            if member not in names:
                raise FileNotFoundError(f"{member} was not found inside {package}.")
            (staging_dir / target).write_bytes(zf.read(member))
    return [staging_dir / name for name in WEBVIEW2_REFERENCES]


def compile_window_host(
    repo: Path,
    work_dir: Path,
    staging_dir: Path,
    references: list[Path],
    *,
    csc_path: Path | None = None,
) -> Path:
    """Compile the committed app window sources into ``staging_dir/AutoClipper.Window.dll``."""
    csc = find_csc(csc_path)
    raw_zip = _git_archive_bytes(repo, WINDOW_SOURCES)
    src_dir = work_dir / "window-src"
    src_dir.mkdir(parents=True, exist_ok=True)
    cs_files: list[Path] = []
    with ZipFile(io.BytesIO(raw_zip)) as source:
        for name in WINDOW_SOURCES:
            target = src_dir / PurePosixPath(name).name
            target.write_bytes(source.read(name))
            cs_files.append(target)

    out_dll = staging_dir / WINDOW_ASSEMBLY
    all_references = [*WINDOW_REFERENCES, *(str(path) for path in references)]
    cmd = [
        str(csc),
        "/nologo",
        "/target:library",
        "/optimize+",
        "/platform:x64",
        "/warnaserror+",
        f"/out:{out_dll}",
        f"/reference:{','.join(all_references)}",
        *(str(path) for path in cs_files),
    ]
    subprocess.run(cmd, check=True)
    return out_dll


def find_csc(explicit: Path | None = None) -> Path:
    """Locate the Windows .NET Framework C# compiler (``csc.exe``)."""
    if explicit is not None:
        if not explicit.is_file():
            raise FileNotFoundError(f"csc.exe not found at {explicit}")
        return explicit

    windir = Path(os.environ.get("WINDIR", r"C:\Windows"))
    candidates = [
        windir / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe",
        windir / "Microsoft.NET" / "Framework" / "v4.0.30319" / "csc.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    found = shutil.which("csc.exe")
    if found:
        return Path(found)
    raise FileNotFoundError("Could not find csc.exe (.NET Framework 4.x C# compiler).")


def find_iscc(explicit: Path | None = None) -> Path:
    """Locate the Inno Setup 6 command-line compiler (``ISCC.exe``)."""
    if explicit is not None:
        if not explicit.is_file():
            raise FileNotFoundError(f"ISCC.exe not found at {explicit}")
        return explicit

    env_iscc = os.environ.get("INNO_SETUP_ISCC", "").strip()
    if env_iscc:
        env_path = Path(env_iscc)
        if env_path.is_file():
            return env_path

    found = shutil.which("ISCC.exe") or shutil.which("iscc")
    if found:
        return Path(found)

    roots = [
        Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")),
        Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")),
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs",
    ]
    for root in roots:
        for folder in ("Inno Setup 6", "Inno Setup 7"):
            candidate = root / folder / "ISCC.exe"
            if candidate.is_file():
                return candidate
    raise FileNotFoundError(
        "Could not find Inno Setup ISCC.exe. Install Inno Setup 6 or pass --iscc <path>."
    )


def compile_launcher(
    repo: Path,
    work_dir: Path,
    staging_dir: Path,
    *,
    csc_path: Path | None = None,
) -> Path:
    """Compile the committed C# launcher sources into ``staging_dir/AutoClipper.exe``."""
    csc = find_csc(csc_path)
    raw_zip = _git_archive_bytes(repo, LAUNCHER_SOURCES)
    src_dir = work_dir / "launcher-src"
    src_dir.mkdir(parents=True, exist_ok=True)
    cs_files: list[Path] = []
    with ZipFile(io.BytesIO(raw_zip)) as source:
        for name in LAUNCHER_SOURCES:
            target = src_dir / PurePosixPath(name).name
            target.write_bytes(source.read(name))
            cs_files.append(target)

    out_exe = staging_dir / "AutoClipper.exe"
    icon_path = staging_dir / "AutoClipper.ico"
    cmd = [
        str(csc),
        "/nologo",
        "/target:winexe",
        "/optimize+",
        "/platform:x64",
        "/warnaserror+",
        f"/out:{out_exe}",
        f"/reference:{','.join(LAUNCHER_REFERENCES)}",
    ]
    if icon_path.is_file():
        cmd.append(f"/win32icon:{icon_path}")
    cmd.extend(str(path) for path in cs_files)
    subprocess.run(cmd, check=True)
    return out_exe


def compile_installer(
    repo: Path,
    version: str,
    work_dir: Path,
    staging_dir: Path,
    output_dir: Path,
    *,
    iscc_path: Path | None = None,
) -> Path:
    """Compile ``AutoClipper-Setup.exe`` with Inno Setup from ``staging_dir``."""
    normalized = parse_version(version)
    iscc = find_iscc(iscc_path)
    raw_zip = _git_archive_bytes(repo, (INNO_SCRIPT,))
    iss_path = work_dir / "AutoClipper.iss"
    with ZipFile(io.BytesIO(raw_zip)) as source:
        iss_path.write_bytes(source.read(INNO_SCRIPT))

    # The wizard artwork stays out of the staged payload, so it isn't installed.
    wizard_dir = work_dir / "wizard"
    write_wizard_images(wizard_dir)

    output_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(iscc),
        "/Q",
        f"/DAppVersion={normalized}",
        f"/DSourceDir={staging_dir.resolve()}",
        f"/DWizardDir={wizard_dir.resolve()}",
        f"/DOutputDir={output_dir.resolve()}",
        str(iss_path),
    ]
    subprocess.run(cmd, check=True)
    installer = output_dir / INSTALLER_FILENAME
    if not installer.is_file():
        raise FileNotFoundError(f"Inno Setup finished without creating {installer}")
    return installer


def build_windows_installer(
    repo: Path,
    version: str,
    output_dir: Path,
    *,
    cache_dir: Path | None = None,
    uv_exe: Path | None = None,
    node_exe: Path | None = None,
    web_build_dir: Path | None = None,
    webview2_nupkg: Path | None = None,
    csc_path: Path | None = None,
    iscc_path: Path | None = None,
) -> Path:
    """Build ``AutoClipper-Setup.exe`` from committed files at ``HEAD``."""
    normalized = parse_version(version)
    effective_cache = (
        cache_dir
        if cache_dir is not None
        else Path(tempfile.gettempdir()) / "autoclipper-packaging-cache"
    )

    with tempfile.TemporaryDirectory(prefix="autoclipper-pkg-") as temp_root:
        work_dir = Path(temp_root)
        staging_dir = work_dir / "stage"

        stage_app_sources(repo, normalized, staging_dir)
        stage_bundled_runtimes(
            staging_dir,
            cache_dir=effective_cache,
            uv_exe=uv_exe,
            node_exe=node_exe,
        )

        target_web_dir = staging_dir / "app" / "web"
        if web_build_dir is not None:
            assemble_standalone_web(web_build_dir, target_web_dir)
        else:
            build_standalone_web(repo, work_dir, target_web_dir)

        launcher = compile_launcher(repo, work_dir, staging_dir, csc_path=csc_path)
        webview2 = stage_webview2_sdk(staging_dir, cache_dir=effective_cache, nupkg=webview2_nupkg)
        # The window shares LauncherLogic with the launcher that loads it.
        compile_window_host(repo, work_dir, staging_dir, [*webview2, launcher], csc_path=csc_path)
        return compile_installer(
            repo,
            normalized,
            work_dir,
            staging_dir,
            output_dir,
            iscc_path=iscc_path,
        )


def main() -> None:
    """Build ``AutoClipper-Setup.exe`` from the committed files in this checkout."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="Release version, e.g. v0.1.0")
    parser.add_argument("--output-dir", type=Path, default=Path("dist"))
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--uv-exe", type=Path, default=None, help="Use a local uv.exe")
    parser.add_argument("--node-exe", type=Path, default=None, help="Use a local portable node.exe")
    parser.add_argument(
        "--web-build-dir",
        type=Path,
        default=None,
        help="Reuse an existing web/ directory already built with AUTOCLIPPER_STANDALONE=1",
    )
    parser.add_argument(
        "--webview2-nupkg",
        type=Path,
        default=None,
        help="Use a local Microsoft.Web.WebView2 .nupkg instead of the pinned download",
    )
    parser.add_argument("--csc", type=Path, default=None, help="Path to csc.exe")
    parser.add_argument("--iscc", type=Path, default=None, help="Path to Inno Setup ISCC.exe")
    args = parser.parse_args()

    repo = Path(__file__).resolve().parents[1]
    installer = build_windows_installer(
        repo,
        args.version,
        args.output_dir,
        cache_dir=args.cache_dir,
        uv_exe=args.uv_exe,
        node_exe=args.node_exe,
        web_build_dir=args.web_build_dir,
        webview2_nupkg=args.webview2_nupkg,
        csc_path=args.csc,
        iscc_path=args.iscc,
    )
    size_mb = installer.stat().st_size / (1024 * 1024)
    print(f"{installer} ({size_mb:.1f} MB)")
    if size_mb > MAX_RECOMMENDED_MB:
        print(
            f"Warning: {installer.name} is {size_mb:.1f} MB "
            f"(above the {MAX_RECOMMENDED_MB:.0f} MB target)."
        )


if __name__ == "__main__":
    main()
