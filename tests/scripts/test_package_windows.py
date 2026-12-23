import atexit
import ctypes
import hashlib
import http.server
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import url2pathname
from zipfile import ZipFile

import pytest
import smoke_windows_installer
import uvicorn
from package_windows import (
    APP_FILES,
    INNO_SCRIPT,
    INSTALLER_FILENAME,
    LAUNCHER_REFERENCES,
    LAUNCHER_SOURCES,
    ROOT_FILES,
    STRIPPED_WEB_ENV,
    WEB_FILES,
    WEBVIEW2_FILES,
    WEBVIEW2_PACKAGE,
    WINDOW_ASSEMBLY,
    WINDOW_SOURCES,
    PinnedDownload,
    assemble_standalone_web,
    build_standalone_web,
    build_windows_installer,
    ensure_pinned_download,
    expected_download_bytes,
    export_web_sources,
    extract_zip_member,
    find_csc,
    find_iscc,
    parse_version,
    render_logo_bmp,
    stage_app_sources,
    stage_webview2_sdk,
    wizard_image_files,
    write_wizard_images,
)
from typer.testing import CliRunner

import autoclipper.api.app as api_app_mod
import autoclipper.api.service as api_service_mod
from autoclipper.cli import ExitCode
from autoclipper.cli import app as cli_app
from autoclipper.ffmpeg import FFmpegError
from autoclipper.schemas import PreflightReport

PYTHON_RUNTIME_FILES = {
    "src/autoclipper/__init__.py",
    "src/autoclipper/cli.py",
}
WEB_RUNTIME_FILES = {
    "web/public/layouts/fill.webp",
    "web/src/app/icon.png",
    "web/src/app/page.tsx",
    "web/src/lib/api/fixtures/result-example.json",
}
EXCLUDED_FILES = {
    ".env",
    "artifacts/export.mp4",
    "data/input.mp4",
    "notes/demo.md",
    "site/index.html",
    "tests/test_app.py",
    "web/node_modules/example/index.js",
    "web/.env.local",
    "web/src/app/page.test.tsx",
    "web/src/notes/private.json",
}


_CSC_CACHE_DIR = Path(tempfile.gettempdir()) / f"autoclipper-csc-cache-{os.getpid()}"
atexit.register(shutil.rmtree, _CSC_CACHE_DIR, ignore_errors=True)


def _compile(csc: Path, args: list[str], out: Path) -> None:
    """Compile one C# program with csc, reusing output from an earlier identical compile."""
    digest = hashlib.sha256()
    digest.update(str(csc).encode("utf-8"))
    for arg in args:
        if arg.startswith("/out:"):
            continue
        digest.update(b"\0")
        digest.update(arg.encode("utf-8"))
        paths: list[str] = []
        if arg.startswith("/reference:"):
            paths.extend(arg[len("/reference:") :].split(","))
        elif not arg.startswith("/"):
            paths.append(arg)
        for name in paths:
            candidate = Path(name)
            if candidate.is_file():
                digest.update(b"\0file\0")
                digest.update(name.encode("utf-8"))
                digest.update(b"\0")
                digest.update(candidate.read_bytes())
    key = digest.hexdigest()
    _CSC_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached = _CSC_CACHE_DIR / key
    if cached.is_file():
        shutil.copy2(cached, out)
        return
    subprocess.run([str(csc), *args], check=True)
    shutil.copy2(out, cached)


def _commit(repo: Path) -> None:
    subprocess.run(["git", "add", "-f", "."], cwd=repo, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--quiet",
            "--message",
            "Test package",
        ],
        cwd=repo,
        check=True,
    )


@pytest.fixture
def package_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "--quiet"], cwd=repo, check=True)
    subprocess.run(["git", "config", "core.autocrlf", "false"], cwd=repo, check=True)
    all_files = (
        set(APP_FILES)
        | set(ROOT_FILES)
        | set(LAUNCHER_SOURCES)
        | set(WINDOW_SOURCES)
        | {INNO_SCRIPT}
        | set(WEB_FILES)
        | PYTHON_RUNTIME_FILES
        | WEB_RUNTIME_FILES
        | EXCLUDED_FILES
    )
    for name in all_files:
        target = repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"committed\n")
    (repo / "uv.lock").write_text(
        'version = 1\n\n[[package]]\nname = "autoclipper"\nversion = "0.1.0"\n'
        'source = { editable = "." }\n',
        encoding="utf-8",
    )
    _commit(repo)
    return repo


def test_parse_version_accepts_semver_and_rejects_traversal() -> None:
    assert parse_version("v0.1.0") == "0.1.0"
    assert parse_version("0.2.3-rc.1") == "0.2.3-rc.1"
    with pytest.raises(ValueError, match="Expected a version"):
        parse_version("../v0.1.0")


def test_package_manifest_paths_exist_in_repository() -> None:
    repo = Path(__file__).resolve().parents[2]
    for rel in (
        *APP_FILES,
        *ROOT_FILES,
        *LAUNCHER_SOURCES,
        *WINDOW_SOURCES,
        INNO_SCRIPT,
        *WEB_FILES,
    ):
        assert (repo / rel).is_file(), f"Missing packaged file in repo: {rel}"


def test_stage_app_sources_includes_only_committed_runtime_files(
    package_repo: Path, tmp_path: Path
) -> None:
    # Uncommitted edits and untracked secrets must never reach the staged installer directory.
    (package_repo / ".env.example").write_bytes(b"TWITCH_CLIENT_SECRET=local-change\n")
    (package_repo / "src/autoclipper/untracked.py").write_bytes(b"untracked\n")

    stage = tmp_path / "stage"
    stage_app_sources(package_repo, "v0.1.0-rc.1", stage)

    staged_files = {
        path.relative_to(stage).as_posix() for path in stage.rglob("*") if path.is_file()
    }
    expected = (
        {f"app/{name}" for name in set(APP_FILES) | PYTHON_RUNTIME_FILES}
        | {"app/version.txt", "app/setup-size.txt"}
        | set(ROOT_FILES.values())
    )
    assert staged_files == expected
    assert (stage / "app" / "setup-size.txt").read_text(
        encoding="utf-8"
    ) == "download_bytes=0\ncaptions_download_bytes=0\n"
    assert (stage / "app" / "version.txt").read_text(encoding="utf-8") == "0.1.0-rc.1\n"
    assert (stage / "app" / ".env.example").read_bytes() == b"committed\n"
    assert (stage / "README.txt").read_bytes() == b"committed\r\n"


def test_stage_app_sources_rejects_credentials_in_committed_template(
    package_repo: Path, tmp_path: Path
) -> None:
    (package_repo / ".env.example").write_bytes(b"TWITCH_CLIENT_SECRET=example-value\n")
    _commit(package_repo)
    with pytest.raises(ValueError, match=r"Leave TWITCH_CLIENT_SECRET empty"):
        stage_app_sources(package_repo, "v0.1.0", tmp_path / "stage")


def test_export_web_sources_excludes_env_tests_and_node_modules(
    package_repo: Path, tmp_path: Path
) -> None:
    web_dir = export_web_sources(package_repo, tmp_path / "export")
    exported = {
        f"web/{path.relative_to(web_dir).as_posix()}"
        for path in web_dir.rglob("*")
        if path.is_file()
    }
    assert exported == set(WEB_FILES) | WEB_RUNTIME_FILES


def test_assemble_standalone_web_copies_server_static_and_public(tmp_path: Path) -> None:
    web_src = tmp_path / "web"
    (web_src / ".next" / "standalone").mkdir(parents=True)
    (web_src / ".next" / "standalone" / "server.js").write_text("console.log('ok')\n")
    (web_src / ".next" / "static" / "chunks").mkdir(parents=True)
    (web_src / ".next" / "static" / "chunks" / "main.js").write_text("chunk\n")
    (web_src / "public").mkdir(parents=True)
    (web_src / "public" / "logo.svg").write_text("<svg/>\n")

    target = tmp_path / "staged-web"
    assemble_standalone_web(web_src, target)

    assert (target / "server.js").read_text() == "console.log('ok')\n"
    assert (target / ".next" / "static" / "chunks" / "main.js").read_text() == "chunk\n"
    assert (target / "public" / "logo.svg").read_text() == "<svg/>\n"


def test_assemble_standalone_web_leaves_out_source_maps(tmp_path: Path) -> None:
    standalone = tmp_path / "web" / ".next" / "standalone"
    server_dir = standalone / ".next" / "server" / "app"
    server_dir.mkdir(parents=True)
    (standalone / "server.js").write_text("console.log('ok')\n")
    (standalone / "server.js.map").write_text('{"sourcesContent":["private source"]}\n')
    (server_dir / "page.js").write_text("page\n")
    (server_dir / "page.js.map").write_text('{"sourcesContent":["private source"]}\n')
    (standalone / "keep.txt").write_text("keep\n")

    static_chunks = tmp_path / "web" / ".next" / "static" / "chunks"
    static_chunks.mkdir(parents=True)
    (static_chunks / "main.js").write_text("chunk\n")
    (static_chunks / "main.js.map").write_text('{"sourcesContent":["private source"]}\n')

    public = tmp_path / "web" / "public"
    public.mkdir(parents=True)
    (public / "logo.svg").write_text("<svg/>\n")
    (public / "notes.map").write_text('{"sourcesContent":["private source"]}\n')

    target = tmp_path / "staged-web"
    assemble_standalone_web(tmp_path / "web", target)

    assert (target / "server.js").read_text() == "console.log('ok')\n"
    assert (target / ".next" / "server" / "app" / "page.js").read_text() == "page\n"
    assert (target / "keep.txt").read_text() == "keep\n"
    assert (target / ".next" / "static" / "chunks" / "main.js").read_text() == "chunk\n"
    assert (target / "public" / "logo.svg").read_text() == "<svg/>\n"
    assert not list(target.rglob("*.map"))


def test_ensure_pinned_download_verifies_sha256_and_reuses_cache(tmp_path: Path) -> None:
    payload = b"pinned-archive-bytes"
    src_file = tmp_path / "source.zip"
    src_file.write_bytes(payload)
    digest = hashlib.sha256(payload).hexdigest()

    spec = PinnedDownload(
        name="tool",
        version="1.0.0",
        url=src_file.as_uri(),
        sha256=digest,
    )
    cache_dir = tmp_path / "cache"
    downloaded = ensure_pinned_download(spec, cache_dir)
    assert downloaded.read_bytes() == payload

    # Corrupt cache is detected and replaced from source.
    downloaded.write_bytes(b"corrupted")
    repaired = ensure_pinned_download(spec, cache_dir)
    assert repaired.read_bytes() == payload

    bad_spec = PinnedDownload(
        name="tool",
        version="2.0.0",
        url=src_file.as_uri(),
        sha256="0" * 64,
    )
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        ensure_pinned_download(bad_spec, cache_dir)


def test_extract_zip_member_finds_nested_binary(tmp_path: Path) -> None:
    archive = tmp_path / "node.zip"
    with ZipFile(archive, "w") as zf:
        zf.writestr("node-v24.23.0-win-x64/node.exe", b"MZ-node")
        zf.writestr("node-v24.23.0-win-x64/LICENSE", b"MIT")

    extracted = extract_zip_member(archive, "node.exe", tmp_path / "out" / "node.exe")
    assert extracted.read_bytes() == b"MZ-node"


def _fake_webview2_nupkg(path: Path) -> Path:
    """A WebView2 package with the files the app window ships, plus decoys for other targets."""
    with ZipFile(path, "w") as zf:
        for member in WEBVIEW2_FILES:
            zf.writestr(member, f"MZ {member}".encode())
        zf.writestr("runtimes/win-x86/native/WebView2Loader.dll", b"MZ x86 loader")
        zf.writestr("lib_manual/netcoreapp3.0/Microsoft.Web.WebView2.Core.dll", b"MZ netcore")
    return path


def test_webview2_package_is_pinned_from_nuget_with_a_sha256() -> None:
    assert WEBVIEW2_PACKAGE.url.startswith("https://api.nuget.org/v3-flatcontainer/")
    assert WEBVIEW2_PACKAGE.version in WEBVIEW2_PACKAGE.url
    assert re.fullmatch(r"[0-9a-f]{64}", WEBVIEW2_PACKAGE.sha256)


def test_stage_webview2_sdk_copies_the_x64_loader_net462_assemblies_and_license(
    tmp_path: Path,
) -> None:
    nupkg = _fake_webview2_nupkg(tmp_path / "webview2.nupkg")
    stage = tmp_path / "stage"
    references = stage_webview2_sdk(stage, cache_dir=tmp_path / "cache", nupkg=nupkg)

    assert sorted(p.name for p in stage.iterdir()) == sorted(WEBVIEW2_FILES.values())
    assert (stage / "WebView2Loader.dll").read_bytes() == (
        b"MZ runtimes/win-x64/native/WebView2Loader.dll"
    )
    assert (stage / "Microsoft.Web.WebView2.Core.dll").read_bytes() == (
        b"MZ lib/net462/Microsoft.Web.WebView2.Core.dll"
    )
    assert (stage / "WebView2-LICENSE.txt").is_file()
    assert [p.name for p in references] == [
        "Microsoft.Web.WebView2.Core.dll",
        "Microsoft.Web.WebView2.WinForms.dll",
    ]
    assert not (tmp_path / "cache").exists()  # a local package never downloads


def test_stage_webview2_sdk_refuses_a_package_missing_a_file(tmp_path: Path) -> None:
    nupkg = tmp_path / "broken.nupkg"
    with ZipFile(nupkg, "w") as zf:
        zf.writestr("lib/net462/Microsoft.Web.WebView2.Core.dll", b"MZ")
    with pytest.raises(FileNotFoundError, match="WinForms"):
        stage_webview2_sdk(tmp_path / "stage", cache_dir=tmp_path / "cache", nupkg=nupkg)


def test_build_windows_installer_wires_all_stages(
    package_repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_uv = tmp_path / "uv.exe"
    fake_uv.write_bytes(b"uv-bin")
    fake_node = tmp_path / "node.exe"
    fake_node.write_bytes(b"node-bin")
    (tmp_path / "LICENSE").write_bytes(b"node-license")

    fake_web = tmp_path / "prebuilt-web"
    (fake_web / ".next" / "standalone").mkdir(parents=True)
    (fake_web / ".next" / "standalone" / "server.js").write_text("// server\n")
    (fake_web / ".next" / "static").mkdir(parents=True)
    (fake_web / "public").mkdir(parents=True)

    fake_csc = tmp_path / "csc.exe"
    fake_csc.write_bytes(b"")
    fake_iscc = tmp_path / "ISCC.exe"
    fake_iscc.write_bytes(b"")
    fake_webview2 = _fake_webview2_nupkg(tmp_path / "webview2.nupkg")

    observed_cmds: list[list[str]] = []
    real_run = subprocess.run

    def _fake_run(
        cmd: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[bytes]:
        if cmd[0] == "git":
            return real_run(cmd, *args, **kwargs)  # type: ignore[call-overload]
        observed_cmds.append(cmd)
        if cmd[0] == str(fake_csc):
            out_arg = next(a for a in cmd if a.startswith("/out:"))
            Path(out_arg.removeprefix("/out:")).write_bytes(b"MZ-launcher")
        elif cmd[0] == str(fake_iscc):
            out_arg = next(a for a in cmd if a.startswith("/DOutputDir="))
            src_arg = next(a for a in cmd if a.startswith("/DSourceDir="))
            stage_root = Path(src_arg.removeprefix("/DSourceDir="))
            assert (stage_root / "AutoClipper.exe").is_file()
            assert (stage_root / WINDOW_ASSEMBLY).is_file()
            for staged in WEBVIEW2_FILES.values():
                assert (stage_root / staged).is_file(), staged
            assert (stage_root / "runtime" / "uv" / "uv.exe").is_file()
            assert (stage_root / "runtime" / "node" / "node.exe").is_file()
            assert (stage_root / "app" / "web" / "server.js").is_file()
            (Path(out_arg.removeprefix("/DOutputDir=")) / INSTALLER_FILENAME).write_bytes(
                b"MZ-setup"
            )
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr("package_windows.subprocess.run", _fake_run)

    out_dir = tmp_path / "dist"
    installer = build_windows_installer(
        package_repo,
        "v0.2.0",
        out_dir,
        uv_exe=fake_uv,
        node_exe=fake_node,
        web_build_dir=fake_web,
        webview2_nupkg=fake_webview2,
        csc_path=fake_csc,
        iscc_path=fake_iscc,
    )

    assert installer == out_dir / INSTALLER_FILENAME
    assert installer.read_bytes() == b"MZ-setup"
    assert len(observed_cmds) == 3
    launcher_cmd, window_cmd, iscc_cmd = observed_cmds
    assert launcher_cmd[0] == str(fake_csc)
    assert "/target:winexe" in launcher_cmd
    # The launcher never references WebView2; only the window DLL is built against it.
    assert not any("WebView2" in arg for arg in launcher_cmd)
    assert window_cmd[0] == str(fake_csc)
    assert "/target:library" in window_cmd
    assert any(a.endswith(WINDOW_ASSEMBLY) and a.startswith("/out:") for a in window_cmd)
    window_refs = next(a for a in window_cmd if a.startswith("/reference:"))
    assert "Microsoft.Web.WebView2.Core.dll" in window_refs
    assert "Microsoft.Web.WebView2.WinForms.dll" in window_refs
    # AppWindow.cs uses the launcher's LauncherLogic; without this it doesn't compile.
    assert "AutoClipper.exe" in window_refs
    assert iscc_cmd[0] == str(fake_iscc)
    assert "/DAppVersion=0.2.0" in iscc_cmd


def _launcher_managed_paths(repo: Path) -> list[str]:
    """The folders the launcher checks before setup or repair (``LauncherLogic.ManagedPaths``)."""
    source = (repo / "packaging/windows/launcher/LauncherLogic.cs").read_text(encoding="utf-8")
    block = source.split("ManagedPaths =", 1)[1].split("};", 1)[0]
    return re.findall(r'@?"([^"]+)"', block)


def test_inno_script_is_branded_short_and_offers_repair_through_modify() -> None:
    repo = Path(__file__).resolve().parents[2]
    iss = (repo / INNO_SCRIPT).read_text(encoding="utf-8")
    assert "[InstallDelete]" in iss
    install_delete = iss.split("[InstallDelete]", 1)[1].split("[", 1)[0]
    # Upgrades clear stale managed files, but only in a folder AutoClipper owns.
    for folder in (r"{app}\app", r"{app}\runtime\uv", r"{app}\runtime\node"):
        assert f'Name: "{folder}"; Check: OwnsInstallDir' in install_delete
    assert r"{localappdata}\AutoClipper" not in iss
    # No folder page, and a /DIR= holding someone else's files is refused before anything
    # is deleted or copied (the smoke test runs that refusal against the real installer).
    assert "DisableDirPage=yes" in iss
    assert "function PrepareToInstall(" in iss
    assert "if not OwnsInstallDir then" in iss
    assert "autoclipper-install.marker" in iss
    assert "if CurStep = ssInstall then" in iss
    # With no folder page, the refusal says what to do instead of "choose another folder".
    assert "Choose an empty folder" not in iss
    assert "Move them out, then run Setup again." in iss
    # Setup and uninstall refuse when a managed folder is a junction or symlink: every
    # component of every path the launcher hands to uv or Inno deletes is checked first.
    prepare = iss.split("function PrepareToInstall(", 1)[1].split("end;\n\n", 1)[0]
    assert "FindRedirectedPath(ExpandConstant('{app}'))" in prepare
    uninstall = iss.split("function InitializeUninstall(", 1)[1].split("end;\n\n", 1)[0]
    assert "if not OwnsInstallDir then" in uninstall
    assert "FindRedirectedPath(ExpandConstant('{app}'))" in uninstall
    assert "Result := False;" in uninstall
    managed_paths = _launcher_managed_paths(repo)
    assert {"app", "runtime", "runtime\\uv", "runtime\\node", ".venv"} <= set(managed_paths)
    for managed in managed_paths:
        assert f"'{managed}'" in iss
    # Setup never deletes a shortcut outside the install (no released build had a Repair one).
    assert "Repair AutoClipper" not in iss
    # The install location Windows has on record is compared in long form (see the test below).
    assert "Result := SamePath(Recorded, Dir)" in iss
    # Repair is Windows' Modify button, not a second Start Menu entry.
    icons = iss.split("[Icons]", 1)[1].split("[Run]", 1)[0]
    assert "--repair" not in icons
    assert "'ModifyPath'" in iss
    assert "--repair" in iss
    # Branded, shorter wizard: no license gate, no ready page, desktop shortcut ticked.
    assert "LicenseFile" not in iss
    assert "DisableReadyPage=yes" in iss
    assert "WizardStyle=modern dark" in iss
    assert "WizardImageFile={#WizardDir}" in iss
    assert "WizardSmallImageFile={#WizardDir}" in iss
    # One artwork file per scaling level that write_wizard_images makes.
    for name, variants in wizard_image_files().items():
        assert f"{name}-{len(variants)}.bmp" in iss
    assert "WelcomeLabel1=Install AutoClipper" in iss
    tasks = iss.split("[Tasks]", 1)[1].split("[", 1)[0]
    assert "desktopicon" in tasks
    assert "unchecked" not in tasks
    # The first launch adds about 1 GB, which the folder page counts.
    assert "ExtraDiskSpaceRequired=1073741824" in iss
    # Windows too old for the app's parts, or 32-bit, is refused in plain words.
    assert "MinVersion=10.0.17763" in iss
    assert "WinVersionTooLowError=AutoClipper needs Windows 11, or Windows 10 version 1809" in iss
    assert "OnlyOnTheseArchitectures=AutoClipper needs 64-bit Windows" in iss
    # Uninstall removes Python registry entries that point into the install folder.
    assert r"Software\Python\Astral" in iss
    assert "RegDeleteKeyIncludingSubkeys" in iss
    # Names over 260 characters need the extended path form, and the web server saves no such
    # pages in the install folder (the smoke test covers both against the real installer).
    for folder in ("app", "runtime", ".venv"):
        assert rf"DelTree('\\?\' + Dir + '\{folder}', True, True, True);" in iss
    config = (repo / "web/next.config.ts").read_text(encoding="utf-8")
    assert "isrFlushToDisk: false" in config.split('output: "standalone"', 1)[1].split(": {}", 1)[0]


def test_release_workflow_guards_draft_release_marks_prereleases_and_limits_pr_runs() -> None:
    repo = Path(__file__).resolve().parents[2]
    workflow = (repo / ".github/workflows/release.yml").read_text(encoding="utf-8")
    assert "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')" in workflow
    assert '--repo "$GITHUB_REPOSITORY"' in workflow
    assert "--prerelease" in workflow
    assert "scripts/smoke_windows_installer.py" in workflow
    assert "schedule:" in workflow
    pr_paths = workflow.split("pull_request:", 1)[1].split("schedule:", 1)[0]
    # Every file the build reads directly (web build files, the validated .env template and
    # the Python toolchain pins) triggers the installer check on a pull request.
    for path in (
        "packaging/**",
        "scripts/package_windows.py",
        "scripts/smoke_windows_installer.py",
        "scripts/check_windows_page.py",
        ".env.example",
        ".python-version",
        "pyproject.toml",
        "uv.lock",
        *WEB_FILES,
    ):
        assert f'"{path}"' in pr_paths, path
    # Ordinary backend and web changes don't rebuild the installer on every pull request.
    assert "src/autoclipper/**" not in pr_paths
    assert '"web/src/**"' not in pr_paths


def test_expected_download_bytes_follows_extras_markers_and_windows_wheels() -> None:
    lock = """
version = 1

[[package]]
name = "app"
version = "0.1.0"
source = { editable = "." }
dependencies = [
    { name = "numpy" },
    { name = "macos-only", marker = "sys_platform == 'darwin'" },
    { name = "httpx", extra = ["http2"] },
]

[package.optional-dependencies]
captions = [{ name = "whisper" }]
other = [{ name = "unused" }]

[[package]]
name = "numpy"
version = "2.0.0"
sdist = { url = "https://x/numpy-2.0.0.tar.gz", size = 9000 }
wheels = [
    { url = "https://x/numpy-2.0.0-cp312-cp312-manylinux_2_17_x86_64.whl", size = 700 },
    { url = "https://x/numpy-2.0.0-cp312-cp312-win_amd64.whl", size = 100 },
    { url = "https://x/numpy-2.0.0-cp311-cp311-win_amd64.whl", size = 5000 },
]

[[package]]
name = "macos-only"
version = "1.0"
wheels = [{ url = "https://x/macos_only-1.0-py3-none-any.whl", size = 4000 }]

[[package]]
name = "httpx"
version = "1.0"
wheels = [{ url = "https://x/httpx-1.0-py3-none-any.whl", size = 20 }]

[package.optional-dependencies]
http2 = [{ name = "h2" }]

[[package]]
name = "h2"
version = "1.0"
wheels = [{ url = "https://x/h2-1.0-py3-none-any.whl", size = 3 }]

[[package]]
name = "whisper"
version = "1.0"
dependencies = [{ name = "numpy" }]
sdist = { url = "https://x/whisper-1.0.tar.gz", size = 50 }

[[package]]
name = "unused"
version = "1.0"
wheels = [{ url = "https://x/unused-1.0-py3-none-any.whl", size = 8000 }]
"""
    # numpy's Windows cp312 wheel, httpx and its http2 extra, the captions extra's sdist.
    assert expected_download_bytes(lock) == 100 + 20 + 3 + 50
    assert expected_download_bytes(lock, extras=()) == 100 + 20 + 3


def test_expected_download_bytes_of_the_real_lock_is_plausible() -> None:
    repo = Path(__file__).resolve().parents[2]
    total = expected_download_bytes((repo / "uv.lock").read_text(encoding="utf-8"))
    # The Windows app downloads a few hundred MB on first launch (measured 255 MiB, Dec 2026).
    assert 100 * 1024 * 1024 < total < 600 * 1024 * 1024


def test_render_logo_bmp_is_a_premultiplied_32_bit_bitmap_with_clear_corners() -> None:
    size = 48
    bmp = render_logo_bmp(size)
    assert bmp[:2] == b"BM"
    assert int.from_bytes(bmp[18:22], "little", signed=True) == size
    assert int.from_bytes(bmp[28:30], "little") == 32
    pixels = bmp[54:]
    assert len(pixels) == size * size * 4

    def pixel(x: int, y: int) -> tuple[int, ...]:
        offset = ((size - 1 - y) * size + x) * 4  # rows are stored bottom-up
        return tuple(pixels[offset : offset + 4])

    assert pixel(0, 0) == (0, 0, 0, 0)  # rounded corner: transparent
    blue, green, red, alpha = pixel(4, size // 2)  # the purple tile
    assert alpha == 255
    assert (red, green, blue) == (167, 139, 250)
    assert pixel(size // 2, size // 2)[:3] == (16, 14, 14)  # the dark middle bar


def test_wizard_images_show_the_whole_mark_centred_with_a_margin(tmp_path: Path) -> None:
    write_wizard_images(tmp_path)
    variants = [
        (name, index, size, canvas)
        for name, sizes in wizard_image_files().items()
        for index, (size, canvas) in enumerate(sizes, start=1)
    ]
    for name, index, size, (width, height) in variants:
        bmp = (tmp_path / f"{name}-{index}.bmp").read_bytes()
        assert int.from_bytes(bmp[18:22], "little", signed=True) == width
        assert int.from_bytes(bmp[22:26], "little", signed=True) == height
        assert size < width <= height  # the mark fits inside its panel
        pixels = bmp[54:]

        def alpha(x: int, y: int, *, w: int = width, h: int = height, px: bytes = pixels) -> int:
            return px[((h - 1 - y) * w + x) * 4 + 3]

        assert alpha(0, 0) == 0
        assert alpha(width // 2, 2) == 0  # nothing at the top edge to clip
        assert alpha(width // 2, height // 2) == 255  # the mark sits in the middle
    assert sorted(path.name for path in tmp_path.iterdir()) == [
        *(f"wizard-image-{i}.bmp" for i in range(1, 6)),
        *(f"wizard-small-{i}.bmp" for i in range(1, 6)),
    ]


def test_web_build_uses_plain_next_build_without_sample_env(
    package_repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = Path(__file__).resolve().parents[2]
    pkg = json.loads((repo / "web/package.json").read_text(encoding="utf-8"))
    assert pkg["scripts"]["build"] == "next build"
    assert "prebuild" not in pkg["scripts"]

    seen_calls: list[tuple[list[str], dict[str, str]]] = []
    real_run = subprocess.run

    def _fake_run(
        cmd: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[bytes]:
        if cmd[0] == "git":
            return real_run(cmd, *args, **kwargs)  # type: ignore[call-overload]
        env = kwargs.get("env")
        assert isinstance(env, dict)
        seen_calls.append((cmd, dict(env)))
        cwd = Path(str(kwargs["cwd"]))
        if cmd[-2:] == ["run", "build"]:
            (cwd / ".next" / "standalone").mkdir(parents=True, exist_ok=True)
            (cwd / ".next" / "standalone" / "server.js").write_text("// ok\n")
            (cwd / ".next" / "static").mkdir(parents=True, exist_ok=True)
            (cwd / "public").mkdir(parents=True, exist_ok=True)
        return subprocess.CompletedProcess(cmd, 0)

    for key in STRIPPED_WEB_ENV:
        monkeypatch.setenv(key, "should-be-stripped")
    monkeypatch.setattr("package_windows.shutil.which", lambda name: "npm.cmd")
    monkeypatch.setattr("package_windows.subprocess.run", _fake_run)

    target = tmp_path / "web-out"
    build_standalone_web(package_repo, tmp_path / "work", target)

    assert (target / "server.js").is_file()
    assert [cmd[1:] for cmd, _ in seen_calls] == [["ci"], ["run", "build"]]
    for _, env in seen_calls:
        assert env["AUTOCLIPPER_STANDALONE"] == "1"
        for stripped in STRIPPED_WEB_ENV:
            assert stripped not in env


@pytest.mark.skipif(sys.platform != "win32", reason="C# launcher compilation runs on Windows")
def test_windows_launcher_compiles_and_passes_csharp_unit_tests(tmp_path: Path) -> None:
    repo = Path(__file__).resolve().parents[2]
    csc = find_csc()

    # Verify the full GUI launcher compiles cleanly with warnings as errors.
    launcher_exe = tmp_path / "AutoClipper.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:winexe",
            "/optimize+",
            "/platform:x64",
            "/warnaserror+",
            f"/win32icon:{repo / 'packaging/windows/AutoClipper.ico'}",
            f"/out:{launcher_exe}",
            f"/reference:{','.join(LAUNCHER_REFERENCES)}",
            *(str(repo / src) for src in LAUNCHER_SOURCES),
        ],
        launcher_exe,
    )
    assert launcher_exe.is_file()

    # Compile and execute the C# unit and Win32 integration test suite.
    test_exe = tmp_path / "LauncherTests.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:exe",
            "/optimize+",
            "/platform:x64",
            "/warnaserror+",
            f"/out:{test_exe}",
            f"/reference:{','.join(LAUNCHER_REFERENCES)}",
            str(repo / "packaging/windows/launcher/LauncherLogic.cs"),
            str(repo / "packaging/windows/launcher/SetupLogic.cs"),
            str(repo / "packaging/windows/launcher/NativeMethods.cs"),
            str(repo / "packaging/windows/launcher/ChildProcess.cs"),
            str(repo / "packaging/windows/launcher/BrowserSession.cs"),
            str(repo / "packaging/windows/launcher/InstancePipe.cs"),
            str(repo / "packaging/windows/launcher/AppWindowLogic.cs"),
            str(repo / "packaging/windows/launcher/LauncherTests.cs"),
        ],
        test_exe,
    )
    result = subprocess.run([str(test_exe)], capture_output=True, text=True, check=False)
    # The output names the test that failed.
    assert result.returncode == 0, result.stdout + result.stderr
    assert "0 failed" in result.stdout


_STUB_SERVER_CS = r"""
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

public static class StubServer {
    public static int Main(string[] args) {
        string mode = Environment.GetEnvironmentVariable("STUB_MODE") ?? "ok";
        if (mode == "exit") {
            Console.Error.WriteLine("stub forced exit");
            return 42;
        }
        // The backend stops the first time only, like one whose file something else held.
        string once = Environment.GetEnvironmentVariable("STUB_API_FAIL_ONCE_FILE");
        if (!string.IsNullOrEmpty(once) && args.Length > 0 && args[0] == "serve"
            && !File.Exists(once)) {
            File.WriteAllText(once, "");
            Console.Error.WriteLine("ImportError: held");
            return 1;
        }
        if (mode == "bind_conflict") {
            Console.Error.WriteLine("ERROR: [Errno 10048] error while attempting to bind");
            return 1;
        }
        if (mode == "hang") {
            Thread.Sleep(60000);
            return 0;
        }

        int port = 0;
        string instanceId =
            Environment.GetEnvironmentVariable("AUTOCLIPPER_RUNTIME_INSTANCE_ID") ?? "";
        string sessionToken =
            Environment.GetEnvironmentVariable("AUTOCLIPPER_DESKTOP_SESSION_TOKEN");
        string portEnv = Environment.GetEnvironmentVariable("PORT");
        if (!string.IsNullOrEmpty(portEnv)) {
            port = int.Parse(portEnv);
        }
        for (int i = 0; i < args.Length - 1; i++) {
            if (args[i] == "--port") port = int.Parse(args[i + 1]);
            if (args[i] == "--instance-id") instanceId = args[i + 1];
        }

        TcpListener listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        Console.WriteLine("Listening on " + port);
        Console.Out.Flush();
        while (true) {
            using (TcpClient client = listener.AcceptTcpClient())
            using (NetworkStream stream = client.GetStream()) {
                byte[] buf = new byte[4096];
                int read = 0;
                try { read = stream.Read(buf, 0, buf.Length); } catch { }
                string proofHeader = "";
                if (!string.IsNullOrEmpty(sessionToken)) {
                    foreach (string line in Encoding.ASCII.GetString(buf, 0, read).Split('\n')) {
                        const string prefix = "X-AutoClipper-Readiness-Challenge: ";
                        if (!line.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                        string challenge = line.Substring(prefix.Length).Trim();
                        byte[] key = Encoding.UTF8.GetBytes(sessionToken);
                        using (HMACSHA256 mac = new HMACSHA256(key)) {
                            byte[] message = Encoding.UTF8.GetBytes("readiness:" + challenge);
                            byte[] proof = mac.ComputeHash(message);
                            proofHeader = "X-AutoClipper-Readiness-Proof: "
                                + BitConverter.ToString(proof).Replace("-", "").ToLowerInvariant()
                                + "\r\n";
                        }
                    }
                }
                string body = "{\"status\":\"ok\"}\n";
                string status = string.IsNullOrEmpty(sessionToken) ? "200 OK" : "401 Unauthorized";
                string resp = "HTTP/1.1 " + status + "\r\n"
                    + "Content-Type: application/json\r\n"
                    + "X-AutoClipper-Instance: " + instanceId + "\r\n"
                    + proofHeader
                    + "Content-Length: " + body.Length + "\r\n"
                    + "Connection: close\r\n\r\n"
                    + body;
                byte[] bytes = Encoding.ASCII.GetBytes(resp);
                stream.Write(bytes, 0, bytes.Length);
            }
        }
    }
}
"""

_STUB_PYTHON_CS = r"""
using System;
using System.IO;

public static class StubPython {
    // Importing STUB_PY_FAIL fails with STUB_PY_ERROR: only the first time when STUB_PY_ONCE
    // names a file to remember it in.
    public static int Main(string[] args) {
        string module = Environment.GetEnvironmentVariable("STUB_PY_FAIL");
        if (string.IsNullOrEmpty(module) || !string.Join(" ", args).Contains(module)) return 0;
        string once = Environment.GetEnvironmentVariable("STUB_PY_ONCE");
        if (!string.IsNullOrEmpty(once)) {
            if (File.Exists(once)) return 0;
            File.WriteAllText(once, "");
        }
        Console.Error.WriteLine(Environment.GetEnvironmentVariable("STUB_PY_ERROR"));
        return 1;
    }
}
"""

_STUB_BROWSER_CS = r"""
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

class QuietForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}

public static class StubBrowser {
    [STAThread]
    public static int Main(string[] args) {
        Application.EnableVisualStyles();
        Form f = new QuietForm();
        f.Text = "AutoClipper Stub Browser";
        f.ShowInTaskbar = false;
        f.StartPosition = FormStartPosition.Manual;
        f.Location = new Point(-32000, -32000);
        f.Size = new Size(340, 240);
        f.Shown += delegate {
            string marker = Environment.GetEnvironmentVariable("STUB_BROWSER_STATE");
            if (!string.IsNullOrEmpty(marker)) {
                int pid = System.Diagnostics.Process.GetCurrentProcess().Id;
                File.WriteAllText(marker, f.Handle.ToInt64() + "," + pid);
            }
        };
        Application.Run(f);
        return 0;
    }
}
"""


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _launcher_env(tmp_path: Path) -> dict[str, str]:
    """Return an environment whose user profile lives in ``tmp_path``.

    The launcher keeps per-user state in an AutoClipper/state folder under LOCALAPPDATA. Windows
    only redirects that folder when both ``USERPROFILE`` and ``LOCALAPPDATA`` point elsewhere,
    so tests set both and never write to the real profile.
    """
    profile = tmp_path / "profile"
    local = profile / "AppData" / "Local"
    roaming = profile / "AppData" / "Roaming"
    local.mkdir(parents=True, exist_ok=True)
    roaming.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env.update(
        USERPROFILE=str(profile),
        LOCALAPPDATA=str(local),
        APPDATA=str(roaming),
        AUTOCLIPPER_LAUNCHER_QUIET="1",
    )
    return env


def _win_pid_alive(pid: int) -> bool:
    kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    handle = kernel32.OpenProcess(0x1000 | 0x00100000, False, pid)
    if not handle:
        return False
    try:
        code = ctypes.c_ulong(0)
        return bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
    finally:
        kernel32.CloseHandle(handle)


def _app_is_open() -> bool:
    """Whether the flag the installer looks for (``AppMutex``) is set in this session."""
    kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    kernel32.OpenMutexW.restype = ctypes.c_void_p
    synchronize = 0x00100000
    handle = kernel32.OpenMutexW(synchronize, False, "Local\\AutoClipper-Running")
    if not handle:
        return False
    kernel32.CloseHandle(ctypes.c_void_p(handle))
    return True


def _prepare_stub_install(tmp_path: Path) -> tuple[Path, Path, Path]:
    repo = Path(__file__).resolve().parents[2]
    csc = find_csc()
    install_dir = tmp_path / "install"
    app_dir = install_dir / "app"
    venv_scripts = install_dir / ".venv" / "Scripts"
    base_py_dir = install_dir / "runtime" / "python"
    node_dir = install_dir / "runtime" / "node"
    web_dir = app_dir / "web"
    for directory in (app_dir / "configs", venv_scripts, base_py_dir, node_dir, web_dir):
        directory.mkdir(parents=True, exist_ok=True)

    for cfg in ("lexicon.yaml", "ranking.yaml", "channels.yaml"):
        (app_dir / "configs" / cfg).write_text("{}\n", encoding="utf-8")
    (app_dir / ".env.example").write_text(
        "TWITCH_CLIENT_ID=\nTWITCH_CLIENT_SECRET=\nAUTOCLIPPER_CHAT_HASH_SALT=\n",
        encoding="utf-8",
    )
    (app_dir / "version.txt").write_text("0.1.0\n", encoding="utf-8")
    (app_dir / "pyproject.toml").write_text("name='autoclipper'\n", encoding="utf-8")
    (app_dir / "uv.lock").write_text("version=1\n", encoding="utf-8")
    (app_dir / ".python-version").write_text("3.12\n", encoding="utf-8")
    (web_dir / "server.js").write_text("// stub\n", encoding="utf-8")
    (install_dir / ".venv" / "pyvenv.cfg").write_text(f"home = {base_py_dir}\n", encoding="utf-8")
    # Setup writes this marker; the launcher only sets up or repairs a folder that has it.
    (install_dir / "autoclipper-install.marker").write_text("AutoClipper\n", encoding="utf-8")

    # Compute the exact LauncherVersion="2" environment stamp so startup skips uv sync.
    digest = hashlib.sha256()
    digest.update(b"v1|2|")
    for name in ("version.txt", "pyproject.toml", "uv.lock", ".python-version"):
        digest.update(f"{name}:".encode())
        digest.update((app_dir / name).read_bytes())
    (install_dir / ".venv" / ".autoclipper-stamp").write_text(
        f"stamp={digest.hexdigest()}\nextras=captions\n",
        encoding="utf-8",
    )

    launcher_exe = install_dir / "AutoClipper.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:winexe",
            "/optimize+",
            "/platform:x64",
            "/warnaserror+",
            f"/out:{launcher_exe}",
            f"/reference:{','.join(LAUNCHER_REFERENCES)}",
            *(str(repo / src) for src in LAUNCHER_SOURCES),
        ],
        launcher_exe,
    )

    server_cs = tmp_path / "StubServer.cs"
    server_cs.write_text(_STUB_SERVER_CS, encoding="utf-8")
    python_cs = tmp_path / "StubPython.cs"
    python_cs.write_text(_STUB_PYTHON_CS, encoding="utf-8")
    browser_cs = tmp_path / "StubBrowser.cs"
    browser_cs.write_text(_STUB_BROWSER_CS, encoding="utf-8")

    for target_exe in (venv_scripts / "autoclipper.exe", node_dir / "node.exe"):
        _compile(
            csc,
            ["/nologo", "/target:exe", f"/out:{target_exe}", str(server_cs)],
            target_exe,
        )
    for target_exe in (venv_scripts / "python.exe", base_py_dir / "python.exe"):
        _compile(
            csc,
            ["/nologo", "/target:exe", f"/out:{target_exe}", str(python_cs)],
            target_exe,
        )
    browser_exe = tmp_path / "stub-browser.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:winexe",
            f"/out:{browser_exe}",
            "/reference:System.Windows.Forms.dll,System.Drawing.dll",
            str(browser_cs),
        ],
        browser_exe,
    )
    return install_dir, launcher_exe, browser_exe


_STUB_UV_CS = r"""
using System;
using System.IO;

public static class StubUv {
    // Installs what STUB_VENV holds. STUB_UV_FAIL makes the first sync fail: "network" with uv's
    // own words for a lost connection, "always" on every call, "until-retry"
    // until the stub window chose Try again.
    public static int Main(string[] args) {
        string log = Environment.GetEnvironmentVariable("STUB_UV_LOG");
        bool retry = File.Exists(log) && File.ReadAllText(log).Contains("sync");
        File.AppendAllText(log, string.Join(" ", args)
            + " certs=" + Environment.GetEnvironmentVariable("UV_SYSTEM_CERTS") + "\n");
        string fail = Environment.GetEnvironmentVariable("STUB_UV_FAIL");
        if (fail == "until-retry") {
            fail = File.Exists(Environment.GetEnvironmentVariable("STUB_RETRIED")) ? "" : "always";
        }
        if (fail == "always") {
            Console.Error.WriteLine("error: broken at "
                + Environment.GetEnvironmentVariable("USERPROFILE") + " token=abcdef123456");
            return 2;
        }
        if (args.Length > 0 && args[0] == "sync") {
            if (fail == "network" && !retry) {
                Console.Error.WriteLine("error: Failed to fetch: https://pypi.org/simple/idna/");
                Console.Error.WriteLine("  cause: dns error");
                return 2;
            }
            string source = Environment.GetEnvironmentVariable("STUB_VENV");
            string target = Environment.GetEnvironmentVariable("UV_PROJECT_ENVIRONMENT");
            foreach (string file in Directory.GetFiles(source, "*", SearchOption.AllDirectories)) {
                string copy = target + file.Substring(source.Length);
                Directory.CreateDirectory(Path.GetDirectoryName(copy));
                File.Copy(file, copy);
            }
            Console.WriteLine("Resolved 121 packages in 1ms");
            Console.WriteLine("Downloading pyarrow (27.2MiB)");
            Console.WriteLine("Prepared 58 packages in 0.10s");
            Console.WriteLine("Installed 58 packages in 0.10s");
        }
        return 0;
    }
}
"""


def _stub_uv_install(tmp_path: Path) -> tuple[Path, Path, dict[str, str]]:
    """A stub install that still has to run setup, with a uv that installs its .venv."""
    install_dir, launcher_exe, _ = _prepare_stub_install(tmp_path)
    uv_exe = install_dir / "runtime" / "uv" / "uv.exe"
    uv_exe.parent.mkdir(parents=True, exist_ok=True)
    uv_cs = tmp_path / "StubUv.cs"
    uv_cs.write_text(_STUB_UV_CS, encoding="utf-8")
    _compile(
        find_csc(),
        ["/nologo", "/target:exe", f"/out:{uv_exe}", str(uv_cs)],
        uv_exe,
    )
    (install_dir / "app" / "setup-size.txt").write_text(
        f"download_bytes={250 * 1024 * 1024}\n", encoding="utf-8"
    )
    # A fresh install has no .venv: uv makes it.
    template = tmp_path / "venv-template"
    (install_dir / ".venv").rename(template)
    (template / ".autoclipper-stamp").unlink()
    env = _launcher_env(tmp_path)
    env["STUB_UV_LOG"] = str(tmp_path / "uv-args.txt")
    env["STUB_VENV"] = str(template)
    return install_dir, launcher_exe, env


def _launch_headless(launcher_exe: Path, env: dict[str, str], data_dir: Path, *flags: str) -> str:
    """Start AutoClipper without a window until its servers answer or it gives up; its log."""
    launcher_log = data_dir / "logs" / "launcher.log"
    proc = subprocess.Popen(
        [
            str(launcher_exe),
            "--no-browser",
            "--data-dir",
            str(data_dir),
            "--web-port",
            str(_free_port()),
            "--api-port",
            str(_free_port()),
            *flags,
        ],
        env=env,
    )
    try:
        deadline = time.monotonic() + 40.0
        while time.monotonic() < deadline and proc.poll() is None:
            if launcher_log.is_file() and "Servers ready" in launcher_log.read_text(
                encoding="utf-8"
            ):
                break
            time.sleep(0.1)
    finally:
        proc.kill()
        proc.wait(timeout=5)
    return launcher_log.read_text(encoding="utf-8")


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_setup_keeps_python_private_and_reports_plain_progress(
    tmp_path: Path,
) -> None:
    _, launcher_exe, env = _stub_uv_install(tmp_path)
    data_dir = tmp_path / "data-setup"

    log_text = _launch_headless(launcher_exe, env, data_dir)

    assert "Servers ready" in log_text
    # uv installs Python only inside the install folder: no python3.12.exe shim on PATH and no
    # HKCU\Software\Python entry for the uninstaller to leave behind.
    # uv trusts the certificates Windows trusts (filtered school and work networks).
    calls = (tmp_path / "uv-args.txt").read_text(encoding="utf-8").splitlines()
    assert calls == [
        "python install 3.12 --no-bin --no-registry certs=1",
        "sync --locked --no-dev --extra captions certs=1",
    ]

    # One plain progress line driven by bytes (21 MB of Python + the recorded 250 MB), then
    # installing; never uv's own words.
    assert "Downloading AutoClipper: 0 of 271 MB" in log_text
    assert "Installing AutoClipper's components..." in log_text
    progress = [line for line in log_text.splitlines() if "Progress " in line]
    assert not any("pyarrow" in line or "Prepared" in line for line in progress)

    # The new settings file is the short desktop template with a generated salt.
    env_text = (data_dir / ".env").read_text(encoding="utf-8")
    assert env_text.startswith("# AutoClipper settings\n")
    assert "TWITCH_CLIENT_ID=\n" in env_text
    assert re.search(r"^AUTOCLIPPER_CHAT_HASH_SALT=[0-9a-f]{64}$", env_text, re.MULTILINE)
    assert len(env_text) < 600


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_downloads_again_after_the_connection_drops(tmp_path: Path) -> None:
    _, launcher_exe, env = _stub_uv_install(tmp_path)
    env["STUB_UV_FAIL"] = "network"

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "The connection dropped. Trying again..." in log_text
    assert "Setup finished extras=captions" in log_text
    assert "Servers ready" in log_text


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_starts_over_from_a_half_finished_setup(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    # What an interrupted uv leaves: some files, no pyvenv.cfg and no stamp.
    leftover = install_dir / ".venv" / "Lib" / "site-packages" / "numpy-2.5.4.dist-info" / "RECORD"
    leftover.parent.mkdir(parents=True)
    leftover.write_text("half", encoding="utf-8")

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "Servers ready" in log_text
    assert not leftover.exists()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_failed_setup_downloads_again_then_gives_details_to_copy(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    env["STUB_UV_FAIL"] = "always"
    cached = install_dir / "runtime" / "uv-cache" / "damaged"
    python = install_dir / "runtime" / "python" / "damaged"
    for path in (cached, python):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "downloading the components again" in log_text
    assert not cached.exists()
    assert not python.exists()
    details = log_text.split("Details:\n", 1)[1]
    assert details.startswith("AutoClipper 0.1.0\nWindows 10.0.")
    assert "\nStep: downloading Python\nFree space: " in details
    assert "error: broken at ~ token=[hidden]" in details


def _syncs(tmp_path: Path) -> int:
    """How many times the stub uv installed the components."""
    calls = (tmp_path / "uv-args.txt").read_text(encoding="utf-8").splitlines()
    return sum(call.startswith("sync ") for call in calls)


_HELD = "ImportError: DLL load failed: the file is being used by another process."
_BLOCKED = "OSError: [WinError 5] Access is denied: 'ctranslate2.dll'"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
@pytest.mark.parametrize("module", ["cv2", "faster_whisper"])
def test_windows_launcher_checks_again_when_a_new_component_is_held(
    tmp_path: Path, module: str
) -> None:
    _, launcher_exe, env = _stub_uv_install(tmp_path)
    env.update(STUB_PY_FAIL=module, STUB_PY_ERROR=_HELD, STUB_PY_ONCE=str(tmp_path / "held"))

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert (tmp_path / "held").exists()
    assert "Servers ready" in log_text
    assert "Captions don't load" not in log_text
    assert _syncs(tmp_path) == 1


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_opens_without_captions_antivirus_blocks(tmp_path: Path) -> None:
    _, launcher_exe, env = _stub_uv_install(tmp_path)
    env.update(STUB_PY_FAIL="faster_whisper", STUB_PY_ERROR=_BLOCKED)

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "Captions don't load on this PC" in log_text
    assert "Servers ready" in log_text
    assert _syncs(tmp_path) == 1  # downloading again wouldn't unblock it


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_never_opens_with_a_damaged_component(tmp_path: Path) -> None:
    _, launcher_exe, env = _stub_uv_install(tmp_path)
    env.update(STUB_PY_FAIL="lightgbm", STUB_PY_ERROR="ImportError: not a valid Win32 application")

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert _syncs(tmp_path) == 2
    assert "Servers ready" not in log_text
    assert "\nStep: checking the components\n" in log_text


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_says_how_much_space_setup_needs_before_downloading(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    (install_dir / "app" / "setup-size.txt").write_text(
        f"download_bytes={10**15}\n", encoding="utf-8"
    )

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "of free space to set up, and this PC has" in log_text
    assert not (tmp_path / "uv-args.txt").exists()


def test_smoke_run_installer_shows_the_log_tail_on_an_unexpected_exit(tmp_path: Path) -> None:
    """A failing Setup step explains itself: the error carries the end of its /LOG."""
    fake_setup = [
        sys.executable,
        "-c",
        "import sys; path = sys.argv[1].split('=', 1)[1]; "
        "open(path, 'w').write('Starting the installation process.\\nboom: why it failed\\n'); "
        "sys.exit(3)",
    ]
    log = tmp_path / "setup.log"
    with pytest.raises(RuntimeError) as failure:
        smoke_windows_installer.run_installer(fake_setup, log, dict(os.environ), what="Upgrade")
    assert "Upgrade exited with 3, expected 0." in str(failure.value)
    assert "boom: why it failed" in str(failure.value)
    assert (
        smoke_windows_installer.run_installer(
            fake_setup, log, dict(os.environ), what="Refusal", expect=3
        )
        == 3
    )


def test_setup_opens_the_app_without_redirection_guard(tmp_path: Path) -> None:
    """The app Setup opens would inherit the guard, and then its first launch fails (error 448)."""
    script = Path(__file__).parents[2] / "packaging" / "windows" / "AutoClipper.iss"
    assert "RedirectionGuard=no" in script.read_text(encoding="utf-8").splitlines()

    log = tmp_path / "setup.log"
    status = "2026-12-22 14:37:58.123   RedirectionGuard status for current process: "
    log.write_text(f"{status}Not enabling\n", encoding="utf-8")
    smoke_windows_installer.check_opens_the_app_unguarded(log)
    for text in (f"{status}Enabled in enforcing mode\n", "Setup version: Inno Setup\n"):
        log.write_text(text, encoding="utf-8")
        with pytest.raises(RuntimeError, match="can't set up"):
            smoke_windows_installer.check_opens_the_app_unguarded(log)


_SAME_PATH_PROBE_ISS = """[Setup]
AppName=SamePathProbe
AppVersion=1
CreateAppDir=no
Uninstallable=no
PrivilegesRequired=lowest
OutputDir={out_dir}
OutputBaseFilename=same-path-probe

[Code]
{functions}

// Each pair of lines in /cases= is compared; /out= gets one 1 or 0 per pair. No window opens.
function InitializeSetup(): Boolean;
var
  Lines: TArrayOfString;
  Answers: String;
  I: Integer;
begin
  LoadStringsFromFile(ExpandConstant('{{param:cases}}'), Lines);
  Answers := '';
  for I := 0 to GetArrayLength(Lines) div 2 - 1 do
    if SamePath(Lines[2 * I], Lines[2 * I + 1]) then
      Answers := Answers + '1'
    else
      Answers := Answers + '0';
  SaveStringToFile(ExpandConstant('{{param:out}}'), Answers, False);
  Result := False;
end;
"""


def _short_path(path: Path) -> str:
    buffer = ctypes.create_unicode_buffer(1024)
    ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, 1024)  # type: ignore[attr-defined]
    return buffer.value


@pytest.mark.skipif(sys.platform != "win32", reason="Inno Setup runs on Windows")
def test_installer_same_path_matches_short_long_case_and_trailing_separator(
    tmp_path: Path,
) -> None:
    """Run the installer's own LongPath/SamePath code (the recorded install location check)."""
    try:
        iscc = find_iscc()
    except FileNotFoundError:
        pytest.skip("Inno Setup isn't installed here (CI installs it for this job)")
    repo = Path(__file__).resolve().parents[2]
    iss = (repo / INNO_SCRIPT).read_text(encoding="utf-8")
    functions = (
        "function GetLongPathNameW"
        + iss.split("function GetLongPathNameW", 1)[1].split("// True when a folder", 1)[0]
    )
    install = tmp_path / "a-long-install-folder-name"
    install.mkdir()
    exe = install / "AutoClipper.exe"
    exe.write_bytes(b"MZ")
    other = tmp_path / "another-long-folder-name"
    other.mkdir()
    (other / "AutoClipper.exe").write_bytes(b"MZ")
    short_install = _short_path(install)
    if short_install == str(install):
        pytest.skip("8.3 short names are off on this drive")
    cases = [
        # Windows may record the long, real-case path; {app} may be the short /DIR= form.
        (str(exe), short_install + "\\AutoClipper.exe", "1"),
        (str(exe).upper(), short_install.lower() + "\\autoclipper.exe", "1"),
        (str(install) + "\\", short_install, "1"),
        (str(exe), str(other / "AutoClipper.exe"), "0"),
        (str(exe), _short_path(other / "AutoClipper.exe"), "0"),
        (str(exe), "", "0"),
        (
            str(tmp_path / "Missing" / "AutoClipper.exe"),
            str(tmp_path / "missing" / "autoclipper.exe"),
            "1",
        ),
    ]
    cases_file = tmp_path / "cases.txt"
    cases_file.write_bytes("".join(f"{a}\r\n{b}\r\n" for a, b, _ in cases).encode("ascii"))
    probe = tmp_path / "probe.iss"
    probe.write_text(
        _SAME_PATH_PROBE_ISS.format(out_dir=tmp_path, functions=functions), encoding="utf-8"
    )
    subprocess.run([str(iscc), "/Q", str(probe)], check=True, capture_output=True)
    answers = tmp_path / "answers.txt"
    subprocess.run(
        [
            str(tmp_path / "same-path-probe.exe"),
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            f"/cases={cases_file}",
            f"/out={answers}",
        ],
        check=False,
        timeout=60,
    )
    assert answers.read_text(encoding="ascii") == "".join(expected for _, _, expected in cases)


def _make_junction(link: Path, target: Path) -> None:
    subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True
    )


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
@pytest.mark.parametrize("redirected", [".venv", "runtime", None])
def test_windows_launcher_repair_refuses_junctions_and_unmarked_folders(
    tmp_path: Path, redirected: str | None
) -> None:
    """Repair touches nothing when a managed folder is a junction or the marker is missing."""
    install_dir, launcher_exe, _ = _prepare_stub_install(tmp_path)
    uv_exe = install_dir / "runtime" / "uv" / "uv.exe"
    uv_exe.parent.mkdir(parents=True, exist_ok=True)
    uv_cs = tmp_path / "StubUv.cs"
    uv_cs.write_text(_STUB_UV_CS, encoding="utf-8")
    _compile(
        find_csc(),
        ["/nologo", "/target:exe", f"/out:{uv_exe}", str(uv_cs)],
        uv_exe,
    )
    if redirected is None:
        (install_dir / "autoclipper-install.marker").unlink()
        expected = "no autoclipper-install.marker"
        sentinel = install_dir
    else:
        # Move the real folder out and point a junction at it, with a sentinel file inside.
        sentinel = tmp_path / f"outside-{redirected.strip('.')}"
        (install_dir / redirected).rename(sentinel)
        _make_junction(install_dir / redirected, sentinel)
        expected = f"{redirected} is a junction or symlink"
    (sentinel / "sentinel.txt").write_text("keep\n", encoding="utf-8")
    before = sorted(str(p.relative_to(sentinel)) for p in sentinel.rglob("*"))

    uv_log = tmp_path / "uv-args.txt"
    data_dir = tmp_path / "data-refused"
    env = _launcher_env(tmp_path)
    env["STUB_UV_LOG"] = str(uv_log)
    result = subprocess.run(
        [str(launcher_exe), "--no-browser", "--repair", "--data-dir", str(data_dir)],
        env=env,
        timeout=60,
        check=False,
    )
    try:
        assert result.returncode == 8
        log_text = (data_dir / "logs" / "launcher.log").read_text(encoding="utf-8")
        assert f"Setup refused: {expected}. Nothing was changed." in log_text
        assert not uv_log.exists(), "uv ran"
        assert sorted(str(p.relative_to(sentinel)) for p in sentinel.rglob("*")) == before
        assert (sentinel / "sentinel.txt").read_text(encoding="utf-8") == "keep\n"
        if redirected == ".venv" or redirected is None:
            venv = sentinel if redirected else install_dir / ".venv"
            assert (venv / ".autoclipper-stamp").is_file(), "repair deleted the stamp"
    finally:
        if redirected is not None:
            (install_dir / redirected).rmdir()  # removes only the junction


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_never_repairs_through_a_junction_when_a_component_breaks(
    tmp_path: Path,
) -> None:
    """A finished install that stops loading follows the same rule as a planned repair."""
    install_dir, launcher_exe, _ = _prepare_stub_install(tmp_path)
    outside = tmp_path / "outside"
    (install_dir / "runtime").rename(outside)
    _make_junction(install_dir / "runtime", outside)
    mine = outside / "python" / "mine.txt"
    mine.write_text("keep", encoding="utf-8")
    env = _launcher_env(tmp_path)
    # A backend whose libraries don't load stops as soon as it starts.
    env.update(STUB_MODE="exit", STUB_PY_FAIL="fastapi", STUB_PY_ERROR="ImportError: broken")

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    try:
        assert "runtime is a junction or symlink. Nothing was changed." in log_text
        assert mine.exists()
        assert (install_dir / ".venv" / ".autoclipper-stamp").is_file()
    finally:
        (install_dir / "runtime").rmdir()  # removes only the junction


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_keeps_a_working_install_whose_file_was_held(tmp_path: Path) -> None:
    _, launcher_exe, _ = _prepare_stub_install(tmp_path)
    env = _launcher_env(tmp_path)
    env.update(STUB_PY_FAIL="fastapi", STUB_PY_ERROR=_HELD, STUB_PY_ONCE=str(tmp_path / "held"))
    env["STUB_API_FAIL_ONCE_FILE"] = str(tmp_path / "held-backend")

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert (tmp_path / "held-backend").exists()
    assert (tmp_path / "held").exists()
    assert "repairing it" not in log_text
    assert "Servers ready" in log_text


def _break_components(tmp_path: Path, install_dir: Path) -> None:
    broken_cs = tmp_path / "Broken.cs"
    broken_cs.write_text(
        "public static class E { public static int Main() { return 1; } }", encoding="utf-8"
    )
    broken_exe = tmp_path / "broken.exe"
    _compile(
        find_csc(), ["/nologo", "/target:exe", f"/out:{broken_exe}", str(broken_cs)], broken_exe
    )
    for name in ("python.exe", "autoclipper.exe"):
        (install_dir / ".venv" / "Scripts" / name).write_bytes(broken_exe.read_bytes())


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_repairs_an_install_that_stopped_loading_and_opens(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    assert "Servers ready" in _launch_headless(launcher_exe, env, tmp_path / "data")
    setup_calls = (tmp_path / "uv-args.txt").read_text(encoding="utf-8")
    _break_components(tmp_path, install_dir)

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data-broken")

    assert "The Python environment failed its check; repairing it." in log_text
    assert "Servers ready" in log_text
    assert (tmp_path / "uv-args.txt").read_text(encoding="utf-8") == setup_calls * 2


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_starts_a_working_install_without_checking_it_first(
    tmp_path: Path,
) -> None:
    _, launcher_exe, _ = _prepare_stub_install(tmp_path)
    env = _launcher_env(tmp_path)
    env.update(STUB_PY_FAIL="fastapi", STUB_PY_ERROR=_HELD, STUB_PY_ONCE=str(tmp_path / "checked"))

    log_text = _launch_headless(launcher_exe, env, tmp_path / "data")

    assert "Servers ready" in log_text
    assert not (tmp_path / "checked").exists()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_reports_failing_server_log_and_handles_port_collisions(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, _ = _prepare_stub_install(tmp_path)

    def _run_failure(name: str, extra_env: dict[str, str], *, strict: bool = False) -> str:
        data_dir = tmp_path / f"data-{name}"
        env = _launcher_env(tmp_path)
        env["AUTOCLIPPER_LAUNCHER_READINESS_TIMEOUT_S"] = "2"
        env.update(extra_env)
        cmd = [
            str(launcher_exe),
            "--no-browser",
            "--data-dir",
            str(data_dir),
            "--web-port",
            str(_free_port()),
            "--api-port",
            str(_free_port()),
        ]
        if strict:
            cmd.append("--strict-ports")
        res = subprocess.run(cmd, env=env, timeout=20, check=False)
        assert res.returncode == 1
        return (data_dir / "logs" / "launcher.log").read_text(encoding="utf-8")

    # 1. Early backend exit points to stage=backend and backend.log.
    orig_node = (install_dir / "runtime" / "node" / "node.exe").read_bytes()
    orig_api = (install_dir / ".venv" / "Scripts" / "autoclipper.exe").read_bytes()
    exit_cs = tmp_path / "ExitStub.cs"
    exit_cs.write_text(
        "public static class E { public static int Main() { return 42; } }", encoding="utf-8"
    )
    hang_cs = tmp_path / "HangStub.cs"
    hang_cs.write_text(
        "public static class H {\n"
        "  public static int Main() {\n"
        "    System.Threading.Thread.Sleep(60000); return 0;\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    exit_exe = tmp_path / "exit.exe"
    hang_exe = tmp_path / "hang.exe"
    csc = find_csc()
    _compile(
        csc,
        ["/nologo", "/target:exe", f"/out:{exit_exe}", str(exit_cs)],
        exit_exe,
    )
    _compile(
        csc,
        ["/nologo", "/target:exe", f"/out:{hang_exe}", str(hang_cs)],
        hang_exe,
    )

    # Early backend exit
    (install_dir / ".venv" / "Scripts" / "autoclipper.exe").write_bytes(exit_exe.read_bytes())
    log_backend_exit = _run_failure("backend-exit", {})
    assert "stage=backend" in log_backend_exit
    assert "backend.log" in log_backend_exit

    # Early web exit (backend healthy, web crashes immediately)
    (install_dir / ".venv" / "Scripts" / "autoclipper.exe").write_bytes(orig_api)
    (install_dir / "runtime" / "node" / "node.exe").write_bytes(exit_exe.read_bytes())
    log_web_exit = _run_failure("web-exit", {})
    assert "stage=web" in log_web_exit
    assert "web.log" in log_web_exit

    # Readiness timeout on web (backend answers, web never binds)
    (install_dir / "runtime" / "node" / "node.exe").write_bytes(hang_exe.read_bytes())
    log_web_timeout = _run_failure("web-timeout", {})
    assert "stage=web" in log_web_timeout
    assert "web.log" in log_web_timeout
    assert "did not respond" in log_web_timeout

    # Readiness timeout on backend (backend never binds)
    (install_dir / ".venv" / "Scripts" / "autoclipper.exe").write_bytes(hang_exe.read_bytes())
    (install_dir / "runtime" / "node" / "node.exe").write_bytes(orig_node)
    log_api_timeout = _run_failure("api-timeout", {})
    assert "stage=backend" in log_api_timeout
    assert "backend.log" in log_api_timeout
    assert "did not respond" in log_api_timeout

    # Restore healthy stubs and verify an unrelated HTTP responder on the preferred port is skipped.
    (install_dir / ".venv" / "Scripts" / "autoclipper.exe").write_bytes(orig_api)
    (install_dir / "runtime" / "node" / "node.exe").write_bytes(orig_node)

    class _StrangerHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"not autoclipper")

        def log_message(self, format: str, *args: object) -> None:
            return

    stranger = http.server.HTTPServer(("127.0.0.1", 0), _StrangerHandler)
    stranger_port = stranger.server_address[1]
    thread = threading.Thread(target=stranger.serve_forever, daemon=True)
    thread.start()
    try:
        # Strict mode fails explicitly on the occupied port.
        strict_data = tmp_path / "data-strict"
        strict_res = subprocess.run(
            [
                str(launcher_exe),
                "--no-browser",
                "--strict-ports",
                "--web-port",
                str(stranger_port),
                "--api-port",
                str(_free_port()),
                "--data-dir",
                str(strict_data),
            ],
            env=_launcher_env(tmp_path),
            timeout=15,
            check=False,
        )
        assert strict_res.returncode == 1
        assert f"Port {stranger_port} is already in use" in (
            strict_data / "logs" / "launcher.log"
        ).read_text(encoding="utf-8")

        # Non-strict mode moves off the occupied port, comes up cleanly, and kills children on exit.
        fallback_data = tmp_path / "data-fallback"
        fallback_log = fallback_data / "logs" / "launcher.log"
        proc = subprocess.Popen(
            [
                str(launcher_exe),
                "--no-browser",
                "--web-port",
                str(stranger_port),
                "--api-port",
                str(_free_port()),
                "--data-dir",
                str(fallback_data),
            ],
            env=_launcher_env(tmp_path),
        )
        try:
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if fallback_log.is_file() and "Servers ready" in fallback_log.read_text(
                    encoding="utf-8"
                ):
                    break
                assert proc.poll() is None
                time.sleep(0.1)
            log_text = fallback_log.read_text(encoding="utf-8")
            assert "Servers ready" in log_text
            assert f"Web port {stranger_port} is in use" in log_text
            pids = [int(m) for m in re.findall(r"(?:Backend|Web server) pid=(\d+)", log_text)]
            assert len(pids) == 2
        finally:
            proc.kill()
            proc.wait(timeout=5)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and any(_win_pid_alive(p) for p in pids):
            time.sleep(0.05)
        assert not any(_win_pid_alive(p) for p in pids)
    finally:
        stranger.shutdown()
        stranger.server_close()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows browser lifecycle runs on Windows")
def test_windows_launcher_survives_minimize_and_recovers_from_forced_restart(
    tmp_path: Path,
) -> None:
    _, launcher_exe, browser_exe = _prepare_stub_install(tmp_path)
    data_dir = tmp_path / "data-lifecycle"
    state_file = tmp_path / "browser-state.txt"
    web_port = _free_port()
    api_port = _free_port()

    env = _launcher_env(tmp_path)
    env["STUB_BROWSER_STATE"] = str(state_file)
    cmd = [
        str(launcher_exe),
        "--browser",
        str(browser_exe),
        "--web-port",
        str(web_port),
        "--api-port",
        str(api_port),
        "--data-dir",
        str(data_dir),
    ]

    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    sw_minimize = 6
    sw_restore = 9
    wm_close = 0x0010

    def _wait_browser_state(prev_pid: int | None = None) -> tuple[int, int]:
        launcher_log = data_dir / "logs" / "launcher.log"
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if state_file.is_file() and launcher_log.is_file():
                raw = state_file.read_text(encoding="utf-8").strip()
                log_text = launcher_log.read_text(encoding="utf-8")
                if "," in raw:
                    h_str, p_str = raw.split(",", 1)
                    hwnd_val, pid_val = int(h_str), int(p_str)
                    marker = f"App window ready hwnd={hwnd_val} pid={pid_val}"
                    if pid_val != prev_pid and _win_pid_alive(pid_val) and marker in log_text:
                        return hwnd_val, pid_val
            time.sleep(0.1)
        raise TimeoutError("Stub browser window was not tracked by the launcher in time.")

    proc1 = subprocess.Popen(cmd, env=env)
    browser_pid1 = 0
    try:
        hwnd1, browser_pid1 = _wait_browser_state()
        # Minimize and wait well beyond the old 5-poll shutdown window: launcher must stay up.
        user32.ShowWindow(ctypes.c_void_p(hwnd1), sw_minimize)
        time.sleep(2.0)
        assert proc1.poll() is None, "Minimizing the app window must not stop the launcher."
        assert _win_pid_alive(browser_pid1)

        # Restore and confirm still alive.
        user32.ShowWindow(ctypes.c_void_p(hwnd1), sw_restore)
        time.sleep(0.5)
        assert proc1.poll() is None

        # Forced kill of launcher: servers die via Job Object while stub browser remains alive.
        log1 = (data_dir / "logs" / "launcher.log").read_text(encoding="utf-8")
        pids1 = [int(m) for m in re.findall(r"(?:Backend|Web server) pid=(\d+)", log1)]
        assert len(pids1) >= 2
        proc1.kill()
        proc1.wait(timeout=5)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and any(_win_pid_alive(p) for p in pids1):
            time.sleep(0.05)
        assert not any(_win_pid_alive(p) for p in pids1)
        assert _win_pid_alive(browser_pid1), (
            "Forced launcher exit leaves browser open until restart"
        )

        # Restart launcher: must end stale profile browser, open a fresh one, and exit 0 on close.
        state_file.unlink(missing_ok=True)
        proc2 = subprocess.Popen(cmd, env=env)
        try:
            hwnd2, browser_pid2 = _wait_browser_state(prev_pid=browser_pid1)
            assert not _win_pid_alive(browser_pid1), "Restart must clear stale profile browser"
            assert browser_pid2 != browser_pid1
            assert proc2.poll() is None

            # Real window close stops launcher cleanly (exit 0) and terminates servers.
            user32.PostMessageW(ctypes.c_void_p(hwnd2), wm_close, 0, 0)
            assert proc2.wait(timeout=15) == 0
        finally:
            if proc2.poll() is None:
                proc2.kill()
                proc2.wait(timeout=5)
    finally:
        if proc1.poll() is None:
            proc1.kill()
            proc1.wait(timeout=5)
        if browser_pid1 and _win_pid_alive(browser_pid1):
            subprocess.run(["taskkill", "/F", "/PID", str(browser_pid1)], check=False)


def test_smoke_format_logs_includes_launcher_backend_and_web_tails(tmp_path: Path) -> None:
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir()
    (logs_dir / "launcher.log").write_text("line1\nlauncher boom\n", encoding="utf-8")
    (logs_dir / "backend.log").write_text(
        "\n".join(f"backend-{i}" for i in range(100)) + "\n", encoding="utf-8"
    )
    (logs_dir / "web.log").write_text("web ready\n", encoding="utf-8")

    formatted = smoke_windows_installer._format_logs(logs_dir, max_lines=5)
    assert "--- launcher.log" in formatted
    assert "launcher boom" in formatted
    assert "--- backend.log (last 5 of 100 lines) ---" in formatted
    assert "backend-99" in formatted
    assert "backend-0" not in formatted
    assert "--- web.log" in formatted
    assert "web ready" in formatted


def test_launcher_serve_arguments_accepted_by_cli_and_pipeline_starts_without_ffmpeg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = Path(__file__).resolve().parents[2]
    configs_dir = repo / "configs"

    if sys.platform == "win32":
        # Ask the compiled LauncherLogic.BuildBackendServeArguments for the exact CLI string.
        csc = find_csc()
        probe_cs = tmp_path / "ServeArgsProbe.cs"
        probe_cs.write_text(
            "using System;\n"
            "using AutoClipper.Launcher;\n"
            "public static class ServeArgsProbe {\n"
            "  public static void Main(string[] args) {\n"
            '    bool mock = args[0] == "mock";\n'
            "    Console.WriteLine(LauncherLogic.BuildBackendServeArguments("
            '47301, mock, args[1], "launch-smoke"));\n'
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        probe_exe = tmp_path / "ServeArgsProbe.exe"
        _compile(
            csc,
            [
                "/nologo",
                "/target:exe",
                f"/out:{probe_exe}",
                "/reference:System.Core.dll",
                str(repo / "packaging/windows/launcher/LauncherLogic.cs"),
                str(repo / "packaging/windows/launcher/SetupLogic.cs"),
                str(probe_cs),
            ],
            probe_exe,
        )
        pipeline_cmd = subprocess.run(
            [str(probe_exe), "pipeline", str(configs_dir)],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        mock_cmd = subprocess.run(
            [str(probe_exe), "mock", str(configs_dir)],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
    else:
        # Non-Windows CI: verify the exact argument format from LauncherLogic.cs stays valid.
        logic_src = (repo / "packaging/windows/launcher/LauncherLogic.cs").read_text(
            encoding="utf-8"
        )
        expected_format = "--allowed-hosts 127.0.0.1:{0},localhost:{0} --instance-id {5} --desktop"
        assert expected_format in logic_src
        pipeline_cmd = (
            f"serve --host 127.0.0.1 --port 47301 --jobs pipeline "
            f'--lexicon "{configs_dir / "lexicon.yaml"}" '
            f'--ranking-rules "{configs_dir / "ranking.yaml"}" '
            f'--channels "{configs_dir / "channels.yaml"}" '
            f"--allowed-hosts 127.0.0.1:47301,localhost:47301 --instance-id launch-smoke --desktop"
        )
        mock_cmd = pipeline_cmd.replace("--jobs pipeline", "--jobs mock", 1)

    def _no_ffmpeg(_dir: Path) -> api_service_mod.SampleMedia:
        raise FFmpegError("ffmpeg missing")

    uvicorn_calls: list[tuple[str, int]] = []
    app_kwargs: list[dict[str, object]] = []
    monkeypatch.setattr(api_service_mod, "ensure_sample_media", _no_ffmpeg)
    monkeypatch.setattr(api_service_mod, "MockService", lambda **_kw: object())
    monkeypatch.setattr(
        api_app_mod,
        "create_app",
        lambda *_a, **kw: app_kwargs.append(kw) or object(),
    )
    monkeypatch.setattr(
        uvicorn,
        "run",
        lambda _app, *, host, port, **_kw: uvicorn_calls.append((host, port)),
    )

    runner = CliRunner()
    pipeline_argv = [
        part.strip('"') for part in shlex.split(pipeline_cmd, posix=(sys.platform != "win32"))
    ]
    pipeline_res = runner.invoke(cli_app, pipeline_argv)
    assert pipeline_res.exit_code == ExitCode.SUCCESS, pipeline_res.output
    assert uvicorn_calls == [("127.0.0.1", 47301)]
    assert app_kwargs[0]["allowed_hosts"] == ["127.0.0.1:47301", "localhost:47301"]
    assert app_kwargs[0]["instance_id"] == "launch-smoke"
    # --desktop: the app's setup help names the app's settings file, not developer commands.
    desktop_preflight = app_kwargs[0]["preflight"]
    assert callable(desktop_preflight)
    report = desktop_preflight()
    assert isinstance(report, PreflightReport)
    assert all(".env.example" not in (check.fix or "") for check in report.checks)

    # Explicit --jobs mock without FFmpeg fails with ExitCode.EXTERNAL_FAILURE (2), matching CI.
    mock_argv = [part.strip('"') for part in shlex.split(mock_cmd, posix=(sys.platform != "win32"))]
    mock_res = runner.invoke(cli_app, mock_argv)
    assert mock_res.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "can't generate the sample videos" in mock_res.output


_SPAWNING_API_SHIM_CS = r"""
using System;
using System.Diagnostics;
using System.IO;

public static class SpawningApiShim {
    public static int Main(string[] args) {
        string childExe = Environment.GetEnvironmentVariable("STUB_API_CHILD_EXE");
        string recordFile = Environment.GetEnvironmentVariable("STUB_API_RECORD_FILE");
        string port = "";
        for (int i = 0; i < args.Length - 1; i++) {
            if (args[i] == "--port") port = args[i + 1];
        }
        ProcessStartInfo psi = new ProcessStartInfo(childExe, string.Join(" ", args));
        psi.UseShellExecute = false;
        Process child = Process.Start(psi);
        if (!string.IsNullOrEmpty(recordFile)) {
            File.AppendAllText(recordFile, child.Id + "," + port + "\n");
        }
        child.WaitForExit();
        return child.ExitCode;
    }
}
"""

_FAIL_ONCE_WEB_CS = r"""
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

public static class FailOnceWeb {
    public static int Main(string[] args) {
        string failMarker = Environment.GetEnvironmentVariable("STUB_WEB_FAIL_ONCE_FILE");
        string apiOrigin =
            Environment.GetEnvironmentVariable("AUTOCLIPPER_RUNTIME_API_ORIGIN") ?? "";
        if (!string.IsNullOrEmpty(failMarker) && !File.Exists(failMarker)) {
            // Wait until the real API descendant is listening, then simulate a web bind conflict.
            DateTime deadline = DateTime.UtcNow.AddSeconds(10);
            while (DateTime.UtcNow < deadline) {
                try {
                    HttpWebRequest req =
                        (HttpWebRequest)WebRequest.Create(apiOrigin + "/api/v1/health");
                    req.Timeout = 1000;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) {
                        if ((int)resp.StatusCode == 200) break;
                    }
                } catch (WebException ex) {
                    HttpWebResponse resp = ex.Response as HttpWebResponse;
                    if (resp != null) {
                        using (resp) {
                            if (resp.StatusCode == HttpStatusCode.Unauthorized) break;
                        }
                    }
                    Thread.Sleep(50);
                }
            }
            File.WriteAllText(failMarker, "failed-once\n");
            Console.Error.WriteLine("Error: listen EADDRINUSE: address already in use");
            Console.Error.Flush();
            return 1;
        }

        int port = int.Parse(Environment.GetEnvironmentVariable("PORT"));
        string instanceId =
            Environment.GetEnvironmentVariable("AUTOCLIPPER_RUNTIME_INSTANCE_ID") ?? "";
        TcpListener listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        while (true) {
            using (TcpClient client = listener.AcceptTcpClient())
            using (NetworkStream stream = client.GetStream()) {
                byte[] buf = new byte[4096];
                try { stream.Read(buf, 0, buf.Length); } catch { }
                string body = "/* ok */\n";
                string resp = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: application/javascript\r\n"
                    + "X-AutoClipper-Instance: " + instanceId + "\r\n"
                    + "Content-Length: " + body.Length + "\r\n"
                    + "Connection: close\r\n\r\n"
                    + body;
                byte[] bytes = Encoding.ASCII.GetBytes(resp);
                stream.Write(bytes, 0, bytes.Length);
            }
        }
    }
}
"""

_TWO_WINDOW_BROWSER_CS = r"""
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

class QuietForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}

public static class TwoWindowBrowser {
    [STAThread]
    public static int Main(string[] args) {
        Application.EnableVisualStyles();
        int openWindows = 2;
        Form primary = new QuietForm();
        primary.Text = "AutoClipper Primary App Window";
        primary.ShowInTaskbar = false;
        primary.StartPosition = FormStartPosition.Manual;
        primary.Location = new Point(-32000, -32000);
        primary.Size = new Size(340, 240);

        Form secondary = new QuietForm();
        secondary.Text = "Secondary Browser Window";
        secondary.ShowInTaskbar = false;
        secondary.StartPosition = FormStartPosition.Manual;
        secondary.Location = new Point(-32000, -32000);
        secondary.Size = new Size(340, 240);

        FormClosedEventHandler onClosed = delegate {
            openWindows--;
            if (openWindows <= 0) Application.ExitThread();
        };
        primary.FormClosed += onClosed;
        secondary.FormClosed += onClosed;

        // Open primary first so the launcher tracks it, then open secondary in the same process.
        Timer openSecond = new Timer();
        openSecond.Interval = 800;
        openSecond.Tick += delegate {
            openSecond.Stop();
            secondary.Show();
            string marker = Environment.GetEnvironmentVariable("STUB_BROWSER_STATE");
            if (!string.IsNullOrEmpty(marker)) {
                int pid = System.Diagnostics.Process.GetCurrentProcess().Id;
                File.WriteAllText(
                    marker,
                    primary.Handle.ToInt64() + "," + secondary.Handle.ToInt64() + "," + pid);
            }
        };
        primary.Shown += delegate { openSecond.Start(); };
        primary.Show();
        Application.Run(new ApplicationContext());
        return 0;
    }
}
"""


@pytest.mark.skipif(sys.platform != "win32", reason="Windows retry cleanup runs on Windows")
def test_windows_launcher_bind_retry_kills_descendant_api_listener_before_retrying(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, _ = _prepare_stub_install(tmp_path)
    csc = find_csc()

    # Replace backend root with a shim that spawns a separate descendant listener process.
    api_child_exe = tmp_path / "api-child.exe"
    api_child_exe.write_bytes((install_dir / ".venv" / "Scripts" / "autoclipper.exe").read_bytes())

    shim_cs = tmp_path / "SpawningApiShim.cs"
    shim_cs.write_text(_SPAWNING_API_SHIM_CS, encoding="utf-8")
    shim_exe = install_dir / ".venv" / "Scripts" / "autoclipper.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:exe",
            f"/out:{shim_exe}",
            str(shim_cs),
        ],
        shim_exe,
    )

    web_cs = tmp_path / "FailOnceWeb.cs"
    web_cs.write_text(_FAIL_ONCE_WEB_CS, encoding="utf-8")
    web_exe = install_dir / "runtime" / "node" / "node.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:exe",
            f"/out:{web_exe}",
            str(web_cs),
        ],
        web_exe,
    )

    data_dir = tmp_path / "data-retry"
    record_file = tmp_path / "api-descendants.txt"
    fail_marker = tmp_path / "web-failed-once.txt"
    launcher_log = data_dir / "logs" / "launcher.log"

    env = _launcher_env(tmp_path)
    env["STUB_API_CHILD_EXE"] = str(api_child_exe)
    env["STUB_API_RECORD_FILE"] = str(record_file)
    env["STUB_WEB_FAIL_ONCE_FILE"] = str(fail_marker)

    proc = subprocess.Popen(
        [
            str(launcher_exe),
            "--no-browser",
            "--web-port",
            str(_free_port()),
            "--api-port",
            str(_free_port()),
            "--data-dir",
            str(data_dir),
        ],
        env=env,
    )
    descendant_pids: list[int] = []
    try:
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if launcher_log.is_file() and "Servers ready" in launcher_log.read_text(
                encoding="utf-8"
            ):
                break
            assert proc.poll() is None, (
                launcher_log.read_text(encoding="utf-8") if launcher_log.is_file() else ""
            )
            time.sleep(0.1)
        assert "Servers ready" in launcher_log.read_text(encoding="utf-8")

        rows = [
            line.strip().split(",")
            for line in record_file.read_text(encoding="utf-8").splitlines()
            if "," in line
        ]
        assert len(rows) == 2, f"Expected 2 API descendant attempts, got {rows}"
        first_pid, first_port = int(rows[0][0]), int(rows[0][1])
        second_pid, second_port = int(rows[1][0]), int(rows[1][1])
        descendant_pids = [first_pid, second_pid]

        # Attempt 1's descendant API listener MUST already be dead and its port free.
        assert not _win_pid_alive(first_pid), "Attempt 1 API descendant survived retry!"
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            assert sock.connect_ex(("127.0.0.1", first_port)) != 0
        # Attempt 2's descendant API listener is alive on a fresh port.
        assert _win_pid_alive(second_pid)
        assert second_port != first_port
    finally:
        proc.kill()
        proc.wait(timeout=5)

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and any(_win_pid_alive(p) for p in descendant_pids):
        time.sleep(0.05)
    assert not any(_win_pid_alive(p) for p in descendant_pids)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows window lifecycle runs on Windows")
def test_windows_launcher_stops_when_tracked_app_window_closes_despite_second_window(
    tmp_path: Path,
) -> None:
    _, launcher_exe, _ = _prepare_stub_install(tmp_path)
    csc = find_csc()
    two_win_cs = tmp_path / "TwoWindowBrowser.cs"
    two_win_cs.write_text(_TWO_WINDOW_BROWSER_CS, encoding="utf-8")
    two_win_exe = tmp_path / "two-window-browser.exe"
    _compile(
        csc,
        [
            "/nologo",
            "/target:winexe",
            f"/out:{two_win_exe}",
            "/reference:System.Windows.Forms.dll,System.Drawing.dll",
            str(two_win_cs),
        ],
        two_win_exe,
    )

    data_dir = tmp_path / "data-two-win"
    state_file = tmp_path / "two-win-state.txt"
    launcher_log = data_dir / "logs" / "launcher.log"
    env = _launcher_env(tmp_path)
    env["STUB_BROWSER_STATE"] = str(state_file)

    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    wm_close = 0x0010

    proc = subprocess.Popen(
        [
            str(launcher_exe),
            "--browser",
            str(two_win_exe),
            "--web-port",
            str(_free_port()),
            "--api-port",
            str(_free_port()),
            "--data-dir",
            str(data_dir),
        ],
        env=env,
    )
    browser_pid = 0
    try:
        deadline = time.monotonic() + 25.0
        primary_hwnd = 0
        secondary_hwnd = 0
        while time.monotonic() < deadline:
            if state_file.is_file() and launcher_log.is_file():
                parts = state_file.read_text(encoding="utf-8").strip().split(",")
                if len(parts) == 3:
                    p_h, s_h, pid_val = int(parts[0]), int(parts[1]), int(parts[2])
                    if f"App window ready hwnd={p_h} pid={pid_val}" in launcher_log.read_text(
                        encoding="utf-8"
                    ):
                        primary_hwnd, secondary_hwnd, browser_pid = p_h, s_h, pid_val
                        break
            assert proc.poll() is None
            time.sleep(0.1)
        assert primary_hwnd
        assert secondary_hwnd
        assert browser_pid

        # Close ONLY the tracked primary app window while the secondary window stays open.
        user32.PostMessageW(ctypes.c_void_p(primary_hwnd), wm_close, 0, 0)
        assert proc.wait(timeout=15) == 0

        # Both the browser process (including secondary window) and servers must be gone.
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and _win_pid_alive(browser_pid):
            time.sleep(0.05)
        assert not _win_pid_alive(browser_pid)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        if browser_pid and _win_pid_alive(browser_pid):
            subprocess.run(["taskkill", "/F", "/PID", str(browser_pid)], check=False)


_STUB_WINDOW_HOST_CS = r"""
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace AutoClipper.Launcher {
    class QuietForm : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
    }

    // Stands in for AutoClipper.Window.dll: same entry points, no WebView2.
    public static class AppWindowHost {
        [DllImport("user32.dll")]
        static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
        [DllImport("user32.dll")]
        static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);

        public static string RuntimeVersion() {
            string version = Environment.GetEnvironmentVariable("STUB_WEBVIEW_VERSION");
            return string.IsNullOrEmpty(version) ? null : version;
        }

        [DllImport("user32.dll")]
        static extern IntPtr GetThreadDpiAwarenessContext();

        public static void RunEarly(string userDataDir, Action<string> log) {
            bool pmv2 = AreDpiAwarenessContextsEqual(
                GetThreadDpiAwarenessContext(), new IntPtr(-4));
            log("Stub early start pmv2=" + pmv2
                + " sta=" + (System.Threading.Thread.CurrentThread.GetApartmentState()
                    == System.Threading.ApartmentState.STA)
                + " folder=" + System.IO.Directory.Exists(userDataDir)
                + " data=" + userDataDir);
            if (Environment.GetEnvironmentVariable("STUB_WINDOW_MODE") == "fail") {
                throw new InvalidOperationException("stub early failure");
            }
        }

        public static void StopEarly() { }

        public static Form CreateWindow(string url, string userDataDir, string placementPath,
            Icon icon, Func<bool> serverStopped, Action<string> log, Action<string> initFailed) {
            AppStub f = new AppStub();
            f.Text = "AutoClipper Stub Window";
            f.StartPosition = FormStartPosition.Manual;
            f.Location = new Point(-32000, -32000);
            f.Size = new Size(340, 240);
            f.ShowInTaskbar = false;
            Timer timer = new Timer();
            timer.Interval = 200;
            timer.Tick += delegate { if (serverStopped()) { timer.Stop(); f.Close(); } };
            f.Shown += delegate {
                if (Environment.GetEnvironmentVariable("STUB_WINDOW_MODE") == "fail") {
                    initFailed("stub WebView2 failure");
                    f.BeginInvoke(new Action(f.Close));
                    return;
                }
                timer.Start();
                // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2.
                bool pmv2 = AreDpiAwarenessContextsEqual(
                    GetWindowDpiAwarenessContext(f.Handle), new IntPtr(-4));
                log("Stub app window intro=" + (f.Intro ?? "none"));
                log("App window ready (WebView2) hwnd=" + f.Handle.ToInt64() + " pmv2=" + pmv2
                    + " url=" + url + " data=" + userDataDir + " placement=" + placementPath);
            };
            return f;
        }

        public static Form CreateSetupWindow(string url, string userDataDir, string placementPath,
            Icon icon, Func<bool> serverStopped, Action<string> log, Action<string> initFailed,
            Action<string> onWord) {
            return new SetupWindow(url, serverStopped, log, initFailed, onWord);
        }
    }

    class AppStub : QuietForm, ISetupWindow {
        public string Intro;
        public void Send(string json) { }
        public void OpenApp(Func<string> url, string intro) { }
        public void TellApp(string intro) { Intro = intro; }
    }

    // The setup page's side of the conversation, without a page: logs every event and answers it.
    // STUB_SETUP=skip skips the welcome, "fail" breaks on the first error or halfway a download,
    // "close" is closed while it downloads, "skip-close" skips and is closed once setup is over,
    // "double" double-clicks Try again on the first error.
    class SetupWindow : QuietForm, ISetupWindow {
        readonly string _url;
        readonly string _mode = Environment.GetEnvironmentVariable("STUB_SETUP") ?? "";
        readonly Action<string> _log;
        readonly Action<string> _initFailed;
        readonly Action<string> _onWord;
        readonly Func<bool> _serverStopped;
        bool _started;
        bool _done;
        int _errors;

        public SetupWindow(string url, Func<bool> serverStopped, Action<string> log,
            Action<string> initFailed, Action<string> onWord) {
            _url = url;
            _log = log;
            _initFailed = initFailed;
            _onWord = onWord;
            _serverStopped = serverStopped;
            Text = "AutoClipper Stub Setup Window";
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            ShowInTaskbar = false;
            CreateHandle();
            log("Stub setup window url=" + url);
        }

        public void Send(string json) {
            // Like the real window: nothing once it is closed.
            try { BeginInvoke(new Action(delegate { Show(json); })); }
            catch (InvalidOperationException) { }
        }

        void Show(string json) {
            if (_done) return;
            _log("Stub event " + json);
            if (!_started && json.Contains("\"intro\":true")) {
                _onWord(_mode.StartsWith("skip") ? "skip" : "seen");
            }
            _started = true;
            if (_mode == "fail" && !json.Contains("\"percent\":0")) {
                _done = true;
                _initFailed("stub setup failure");
                Close();
            } else if (_mode == "close" && json.Contains("Downloading AutoClipper")) {
                _done = true;
                Close();
            } else if (_mode == "double" && json.Contains("\"event\":\"error\"")) {
                if (++_errors > 1) return;
                _onWord("retry");
                Timer second = new Timer();
                second.Interval = 20;
                second.Tick += delegate { second.Dispose(); _onWord("retry"); };
                second.Start();
            } else if (json.Contains("\"event\":\"error\"")) {
                string retried = Environment.GetEnvironmentVariable("STUB_RETRIED");
                if (string.IsNullOrEmpty(retried)) {
                    _done = true;
                    Close();
                } else {
                    System.IO.File.WriteAllText(retried, "");
                    _onWord("retry");
                }
            } else if (json.Contains("\"event\":\"ready\"")) {
                if (_mode == "skip-close") {
                    _done = true;
                    Close();
                } else {
                    _onWord("continue");
                }
            }
        }

        public void TellApp(string intro) { }

        public void OpenApp(Func<string> url, string intro) {
            BeginInvoke(new Action(delegate {
                Timer timer = new Timer();
                timer.Interval = 200;
                timer.Tick += delegate { if (_serverStopped()) { timer.Stop(); Close(); } };
                timer.Start();
                _log("App window ready (WebView2) hwnd=" + Handle.ToInt64()
                    + " intro=" + (intro ?? "none") + " url=" + url());
            }));
        }
    }
}
"""


def _install_stub_window_host(tmp_path: Path, install_dir: Path) -> None:
    (install_dir / "setup.html").write_text("<!doctype html>", encoding="utf-8")
    source = tmp_path / "StubWindowHost.cs"
    source.write_text(_STUB_WINDOW_HOST_CS, encoding="utf-8")
    out = install_dir / WINDOW_ASSEMBLY
    _compile(
        find_csc(),
        [
            "/nologo",
            "/target:library",
            "/platform:x64",
            f"/out:{out}",
            "/reference:System.Windows.Forms.dll,System.Drawing.dll,"
            f"{install_dir / 'AutoClipper.exe'}",
            str(source),
        ],
        out,
    )


def _dacl_sddl(path: Path) -> str:
    """``path``'s DACL as SDDL, e.g. ``D:P(A;OICI;FA;;;S-1-5-21-...)`` (``P`` = protected)."""
    advapi32 = ctypes.windll.advapi32  # type: ignore[attr-defined]
    kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    descriptor = ctypes.c_void_p()
    dacl_info = 4  # DACL_SECURITY_INFORMATION
    err = advapi32.GetNamedSecurityInfoW(
        ctypes.c_wchar_p(str(path)),
        1,  # SE_FILE_OBJECT
        dacl_info,
        None,
        None,
        None,
        None,
        ctypes.byref(descriptor),
    )
    assert err == 0, f"GetNamedSecurityInfoW failed with {err}"
    text = ctypes.c_wchar_p()
    try:
        ok = advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor, 1, dacl_info, ctypes.byref(text), None
        )
        assert ok, "ConvertSecurityDescriptorToStringSecurityDescriptorW failed"
        sddl = text.value or ""
        kernel32.LocalFree(text)
    finally:
        kernel32.LocalFree(descriptor)
    return sddl


def _current_user_sid() -> str:
    out = subprocess.run(
        ["whoami", "/user", "/fo", "csv", "/nh"], capture_output=True, text=True, check=True
    ).stdout
    return out.strip().rsplit(",", 1)[-1].strip().strip('"')


def _canonical_sid(sid: str) -> str:
    """``sid`` as ``S-1-...``: SDDL writes well-known accounts as aliases (``LA``, ``SY``)."""
    advapi32 = ctypes.windll.advapi32  # type: ignore[attr-defined]
    kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    raw = ctypes.c_void_p()
    assert advapi32.ConvertStringSidToSidW(ctypes.c_wchar_p(sid), ctypes.byref(raw)), sid
    text = ctypes.c_wchar_p()
    try:
        assert advapi32.ConvertSidToStringSidW(raw, ctypes.byref(text)), sid
        canonical = text.value or ""
        kernel32.LocalFree(text)
    finally:
        kernel32.LocalFree(raw)
    return canonical


def _acl_is_current_user_only(path: Path) -> bool:
    """Whether ``path``'s DACL is protected and grants only the current user."""
    sddl = _dacl_sddl(path)
    aces = re.findall(r"\(([^)]*)\)", sddl)
    me = _current_user_sid()
    return (
        sddl.startswith("D:P")
        and len(aces) >= 1
        and all(
            ace.split(";")[0] == "A" and _canonical_sid(ace.split(";")[-1]) == me for ace in aces
        )
    )


def _wait_for_log(log: Path, pattern: str, proc: subprocess.Popen[bytes]) -> re.Match[str]:
    deadline = time.monotonic() + 25.0
    while time.monotonic() < deadline:
        if log.is_file():
            found = re.search(pattern, log.read_text(encoding="utf-8", errors="replace"))
            if found:
                return found
        assert proc.poll() is None, f"launcher exited early with {proc.returncode}"
        time.sleep(0.1)
    raise TimeoutError(f"{pattern!r} never appeared in {log}")


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_launcher_opens_its_own_window_and_stops_servers_when_it_closes(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, browser_exe = _prepare_stub_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    data_dir = tmp_path / "data-own-window"
    launcher_log = data_dir / "logs" / "launcher.log"
    state_file = tmp_path / "browser-state.txt"
    web_port = _free_port()
    env = _launcher_env(tmp_path)
    env["STUB_WEBVIEW_VERSION"] = "1.2.3"
    env["STUB_BROWSER_STATE"] = str(state_file)
    env.pop("AUTOCLIPPER_WINDOW", None)
    cmd = [
        str(launcher_exe),
        "--browser",
        str(browser_exe),
        "--web-port",
        str(web_port),
        "--api-port",
        str(_free_port()),
        "--data-dir",
        str(data_dir),
    ]
    # Someone may have the real AutoClipper open on this PC; then its flag says nothing about ours.
    really_open = _app_is_open()
    # An existing folder with inherited permissions gets locked down too.
    (data_dir / "app-window").mkdir(parents=True)
    assert not _acl_is_current_user_only(data_dir / "app-window"), _dacl_sddl(
        data_dir / "app-window"
    )
    proc = subprocess.Popen(cmd, env=env)
    try:
        ready = _wait_for_log(
            launcher_log,
            r"App window ready \(WebView2\) hwnd=(\d+) pmv2=(\w+) url=(\S+)"
            r" data=(.+) placement=(.+)",
            proc,
        )
        hwnd = int(ready.group(1))
        # Sharp at any scale: the window is per-monitor (v2) DPI aware, set only for its thread.
        assert ready.group(2) == "True"
        assert "App window is per-monitor DPI aware." in launcher_log.read_text(encoding="utf-8")
        # The window signs in like the browser: it opens the launcher's one-time handoff file.
        handoff = Path(url2pathname(urlparse(ready.group(3)).path))
        assert ready.group(3).startswith("file:///")
        assert handoff.name.endswith(".html")
        assert f"http://127.0.0.1:{web_port}" in handoff.read_text(encoding="utf-8")
        assert Path(ready.group(4).strip()) == data_dir / "app-window"
        assert Path(ready.group(5).strip()) == data_dir / "app-window" / "placement.txt"
        log_text = launcher_log.read_text(encoding="utf-8")
        assert "Using AutoClipper's own window (WebView2 runtime 1.2.3)." in log_text
        # WebView2 starts next to the servers, as the window will: same folder, DPI and thread kind.
        early = re.search(r"Stub early start (.+) data=(.+)", log_text)
        assert early is not None
        assert early.group(1) == "pmv2=True sta=True folder=True"
        assert Path(early.group(2).strip()) == data_dir / "app-window"
        assert log_text.index("Stub early start") < log_text.index("Servers ready")
        # The window's profile holds the session cookie: current user only, like edge-profile.
        assert _acl_is_current_user_only(data_dir / "app-window"), _dacl_sddl(
            data_dir / "app-window"
        )
        # A test launch never stops a real installer from running.
        if not really_open:
            assert not _app_is_open()
        # --browser only picks the fallback: the browser never opened.
        assert "App-mode browsers to try" not in log_text
        assert not state_file.exists()

        # A second launch focuses the open window and starts nothing.
        second = subprocess.run(cmd, env=env, timeout=15, check=False)
        assert second.returncode == 0
        assert "Received focus request from second launch." in launcher_log.read_text(
            encoding="utf-8"
        )

        pids = [
            int(m)
            for m in re.findall(
                r"(?:Backend|Web server) pid=(\d+)", launcher_log.read_text(encoding="utf-8")
            )
        ]
        assert len(pids) == 2
        ctypes.windll.user32.PostMessageW(ctypes.c_void_p(hwnd), 0x0010, 0, 0)  # type: ignore[attr-defined]
        assert proc.wait(timeout=15) == 0
        assert "App window closed; stopping servers." in launcher_log.read_text(encoding="utf-8")
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and any(_win_pid_alive(p) for p in pids):
            time.sleep(0.05)
        assert not any(_win_pid_alive(p) for p in pids)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def _open_for_setup(
    tmp_path: Path, launcher_exe: Path, env: dict[str, str]
) -> tuple[subprocess.Popen[bytes], Path]:
    """Open AutoClipper the way a person does, on the install from ``_stub_uv_install``."""
    data_dir = tmp_path / "data-setup-window"
    launcher_log = data_dir / "logs" / "launcher.log"
    launcher_log.unlink(missing_ok=True)
    env.setdefault("STUB_WEBVIEW_VERSION", "1.2.3")
    env["AUTOCLIPPER_WINDOW"] = ""
    env["STUB_BROWSER_STATE"] = str(tmp_path / "browser-state.txt")
    cmd = [str(launcher_exe), "--browser", str(tmp_path / "stub-browser.exe")]
    cmd += ["--web-port", str(_free_port()), "--api-port", str(_free_port())]
    return subprocess.Popen([*cmd, "--data-dir", str(data_dir)], env=env), launcher_log


def _close_window(hwnd: int) -> None:
    ctypes.windll.user32.PostMessageW(ctypes.c_void_p(hwnd), 0x0010, 0, 0)  # type: ignore[attr-defined]


def _setup_events(launcher_log: Path) -> list[dict[str, object]]:
    text = launcher_log.read_text(encoding="utf-8")
    return [json.loads(event) for event in re.findall(r"Stub event (\{.*\})", text)]


_APP_READY = r"App window ready \(WebView2\) hwnd=(\d+) intro=(\w+)"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
@pytest.mark.parametrize(("answer", "intro"), [("", "intro"), ("skip", "skipped")])
def test_windows_first_setup_shows_the_welcome_in_the_apps_own_window(
    tmp_path: Path, answer: str, intro: str
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    env["STUB_SETUP"] = answer
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        ready = _wait_for_log(launcher_log, _APP_READY, proc)
        # The app is told what was seen or skipped, and opens in the same window.
        assert ready.group(2) == intro
        text = launcher_log.read_text(encoding="utf-8")
        assert text.count("Stub setup window url=file:///") == 1
        assert "setup.html" in text
        events = _setup_events(launcher_log)
        assert events[0]["event"] == "progress"
        assert events[0]["intro"] is True
        assert events[-1] == {"event": "ready"}
        progress = [event for event in events if event["event"] == "progress"]
        assert {event["heading"] for event in progress} == {"Getting things ready"}
        assert "Downloading AutoClipper: 0 of 271 MB" in [event["status"] for event in progress]
        assert "App-mode browsers to try" not in text
        _close_window(int(ready.group(1)))
        assert proc.wait(timeout=15) == 0
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_update_has_no_welcome_and_says_it_is_updating(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    # AutoClipper has been open on this PC before: its window has page data.
    (tmp_path / "data-setup-window" / "app-window" / "EBWebView").mkdir(parents=True)
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        ready = _wait_for_log(launcher_log, _APP_READY, proc)
        assert ready.group(2) == "none"
        progress = [e for e in _setup_events(launcher_log) if e["event"] == "progress"]
        assert {event["heading"] for event in progress} == {"Updating AutoClipper"}
        assert not any(event["intro"] for event in progress)
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_setup_error_is_shown_in_the_window_and_tries_again_there(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    env.update(STUB_UV_FAIL="until-retry", STUB_RETRIED=str(tmp_path / "retried"))
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        _wait_for_log(launcher_log, _APP_READY, proc)
        events = _setup_events(launcher_log)
        (error,) = [event for event in events if event["event"] == "error"]
        assert error["heading"] == "Couldn't set up AutoClipper"
        assert (error["action"], error["details"], error["logs"]) == ("retry", True, True)
        # The welcome was over before the error: it doesn't start again.
        after = events[events.index(error) + 1 :]
        assert not any(event.get("intro") for event in after)
        assert "Relaunching" not in launcher_log.read_text(encoding="utf-8")
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_double_click_on_try_again_tries_once(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    env.update(STUB_UV_FAIL="always", STUB_SETUP="double")
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        _wait_for_log(launcher_log, r'(?s)"event":"error".*"event":"error"', proc)
        # The second click was on the first error: this one waits for its own.
        time.sleep(2)
        text = launcher_log.read_text(encoding="utf-8")
        assert text.count("Setting up again from the window.") == 1
        assert _setup_events(launcher_log)[-1]["event"] == "error"
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_app_still_knows_the_welcome_was_skipped_after_closing_before_it_opened(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    proc, launcher_log = _open_for_setup(
        tmp_path, launcher_exe, {**env, "STUB_SETUP": "skip-close"}
    )
    try:
        assert proc.wait(timeout=30) == 0
        assert (install_dir / ".venv" / ".autoclipper-stamp").exists()

        # Nothing is left to set up: the app opens right away, and doesn't greet again.
        proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
        assert (
            _wait_for_log(launcher_log, r"Stub app window intro=(\w+)", proc).group(1) == "skipped"
        )
        assert "Stub setup window" not in launcher_log.read_text(encoding="utf-8")
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_setup_closed_halfway_carries_on_next_time_without_the_welcome(
    tmp_path: Path,
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, {**env, "STUB_SETUP": "close"})
    try:
        assert proc.wait(timeout=30) == 0
        assert "The window was closed during setup." in launcher_log.read_text(encoding="utf-8")
        assert not (install_dir / ".venv" / ".autoclipper-stamp").exists()

        proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
        ready = _wait_for_log(launcher_log, _APP_READY, proc)
        # Still a first setup: only the welcome isn't repeated.
        assert ready.group(2) == "intro"
        events = _setup_events(launcher_log)
        assert events[0]["heading"] == "Getting things ready"
        assert not any(event.get("intro") for event in events)
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_setup_error_closes_without_leaving_anything_running(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    env["STUB_UV_FAIL"] = "always"
    proc, _ = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        assert proc.wait(timeout=30) == 1
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
@pytest.mark.parametrize(
    ("version", "mode"), [("", ""), ("1.2.3", "fail")], ids=["no-runtime", "window-breaks"]
)
def test_windows_setup_uses_the_small_box_and_the_browser_without_its_own_window(
    tmp_path: Path, version: str, mode: str
) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    env.update(STUB_WEBVIEW_VERSION=version, STUB_SETUP=mode)
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    browser_pid = 0
    try:
        ready = _wait_for_log(launcher_log, r"App window ready hwnd=(\d+) pid=(\d+)", proc)
        browser_pid = int(ready.group(2))
        text = launcher_log.read_text(encoding="utf-8")
        assert text.count("Setup finished") == 1
        assert ("Stub setup window" in text) == bool(version)
        _close_window(int(ready.group(1)))
        assert proc.wait(timeout=15) == 0
    finally:
        proc.kill()
        proc.wait(timeout=5)
        if browser_pid and _win_pid_alive(browser_pid):
            subprocess.run(["taskkill", "/F", "/PID", str(browser_pid)], check=False)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
def test_windows_start_that_turns_into_a_repair_moves_to_the_window(tmp_path: Path) -> None:
    install_dir, launcher_exe, env = _stub_uv_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    # Set up once without a window, then break the components behind AutoClipper's back.
    _launch_headless(launcher_exe, env, tmp_path / "data-setup-window")
    (tmp_path / "data-setup-window" / "app-window" / "EBWebView").mkdir(parents=True)
    _break_components(tmp_path, install_dir)
    proc, launcher_log = _open_for_setup(tmp_path, launcher_exe, env)
    try:
        _wait_for_log(launcher_log, _APP_READY, proc)
        text = launcher_log.read_text(encoding="utf-8")
        assert text.index("repairing it") < text.index("Stub setup window")
        progress = [e for e in _setup_events(launcher_log) if e["event"] == "progress"]
        assert {event["heading"] for event in progress} == {"Updating AutoClipper"}
    finally:
        proc.kill()
        proc.wait(timeout=5)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows launcher integration runs on Windows")
@pytest.mark.parametrize(
    ("webview_version", "window_mode", "window_setting", "reason"),
    [
        ("", "", "", "the WebView2 runtime isn't installed"),
        ("1.2.3", "fail", "", "couldn't show the app (stub WebView2 failure)"),
        ("1.2.3", "", "browser", "AUTOCLIPPER_WINDOW=browser"),
    ],
    ids=["no-runtime", "webview2-fails", "browser-chosen"],
)
def test_windows_launcher_falls_back_to_the_browser_app_window(
    tmp_path: Path, webview_version: str, window_mode: str, window_setting: str, reason: str
) -> None:
    install_dir, launcher_exe, browser_exe = _prepare_stub_install(tmp_path)
    _install_stub_window_host(tmp_path, install_dir)
    data_dir = tmp_path / "data-fallback"
    launcher_log = data_dir / "logs" / "launcher.log"
    state_file = tmp_path / "browser-state.txt"
    env = _launcher_env(tmp_path)
    env["STUB_WEBVIEW_VERSION"] = webview_version
    env["STUB_WINDOW_MODE"] = window_mode
    env["AUTOCLIPPER_WINDOW"] = window_setting
    env["STUB_BROWSER_STATE"] = str(state_file)
    proc = subprocess.Popen(
        [
            str(launcher_exe),
            "--browser",
            str(browser_exe),
            "--web-port",
            str(_free_port()),
            "--api-port",
            str(_free_port()),
            "--data-dir",
            str(data_dir),
        ],
        env=env,
    )
    browser_pid = 0
    try:
        ready = _wait_for_log(launcher_log, r"App window ready hwnd=(\d+) pid=(\d+)", proc)
        hwnd, browser_pid = int(ready.group(1)), int(ready.group(2))
        log_text = launcher_log.read_text(encoding="utf-8")
        assert reason in log_text
        assert "App window ready (WebView2)" not in log_text
        ctypes.windll.user32.PostMessageW(ctypes.c_void_p(hwnd), 0x0010, 0, 0)  # type: ignore[attr-defined]
        assert proc.wait(timeout=15) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        if browser_pid and _win_pid_alive(browser_pid):
            subprocess.run(["taskkill", "/F", "/PID", str(browser_pid)], check=False)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows stale browser cleanup runs on Windows")
def test_windows_launcher_clears_stale_browser_without_record_and_spares_other_effective_profile(
    tmp_path: Path,
) -> None:
    _, launcher_exe, browser_exe = _prepare_stub_install(tmp_path)
    data_dir = tmp_path / "data-missing-record"
    profile_dir = data_dir / "edge-profile"
    other_profile = tmp_path / "other-browser-profile"
    other_profile.mkdir(parents=True, exist_ok=True)
    state_file = tmp_path / "missing-record-browser-state.txt"
    launcher_log = data_dir / "logs" / "launcher.log"

    # Compute the exact user-private state file path so we can remove it before restarting.
    norm_data = str(data_dir.resolve()).rstrip("\\/").lower()
    instance_key = hashlib.sha256(norm_data.encode("utf-8")).hexdigest()[:16]
    env = _launcher_env(tmp_path)
    env["STUB_BROWSER_STATE"] = str(state_file)
    local_app_data = Path(env["LOCALAPPDATA"])
    record_path = local_app_data / "AutoClipper" / "state" / f"browser-{instance_key}.txt"
    cmd = [
        str(launcher_exe),
        "--browser",
        str(browser_exe),
        "--web-port",
        str(_free_port()),
        "--api-port",
        str(_free_port()),
        "--data-dir",
        str(data_dir),
    ]

    user32 = ctypes.windll.user32  # type: ignore[attr-defined]
    wm_close = 0x0010

    def _wait_tracked(prev_pid: int | None = None) -> tuple[int, int]:
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            if state_file.is_file() and launcher_log.is_file():
                raw = state_file.read_text(encoding="utf-8").strip()
                if "," in raw:
                    h_str, p_str = raw.split(",", 1)
                    hwnd_val, pid_val = int(h_str), int(p_str)
                    marker = f"App window ready hwnd={hwnd_val} pid={pid_val}"
                    if (
                        pid_val != prev_pid
                        and _win_pid_alive(pid_val)
                        and marker in launcher_log.read_text(encoding="utf-8")
                    ):
                        return hwnd_val, pid_val
            time.sleep(0.1)
        raise TimeoutError("Stub browser window was not tracked in time.")

    proc1 = subprocess.Popen(cmd, env=env)
    browser_pid1 = 0
    decoys: list[subprocess.Popen[bytes]] = []
    try:
        _, browser_pid1 = _wait_tracked()
        # Confirm the browser record lives in the user-private state folder, not inside data_dir.
        assert record_path.is_file()
        assert not (data_dir / "browser-session.txt").exists()

        # Force-kill launcher and DELETE the saved session record (forces WMI fallback scan).
        proc1.kill()
        proc1.wait(timeout=5)
        assert _win_pid_alive(browser_pid1)
        record_path.unlink()

        # Start decoys of the SAME browser binary covering:
        # - malformed path (must skip only that process without aborting the scan!),
        # - conflicting duplicate switches,
        # - single-dash and slash aliases,
        # - drive-relative and current-drive-relative paths.
        decoy_env = dict(env)
        decoy_env.pop("STUB_BROWSER_STATE", None)
        decoy_arg_lists = [
            [r"--user-data-dir=C:\bad<>|path"],
            [f"--user-data-dir={profile_dir}", f"--user-data-dir={other_profile}"],
            [f"-user-data-dir={profile_dir}"],
            [f"/user-data-dir={profile_dir}"],
            ["--user-data-dir=C:edge-profile"],
            [r"--user-data-dir=\edge-profile"],
        ]
        for decoy_args in decoy_arg_lists:
            decoys.append(subprocess.Popen([str(browser_exe), *decoy_args], env=decoy_env))
        time.sleep(0.6)
        assert all(d.poll() is None for d in decoys)

        # Relaunch: kill stale browser_pid1 via UTC-converted WMI time while sparing all decoys.
        state_file.unlink(missing_ok=True)
        proc2 = subprocess.Popen(cmd, env=env)
        try:
            hwnd2, browser_pid2 = _wait_tracked(prev_pid=browser_pid1)
            assert not _win_pid_alive(browser_pid1), (
                "Stale browser must be cleared via WMI scan even when record is missing "
                "and a malformed-path process is present in the same scan"
            )
            for idx, d in enumerate(decoys):
                assert d.poll() is None, f"Decoy {idx} ({decoy_arg_lists[idx]}) must survive"
            assert browser_pid2 != browser_pid1

            user32.PostMessageW(ctypes.c_void_p(hwnd2), wm_close, 0, 0)
            assert proc2.wait(timeout=15) == 0
            for idx, d in enumerate(decoys):
                assert d.poll() is None, f"Decoy {idx} ({decoy_arg_lists[idx]}) died on shutdown"
        finally:
            if proc2.poll() is None:
                proc2.kill()
                proc2.wait(timeout=5)
    finally:
        if proc1.poll() is None:
            proc1.kill()
            proc1.wait(timeout=5)
        if browser_pid1 and _win_pid_alive(browser_pid1):
            subprocess.run(["taskkill", "/F", "/PID", str(browser_pid1)], check=False)
        for d in decoys:
            if d.poll() is None:
                d.kill()
                d.wait(timeout=5)
        record_path.unlink(missing_ok=True)
