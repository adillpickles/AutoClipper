"""End-to-end Windows smoke test for the built AutoClipper-Setup.exe installer."""

from __future__ import annotations

import argparse
import ctypes
import http.client
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from ctypes import wintypes
from pathlib import Path

from check_windows_page import check_comes_back, check_narrow_page, devtools_port

DEFAULT_WEB_PORT = 47300
DEFAULT_API_PORT = 47301
SYNCHRONIZE = 0x00100000
STILL_ACTIVE = 259
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
DIAGNOSTIC_LOG_NAMES = ("launcher.log", "backend.log", "web.log", "setup.log")
WM_CLOSE = 0x0010
WM_SYSCOMMAND = 0x0112
SC_MINIMIZE = 0xF020
SC_MAXIMIZE = 0xF030
SC_RESTORE = 0xF120
WINDOW_FILES = (
    "AutoClipper.Window.dll",
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
    "WebView2-LICENSE.txt",
    "setup.html",
)
"""AutoClipper's own window, its setup page and the WebView2 SDK files, next to AutoClipper.exe."""


def _pid_alive(pid: int) -> bool:
    if sys.platform != "win32":
        return False
    kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, False, pid)
    if not handle:
        return False
    try:
        code = ctypes.c_ulong(0)
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def _port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _http_get(
    port: int, path: str, *, host_header: str | None = None
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
    try:
        headers: dict[str, str] = {}
        if host_header is not None:
            headers["Host"] = host_header
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        body = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_headers, body
    finally:
        conn.close()


def _format_logs(logs_dir: Path, *, max_lines: int = 80) -> str:
    """Format the tail of launcher, backend, web, and setup logs for CI failure diagnostics."""
    sections: list[str] = []
    for name in DIAGNOSTIC_LOG_NAMES:
        path = logs_dir / name
        if not path.is_file():
            continue
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        tail = lines[-max_lines:]
        sections.append(
            f"--- {name} (last {len(tail)} of {len(lines)} lines) ---\n" + "\n".join(tail)
        )
    return "\n\n".join(sections)


def _wait_ready(
    launcher: subprocess.Popen[bytes],
    *,
    web_port: int,
    api_port: int,
    timeout_s: float,
    logs_dir: Path,
) -> str:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if launcher.poll() is not None:
            raise RuntimeError(
                f"AutoClipper.exe exited early with code {launcher.returncode}.\n"
                f"{_format_logs(logs_dir)}"
            )
        try:
            api_status, api_headers, api_body = _http_get(api_port, "/api/v1/health")
            web_status, web_headers, web_body = _http_get(web_port, "/runtime-config.js")
            if api_status == 401 and web_status == 200:
                payload = json.loads(api_body.decode("utf-8"))
                marker = api_headers.get("x-autoclipper-instance", "")
                web_marker = web_headers.get("x-autoclipper-instance", "")
                if (
                    payload.get("error", {}).get("code") == "desktop_session_required"
                    and marker
                    and marker == web_marker
                    and f"http://127.0.0.1:{api_port}" in web_body.decode("utf-8")
                    and b'"desktopSession":true' in web_body
                ):
                    return marker
        except OSError:
            pass
        time.sleep(0.5)

    raise TimeoutError(
        f"Timed out after {timeout_s:.0f}s waiting for AutoClipper servers.\n"
        f"{_format_logs(logs_dir)}"
    )


PYTHON_REGISTRY_KEY = r"Software\Python\Astral"
UNINSTALL_KEY = (
    r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    r"\{8F5E3B7A-4C91-4E2A-9B3E-7D6A1F2C8E40}_is1"
)


def _python_registry_entries_under(folder: Path) -> list[str]:
    """Registry entries uv made for a Python inside ``folder`` (``HKCU``, ``Astral``)."""
    if sys.platform != "win32":
        return []
    import winreg

    found: list[str] = []
    prefix = str(folder.resolve()).lower().rstrip("\\") + "\\"
    try:
        root = winreg.OpenKey(winreg.HKEY_CURRENT_USER, PYTHON_REGISTRY_KEY)
    except OSError:
        return found
    with root:
        index = 0
        while True:
            try:
                name = winreg.EnumKey(root, index)
            except OSError:
                break
            index += 1
            try:
                with winreg.OpenKey(root, rf"{name}\InstallPath") as install_path:
                    value, _ = winreg.QueryValueEx(install_path, "")
            except OSError:
                continue
            if (str(value).lower().rstrip("\\") + "\\").startswith(prefix):
                found.append(name)
    return found


def _modify_path() -> str:
    """The installer's ``ModifyPath`` (Windows' Modify button, which repairs AutoClipper)."""
    if sys.platform != "win32":
        return ""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY) as key:
            value, _ = winreg.QueryValueEx(key, "ModifyPath")
    except OSError:
        return ""
    return str(value)


FOREIGN_FILES = (
    "app/keep.txt",
    "runtime/uv/keep.txt",
    "runtime/node/keep.txt",
    ".venv/keep.txt",
    "notes.txt",
)
"""Someone else's files in a folder the installer must refuse."""


def _isolated_env(root: Path) -> dict[str, str]:
    """Return an environment whose user profile and app data live under ``root``.

    Windows only redirects the per-user folders when both ``USERPROFILE`` and ``LOCALAPPDATA``
    point elsewhere, so the smoke run never writes to the real profile.
    """
    profile = root / "profile"
    local = profile / "AppData" / "Local"
    roaming = profile / "AppData" / "Roaming"
    local.mkdir(parents=True, exist_ok=True)
    roaming.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env.update(USERPROFILE=str(profile), LOCALAPPDATA=str(local), APPDATA=str(roaming))
    return env


def _installer_cmd(installer: Path, install_dir: Path) -> list[str]:
    return [
        str(installer),
        "/CURRENTUSER",
        "/VERYSILENT",
        "/SUPPRESSMSGBOXES",
        "/NORESTART",
        "/NOICONS",
        "/MERGETASKS=!desktopicon",
        f"/DIR={install_dir}",
    ]


def _uninstaller_cmd(install_dir: Path) -> list[str]:
    return [str(install_dir / "unins000.exe"), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]


UNSAFE_FOLDER_EXIT_CODE = 8
"""The launcher's exit code when setup or repair refuses the install folder."""
INNO_PREPARE_FAILED_EXIT_CODE = 7
"""Inno Setup's exit code when PrepareToInstall refuses (it can't be customized)."""
INNO_UNINSTALL_REFUSED_EXIT_CODE = 1
"""What the uninstaller returns when InitializeUninstall stops it."""


def _log_tail(log: Path, *, max_lines: int = 60) -> str:
    """The end of an Inno Setup ``/LOG`` (the uninstaller's copy may still be writing it)."""
    deadline = time.monotonic() + 5.0
    while not log.is_file() and time.monotonic() < deadline:
        time.sleep(0.25)
    if not log.is_file():
        return f"(no log at {log})"
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()[-max_lines:]
    return f"--- {log.name} (last {len(lines)} lines) ---\n" + "\n".join(lines)


def run_installer(
    cmd: list[str], log: Path, env: dict[str, str], *, what: str, expect: int = 0
) -> int:
    """Run Setup or the uninstaller with ``/LOG``; on an unexpected exit code, show the log."""
    result = subprocess.run([*cmd, f"/LOG={log}"], env=env, check=False)
    if result.returncode != expect:
        raise RuntimeError(
            f"{what} exited with {result.returncode}, expected {expect}.\n{_log_tail(log)}"
        )
    return result.returncode


def check_opens_the_app_unguarded(setup_log: Path) -> None:
    """Setup must not run with Windows' RedirectionGuard: the app it opens would inherit it.

    This test starts the app itself, and as an admin, so it can't see that first launch fail.
    """
    text = setup_log.read_text(encoding="utf-8", errors="replace")
    status = re.search(r"RedirectionGuard status for current process: (.+)", text)
    if status is None or status[1].strip() != "Not enabling":
        found = status[1].strip() if status else "no status in its log"
        raise RuntimeError(
            f"Setup runs with RedirectionGuard ({found}), so the app it opens can't set up."
        )


def check_refuses_foreign_folder(installer: Path, root: Path, env: dict[str, str]) -> None:
    """A fresh install into a folder with someone else's files is refused and changes nothing."""
    foreign = root / "someone-elses-folder"
    for relative in FOREIGN_FILES:
        path = foreign / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"keep {relative}\n", encoding="utf-8")
    before = sorted(str(p.relative_to(foreign)) for p in foreign.rglob("*"))
    print(f"Installing into a folder with other files ({foreign}); expecting a refusal...")
    code = run_installer(
        _installer_cmd(installer, foreign),
        root / "setup-foreign.log",
        env,
        what="Setup into a folder with someone else's files",
        expect=INNO_PREPARE_FAILED_EXIT_CODE,
    )
    after = sorted(str(p.relative_to(foreign)) for p in foreign.rglob("*"))
    if after != before:
        raise RuntimeError(f"Refused install still changed the folder: {before} -> {after}")
    for relative in FOREIGN_FILES:
        if (foreign / relative).read_text(encoding="utf-8") != f"keep {relative}\n":
            raise RuntimeError(f"Refused install changed {relative}")
    print(f"Refused with exit code {code}; the folder is unchanged.")


ROUTE_CACHE = Path("app", "web", ".next", "server", "route-cache")
"""Where the web server kept pages it rendered, inside the install folder, up to v0.1.0."""


def plant_saved_page(install_dir: Path) -> None:
    """Add a saved page like v0.1.0's, under a name too long for Windows' usual 260 characters."""
    folder = install_dir / ROUTE_CACHE / "APP_PAGE" / ("4" * 64) / "$" / "jobs" / ("p" * 120)
    page = Path(f"\\\\?\\{folder / ('c' * 60 + '.segment.rsc')}")
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text("saved page\n", encoding="utf-8")


def check_uninstall_leaves_nothing(install_dir: Path, log: Path, env: dict[str, str]) -> None:
    """Uninstall silently and make sure the whole install folder goes, long names included."""
    if not (install_dir / "unins000.exe").is_file():
        raise RuntimeError(f"Uninstaller not found in {install_dir}")
    plant_saved_page(install_dir)
    print("Running silent uninstall...")
    run_installer(_uninstaller_cmd(install_dir), log, env, what="Uninstall")
    gone_deadline = time.monotonic() + 15.0
    while time.monotonic() < gone_deadline and install_dir.exists():
        time.sleep(0.25)
    if install_dir.exists():
        raise RuntimeError(
            f"Install directory remained after uninstall: {install_dir}\n{_log_tail(log)}"
        )


SENTINEL_FILES: dict[str, tuple[str, ...]] = {
    # What upgrade, repair and uninstall would delete or rewrite through each junction.
    "runtime": ("keep.txt", "uv/uv.exe", "node/node.exe", "python/keep.txt", "uv-cache/keep.txt"),
    ".venv": ("keep.txt", ".autoclipper-stamp", "Scripts/python.exe", "Lib/keep.py"),
}


def _snapshot(folder: Path) -> dict[str, bytes]:
    """Every file under a real (not redirected) folder, with its bytes."""
    return {
        str(path.relative_to(folder)): path.read_bytes()
        for path in sorted(folder.rglob("*"))
        if path.is_file()
    }


def _make_junction(link: Path, target: Path) -> None:
    subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True
    )
    if not link.is_junction():
        raise RuntimeError(f"{link} isn't a junction")


def _wait_for_log(log: Path, text: str, timeout_s: float = 60.0) -> str:
    """Wait for ``text`` in a log another process (the uninstaller's copy) is still writing."""
    deadline = time.monotonic() + timeout_s
    content = ""
    while time.monotonic() < deadline:
        if log.is_file():
            content = log.read_text(encoding="utf-8", errors="replace")
            if text in content:
                return content
        time.sleep(0.25)
    raise RuntimeError(f"{text!r} never appeared in {log.name}:\n{content}")


def check_refuses_redirected_folder(
    installer: Path,
    install_dir: Path,
    launcher_cmd: list[str],
    root: Path,
    env: dict[str, str],
    name: str,
) -> None:
    """Check that a junction at ``install_dir/name`` stops upgrade, repair and uninstall.

    The junction points at a sentinel folder outside the install. Each step must refuse and
    leave the sentinel and the install exactly as they were.
    """
    slug = name.strip(".")
    real = install_dir / name
    moved = root / f"real-{slug}"
    sentinel = root / f"sentinel-{slug}"
    for relative in SENTINEL_FILES[name]:
        path = sentinel / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"sentinel {relative}\n", encoding="utf-8")
    real.rename(moved)
    _make_junction(real, sentinel)
    sentinel_before = _snapshot(sentinel)
    app_before = _snapshot(install_dir / "app")
    top_before = sorted(p.name for p in install_dir.iterdir())
    print(f"{name} is now a junction to {sentinel}; upgrade, repair and uninstall must refuse...")

    def unchanged(step: str) -> None:
        if _snapshot(sentinel) != sentinel_before:
            raise RuntimeError(f"{step} changed files behind the {name} junction.")
        if not real.is_junction():
            raise RuntimeError(f"{step} removed the {name} junction.")
        if _snapshot(install_dir / "app") != app_before:
            raise RuntimeError(f"{step} changed app/ after refusing.")
        if sorted(p.name for p in install_dir.iterdir()) != top_before:
            raise RuntimeError(f"{step} changed the install folder after refusing.")

    try:
        setup_log = root / f"setup-{slug}.log"
        upgrade = run_installer(
            _installer_cmd(installer, install_dir),
            setup_log,
            env,
            what=f"Upgrade through a {name} junction",
            expect=INNO_PREPARE_FAILED_EXIT_CODE,
        )
        _wait_for_log(setup_log, f"Refusing: {name} in the install folder is a junction")
        unchanged("Upgrade")

        repair = subprocess.run([*launcher_cmd, "--repair"], env=env, timeout=60, check=False)
        if repair.returncode != UNSAFE_FOLDER_EXIT_CODE:
            raise RuntimeError(f"Repair through a {name} junction exited {repair.returncode}.")
        logs_dir = Path(launcher_cmd[launcher_cmd.index("--data-dir") + 1]) / "logs"
        _wait_for_log(logs_dir / "launcher.log", f"Setup refused: {name} is a junction or symlink")
        unchanged("Repair")

        uninstall_log = root / f"uninstall-{slug}.log"
        uninstall = run_installer(
            _uninstaller_cmd(install_dir),
            uninstall_log,
            env,
            what=f"Uninstall through a {name} junction",
            expect=INNO_UNINSTALL_REFUSED_EXIT_CODE,
        )
        _wait_for_log(uninstall_log, f"Uninstall refused: {name} in the install folder is a")
        time.sleep(2.0)  # the uninstaller's temp copy exits after logging; nothing may follow
        unchanged("Uninstall")
        print(
            f"Refused: upgrade {upgrade}, repair {repair.returncode}, "
            f"uninstall {uninstall}; the {name} sentinel and the install are intact."
        )
    finally:
        if real.is_junction():
            real.rmdir()  # removes only the junction, never its target
        if moved.is_dir() and not real.exists():
            moved.rename(real)
    if _snapshot(sentinel) != sentinel_before:
        raise RuntimeError(f"Removing the {name} junction changed the sentinel.")


def check_window_frame(hwnd: int) -> None:
    """The page fills the window to its top, and the window comes back at its old size."""
    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    window = ctypes.c_void_p(hwnd)

    def bounds() -> tuple[int, int, int, int]:
        rect = wintypes.RECT()
        user32.GetWindowRect(window, ctypes.byref(rect))
        return rect.left, rect.top, rect.right, rect.bottom

    before = bounds()
    corner = wintypes.POINT(0, 0)
    user32.ClientToScreen(window, ctypes.byref(corner))
    if abs(corner.y - before[1]) > 1:  # Windows rounds for a process that ignores the scale.
        raise RuntimeError(f"The page starts {corner.y - before[1]} px below the window's top.")
    for command in (SC_MAXIMIZE, SC_MINIMIZE):
        user32.SendMessageW(window, WM_SYSCOMMAND, command, 0)
        time.sleep(1)
        user32.SendMessageW(window, WM_SYSCOMMAND, SC_RESTORE, 0)
        time.sleep(1)
        after = bounds()
        if after != before:
            raise RuntimeError(f"The window came back as {after}, not {before}.")


def check_app_window(
    launcher_exe: Path,
    data_dir: Path,
    env: dict[str, str],
    *,
    web_port: int,
    api_port: int,
    debug_port: int,
    timeout_s: float = 120.0,
) -> None:
    """Open AutoClipper's own WebView2 window, check it once it shows the app, then close it.

    Closing it the way its close button does (``WM_CLOSE``) must stop the launcher with exit
    code 0 and free both ports. Falling back to the browser's window fails the check.
    ``debug_port`` is where the page answers (``devtools_port``).
    """
    logs_dir = data_dir / "logs"
    launcher_log = logs_dir / "launcher.log"
    already = (
        len(launcher_log.read_text(encoding="utf-8", errors="replace"))
        if launcher_log.is_file()
        else 0
    )

    def new_log() -> str:
        if not launcher_log.is_file():
            return ""
        return launcher_log.read_text(encoding="utf-8", errors="replace")[already:]

    window_env = dict(env)
    window_env.pop("AUTOCLIPPER_WINDOW", None)
    cmd = [
        str(launcher_exe),
        "--strict-ports",
        "--web-port",
        str(web_port),
        "--api-port",
        str(api_port),
        "--data-dir",
        str(data_dir),
    ]
    print("Opening AutoClipper's own window...")
    proc = subprocess.Popen(cmd, env=window_env)
    try:
        hwnd = 0
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            text = new_log()
            ready = re.search(r"App window ready \(WebView2\) hwnd=(\d+)", text)
            if ready:
                hwnd = int(ready.group(1))
                break
            if "Using the browser's app window" in text or "couldn't show the app" in text:
                raise RuntimeError(
                    f"AutoClipper fell back to the browser.\n{_format_logs(logs_dir)}"
                )
            if proc.poll() is not None:
                raise RuntimeError(
                    f"AutoClipper.exe exited with {proc.returncode} before its window opened.\n"
                    f"{_format_logs(logs_dir)}"
                )
            time.sleep(0.5)
        if not hwnd:
            raise TimeoutError(
                f"AutoClipper's window never showed the app.\n{_format_logs(logs_dir)}"
            )
        check_window_frame(hwnd)
        check_narrow_page(hwnd, debug_port, web_port)
        check_comes_back(debug_port, web_port, api_port)
        if "signed the window in again" not in new_log():
            raise RuntimeError(f"Signing in again wasn't logged.\n{_format_logs(logs_dir)}")
        print(f"Window ready (hwnd={hwnd}); closing it.")
        user32 = ctypes.windll.user32  # type: ignore[attr-defined]
        user32.PostMessageW(ctypes.c_void_p(hwnd), WM_CLOSE, 0, 0)
        code = proc.wait(timeout=30)
        if code != 0:
            raise RuntimeError(f"Closing the window exited with {code}.\n{_format_logs(logs_dir)}")
        if "App window closed; stopping servers." not in new_log():
            raise RuntimeError(f"Closing the window wasn't logged.\n{_format_logs(logs_dir)}")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline and (_port_open(web_port) or _port_open(api_port)):
        time.sleep(0.25)
    if _port_open(web_port) or _port_open(api_port):
        raise RuntimeError(f"Ports {web_port}/{api_port} stayed bound after the window closed.")
    print("AutoClipper's own window opened and closed cleanly.")


def _extract_pids(launcher_log: Path) -> list[int]:
    if not launcher_log.is_file():
        return []
    text = launcher_log.read_text(encoding="utf-8", errors="replace")
    return [int(m) for m in re.findall(r"(?:Backend|Web server) pid=(\d+)", text)]


def run_smoke_test(
    installer: Path,
    *,
    web_port: int = DEFAULT_WEB_PORT,
    api_port: int = DEFAULT_API_PORT,
    timeout_s: float = 300.0,
    check_window: bool = False,
) -> None:
    """Install, start headless, verify endpoints and cleanup, upgrade, and uninstall.

    With ``check_window`` it also opens AutoClipper's own WebView2 window once and closes it.
    """
    if sys.platform != "win32":
        raise RuntimeError("smoke_windows_installer.py only runs on Windows.")
    if not installer.is_file():
        raise FileNotFoundError(f"Installer not found: {installer}")

    with tempfile.TemporaryDirectory(
        prefix="autoclipper-smoke-", ignore_cleanup_errors=True
    ) as root_str:
        root = Path(root_str)
        install_dir = root / "install"
        data_dir = root / "data"
        logs_dir = data_dir / "logs"
        launcher_log = logs_dir / "launcher.log"
        env = _isolated_env(root)

        # 0. A folder that holds someone else's files is refused and left as it was.
        check_refuses_foreign_folder(installer, root, env)

        # 1. Silent per-user install into a private directory.
        print(f"Installing {installer.name} into {install_dir}...")
        run_installer(
            _installer_cmd(installer, install_dir), root / "setup-install.log", env, what="Install"
        )
        check_opens_the_app_unguarded(root / "setup-install.log")
        if not (install_dir / "autoclipper-install.marker").is_file():
            raise RuntimeError("Setup didn't mark its install folder as AutoClipper's.")
        launcher_exe = install_dir / "AutoClipper.exe"
        if "--repair" not in _modify_path():
            raise RuntimeError(f"Expected a --repair ModifyPath, got {_modify_path()!r}")
        if not launcher_exe.is_file():
            raise RuntimeError(f"AutoClipper.exe missing after install at {launcher_exe}")
        missing = [name for name in WINDOW_FILES if not (install_dir / name).is_file()]
        if missing:
            raise RuntimeError(f"The app window's files are missing after install: {missing}")

        # 2. Launch headless in default pipeline mode (no FFmpeg required) and wait for readiness.
        print(f"Starting headless launcher on {web_port}/{api_port}...")
        launcher_cmd = [
            str(launcher_exe),
            "--no-browser",
            "--strict-ports",
            "--web-port",
            str(web_port),
            "--api-port",
            str(api_port),
            "--data-dir",
            str(data_dir),
        ]
        proc = subprocess.Popen(launcher_cmd, env=env)
        server_pids: list[int] = []
        try:
            marker = _wait_ready(
                proc,
                web_port=web_port,
                api_port=api_port,
                timeout_s=timeout_s,
                logs_dir=logs_dir,
            )
            print(f"Servers ready (instance={marker}).")

            # 3. A process outside the app window can't read the library or setup checks.
            for path in ("/api/v1/jobs", "/api/v1/preflight"):
                status, _, body = _http_get(api_port, path)
                if status != 401 or b"desktop_session_required" not in body:
                    raise RuntimeError(
                        f"Expected 401 desktop_session_required for {path}, got {status}"
                    )

            # 4. Verify Host header enforcement (421 on rebound Host).
            rebound_status, _, rebound_body = _http_get(
                api_port, "/api/v1/health", host_header=f"evil.example:{api_port}"
            )
            if rebound_status != 421 or b"host_not_allowed" not in rebound_body:
                raise RuntimeError(
                    f"Expected 421 host_not_allowed, got {rebound_status}: {rebound_body!r}"
                )

            # 5. Verify web HTML includes runtime-config.js.
            page_status, _, page_body = _http_get(web_port, "/")
            if page_status != 200 or b"/runtime-config.js" not in page_body:
                raise RuntimeError(f"Unexpected web root response: {page_status}")

            # 5b. Open pages whose saved copies would have names too long for an uninstaller (step
            # 8b checks that none were saved).
            for path in ("/library", "/jobs/smoke/results", "/jobs/smoke/results/clip"):
                page_status, _, _ = _http_get(web_port, path)
                if page_status != 200:
                    raise RuntimeError(f"Unexpected response for {path}: {page_status}")

            # 6. Verify stamp + .env creation.
            stamp_file = install_dir / ".venv" / ".autoclipper-stamp"
            stamp_text = stamp_file.read_text(encoding="utf-8")
            if "stamp=" not in stamp_text or "extras=" not in stamp_text:
                raise RuntimeError(f"Unexpected setup stamp contents: {stamp_text!r}")

            env_file = data_dir / ".env"
            if not env_file.is_file() or "AUTOCLIPPER_CHAT_HASH_SALT=" not in env_file.read_text(
                encoding="utf-8"
            ):
                raise RuntimeError(f"Missing or incomplete .env at {env_file}")

            # Ranking and captions work on a PC without Microsoft's C++ runtime.
            runtime = subprocess.run(
                [
                    str(install_dir / ".venv" / "Scripts" / "python.exe"),
                    str(Path(__file__).with_name("check_windows_runtime.py")),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
            if runtime.returncode != 0:
                raise RuntimeError(f"C++ runtime check failed:\n{runtime.stdout}{runtime.stderr}")
            print(runtime.stdout.strip())

            # Python stays inside the install folder: no registry entry for it.
            leaked = _python_registry_entries_under(install_dir)
            if leaked:
                raise RuntimeError(f"Setup registered Python in the registry: {leaked}")

            server_pids = _extract_pids(launcher_log)
            if len(server_pids) < 2:
                raise RuntimeError(f"Expected backend and web PIDs in launcher.log: {server_pids}")

            # 7. Second launch signals the running instance via the pipe and exits 0.
            second = subprocess.run(launcher_cmd, env=env, timeout=15, check=False)
            if second.returncode != 0:
                raise RuntimeError(f"Second launch exited with {second.returncode}")
            if _extract_pids(launcher_log) != server_pids:
                raise RuntimeError("Second launch spawned extra server processes.")

            # 8. Repair (Windows' Modify) while AutoClipper is open says it must close first.
            print("Starting a repair while AutoClipper is open; expecting it to be refused...")
            repair = subprocess.run([*launcher_cmd, "--repair"], env=env, timeout=60, check=False)
            if repair.returncode == 0:
                raise RuntimeError("A repair ran while AutoClipper was still open.")
            if "Repair blocked" not in launcher_log.read_text(encoding="utf-8", errors="replace"):
                raise RuntimeError(f"Blocked repair wasn't logged.\n{_format_logs(logs_dir)}")
            if _extract_pids(launcher_log) != server_pids:
                raise RuntimeError("Blocked repair started extra server processes.")

            # 8b. The web server saved none of the pages it rendered in the install folder.
            if (install_dir / ROUTE_CACHE).exists():
                raise RuntimeError("The web server saved pages in the install folder.")
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

        # 9. Confirm Job Object tore down every child process and freed both ports.
        cleanup_deadline = time.monotonic() + 10.0
        while time.monotonic() < cleanup_deadline:
            alive = [pid for pid in server_pids if _pid_alive(pid)]
            if not alive and not _port_open(web_port) and not _port_open(api_port):
                break
            time.sleep(0.25)
        still_alive = [pid for pid in server_pids if _pid_alive(pid)]
        if still_alive:
            raise RuntimeError(f"Server processes survived launcher exit: {still_alive}")
        if _port_open(web_port) or _port_open(api_port):
            raise RuntimeError(f"Ports {web_port}/{api_port} stayed bound after launcher exit.")
        print("Process tree cleanup verified.")

        # 9b. AutoClipper's own window opens (not the browser) and closing it stops everything.
        if check_window:
            window_env = dict(env)
            with devtools_port(launcher_exe.name, window_env) as debug_port:
                check_app_window(
                    launcher_exe,
                    data_dir,
                    window_env,
                    web_port=web_port,
                    api_port=api_port,
                    debug_port=debug_port,
                )

        # 10. A junction at runtime or .venv (to a sentinel folder outside the install): upgrade,
        # repair and uninstall each refuse before touching a file, and the sentinel survives.
        for name in ("runtime", ".venv"):
            check_refuses_redirected_folder(installer, install_dir, launcher_cmd, root, env, name)

        # 11. Upgrade cleans stale payload files under app/ while preserving .venv and user data.
        stale_file = install_dir / "app" / "stale-from-older-version.txt"
        stale_file.write_text("stale\n", encoding="utf-8")
        sentinel_line = "\n# smoke-preserve-marker\n"
        env_file = data_dir / ".env"
        env_file.write_text(env_file.read_text(encoding="utf-8") + sentinel_line, encoding="utf-8")

        print("Running upgrade pass...")
        run_installer(
            _installer_cmd(installer, install_dir), root / "setup-upgrade.log", env, what="Upgrade"
        )
        if stale_file.exists():
            raise RuntimeError("Upgrade left stale file under app/ behind.")
        if not (install_dir / ".venv" / ".autoclipper-stamp").is_file():
            raise RuntimeError("Upgrade unexpectedly wiped .venv stamp.")
        if "smoke-preserve-marker" not in env_file.read_text(encoding="utf-8"):
            raise RuntimeError("Upgrade modified user .env.")

        # 12. Uninstall removes install_dir while leaving user data intact.
        check_uninstall_leaves_nothing(install_dir, root / "uninstall.log", env)
        if not env_file.is_file() or "smoke-preserve-marker" not in env_file.read_text(
            encoding="utf-8"
        ):
            raise RuntimeError("Uninstall removed or altered user data.")

        # 13. Setup accepts the pages that uninstalling v0.1.0 could leave behind.
        plant_saved_page(install_dir)
        print("Installing over what an older uninstall left behind...")
        run_installer(
            _installer_cmd(installer, install_dir),
            root / "setup-leftover.log",
            env,
            what="Install over a leftover",
        )
        check_uninstall_leaves_nothing(install_dir, root / "uninstall-leftover.log", env)
        print("Windows installer smoke test passed.")


def main() -> None:
    """Run the end-to-end Windows installer smoke test from the command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--web-port", type=int, default=DEFAULT_WEB_PORT)
    parser.add_argument("--api-port", type=int, default=DEFAULT_API_PORT)
    parser.add_argument("--timeout", type=float, default=300.0)
    parser.add_argument(
        "--check-window",
        action="store_true",
        help="Also open AutoClipper's own window (needs a desktop and the WebView2 runtime)",
    )
    args = parser.parse_args()
    run_smoke_test(
        args.installer,
        web_port=args.web_port,
        api_port=args.api_port,
        timeout_s=args.timeout,
        check_window=args.check_window,
    )


if __name__ == "__main__":
    main()
