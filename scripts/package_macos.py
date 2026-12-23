"""Build AutoClipper.app and AutoClipper.dmg from committed files at HEAD, on a Mac.

Run ``bash scripts/build_mac_app.sh``, which brings the Python and uv this needs. The app is for
the chip of the Mac that builds it.
"""

import argparse
import hashlib
import os
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

from package_windows import (
    NODE_VERSION,
    UV_VERSION,
    PinnedDownload,
    WheelTarget,
    build_standalone_web,
    ensure_pinned_download,
    parse_version,
    stage_app_sources,
)

APP_NAME = "AutoClipper"
BUNDLE_ID = "io.github.adillpickles.autoclipper"
# The oldest macOS that all packages have wheels for (PyAV, ONNX Runtime and OpenCV set it).
MINIMUM_MACOS = "14.0"

PYTHON_VERSION = "3.12.16"
PYTHON_RELEASE = "20261215"
# Parts of Python the app never uses.
PYTHON_LEFT_OUT = (
    "python/include",
    "python/share",
    "python/lib/python3.12/idlelib",
    "python/lib/python3.12/test",
)

# Copied into the app. The setup page is the Windows app's too.
RESOURCE_FILES = (
    "packaging/macos/AutoClipper.icns",
    "packaging/macos/mac_launcher.py",
    "packaging/setup.html",
)
WINDOW_SOURCES = (
    "packaging/macos/AppWindow.swift",
    "packaging/macos/AutoClipperApp.swift",
    "packaging/macos/WebPage.swift",
)


@dataclass(frozen=True, slots=True)
class MacChip:
    """The pinned downloads and wheel names for one kind of Mac."""

    machine: str
    uv: PinnedDownload
    node: PinnedDownload
    python: PinnedDownload

    @property
    def target(self) -> WheelTarget:
        """What ``uv sync`` picks packages for on this Mac."""
        return WheelTarget(
            markers={
                "sys_platform": "darwin",
                "platform_system": "Darwin",
                "platform_machine": self.machine,
                "os_name": "posix",
                "implementation_name": "cpython",
                "platform_python_implementation": "CPython",
            },
            platform_tag=re.compile(rf"macosx_1[0-4]_\d+_({self.machine}|universal2)"),
        )


def _chip(machine: str, triple: str, node_name: str, *, uv: str, node: str, python: str) -> MacChip:
    build = f"cpython-{PYTHON_VERSION}%2B{PYTHON_RELEASE}-{triple}-install_only_stripped.tar.gz"
    return MacChip(
        machine=machine,
        uv=PinnedDownload(
            "uv",
            UV_VERSION,
            f"https://github.com/astral-sh/uv/releases/download/{UV_VERSION}/uv-{triple}.tar.gz",
            uv,
        ),
        node=PinnedDownload(
            "node",
            NODE_VERSION,
            f"https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-{node_name}.tar.gz",
            node,
        ),
        python=PinnedDownload(
            "python",
            PYTHON_VERSION,
            "https://github.com/astral-sh/python-build-standalone/releases/download/"
            f"{PYTHON_RELEASE}/{build}",
            python,
        ),
    )


CHIPS = {
    "arm64": _chip(
        "arm64",
        "aarch64-apple-darwin",
        "darwin-arm64",
        uv="cfe454573412ff7380d15fc7dae5997ab53ffce72fce0a78e91ddbc84001acd2",
        node="fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
        python="608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255",
    ),
    "x86_64": _chip(
        "x86_64",
        "x86_64-apple-darwin",
        "darwin-x64",
        uv="bb7b805bdcf3d0bc8c74ceb94569e6b3e8aa35bd492acdbb9d46bf46d9d4ff6b",
        node="fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
        python="c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995",
    ),
}


def info_plist(version: str) -> dict[str, Any]:
    """The bundle's Info.plist."""
    numbers = re.split(r"[-+]", version)[0]  # macOS wants 1.2.3, without "-rc.1".
    files = "AutoClipper saves clips to folders you choose and opens videos you pick."
    return {
        "CFBundleName": APP_NAME,
        "CFBundleDisplayName": APP_NAME,
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleExecutable": APP_NAME,
        "CFBundleIconFile": APP_NAME,
        "CFBundlePackageType": "APPL",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleDevelopmentRegion": "en",
        "CFBundleShortVersionString": numbers,
        "CFBundleVersion": numbers,
        "LSMinimumSystemVersion": MINIMUM_MACOS,
        "LSApplicationCategoryType": "public.app-category.video",
        "NSPrincipalClass": "NSApplication",
        "NSHighResolutionCapable": True,
        # The window shows AutoClipper's own servers on this Mac over plain HTTP. macOS 14 blocks
        # that for IP addresses unless they're named.
        "NSAppTransportSecurity": {
            "NSAllowsLocalNetworking": True,
            "NSAllowsArbitraryLoadsInWebContent": True,
            "NSExceptionDomains": {"127.0.0.1": {"NSExceptionAllowsInsecureHTTPLoads": True}},
        },
        # The words in macOS' question when AutoClipper first uses one of these places.
        "NSDownloadsFolderUsageDescription": files,
        "NSDesktopFolderUsageDescription": files,
        "NSDocumentsFolderUsageDescription": files,
        "NSRemovableVolumesUsageDescription": files,
        "NSNetworkVolumesUsageDescription": files,
    }


def extract_archive(
    archive: Path, dest: Path, wanted: Callable[[str], bool] = lambda _: True
) -> None:
    """Unpack the members of a ``.tar.gz`` whose path is `wanted`, links and modes included."""
    with tarfile.open(archive) as tar:
        members = [member for member in tar if wanted(member.name)]
        tar.extractall(dest, members=members, filter="tar")


def _part_of_python(name: str) -> bool:
    path = PurePosixPath(name)
    return not any(path.is_relative_to(left_out) for left_out in PYTHON_LEFT_OUT)


def stage_runtimes(chip: MacChip, resources: Path, work_dir: Path, cache_dir: Path) -> Path:
    """Put uv, Node.js and Python into the bundle. Returns the folder with ``node`` and ``npm``."""
    uv_dir = work_dir / "uv"
    extract_archive(ensure_pinned_download(chip.uv, cache_dir), uv_dir)
    (resources / "uv").mkdir(parents=True)
    shutil.copy2(next(uv_dir.glob("*/uv")), resources / "uv" / "uv")

    node_dir = work_dir / "node"
    extract_archive(ensure_pinned_download(chip.node, cache_dir), node_dir)
    node_root = next(node_dir.iterdir())
    (resources / "node").mkdir()
    shutil.copy2(node_root / "bin" / "node", resources / "node" / "node")
    shutil.copy2(node_root / "LICENSE", resources / "node" / "LICENSE")

    python = ensure_pinned_download(chip.python, cache_dir)
    extract_archive(python, resources, _part_of_python)
    write_id(resources / "python-id.txt", chip.python.sha256)
    return node_root / "bin"


def write_id(path: Path, value: str) -> None:
    """Write one of the ids mac_launcher.py compares to see what changed."""
    path.write_text(f"{value}\n", encoding="utf-8", newline="\n")


def folder_id(folder: Path) -> str:
    """A hash of every file's path and contents."""
    digest = hashlib.sha256()
    for path in sorted(path for path in folder.rglob("*") if path.is_file()):
        contents = path.read_bytes()
        digest.update(f"{path.relative_to(folder).as_posix()}|{len(contents)}|".encode())
        digest.update(contents)
    return digest.hexdigest()


def export_sources(repo: Path, dest: Path) -> None:
    """Export the committed files the window and the launcher are made of."""
    archive = dest / "macos.tar"
    dest.mkdir(parents=True)
    command = ["git", "archive", "--format=tar", f"--output={archive}", "HEAD", "--"]
    subprocess.run([*command, *RESOURCE_FILES, *WINDOW_SOURCES], cwd=repo, check=True)
    extract_archive(archive, dest)


def swift_command(chip: MacChip, sources: Sequence[Path], output: Path) -> list[str]:
    """Compile the window with the Command Line Tools."""
    return [
        "xcrun",
        "--sdk",
        "macosx",
        "swiftc",
        "-parse-as-library",
        "-swift-version",
        "5",
        "-O",
        "-target",
        f"{chip.machine}-apple-macosx{MINIMUM_MACOS}",
        *map(str, sources),
        "-o",
        str(output),
    ]


def sign_command(app: Path) -> list[str]:
    """Sign the bundle without a certificate, which Apple silicon needs to run it at all.

    No ``--deep``: uv, Node.js and Python are data to the signature, and keep their own.
    """
    return ["codesign", "--force", "--sign", "-", str(app)]


def dmg_command(folder: Path, dmg: Path) -> list[str]:
    """Make a compressed disk image of `folder`."""
    return [
        *("hdiutil", "create", "-volname", APP_NAME, "-srcfolder", str(folder)),
        *("-format", "UDZO", "-ov", str(dmg)),
    ]


def build_app(repo: Path, version: str, chip: MacChip, work_dir: Path, cache_dir: Path) -> Path:
    """Assemble, compile and sign ``AutoClipper.app`` in `work_dir`."""
    contents = work_dir / f"{APP_NAME}.app" / "Contents"
    resources = contents / "Resources"
    resources.mkdir(parents=True)
    (contents / "MacOS").mkdir()

    step("Collecting AutoClipper's files")
    stage_app_sources(
        repo, version, resources, root_files={"LICENSE": "LICENSE"}, target=chip.target
    )
    sources = work_dir / "sources"
    export_sources(repo, sources)
    for name in RESOURCE_FILES:
        shutil.copy2(sources / name, resources)
    (contents / "Info.plist").write_bytes(plistlib.dumps(info_plist(version)))

    step("Downloading uv, Node.js and Python")
    node_bin = stage_runtimes(chip, resources, work_dir, cache_dir)

    step("Building the web app (a few minutes)")
    os.environ["PATH"] = f"{node_bin}{os.pathsep}{os.environ['PATH']}"
    build_standalone_web(repo, work_dir, resources / "app" / "web")
    write_id(resources / "build-id.txt", folder_id(resources / "app"))

    step("Compiling the window")
    executable = contents / "MacOS" / APP_NAME
    window = [sources / name for name in WINDOW_SOURCES]
    subprocess.run(swift_command(chip, window, executable), check=True)

    step("Signing")
    app = contents.parent
    subprocess.run(sign_command(app), check=True)
    subprocess.run(["codesign", "--verify", "--strict", str(app)], check=True)
    return app


def step(message: str) -> None:
    """Say what the build is doing."""
    print(f"==> {message}...", flush=True)


def main() -> None:
    """Build the app and the disk image into the output folder."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="Such as 0.2.0. Default: the one in pyproject.toml.")
    parser.add_argument("--output-dir", type=Path, default=Path("dist"))
    parser.add_argument("--cache-dir", type=Path, required=True)
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("the Mac app can only be built on a Mac.")

    repo = Path(__file__).resolve().parents[1]
    project = tomllib.loads((repo / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    version = parse_version(args.version or project["version"])
    changed = subprocess.run(
        ["git", "status", "--porcelain"], cwd=repo, check=True, capture_output=True
    )
    if changed.stdout:
        print("Note: changes that aren't committed are left out of the app.")

    output_dir = args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    app = output_dir / f"{APP_NAME}.app"
    dmg = output_dir / f"{APP_NAME}.dmg"
    # Not in the output folder: iCloud marks files in Documents, and codesign refuses the marks.
    with tempfile.TemporaryDirectory(prefix="autoclipper-mac-") as temp:
        work_dir = Path(temp)
        built = build_app(repo, version, CHIPS[platform.machine()], work_dir, args.cache_dir)
        if app.exists():
            shutil.rmtree(app)
        shutil.copytree(built, app, symlinks=True)
        print(f"Built {app}", flush=True)

        step("Making the disk image")
        image = work_dir / "image"
        image.mkdir()
        built.rename(image / built.name)
        (image / "Applications").symlink_to("/Applications")
        subprocess.run(dmg_command(image, dmg), check=True)
        print(f"Built {dmg} ({dmg.stat().st_size / 1024**2:.0f} MB)")


if __name__ == "__main__":
    main()
