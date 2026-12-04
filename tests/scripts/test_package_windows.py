import subprocess
from pathlib import Path
from zipfile import ZipFile

import pytest
from package_windows import FILES, ROOT_FILES, build_windows_zip

RUNTIME_FILES = {
    "src/autoclipper/__init__.py",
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
    "web/src/.env.local",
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
    for name in set(FILES) | ROOT_FILES.keys() | RUNTIME_FILES | EXCLUDED_FILES:
        target = repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"committed\n")
    _commit(repo)
    return repo


def test_windows_zip_contains_only_committed_runtime_files(
    package_repo: Path, tmp_path: Path
) -> None:
    (package_repo / ".env.example").write_bytes(b"TWITCH_CLIENT_SECRET=local-change\n")
    (package_repo / "web/src/app/untracked.tsx").write_bytes(b"untracked\n")
    path = build_windows_zip(package_repo, "v0.1.0-rc.1", tmp_path / "out")

    assert path.name == "AutoClipper-0.1.0-rc.1-windows.zip"
    with ZipFile(path) as archive:
        assert set(archive.namelist()) == set(FILES) | set(ROOT_FILES.values()) | RUNTIME_FILES
        assert archive.read(".env.example") == b"committed\n"
        assert archive.read("AutoClipper.cmd") == b"committed\r\n"
        assert archive.read("scripts/demo.ps1") == b"committed\r\n"


def test_windows_zip_rejects_credentials_in_committed_template(
    package_repo: Path, tmp_path: Path
) -> None:
    (package_repo / ".env.example").write_bytes(b"TWITCH_CLIENT_SECRET=example-value\n")
    _commit(package_repo)
    with pytest.raises(ValueError, match=r"Leave TWITCH_CLIENT_SECRET empty"):
        build_windows_zip(package_repo, "v0.1.0", tmp_path)


def test_windows_zip_rejects_version_with_path_separators(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="Expected a version"):
        build_windows_zip(tmp_path, "../v0.1.0", tmp_path)
