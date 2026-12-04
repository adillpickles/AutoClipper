import hashlib
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import pytest
from package_windows import (
    APP_FILES,
    INNO_SCRIPT,
    INSTALLER_FILENAME,
    LAUNCHER_SOURCES,
    ROOT_FILES,
    WEB_FILES,
    PinnedDownload,
    assemble_standalone_web,
    build_windows_installer,
    ensure_pinned_download,
    export_web_sources,
    extract_zip_member,
    find_csc,
    parse_version,
    stage_app_sources,
)

PYTHON_RUNTIME_FILES = {
    "src/autoclipper/__init__.py",
    "src/autoclipper/cli.py",
}
WEB_RUNTIME_FILES = {
    "web/public/layouts/fill.webp",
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
    _commit(repo)
    return repo


def test_parse_version_accepts_semver_and_rejects_traversal() -> None:
    assert parse_version("v0.1.0") == "0.1.0"
    assert parse_version("0.2.3-rc.1") == "0.2.3-rc.1"
    with pytest.raises(ValueError, match="Expected a version"):
        parse_version("../v0.1.0")


def test_package_manifest_paths_exist_in_repository() -> None:
    repo = Path(__file__).resolve().parents[2]
    for rel in (*APP_FILES, *ROOT_FILES, *LAUNCHER_SOURCES, INNO_SCRIPT, *WEB_FILES):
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
        | {"app/version.txt"}
        | set(ROOT_FILES.values())
    )
    assert staged_files == expected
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
        csc_path=fake_csc,
        iscc_path=fake_iscc,
    )

    assert installer == out_dir / INSTALLER_FILENAME
    assert installer.read_bytes() == b"MZ-setup"
    assert len(observed_cmds) == 2
    assert observed_cmds[0][0] == str(fake_csc)
    assert "/target:winexe" in observed_cmds[0]
    assert observed_cmds[1][0] == str(fake_iscc)
    assert "/DAppVersion=0.2.0" in observed_cmds[1]


@pytest.mark.skipif(sys.platform != "win32", reason="C# launcher compilation runs on Windows")
def test_windows_launcher_compiles_and_passes_csharp_unit_tests(tmp_path: Path) -> None:
    repo = Path(__file__).resolve().parents[2]
    csc = find_csc()

    # Verify the full GUI launcher compiles cleanly with warnings as errors.
    launcher_exe = tmp_path / "AutoClipper.exe"
    subprocess.run(
        [
            str(csc),
            "/nologo",
            "/target:winexe",
            "/optimize+",
            "/platform:x64",
            "/warnaserror+",
            f"/win32icon:{repo / 'packaging/windows/AutoClipper.ico'}",
            f"/out:{launcher_exe}",
            "/reference:System.Windows.Forms.dll,System.Drawing.dll,System.Core.dll",
            *(str(repo / src) for src in LAUNCHER_SOURCES),
        ],
        check=True,
    )
    assert launcher_exe.is_file()

    # Compile and execute the C# unit test suite for LauncherLogic.
    test_exe = tmp_path / "LauncherTests.exe"
    subprocess.run(
        [
            str(csc),
            "/nologo",
            "/target:exe",
            "/optimize+",
            "/platform:x64",
            "/warnaserror+",
            f"/out:{test_exe}",
            "/reference:System.Core.dll",
            str(repo / "packaging/windows/launcher/LauncherLogic.cs"),
            str(repo / "packaging/windows/launcher/LauncherTests.cs"),
        ],
        check=True,
    )
    result = subprocess.run([str(test_exe)], capture_output=True, text=True, check=True)
    assert "0 failed" in result.stdout
