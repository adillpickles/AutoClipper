"""What scripts/package_macos.py and scripts/build_mac_app.sh put into the Mac app. The steps that
need a Mac (swiftc, codesign, hdiutil) are only checked as commands."""

import io
import plistlib
import re
import subprocess
import sys
import tarfile
from pathlib import Path

import package_macos
import pytest
from package_macos import CHIPS, MINIMUM_MACOS, MacChip
from package_windows import (
    NODE_VERSION,
    UV_VERSION,
    WINDOWS_TARGET,
    expected_download_bytes,
    stage_app_sources,
)

REPO = Path(__file__).parents[2]
CHIP = pytest.mark.parametrize("chip", CHIPS.values(), ids=CHIPS)


def test_the_build_script_downloads_the_uv_that_goes_into_the_app() -> None:
    script = (REPO / "scripts" / "build_mac_app.sh").read_text(encoding="utf-8")

    assert f'UV_VERSION="{UV_VERSION}"' in script
    assert f'UV_SHA256_ARM64="{CHIPS["arm64"].uv.sha256}"' in script
    assert f'UV_SHA256_X86_64="{CHIPS["x86_64"].uv.sha256}"' in script
    assert f"-ge {MINIMUM_MACOS.partition('.')[0]} ]" in script


@CHIP
def test_every_download_is_pinned_for_its_own_chip(chip: MacChip) -> None:
    names = {"arm64": ("aarch64", "arm64"), "x86_64": ("x86_64", "x64")}[chip.machine]
    for download in (chip.uv, chip.node, chip.python):
        assert re.fullmatch(r"[0-9a-f]{64}", download.sha256)
        assert download.url.startswith("https://")
        assert any(name in download.url for name in names)
        assert "darwin" in download.url
    assert NODE_VERSION in chip.node.url
    pinned = (REPO / ".python-version").read_text(encoding="utf-8").strip()
    assert chip.python.version.startswith(pinned)


@CHIP
def test_setup_knows_how_much_it_downloads_on_each_chip(chip: MacChip) -> None:
    """This also fails when a package has nothing to install on the oldest supported macOS."""
    lock = (REPO / "uv.lock").read_text(encoding="utf-8")

    size = expected_download_bytes(lock, target=chip.target)

    assert 100 * 1024**2 < size < 600 * 1024**2
    assert size != expected_download_bytes(lock, target=WINDOWS_TARGET)
    assert expected_download_bytes(lock, extras=(), target=chip.target) < size


def test_the_window_may_open_autoclippers_own_servers() -> None:
    plist = plistlib.loads(plistlib.dumps(package_macos.info_plist("0.2.0-rc.1+5")))

    assert plist["CFBundleShortVersionString"] == "0.2.0"
    assert plist["LSMinimumSystemVersion"] == MINIMUM_MACOS
    transport = plist["NSAppTransportSecurity"]
    assert transport["NSExceptionDomains"]["127.0.0.1"]["NSExceptionAllowsInsecureHTTPLoads"]
    assert "NSAllowsArbitraryLoads" not in transport
    for file in package_macos.RESOURCE_FILES:
        assert (REPO / file).is_file()
    icon = f"packaging/macos/{plist['CFBundleIconFile']}.icns"
    assert icon in package_macos.RESOURCE_FILES


@CHIP
def test_the_mac_steps_target_the_chip_and_sign_without_an_account(chip: MacChip) -> None:
    compile_command = package_macos.swift_command(
        chip, [Path("a.swift"), Path("b.swift")], Path("out")
    )
    assert f"{chip.machine}-apple-macosx{MINIMUM_MACOS}" in compile_command
    # Newer language modes turn warnings into errors on some Xcode versions.
    assert compile_command[compile_command.index("-swift-version") + 1] == "5"
    assert "-parse-as-library" in compile_command
    assert {"a.swift", "b.swift"} <= set(compile_command)
    assert package_macos.sign_command(Path("A.app"))[2:4] == ["--sign", "-"]
    assert "UDZO" in package_macos.dmg_command(Path("image"), Path("A.dmg"))


def test_unpacking_leaves_out_what_the_app_never_uses(tmp_path: Path) -> None:
    archive = tmp_path / "python.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        for name in ("bin/python3.12", "include/Python.h", "lib/python3.12/test/x.py", "lib/os.py"):
            info = tarfile.TarInfo(f"python/{name}")
            info.size, info.mode = 1, 0o755
            tar.addfile(info, io.BytesIO(b"x"))

    package_macos.extract_archive(archive, tmp_path / "out", package_macos._part_of_python)

    out = tmp_path / "out" / "python"
    files = {path.relative_to(out).as_posix() for path in out.rglob("*") if path.is_file()}
    assert files == {"bin/python3.12", "lib/os.py"}
    if sys.platform != "win32":
        assert (out / "bin" / "python3.12").stat().st_mode & 0o111


def test_a_changed_file_changes_the_build_id(tmp_path: Path) -> None:
    (tmp_path / "a").mkdir()
    (tmp_path / "a" / "b.py").write_text("1")
    first = package_macos.folder_id(tmp_path)
    assert package_macos.folder_id(tmp_path) == first

    (tmp_path / "a" / "b.py").write_text("2")
    assert package_macos.folder_id(tmp_path) != first


def test_the_app_gets_the_committed_sources_the_launcher_needs(tmp_path: Path) -> None:
    sources = tmp_path / "sources"
    package_macos.export_sources(REPO, sources)
    for name in (*package_macos.RESOURCE_FILES, *package_macos.WINDOW_SOURCES):
        assert (sources / name).is_file()
    # No Swift file is left out of the build.
    window = {path.name for path in (REPO / "packaging" / "macos").glob("*.swift")}
    assert window == {Path(name).name for name in package_macos.WINDOW_SOURCES}

    resources = tmp_path / "Resources"
    resources.mkdir()
    target = CHIPS["arm64"].target
    stage_app_sources(REPO, "0.2.0", resources, root_files={"LICENSE": "LICENSE"}, target=target)

    app = resources / "app"
    assert (resources / "LICENSE").is_file()
    assert (app / "version.txt").read_text(encoding="utf-8").strip() == "0.2.0"
    # The files mac_launcher.environment_id and backend_command read.
    for name in ("pyproject.toml", "uv.lock", ".python-version", "setup-size.txt"):
        assert (app / name).is_file()
    for name in ("lexicon", "ranking", "channels"):
        assert (app / "configs" / f"{name}.yaml").is_file()
    assert not list(resources.glob("**/*.ps1"))


@pytest.mark.skipif(sys.platform == "darwin", reason="it would start the build")
def test_the_build_says_it_needs_a_mac() -> None:
    script = REPO / "scripts" / "package_macos.py"
    result = subprocess.run(
        [sys.executable, str(script), "--cache-dir", "x"], capture_output=True, text=True
    )

    assert result.returncode == 2
    assert "only be built on a Mac" in result.stderr
