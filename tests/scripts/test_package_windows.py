import subprocess
from pathlib import Path
from zipfile import ZipFile

import pytest
from package_windows import FILES, ROOT_FILES, build_windows_zip


def test_windows_zip_contains_only_committed_runtime_files(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "--quiet"], cwd=repo, check=True)
    subprocess.run(["git", "config", "core.autocrlf", "false"], cwd=repo, check=True)

    runtime_files = {
        "src/autoclipper/__init__.py",
        "web/public/layouts/fill.webp",
        "web/src/app/page.tsx",
        "web/src/lib/api/fixtures/result-example.json",
    }
    excluded_files = {
        ".env",
        "artifacts/export.mp4",
        "data/input.mp4",
        "notes/demo.md",
        "site/index.html",
        "tests/test_app.py",
        "web/node_modules/example/index.js",
        "web/src/.env.local",
        "web/src/app/page.test.tsx",
        "web/src/notes/private.json",
    }
    for name in set(FILES) | ROOT_FILES.keys() | runtime_files | excluded_files:
        target = repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"committed\n")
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

    (repo / ".env.example").write_bytes(b"local changes\n")
    (repo / "web/src/app/untracked.tsx").write_bytes(b"untracked\n")
    path = build_windows_zip(repo, "v0.1.0-rc.1", tmp_path / "out")

    assert path.name == "AutoClipper-0.1.0-rc.1-windows.zip"
    with ZipFile(path) as archive:
        assert set(archive.namelist()) == set(FILES) | set(ROOT_FILES.values()) | runtime_files
        assert archive.read(".env.example") == b"committed\n"
        assert archive.read("AutoClipper.cmd") == b"committed\r\n"
        assert archive.read("scripts/demo.ps1") == b"committed\r\n"


def test_windows_zip_rejects_version_with_path_separators(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="Expected a version"):
        build_windows_zip(tmp_path, "../v0.1.0", tmp_path)
