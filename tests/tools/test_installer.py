"""Tests for `autoclipper.tools.installer` and `autoclipper setup-tools` CLI.

All unit tests run against fake in-memory transports or a local loopback HTTP server, never real
remote hosts. A single `live` test verifies an upstream release URL is reachable and is deselected
by default.
"""

import copy
import hashlib
import io
import json
import shutil
import sys
import tarfile
import types
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from typer.testing import CliRunner

from autoclipper.cli import ExitCode, app
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.tools import installer as installer_module
from autoclipper.tools.discovery import resolve_tool
from autoclipper.tools.installer import (
    ChecksumMismatchError,
    InstallProgress,
    ToolArchiveError,
    ToolDownloadError,
    ToolInstallError,
    install_tool,
    install_tools,
    manifest_path,
)
from autoclipper.tools.manifest import (
    ArchiveFormat,
    ArchiveMember,
    PlatformKey,
    ToolArtifact,
    ToolSpec,
    UnsupportedPlatformError,
)

cli_runner = CliRunner()


def _make_zip_bytes(entries: dict[str, bytes], *, symlink_name: str | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        if symlink_name is not None:
            info = zipfile.ZipInfo(symlink_name)
            info.external_attr = 0o120777 << 16
            zf.writestr(info, b"/etc/passwd")
    return buf.getvalue()


def _make_tar_xz_bytes(entries: dict[str, bytes], *, symlink_name: str | None = None) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:xz") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        if symlink_name is not None:
            sym = tarfile.TarInfo(name=symlink_name)
            sym.type = tarfile.SYMTYPE
            sym.linkname = "/etc/passwd"
            tf.addfile(sym)
    return buf.getvalue()


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _spec_for(
    *,
    tool: str = "ffmpeg",
    platform: PlatformKey | None = None,
    artifacts: tuple[ToolArtifact, ...],
) -> ToolSpec:
    plat = platform or PlatformKey("windows", "x86_64")
    return ToolSpec(
        tool=tool,  # type: ignore[arg-type]
        label="FFmpeg & FFprobe" if tool == "ffmpeg" else "TwitchDownloaderCLI",
        version="9.0.2" if tool == "ffmpeg" else "1.56.5",
        platform=plat,
        source_name="Fake Upstream",
        source_url="https://example.invalid/releases",
        license="GPL-3.0" if tool == "ffmpeg" else "MIT",
        artifacts=artifacts,
    )


def test_install_tool_stops_before_downloading_without_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_bytes = _make_zip_bytes({"bin/ffmpeg.exe": b"fake-ffmpeg-binary"})
    spec = _spec_for(
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                size_bytes=len(archive_bytes),
                members=(ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),),
            ),
        )
    )

    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    requested: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(request)
        raise AssertionError("no download must start without room")

    tools_dir = tmp_path / "tools"
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(InsufficientDiskSpaceError) as caught,
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    assert caught.value.message == (
        "Not enough disk space to install FFmpeg & FFprobe. It needs about 0.3 GB and "
        "0.0 GB is free. Free some space and try again."
    )
    assert requested == []
    assert not tools_dir.exists()


def test_install_tools_checks_the_total_before_starting_any(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 520 MiB fits either tool alone (ffmpeg 475 MiB, TwitchDownloaderCLI 332 MiB) but not both.
    free = 520 * 1024 * 1024

    def disk_usage(_path: object) -> SimpleNamespace:
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    tools_dir = tmp_path / "tools"

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        install_tools(
            ("ffmpeg", "twitch_downloader"),
            tools_dir=tools_dir,
            platform=PlatformKey("windows", "x86_64"),
        )

    assert caught.value.message.startswith(
        "Not enough disk space to install FFmpeg & FFprobe and TwitchDownloaderCLI."
    )
    assert "GB" in caught.value.message
    assert not tools_dir.exists()


def test_install_zip_streams_verifies_and_is_idempotent(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes(
        {
            "ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe": b"fake-ffmpeg-binary",
            "ffmpeg-9.0.2-essentials_build/bin/ffprobe.exe": b"fake-ffprobe-binary",
            "ffmpeg-9.0.2-essentials_build/README.txt": b"docs",
        }
    )
    archive_name = "ffmpeg-9.0.2-essentials_build.zip"
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename=archive_name,
                url=f"https://example.invalid/{archive_name}",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                size_bytes=len(archive_bytes),
                members=(
                    ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),
                    ArchiveMember("ffprobe.exe", "bin/ffprobe.exe"),
                ),
            ),
        ),
    )

    requests_seen = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal requests_seen
        requests_seen += 1
        assert request.url.path == f"/{archive_name}"
        return httpx.Response(
            200,
            headers={"Content-Length": str(len(archive_bytes))},
            content=archive_bytes,
        )

    def fail_if_called(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("idempotent rerun must not make any network request")

    tools_dir = tmp_path / "tools"
    events: list[InstallProgress] = []
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        first = install_tool(spec, tools_dir=tools_dir, client=client, on_progress=events.append)

    assert requests_seen == 1
    assert first.status == "installed"
    assert (tools_dir / "bin" / "ffmpeg.exe").read_bytes() == b"fake-ffmpeg-binary"
    assert (tools_dir / "bin" / "ffprobe.exe").read_bytes() == b"fake-ffprobe-binary"
    assert not (tools_dir / "bin" / "README.txt").exists()
    assert manifest_path(tools_dir).is_file()
    stages = [e.stage for e in events]
    assert stages[0] == "checking"
    assert "downloading" in stages
    assert "verifying" in stages
    assert "extracting" in stages
    assert stages[-1] == "done"

    # Second run must skip download completely (idempotent, zero network requests).
    with httpx.Client(transport=httpx.MockTransport(fail_if_called)) as no_net_client:
        second = install_tool(spec, tools_dir=tools_dir, client=no_net_client)
    assert second.status == "already_installed"
    assert second.binaries == first.binaries


def test_install_tar_xz_and_posix_executable_bits(tmp_path: Path) -> None:
    archive_bytes = _make_tar_xz_bytes(
        {
            "ffmpeg-n9.0.2-linux64/bin/ffmpeg": b"#!/bin/sh\necho ffmpeg\n",
            "ffmpeg-n9.0.2-linux64/bin/ffprobe": b"#!/bin/sh\necho ffprobe\n",
        }
    )
    url = "https://example.invalid/ffmpeg-linux64.tar.xz"
    spec = _spec_for(
        platform=PlatformKey("linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg-linux64.tar.xz",
                url=url,
                sha256=_sha256(archive_bytes),
                archive_format="tar.xz",
                members=(
                    ArchiveMember("ffmpeg", "bin/ffmpeg"),
                    ArchiveMember("ffprobe", "bin/ffprobe"),
                ),
            ),
        ),
    )

    transport = httpx.MockTransport(lambda req: httpx.Response(200, content=archive_bytes))
    tools_dir = tmp_path / "tools"
    with httpx.Client(transport=transport) as client:
        outcome = install_tool(spec, tools_dir=tools_dir, client=client)

    assert outcome.status == "installed"
    ffmpeg_bin = tools_dir / "bin" / "ffmpeg"
    ffprobe_bin = tools_dir / "bin" / "ffprobe"
    assert ffmpeg_bin.read_bytes() == b"#!/bin/sh\necho ffmpeg\n"
    assert ffprobe_bin.read_bytes() == b"#!/bin/sh\necho ffprobe\n"
    if sys.platform != "win32":
        assert ffmpeg_bin.stat().st_mode & 0o111
        assert ffprobe_bin.stat().st_mode & 0o111

    with httpx.Client(
        transport=httpx.MockTransport(
            lambda _req: (_ for _ in ()).throw(AssertionError("rerun must skip download"))
        )
    ) as no_net:
        rerun = install_tool(spec, tools_dir=tools_dir, client=no_net)
    assert rerun.status == "already_installed"


def test_multi_artifact_install_is_atomic_when_second_artifact_fails(tmp_path: Path) -> None:
    ffmpeg_zip = _make_zip_bytes({"ffmpeg": b"mac-ffmpeg"})
    ffprobe_zip = _make_zip_bytes({"ffprobe": b"mac-ffprobe"})
    spec = _spec_for(
        platform=PlatformKey("macos", "arm64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(ffmpeg_zip),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg", "ffmpeg"),),
            ),
            ToolArtifact(
                filename="ffprobe.zip",
                url="https://example.invalid/ffprobe.zip",
                sha256=_sha256(ffprobe_zip),
                archive_format="zip",
                members=(ArchiveMember("ffprobe", "ffprobe"),),
            ),
        ),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("ffmpeg.zip"):
            return httpx.Response(200, content=ffmpeg_zip)
        return httpx.Response(503)

    tools_dir = tmp_path / "tools"
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(ToolDownloadError, match="HTTP 503"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    # Neither binary nor manifest should be committed when the second artifact failed.
    assert not (tools_dir / "bin" / "ffmpeg").exists()
    assert not (tools_dir / "bin" / "ffprobe").exists()
    assert not manifest_path(tools_dir).exists()


def test_checksum_mismatch_discards_download_and_fails(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"tampered"})
    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256="0" * 64,
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )

    tools_dir = tmp_path / "tools"
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
        ) as client,
        pytest.raises(ChecksumMismatchError, match="SHA-256 mismatch"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    assert not (tools_dir / "bin" / "TwitchDownloaderCLI.exe").exists()
    assert not (tools_dir / ".tmp").exists()


@pytest.mark.parametrize(
    ("archive_format", "payload", "expected_error"),
    [
        ("zip", b"not a zip", "could not open zip"),
        (
            "zip",
            _make_zip_bytes({"../escape/ffmpeg.exe": b"evil"}),
            "path traversal",
        ),
        (
            "zip",
            _make_zip_bytes({"other.txt": b"hi"}, symlink_name="bin/ffmpeg.exe"),
            "missing expected binary",
        ),
        (
            "tar.xz",
            _make_tar_xz_bytes({"../escape/ffmpeg": b"evil"}),
            "path traversal",
        ),
        (
            "tar.xz",
            _make_tar_xz_bytes({"other.txt": b"hi"}, symlink_name="bin/ffmpeg"),
            "missing expected binary",
        ),
    ],
    # Fixed IDs: the zip bytes embed the current time, and an ID built from them would differ
    # between pytest-xdist workers, which then refuse to run ("Different tests were collected").
    ids=[
        "zip-corrupt",
        "zip-path-traversal",
        "zip-symlinked-binary",
        "tar.xz-path-traversal",
        "tar.xz-symlinked-binary",
    ],
)
def test_unsafe_or_corrupt_archives_are_rejected(
    tmp_path: Path,
    archive_format: ArchiveFormat,
    payload: bytes,
    expected_error: str,
) -> None:
    is_win = archive_format == "zip"
    member = (
        ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe")
        if is_win
        else ArchiveMember("ffmpeg", "bin/ffmpeg")
    )
    spec = _spec_for(
        platform=PlatformKey("windows" if is_win else "linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="bad.archive",
                url="https://example.invalid/bad.archive",
                sha256=_sha256(payload),
                archive_format=archive_format,
                members=(member,),
            ),
        ),
    )

    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=payload))
        ) as client,
        pytest.raises(ToolArchiveError, match=expected_error),
    ):
        install_tool(spec, tools_dir=tmp_path / "tools", client=client)


def test_corrupted_installed_binary_or_force_triggers_reinstall(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"good-binary"})
    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )
    calls = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, content=archive_bytes)

    tools_dir = tmp_path / "tools"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert install_tool(spec, tools_dir=tools_dir, client=client).status == "installed"
        assert calls == 1

        # Clean re-run skips.
        assert install_tool(spec, tools_dir=tools_dir, client=client).status == "already_installed"
        assert calls == 1

        # Corrupted binary on disk is detected and reinstalled.
        (tools_dir / "bin" / "TwitchDownloaderCLI.exe").write_bytes(b"corrupted")
        assert install_tool(spec, tools_dir=tools_dir, client=client).status == "installed"
        assert calls == 2
        assert (tools_dir / "bin" / "TwitchDownloaderCLI.exe").read_bytes() == b"good-binary"

        # --force always reinstalls.
        assert (
            install_tool(spec, tools_dir=tools_dir, force=True, client=client).status == "installed"
        )
        assert calls == 3


def test_offline_archive_dir_installs_without_network(tmp_path: Path) -> None:
    archive_dir = tmp_path / "offline"
    archive_dir.mkdir()
    archive_bytes = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"offline-td"})
    (archive_dir / "td.zip").write_bytes(archive_bytes)

    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )

    tools_dir = tmp_path / "tools"
    outcome = install_tool(spec, tools_dir=tools_dir, archive_dir=archive_dir)
    assert outcome.status == "installed"
    assert (tools_dir / "bin" / "TwitchDownloaderCLI.exe").read_bytes() == b"offline-td"
    # Offline archive is preserved untouched.
    assert (archive_dir / "td.zip").is_file()

    # Discovery now finds the installed managed binary.
    resolved = resolve_tool("twitch_downloader", tools_dir=tools_dir, platform="win32")
    assert resolved is not None
    assert resolved.source == "managed"
    assert resolved.path == tools_dir / "bin" / "TwitchDownloaderCLI.exe"


def test_offline_archive_missing_or_bad_checksum_raises(tmp_path: Path) -> None:
    archive_dir = tmp_path / "offline"
    archive_dir.mkdir()
    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="missing.zip",
                url="https://example.invalid/missing.zip",
                sha256="a" * 64,
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )
    with pytest.raises(ToolDownloadError, match="Offline archive not found"):
        install_tool(spec, tools_dir=tmp_path / "tools", archive_dir=archive_dir)

    (archive_dir / "missing.zip").write_bytes(b"wrong-bytes")
    with pytest.raises(ChecksumMismatchError, match="SHA-256 mismatch"):
        install_tool(spec, tools_dir=tmp_path / "tools", archive_dir=archive_dir)


def test_install_tools_validates_unsupported_platform_up_front(tmp_path: Path) -> None:
    with pytest.raises(UnsupportedPlatformError, match="windows-arm64"):
        install_tools(
            ("ffmpeg", "twitch_downloader"),
            tools_dir=tmp_path / "tools",
            platform=PlatformKey("windows", "arm64"),
        )
    assert not (tmp_path / "tools").exists()


# --- CLI: autoclipper setup-tools -------------------------------------------------------------


def test_cli_setup_tools_show_urls_prints_pinned_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "autoclipper.tools.manifest.detect_platform",
        lambda: PlatformKey("linux", "x86_64"),
    )

    result = cli_runner.invoke(app, ["setup-tools", "--show-urls"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "linux-x86_64" in result.output
    assert "FFmpeg & FFprobe" in result.output
    assert "TwitchDownloaderCLI" in result.output
    assert "Deno" in result.output
    assert "sha256:" in result.output
    assert "GPL-3.0" in result.output
    assert "MIT" in result.output


def test_cli_setup_tools_can_pick_just_deno(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "autoclipper.tools.manifest.detect_platform",
        lambda: PlatformKey("windows", "x86_64"),
    )

    result = cli_runner.invoke(app, ["setup-tools", "--tool", "deno", "--show-urls"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "Deno" in result.output
    assert "deno-x86_64-pc-windows-msvc.zip" in result.output
    assert "FFmpeg" not in result.output
    assert "TwitchDownloaderCLI" not in result.output


def test_cli_setup_tools_offline_install_and_re_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    offline_dir = tmp_path / "pkg"
    offline_dir.mkdir()
    td_bytes = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"cli-td"})
    (offline_dir / "td.zip").write_bytes(td_bytes)
    fake_spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(td_bytes),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )
    monkeypatch.setattr(
        "autoclipper.tools.installer.detect_platform",
        lambda: PlatformKey("windows", "x86_64"),
    )
    monkeypatch.setattr(
        "autoclipper.tools.installer.get_tool_spec",
        lambda tool, plat=None: fake_spec,
    )

    tools_dir = tmp_path / "managed"
    first = cli_runner.invoke(
        app,
        [
            "setup-tools",
            "--tool",
            "twitch-downloader",
            "--from-dir",
            str(offline_dir),
            "--tools-dir",
            str(tools_dir),
        ],
    )
    assert first.exit_code == ExitCode.SUCCESS, first.output
    assert "installed" in first.output
    manifest_data = json.loads(manifest_path(tools_dir).read_text(encoding="utf-8"))
    assert manifest_data["tools"]["twitch_downloader"]["version"] == "1.56.5"

    second = cli_runner.invoke(
        app,
        [
            "setup-tools",
            "--tool",
            "twitch-downloader",
            "--from-dir",
            str(offline_dir),
            "--tools-dir",
            str(tools_dir),
        ],
    )
    assert second.exit_code == ExitCode.SUCCESS, second.output
    assert "already installed" in second.output


def test_cli_setup_tools_error_exit_codes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bad_dir = cli_runner.invoke(app, ["setup-tools", "--from-dir", str(tmp_path / "nope")])
    assert bad_dir.exit_code == ExitCode.USER_ERROR

    monkeypatch.setattr(
        "autoclipper.tools.installer.detect_platform",
        lambda: PlatformKey("windows", "arm64"),
    )
    unsupported = cli_runner.invoke(app, ["setup-tools", "--tool", "twitch-downloader"])
    assert unsupported.exit_code == ExitCode.USER_ERROR
    assert "windows-arm64" in unsupported.output

    existing_file = tmp_path / "not-a-dir"
    existing_file.write_text("file", encoding="utf-8")
    bad_tools_dir = cli_runner.invoke(
        app, ["setup-tools", "--tool", "ffmpeg", "--tools-dir", str(existing_file)]
    )
    assert bad_tools_dir.exit_code == ExitCode.USER_ERROR
    assert "must be a directory" in bad_tools_dir.output


def test_partial_replace_failure_rolls_back_previous_binaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tools_dir = tmp_path / "tools"
    bin_dir = tools_dir / "bin"
    bin_dir.mkdir(parents=True)
    old_ffmpeg = bin_dir / "ffmpeg.exe"
    old_ffprobe = bin_dir / "ffprobe.exe"
    old_ffmpeg.write_bytes(b"old-ffmpeg")
    old_ffprobe.write_bytes(b"old-ffprobe")

    archive_bytes = _make_zip_bytes(
        {
            "pkg/bin/ffmpeg.exe": b"new-ffmpeg",
            "pkg/bin/ffprobe.exe": b"new-ffprobe",
        }
    )
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(
                    ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),
                    ArchiveMember("ffprobe.exe", "bin/ffprobe.exe"),
                ),
            ),
        ),
    )

    real_replace = Path.replace

    def fail_on_ffprobe(self: Path, target: Path) -> Path:
        if target == old_ffprobe:
            raise PermissionError("locked by running process")
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", fail_on_ffprobe)
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
        ) as client,
        pytest.raises(ToolInstallError, match="locked by running process"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    assert old_ffmpeg.read_bytes() == b"old-ffmpeg"
    assert old_ffprobe.read_bytes() == b"old-ffprobe"


def test_overlapping_installs_preserve_both_manifest_entries(tmp_path: Path) -> None:
    tools_dir = tmp_path / "tools"
    ffmpeg_zip = _make_zip_bytes(
        {"pkg/bin/ffmpeg.exe": b"ff-bin", "pkg/bin/ffprobe.exe": b"fp-bin"}
    )
    td_zip = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"td-bin"})
    ffmpeg_spec = _spec_for(
        tool="ffmpeg",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(ffmpeg_zip),
                archive_format="zip",
                members=(
                    ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),
                    ArchiveMember("ffprobe.exe", "bin/ffprobe.exe"),
                ),
            ),
        ),
    )
    td_spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(td_zip),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )

    # Simulate td installing after ffmpeg already loaded an empty manifest snapshot.
    td_installed = False

    def ffmpeg_handler(_req: httpx.Request) -> httpx.Response:
        nonlocal td_installed
        if not td_installed:
            td_installed = True
            with httpx.Client(
                transport=httpx.MockTransport(lambda _r: httpx.Response(200, content=td_zip))
            ) as td_client:
                install_tool(td_spec, tools_dir=tools_dir, client=td_client)
        return httpx.Response(200, content=ffmpeg_zip)

    with httpx.Client(transport=httpx.MockTransport(ffmpeg_handler)) as ff_client:
        install_tool(ffmpeg_spec, tools_dir=tools_dir, client=ff_client)

    manifest_data = json.loads(manifest_path(tools_dir).read_text(encoding="utf-8"))
    assert set(manifest_data["tools"]) == {"ffmpeg", "twitch_downloader"}


def test_offline_archive_extracts_verified_staged_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_dir = tmp_path / "shared"
    archive_dir.mkdir()
    good_zip = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"verified-bytes"})
    source_archive = archive_dir / "td.zip"
    source_archive.write_bytes(good_zip)
    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(good_zip),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )

    # Mutate the source file right before extraction starts; staging must isolate the bytes.
    def tamper_on_extract(event: InstallProgress) -> None:
        if event.stage == "extracting":
            source_archive.write_bytes(_make_zip_bytes({"TwitchDownloaderCLI.exe": b"tampered"}))

    tools_dir = tmp_path / "tools"
    outcome = install_tool(
        spec, tools_dir=tools_dir, archive_dir=archive_dir, on_progress=tamper_on_extract
    )
    assert outcome.status == "installed"
    assert (tools_dir / "bin" / "TwitchDownloaderCLI.exe").read_bytes() == b"verified-bytes"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX execute bit check")
def test_non_executable_managed_binary_is_repaired_on_rerun(tmp_path: Path) -> None:
    archive_bytes = _make_tar_xz_bytes({"pkg/bin/ffmpeg": b"#!/bin/sh\necho ok\n"})
    spec = _spec_for(
        platform=PlatformKey("linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.tar.xz",
                url="https://example.invalid/ffmpeg.tar.xz",
                sha256=_sha256(archive_bytes),
                archive_format="tar.xz",
                members=(ArchiveMember("ffmpeg", "bin/ffmpeg"),),
            ),
        ),
    )
    tools_dir = tmp_path / "tools"
    with httpx.Client(
        transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
    ) as client:
        install_tool(spec, tools_dir=tools_dir, client=client)
        binary = tools_dir / "bin" / "ffmpeg"
        binary.chmod(0o644)
        repaired = install_tool(spec, tools_dir=tools_dir, client=client)
        assert repaired.status == "installed"
        assert binary.stat().st_mode & 0o111


@pytest.mark.live
def test_live_pinned_twitch_downloader_release_is_reachable() -> None:
    from autoclipper.tools.manifest import get_tool_spec

    spec = get_tool_spec("twitch_downloader")
    with httpx.Client(follow_redirects=True, timeout=30.0) as client:
        response = client.head(spec.artifacts[0].url)
    assert response.status_code == 200


# --- Coverage: installer failure paths and defensive branches --------------------------------


def test_install_progress_fraction_handles_missing_or_zero_totals() -> None:
    missing = InstallProgress(
        tool="ffmpeg", label="FFmpeg & FFprobe", stage="downloading", message="..."
    )
    assert missing.fraction is None
    zero = InstallProgress(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        stage="downloading",
        message="...",
        bytes_downloaded=5,
        bytes_total=0,
    )
    assert zero.fraction is None
    half = InstallProgress(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        stage="downloading",
        message="...",
        bytes_downloaded=25,
        bytes_total=100,
    )
    assert half.fraction == 0.25
    clamped = InstallProgress(
        tool="ffmpeg",
        label="FFmpeg & FFprobe",
        stage="downloading",
        message="...",
        bytes_downloaded=150,
        bytes_total=100,
    )
    assert clamped.fraction == 1.0


def test_load_manifest_ignores_corrupt_or_unknown_manifests(tmp_path: Path) -> None:
    manifest = manifest_path(tmp_path)
    assert installer_module._load_manifest(tmp_path) == {}  # pyright: ignore[reportPrivateUsage]

    manifest.write_text("{not json", encoding="utf-8")
    assert installer_module._load_manifest(tmp_path) == {}  # pyright: ignore[reportPrivateUsage]

    manifest.write_text(json.dumps({"schema_version": "2", "tools": {}}), encoding="utf-8")
    assert installer_module._load_manifest(tmp_path) == {}  # pyright: ignore[reportPrivateUsage]

    manifest.write_text(json.dumps({"schema_version": "1", "tools": []}), encoding="utf-8")
    assert installer_module._load_manifest(tmp_path) == {}  # pyright: ignore[reportPrivateUsage]

    manifest.write_text(
        json.dumps(
            {
                "schema_version": "1",
                "tools": {"ffmpeg": "not-a-dict", "twitch_downloader": {"version": "1.56.5"}},
            }
        ),
        encoding="utf-8",
    )
    assert installer_module._load_manifest(tmp_path) == {  # pyright: ignore[reportPrivateUsage]
        "twitch_downloader": {"version": "1.56.5"}
    }


def test_manifest_lock_uses_fcntl_on_posix(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[int, int]] = []
    fake_fcntl = types.ModuleType("fcntl")
    monkeypatch.setattr(fake_fcntl, "LOCK_EX", 1, raising=False)
    monkeypatch.setattr(fake_fcntl, "LOCK_UN", 2, raising=False)
    monkeypatch.setattr(
        fake_fcntl,
        "flock",
        lambda fileno, op: calls.append((fileno, op)),
        raising=False,
    )
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setitem(sys.modules, "fcntl", fake_fcntl)

    tools_dir = tmp_path / "tools"
    with installer_module._manifest_lock(tools_dir):  # pyright: ignore[reportPrivateUsage]
        assert (tools_dir / ".manifest.lock").is_file()

    assert [op for _, op in calls] == [1, 2]


def test_manifest_publish_failure_rolls_back_new_binary_and_removes_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_bytes = _make_zip_bytes({"pkg/bin/ffmpeg.exe": b"new-ffmpeg"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),),
            ),
        ),
    )
    tools_dir = tmp_path / "tools"
    real_replace = installer_module.replace_with_retry

    def fail_manifest_replace(src: Path, dst: Path) -> None:
        if dst == manifest_path(tools_dir):
            raise OSError("manifest disk full")
        real_replace(src, dst)

    monkeypatch.setattr(installer_module, "replace_with_retry", fail_manifest_replace)
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
        ) as client,
        pytest.raises(OSError, match="manifest disk full"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    assert not (tools_dir / "bin" / "ffmpeg.exe").exists()
    assert not manifest_path(tools_dir).exists()
    assert list(tools_dir.glob(".manifest.json.*.tmp")) == []
    assert not (tools_dir / ".tmp").exists()


def test_already_installed_rejects_mismatched_manifest_entries(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes({"pkg/ffmpeg.exe": b"ffmpeg-binary"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )
    requests = 0

    def handler(_req: httpx.Request) -> httpx.Response:
        nonlocal requests
        requests += 1
        return httpx.Response(200, content=archive_bytes)

    tools_dir = tmp_path / "tools"
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert install_tool(spec, tools_dir=tools_dir, client=client).status == "installed"
        assert requests == 1
        good: dict[str, Any] = json.loads(manifest_path(tools_dir).read_text(encoding="utf-8"))

        def with_entry(**changes: object) -> dict[str, Any]:
            data: dict[str, Any] = copy.deepcopy(good)
            data["tools"]["ffmpeg"].update(changes)
            return data

        mutations = [
            ("version", with_entry(version="0.0.0")),
            ("platform", with_entry(platform="linux-x86_64")),
            ("artifact-sha", with_entry(artifact_sha256s=["0" * 64])),
            ("binaries-not-dict", with_entry(binaries=[])),
            ("binary-hash-not-str", with_entry(binaries={"ffmpeg.exe": 123})),
        ]
        for label, data in mutations:
            manifest_path(tools_dir).write_text(json.dumps(data), encoding="utf-8")
            outcome = install_tool(spec, tools_dir=tools_dir, client=client)
            assert outcome.status == "installed", label
        # Every mutation forced a fresh download.
        assert requests == 1 + len(mutations)

        (tools_dir / "bin" / "ffmpeg.exe").unlink()
        outcome = install_tool(spec, tools_dir=tools_dir, client=client)
        assert outcome.status == "installed"
        assert requests == 2 + len(mutations)


def test_is_already_installed_rejects_non_executable_or_unreadable_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_bytes = _make_zip_bytes({"pkg/bin/ffmpeg": b"#!/bin/sh\necho ok\n"})
    spec = _spec_for(
        platform=PlatformKey("linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg", "bin/ffmpeg"),),
            ),
        ),
    )
    tools_dir = tmp_path / "tools"
    with httpx.Client(
        transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
    ) as client:
        install_tool(spec, tools_dir=tools_dir, client=client)

    manifest = installer_module._load_manifest(tools_dir)  # pyright: ignore[reportPrivateUsage]
    assert (
        installer_module._is_already_installed(  # pyright: ignore[reportPrivateUsage]
            spec, tools_dir, manifest
        )
        is not None
    )

    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(installer_module.os, "access", lambda *_args: False)
    assert (
        installer_module._is_already_installed(  # pyright: ignore[reportPrivateUsage]
            spec, tools_dir, manifest
        )
        is None
    )

    monkeypatch.setattr(installer_module.os, "access", lambda *_args: True)

    def fail_sha(_path: Path) -> str:
        raise OSError("unreadable")

    monkeypatch.setattr(installer_module, "_sha256_file", fail_sha)
    assert (
        installer_module._is_already_installed(  # pyright: ignore[reportPrivateUsage]
            spec, tools_dir, manifest
        )
        is None
    )


def test_archive_absolute_member_path_is_rejected(tmp_path: Path) -> None:
    payload = _make_zip_bytes({"/abs/ffmpeg.exe": b"evil"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="bad.zip",
                url="https://example.invalid/bad.zip",
                sha256=_sha256(payload),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=payload))
        ) as client,
        pytest.raises(ToolArchiveError, match="absolute path"),
    ):
        install_tool(spec, tools_dir=tmp_path / "tools", client=client)


def test_zip_directory_entries_are_skipped(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes(
        {"pkg/": b"", "pkg/bin/ffmpeg.exe": b"zip-directory-entry-test"}
    )
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),),
            ),
        ),
    )
    tools_dir = tmp_path / "tools"
    with httpx.Client(
        transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
    ) as client:
        outcome = install_tool(spec, tools_dir=tools_dir, client=client)
    assert outcome.status == "installed"
    assert (tools_dir / "bin" / "ffmpeg.exe").read_bytes() == b"zip-directory-entry-test"


def test_archive_duplicate_matching_members_are_rejected(tmp_path: Path) -> None:
    zip_bytes = _make_zip_bytes({"a/bin/ffmpeg.exe": b"one", "b/bin/ffmpeg.exe": b"two"})
    zip_spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="dup.zip",
                url="https://example.invalid/dup.zip",
                sha256=_sha256(zip_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),),
            ),
        ),
    )
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=zip_bytes))
        ) as client,
        pytest.raises(ToolArchiveError, match="multiple entries matching"),
    ):
        install_tool(zip_spec, tools_dir=tmp_path / "tools-zip", client=client)

    tar_bytes = _make_tar_xz_bytes({"a/bin/ffmpeg": b"one", "b/bin/ffmpeg": b"two"})
    tar_spec = _spec_for(
        platform=PlatformKey("linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="dup.tar.xz",
                url="https://example.invalid/dup.tar.xz",
                sha256=_sha256(tar_bytes),
                archive_format="tar.xz",
                members=(ArchiveMember("ffmpeg", "bin/ffmpeg"),),
            ),
        ),
    )
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=tar_bytes))
        ) as client,
        pytest.raises(ToolArchiveError, match="multiple entries matching"),
    ):
        install_tool(tar_spec, tools_dir=tmp_path / "tools-tar", client=client)


def test_corrupted_zip_member_data_raises_archive_error(tmp_path: Path) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("pkg/bin/ffmpeg.exe", b"fake-binary-payload")
    corrupted = bytearray(buf.getvalue())
    offset = bytes(corrupted).index(b"fake-binary-payload")
    corrupted[offset] ^= 0x01
    payload = bytes(corrupted)
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="bad.zip",
                url="https://example.invalid/bad.zip",
                sha256=_sha256(payload),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "bin/ffmpeg.exe"),),
            ),
        ),
    )
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=payload))
        ) as client,
        pytest.raises(ToolArchiveError, match=r"failed to extract ffmpeg\.exe"),
    ):
        install_tool(spec, tools_dir=tmp_path / "tools", client=client)


def test_corrupt_tar_xz_archive_raises_archive_error(tmp_path: Path) -> None:
    payload = b"not an xz archive"
    spec = _spec_for(
        platform=PlatformKey("linux", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="bad.tar.xz",
                url="https://example.invalid/bad.tar.xz",
                sha256=_sha256(payload),
                archive_format="tar.xz",
                members=(ArchiveMember("ffmpeg", "bin/ffmpeg"),),
            ),
        ),
    )
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=payload))
        ) as client,
        pytest.raises(ToolArchiveError, match=r"could not read tar\.xz archive"),
    ):
        install_tool(spec, tools_dir=tmp_path / "tools", client=client)


def test_download_uses_artifact_size_when_content_length_is_not_numeric(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes({"pkg/ffmpeg.exe": b"ffmpeg"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                size_bytes=4242,
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, headers={"Content-Length": "not-a-number"}, content=archive_bytes
        )

    events: list[InstallProgress] = []
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        outcome = install_tool(
            spec, tools_dir=tmp_path / "tools", client=client, on_progress=events.append
        )
    assert outcome.status == "installed"
    downloading = [event for event in events if event.stage == "downloading"]
    assert downloading
    assert all(event.bytes_total == 4242 for event in downloading)


def test_download_exceeding_size_limit_fails_cleans_and_reports_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_bytes = _make_zip_bytes({"pkg/ffmpeg.exe": b"larger-than-limit"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )
    monkeypatch.setattr(installer_module, "_MAX_ARCHIVE_BYTES", 10)
    tools_dir = tmp_path / "tools"
    events: list[InstallProgress] = []
    with (
        httpx.Client(
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, content=archive_bytes))
        ) as client,
        pytest.raises(ToolDownloadError, match="exceeded the size limit"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client, on_progress=events.append)

    assert list((tools_dir / "bin").iterdir()) == []
    assert not (tools_dir / ".tmp").exists()
    assert events[-1].stage == "failed"
    assert "exceeded the size limit" in events[-1].message


def test_network_error_during_download_maps_to_tool_download_error(tmp_path: Path) -> None:
    archive_bytes = _make_zip_bytes({"pkg/ffmpeg.exe": b"ffmpeg"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("offline", request=request)

    tools_dir = tmp_path / "tools"
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(ToolDownloadError, match="Check your network connection"),
    ):
        install_tool(spec, tools_dir=tools_dir, client=client)

    assert list((tools_dir / "bin").iterdir()) == []
    assert not (tools_dir / ".tmp").exists()


def test_owned_http_client_is_created_and_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_bytes = _make_zip_bytes({"pkg/ffmpeg.exe": b"ffmpeg"})
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256=_sha256(archive_bytes),
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )
    client_kwargs: dict[str, object] = {}
    closed = False

    class FakeClient:
        def __init__(self, **kwargs: object) -> None:
            client_kwargs.update(kwargs)

        def stream(self, method: str, url: str) -> object:
            raise httpx.ConnectError(f"offline: {method} {url}")

        def close(self) -> None:
            nonlocal closed
            closed = True

    monkeypatch.setattr(installer_module.httpx, "Client", FakeClient)
    with pytest.raises(ToolDownloadError, match="Check your network connection"):
        install_tool(spec, tools_dir=tmp_path / "tools")

    assert closed
    assert client_kwargs["follow_redirects"] is True
    assert "timeout" in client_kwargs


def test_offline_archive_read_error_maps_to_download_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive_dir = tmp_path / "offline"
    archive_dir.mkdir()
    candidate = archive_dir / "td.zip"
    candidate.write_bytes(_make_zip_bytes({"TwitchDownloaderCLI.exe": b"offline"}))
    spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(candidate.read_bytes()),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )
    real_open = Path.open

    def fail_candidate_open(self: Path, *args: object, **kwargs: object) -> object:
        if self == candidate:
            raise PermissionError("denied")
        return real_open(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "open", fail_candidate_open)
    tools_dir = tmp_path / "tools"
    with pytest.raises(ToolDownloadError, match="Could not read offline archive"):
        install_tool(spec, tools_dir=tools_dir, archive_dir=archive_dir)

    assert list((tools_dir / "bin").iterdir()) == []
    assert not (tools_dir / ".tmp").exists()


def test_install_tool_rejects_conflicting_tools_and_bin_paths(tmp_path: Path) -> None:
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256="0" * 64,
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )
    tools_file = tmp_path / "tools-file"
    tools_file.write_text("not a directory", encoding="utf-8")
    with pytest.raises(ToolInstallError, match="is not a directory"):
        install_tool(spec, tools_dir=tools_file)

    tools_dir = tmp_path / "tools"
    tools_dir.mkdir()
    (tools_dir / "bin").write_text("blocking file", encoding="utf-8")
    with pytest.raises(ToolInstallError, match=r"bin path .* is not a directory"):
        install_tool(spec, tools_dir=tools_dir)


def test_install_tool_wraps_directory_creation_os_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    spec = _spec_for(
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="ffmpeg.zip",
                url="https://example.invalid/ffmpeg.zip",
                sha256="0" * 64,
                archive_format="zip",
                members=(ArchiveMember("ffmpeg.exe", "ffmpeg.exe"),),
            ),
        ),
    )

    def fail_mkdir(self: Path, *args: object, **kwargs: object) -> None:
        raise PermissionError(f"cannot create {self}")

    monkeypatch.setattr(Path, "mkdir", fail_mkdir)
    with pytest.raises(ToolInstallError, match="Could not create managed tools directory"):
        install_tool(spec, tools_dir=tmp_path / "tools")


def test_install_tools_requires_selection_and_deduplicates_tools(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with pytest.raises(ValueError, match="at least one tool must be selected"):
        install_tools((), tools_dir=tmp_path / "empty-tools")
    assert not (tmp_path / "empty-tools").exists()

    archive_dir = tmp_path / "offline"
    archive_dir.mkdir()
    td_bytes = _make_zip_bytes({"TwitchDownloaderCLI.exe": b"td"})
    (archive_dir / "td.zip").write_bytes(td_bytes)
    fake_spec = _spec_for(
        tool="twitch_downloader",
        platform=PlatformKey("windows", "x86_64"),
        artifacts=(
            ToolArtifact(
                filename="td.zip",
                url="https://example.invalid/td.zip",
                sha256=_sha256(td_bytes),
                archive_format="zip",
                members=(ArchiveMember("TwitchDownloaderCLI.exe", "TwitchDownloaderCLI.exe"),),
            ),
        ),
    )
    monkeypatch.setattr(installer_module, "get_tool_spec", lambda _tool, _plat=None: fake_spec)
    tools_dir = tmp_path / "tools"
    outcomes = install_tools(
        ("twitch_downloader", "twitch_downloader"),
        tools_dir=tools_dir,
        platform=PlatformKey("windows", "x86_64"),
        archive_dir=archive_dir,
    )
    assert len(outcomes) == 1
    assert outcomes[0].tool == "twitch_downloader"
    assert outcomes[0].status == "installed"
