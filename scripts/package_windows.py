"""Build the Windows download from the committed runtime files at HEAD."""

import argparse
import io
import re
import subprocess
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

FILES = (
    ".env.example",
    ".python-version",
    "LICENSE",
    "README.md",
    "configs/channels.yaml",
    "configs/lexicon.yaml",
    "configs/ranking.yaml",
    "configs/speech_keywords.yaml",
    "pyproject.toml",
    "scripts/demo.ps1",
    "uv.lock",
    "web/.nvmrc",
    "web/next.config.ts",
    "web/package-lock.json",
    "web/package.json",
    "web/tsconfig.json",
)
RUNTIME_TREES = {
    "src/autoclipper": {".py", ".html"},
    "web/public": {".ico", ".jpg", ".png", ".svg", ".webp"},
    "web/src": {".css", ".json", ".svg", ".ts", ".tsx"},
}
ROOT_FILES = {
    "packaging/windows/AutoClipper.cmd": "AutoClipper.cmd",
    "packaging/windows/README.txt": "README.txt",
    "packaging/windows/start-windows.ps1": "scripts/start-windows.ps1",
}
EXCLUDED_DIRS = {"artifacts", "data", "node_modules", "notes", "tests", "__pycache__"}
VERSION = re.compile(r"v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)")
PRIVATE_SETTINGS = {
    "TWITCH_CLIENT_ID",
    "TWITCH_CLIENT_SECRET",
    "AUTOCLIPPER_CHAT_HASH_SALT",
    "AUTOCLIPPER_TITLE_LLM_API_KEY",
}


def _runtime_file(name: str) -> bool:
    path = PurePosixPath(name)
    for tree, suffixes in RUNTIME_TREES.items():
        if path.is_relative_to(tree):
            relative = path.relative_to(tree)
            return (
                all(not part.startswith(".") for part in relative.parts)
                and EXCLUDED_DIRS.isdisjoint(part.lower() for part in relative.parts)
                and path.suffix in suffixes
                and ".test." not in path.name
            )
    return False


def build_windows_zip(repo: Path, version: str, output_dir: Path) -> Path:
    """Write the source-only Windows ZIP for a version such as v0.1.0."""
    matched = VERSION.fullmatch(version)
    if not matched:
        raise ValueError("Expected a version like v0.1.0 or v0.1.0-rc.1.")

    # Reading Git objects keeps local credentials, build output and edits out of the release.
    archive = subprocess.run(
        ["git", "archive", "--format=zip", "HEAD", "--", *FILES, *ROOT_FILES, *RUNTIME_TREES],
        cwd=repo,
        check=True,
        stdout=subprocess.PIPE,
    )
    package = io.BytesIO()
    with (
        ZipFile(io.BytesIO(archive.stdout)) as source,
        ZipFile(package, "w", compression=ZIP_DEFLATED) as output,
    ):
        for entry in source.infolist():
            name = entry.filename
            if entry.is_dir() or (
                name not in FILES and name not in ROOT_FILES and not _runtime_file(name)
            ):
                continue
            target = ZipInfo(ROOT_FILES.get(name, name), entry.date_time)
            contents = source.read(entry)
            if name == ".env.example":
                for line in contents.decode("utf-8-sig").splitlines():
                    key, _, value = line.strip().removeprefix("export ").partition("=")
                    if key.strip().upper() in PRIVATE_SETTINGS and value.strip():
                        raise ValueError(
                            f"Leave {key.strip()} empty in the committed .env.example."
                        )
            if name.endswith((".cmd", ".ps1")):
                # Git stores Windows scripts with LF. Restore the checkout's CRLF endings.
                contents = contents.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            output.writestr(target, contents, compress_type=ZIP_DEFLATED)

    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / f"AutoClipper-{matched[1]}-windows.zip"
    path.write_bytes(package.getvalue())
    return path


def main() -> None:
    """Package the committed files in this checkout."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="Release version, e.g. v0.1.0")
    parser.add_argument("--output-dir", type=Path, default=Path("dist"))
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    print(build_windows_zip(repo, args.version, args.output_dir))


if __name__ == "__main__":
    main()
