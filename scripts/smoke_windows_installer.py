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
from pathlib import Path

DEFAULT_WEB_PORT = 47300
DEFAULT_API_PORT = 47301
SYNCHRONIZE = 0x00100000
STILL_ACTIVE = 259
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
DIAGNOSTIC_LOG_NAMES = ("launcher.log", "backend.log", "web.log", "setup.log")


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
) -> tuple[str, dict[str, object]]:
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
            if api_status == 200 and web_status == 200:
                payload = json.loads(api_body.decode("utf-8"))
                marker = api_headers.get("x-autoclipper-instance", "")
                web_marker = web_headers.get("x-autoclipper-instance", "")
                if (
                    payload.get("status") == "ok"
                    and marker
                    and marker == web_marker
                    and f"http://127.0.0.1:{api_port}" in web_body.decode("utf-8")
                ):
                    return marker, payload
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
DESKTOP_KEYS_FIX = r"%LOCALAPPDATA%\AutoClipper\.env"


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


def check_refuses_foreign_folder(installer: Path, root: Path, env: dict[str, str]) -> None:
    """A fresh install into a folder with someone else's files is refused and changes nothing."""
    foreign = root / "someone-elses-folder"
    for relative in FOREIGN_FILES:
        path = foreign / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"keep {relative}\n", encoding="utf-8")
    before = sorted(str(p.relative_to(foreign)) for p in foreign.rglob("*"))
    print(f"Installing into a folder with other files ({foreign}); expecting a refusal...")
    result = subprocess.run(_installer_cmd(installer, foreign), env=env, check=False)
    if result.returncode == 0:
        raise RuntimeError("Setup installed into a folder that already had someone else's files.")
    after = sorted(str(p.relative_to(foreign)) for p in foreign.rglob("*"))
    if after != before:
        raise RuntimeError(f"Refused install still changed the folder: {before} -> {after}")
    for relative in FOREIGN_FILES:
        if (foreign / relative).read_text(encoding="utf-8") != f"keep {relative}\n":
            raise RuntimeError(f"Refused install changed {relative}")
    print(f"Refused with exit code {result.returncode}; the folder is unchanged.")


SENTINEL_FILES: dict[str, tuple[str, ...]] = {
    # What upgrade, repair and uninstall would delete or rewrite through each junction.
    "runtime": ("keep.txt", "uv/uv.exe", "node/node.exe", "python/keep.txt", "uv-cache/keep.txt"),
    ".venv": ("keep.txt", ".autoclipper-stamp", "Scripts/python.exe", "Lib/keep.py"),
}
UNSAFE_FOLDER_EXIT_CODE = 8
"""The launcher's exit code when setup or repair refuses the install folder."""
INNO_PREPARE_FAILED_EXIT_CODE = 7
"""Inno Setup's exit code when PrepareToInstall refuses (it can't be customized)."""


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
        upgrade = subprocess.run(
            [*_installer_cmd(installer, install_dir), f"/LOG={setup_log}"], env=env, check=False
        )
        if upgrade.returncode != INNO_PREPARE_FAILED_EXIT_CODE:
            raise RuntimeError(f"Upgrade through a {name} junction exited {upgrade.returncode}.")
        _wait_for_log(setup_log, f"Refusing: {name} in the install folder is a junction")
        unchanged("Upgrade")

        repair = subprocess.run([*launcher_cmd, "--repair"], env=env, timeout=60, check=False)
        if repair.returncode != UNSAFE_FOLDER_EXIT_CODE:
            raise RuntimeError(f"Repair through a {name} junction exited {repair.returncode}.")
        logs_dir = Path(launcher_cmd[launcher_cmd.index("--data-dir") + 1]) / "logs"
        _wait_for_log(logs_dir / "launcher.log", f"Setup refused: {name} is a junction or symlink")
        unchanged("Repair")

        uninstall_log = root / f"uninstall-{slug}.log"
        uninstall = subprocess.run(
            [
                str(install_dir / "unins000.exe"),
                "/VERYSILENT",
                "/SUPPRESSMSGBOXES",
                "/NORESTART",
                f"/LOG={uninstall_log}",
            ],
            env=env,
            check=False,
        )
        if uninstall.returncode == 0:
            raise RuntimeError(f"Uninstall through a {name} junction reported success.")
        _wait_for_log(uninstall_log, f"Uninstall refused: {name} in the install folder is a")
        time.sleep(2.0)  # the uninstaller's temp copy exits after logging; nothing may follow
        unchanged("Uninstall")
        print(
            f"Refused: upgrade {upgrade.returncode}, repair {repair.returncode}, "
            f"uninstall {uninstall.returncode}; the {name} sentinel and the install are intact."
        )
    finally:
        if real.is_junction():
            real.rmdir()  # removes only the junction, never its target
        if moved.is_dir() and not real.exists():
            moved.rename(real)
    if _snapshot(sentinel) != sentinel_before:
        raise RuntimeError(f"Removing the {name} junction changed the sentinel.")


def _programs_folder(env: dict[str, str]) -> Path | None:
    """The Start Menu folder Setup uses under ``env``, or None when it's not safe to write there.

    Windows usually keeps the Start Menu in the real profile even with the temp one in ``env``.
    That's fine on a throwaway CI runner (``GITHUB_ACTIONS``), never on someone's own PC.
    """
    result = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "[Environment]::GetFolderPath('Programs')",
        ],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    folder = Path(result.stdout.strip())
    profile = Path(env["USERPROFILE"]).resolve()
    if folder.resolve().is_relative_to(profile) or os.environ.get("GITHUB_ACTIONS") == "true":
        return folder
    return None


def _write_shortcut(root: Path, link: Path, target: str, arguments: str) -> None:
    script = root / "write-shortcut.ps1"
    script.write_text(
        "param($Path, $Target, $Arguments)\n"
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)\n"
        "$s.TargetPath = $Target\n$s.Arguments = $Arguments\n$s.Save()\n",
        encoding="utf-8",
    )
    link.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(script),
            str(link),
            target,
            arguments,
        ],
        check=True,
    )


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
) -> None:
    """Install, start headless, verify endpoints and cleanup, upgrade, and uninstall."""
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

        # A "Repair AutoClipper" shortcut that isn't this install's stays put. Checked on CI
        # runners (or when the Start Menu is inside the temp profile), never on a real PC.
        programs = _programs_folder(env)
        repair_link = programs / "Repair AutoClipper.lnk" if programs else None
        if repair_link is not None:
            _write_shortcut(root, repair_link, r"C:\Windows\notepad.exe", "--repair")
        else:
            print("Start Menu isn't inside the temp profile; skipping the shortcut checks.")

        # 1. Silent per-user install into a private directory.
        print(f"Installing {installer.name} into {install_dir}...")
        subprocess.run(_installer_cmd(installer, install_dir), env=env, check=True)
        if repair_link is not None and not repair_link.is_file():
            raise RuntimeError("Setup deleted a Repair AutoClipper shortcut that wasn't its own.")
        if not (install_dir / "autoclipper-install.marker").is_file():
            raise RuntimeError("Setup didn't mark its install folder as AutoClipper's.")
        launcher_exe = install_dir / "AutoClipper.exe"
        if "--repair" not in _modify_path():
            raise RuntimeError(f"Expected a --repair ModifyPath, got {_modify_path()!r}")
        if not launcher_exe.is_file():
            raise RuntimeError(f"AutoClipper.exe missing after install at {launcher_exe}")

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
            marker, health = _wait_ready(
                proc,
                web_port=web_port,
                api_port=api_port,
                timeout_s=timeout_s,
                logs_dir=logs_dir,
            )
            if health.get("job_runner") != "pipeline":
                raise RuntimeError(f"Expected pipeline job_runner, got {health!r}")
            print(f"Servers ready (instance={marker}, runner={health.get('job_runner')}).")

            # 3. Verify preflight endpoint answers even when external tools aren't installed yet.
            preflight_status, _, preflight_body = _http_get(api_port, "/api/v1/preflight")
            preflight_json = json.loads(preflight_body.decode("utf-8"))
            if preflight_status != 200 or not isinstance(preflight_json.get("checks"), list):
                raise RuntimeError(
                    f"Unexpected /api/v1/preflight ({preflight_status}): {preflight_body!r}"
                )
            # The app's setup help names its settings file, not developer commands.
            keys_check = next(
                (c for c in preflight_json["checks"] if c.get("name") == "twitch_credentials"), {}
            )
            if keys_check.get("status") != "ok" and DESKTOP_KEYS_FIX not in str(
                keys_check.get("fix")
            ):
                raise RuntimeError(f"Expected the desktop keys fix, got {keys_check!r}")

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

        if repair_link is not None:
            # This install's own old Repair shortcut is removed by the upgrade. Windows stores a
            # shortcut's target in its long form, as the earlier builds' shortcut has it, while
            # Setup's {app} here keeps the /DIR= form (8.3 short names on CI runners).
            _write_shortcut(root, repair_link, str(launcher_exe.resolve()), "--repair")

        print("Running upgrade pass...")
        subprocess.run(_installer_cmd(installer, install_dir), env=env, check=True)
        if stale_file.exists():
            raise RuntimeError("Upgrade left stale file under app/ behind.")
        if repair_link is not None and repair_link.exists():
            raise RuntimeError("Upgrade kept this install's old Repair AutoClipper shortcut.")
        if not (install_dir / ".venv" / ".autoclipper-stamp").is_file():
            raise RuntimeError("Upgrade unexpectedly wiped .venv stamp.")
        if "smoke-preserve-marker" not in env_file.read_text(encoding="utf-8"):
            raise RuntimeError("Upgrade modified user .env.")

        # 12. Uninstall removes install_dir while leaving user data intact.
        uninstaller = install_dir / "unins000.exe"
        if not uninstaller.is_file():
            raise RuntimeError(f"Uninstaller not found at {uninstaller}")
        print("Running silent uninstall...")
        subprocess.run(
            [str(uninstaller), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
            env=env,
            check=True,
        )
        gone_deadline = time.monotonic() + 15.0
        while time.monotonic() < gone_deadline and install_dir.exists():
            time.sleep(0.25)
        if install_dir.exists():
            raise RuntimeError(f"Install directory remained after uninstall: {install_dir}")
        if not env_file.is_file() or "smoke-preserve-marker" not in env_file.read_text(
            encoding="utf-8"
        ):
            raise RuntimeError("Uninstall removed or altered user data.")
        print("Windows installer smoke test passed.")


def main() -> None:
    """Run the end-to-end Windows installer smoke test from the command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--web-port", type=int, default=DEFAULT_WEB_PORT)
    parser.add_argument("--api-port", type=int, default=DEFAULT_API_PORT)
    parser.add_argument("--timeout", type=float, default=300.0)
    args = parser.parse_args()
    run_smoke_test(
        args.installer,
        web_port=args.web_port,
        api_port=args.api_port,
        timeout_s=args.timeout,
    )


if __name__ == "__main__":
    main()
