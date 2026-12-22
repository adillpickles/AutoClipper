"""Edge cases of autoclipper.preflight: config errors, desktop mode and tool listing."""

import shutil
from pathlib import Path

import pytest
from pydantic import SecretStr

from autoclipper import preflight
from autoclipper.config import Settings, get_settings
from autoclipper.ingest.chat import TOOL_NAME
from autoclipper.preflight import (
    check_ffmpeg,
    check_twitch_credentials,
    check_youtube_runtime,
    format_tool_locations,
    run_preflight,
)
from autoclipper.schemas import PreflightCheck
from autoclipper.tools import discovery as tool_discovery
from autoclipper.tools.discovery import JsRuntime

FAKE_CLIENT_ID = "fake-client-id-preflight-cov"
FAKE_CLIENT_SECRET = "fake-client-secret-preflight-cov"


def _patch_which(monkeypatch: pytest.MonkeyPatch, available: set[str]) -> None:
    def fake_which(program: str | Path) -> str | None:
        name = str(program)
        return f"/fake/bin/{name}" if name in available else None

    monkeypatch.setattr(shutil, "which", fake_which)


def _make_executable(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"bin")
    path.chmod(0o755)
    return path


def _warn_captions(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        preflight,
        "check_captions",
        lambda: PreflightCheck(
            name="captions",
            label="Captions extra",
            status="warn",
            message="faster-whisper is not installed",
            fix="install",
        ),
    )


def test_check_ffmpeg_reports_a_config_error_and_a_missing_tool(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_which(monkeypatch, set())
    missing = tmp_path / "private-bin" / "ffmpeg.exe"
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(missing))
    get_settings.cache_clear()

    result = check_ffmpeg(get_settings())

    assert result.status == "fail"
    assert result.source == "config"
    assert "AUTOCLIPPER_FFMPEG_PATH does not exist." in result.message
    assert "ffprobe is not found in the managed tools folder or on PATH." in result.message
    assert result.fix == "Update or unset AUTOCLIPPER_FFMPEG_PATH in .env or the environment."
    assert "private-bin" not in result.model_dump_json()


def test_check_ffmpeg_reports_two_config_errors_and_names_both_variables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_which(monkeypatch, {"ffmpeg", "ffprobe"})
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(tmp_path / "missing-ffmpeg.exe"))
    monkeypatch.setenv("AUTOCLIPPER_FFPROBE_PATH", str(tmp_path / "missing-ffprobe.exe"))
    get_settings.cache_clear()

    result = check_ffmpeg(get_settings())

    assert result.status == "fail"
    assert result.source == "config"
    assert "AUTOCLIPPER_FFMPEG_PATH does not exist." in result.message
    assert "AUTOCLIPPER_FFPROBE_PATH does not exist." in result.message
    assert result.fix == (
        "Update or unset AUTOCLIPPER_FFMPEG_PATH and AUTOCLIPPER_FFPROBE_PATH in .env or the "
        "environment."
    )


def test_check_ffmpeg_reports_both_configured_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ffmpeg = _make_executable(tmp_path / "tools" / "ffmpeg.exe")
    ffprobe = _make_executable(tmp_path / "tools" / "ffprobe.exe")
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(ffmpeg))
    monkeypatch.setenv("AUTOCLIPPER_FFPROBE_PATH", str(ffprobe))
    get_settings.cache_clear()

    result = check_ffmpeg(get_settings())

    assert result.status == "ok"
    assert result.source == "config"
    assert result.message == (
        "FFmpeg and FFprobe are available (configured via AUTOCLIPPER_FFMPEG_PATH and "
        "AUTOCLIPPER_FFPROBE_PATH)."
    )
    assert result.fix is None
    assert "tools" not in result.model_dump_json()


def test_check_youtube_runtime_reports_an_invalid_configured_deno(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_which(monkeypatch, {"deno"})
    missing = tmp_path / "private-bin" / "deno.exe"
    monkeypatch.setenv("AUTOCLIPPER_DENO_PATH", str(missing))
    get_settings.cache_clear()

    result = check_youtube_runtime(get_settings())

    assert result.name == "deno"
    assert result.status == "warn"
    assert result.source == "config"
    assert "AUTOCLIPPER_DENO_PATH does not exist." in result.message
    assert "YouTube links may not work." in result.message
    assert result.fix == "Update or unset AUTOCLIPPER_DENO_PATH in .env or the environment."
    assert "private-bin" not in result.model_dump_json()


def test_check_youtube_runtime_reports_a_configured_deno(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    deno = _make_executable(tmp_path / "tools" / "deno.exe")
    monkeypatch.setenv("AUTOCLIPPER_DENO_PATH", str(deno))
    monkeypatch.setattr(tool_discovery, "_deno_version", lambda _path: (2, 9, 8))
    _patch_which(monkeypatch, set())
    get_settings.cache_clear()

    result = check_youtube_runtime(get_settings())

    assert result.status == "ok"
    assert result.source == "config"
    assert result.message == (
        "Deno is available for YouTube links (configured via AUTOCLIPPER_DENO_PATH)."
    )
    assert result.fix is None


def test_check_youtube_runtime_reports_node_from_path(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_which(monkeypatch, set())
    node = JsRuntime(name="node", path=Path("/fake/bin/node"), source="path")
    monkeypatch.setattr(preflight, "youtube_runtime", lambda settings: node)

    result = check_youtube_runtime(get_settings())

    assert result.status == "ok"
    assert result.source == "path"
    assert result.message == "Node.js is available for YouTube links (PATH)."
    assert result.fix is None


def test_check_twitch_credentials_blank_value_in_mock_mode() -> None:
    settings = Settings.model_construct(
        twitch_client_id=SecretStr("   "),
        twitch_client_secret=SecretStr(FAKE_CLIENT_SECRET),
    )

    result = check_twitch_credentials(settings, job_runner="mock")

    assert result.status == "warn"
    assert result.label == "Twitch API credentials"
    assert result.message == (
        "TWITCH_CLIENT_ID is blank (not needed in mock mode, required for real VOD analysis)."
    )
    assert result.fix == ("Set TWITCH_CLIENT_ID in .env (copy .env.example) or in the environment.")
    assert FAKE_CLIENT_SECRET not in result.model_dump_json()


def test_check_twitch_credentials_both_blank_in_pipeline_mode() -> None:
    settings = Settings.model_construct(
        twitch_client_id=SecretStr(" "),
        twitch_client_secret=SecretStr("\t"),
    )

    result = check_twitch_credentials(settings, job_runner="pipeline")

    assert result.status == "warn"
    assert result.label == "Twitch links need keys"
    assert result.message == (
        "TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are blank, so Twitch VODs can't be analyzed. "
        "YouTube links work without them."
    )
    assert result.fix is not None
    assert "TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET" in result.fix


def test_format_tool_locations_handles_config_errors_and_unavailable_tools_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_which(monkeypatch, set())
    missing = tmp_path / "private-bin" / "ffmpeg.exe"
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(missing))
    get_settings.cache_clear()
    settings = get_settings()

    def fail_tools_dir(_settings: Settings | None = None) -> Path:
        raise RuntimeError("home directory is unknown")

    monkeypatch.setattr(preflight, "effective_tools_dir", fail_tools_dir)

    text = format_tool_locations(settings)

    lines = text.splitlines()
    assert lines[0] == "Tool locations (managed folder: <unavailable>):"
    assert "[config error]" in text
    assert str(missing) in text
    assert "does not exist" in text
    assert "[missing]" in text
    assert any(line.startswith("  ffmpeg ") and "[config error]" in line for line in lines)


def test_run_preflight_desktop_leaves_ok_checks_unchanged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_which(monkeypatch, {"ffmpeg", "ffprobe"})
    _warn_captions(monkeypatch)
    settings = get_settings()

    report = run_preflight(settings, desktop=True)

    ffmpeg_check = next(check for check in report.checks if check.name == "ffmpeg")
    assert ffmpeg_check == check_ffmpeg(settings)
    assert ffmpeg_check.status == "ok"
    assert ffmpeg_check.fix is None
    assert report.status == "warn"


def test_run_preflight_desktop_keeps_a_configured_tool_error_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_which(monkeypatch, set())
    _warn_captions(monkeypatch)
    missing = tmp_path / "private-bin" / "missing-ffmpeg.exe"
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(missing))
    get_settings.cache_clear()

    report = run_preflight(get_settings(), desktop=True)

    ffmpeg_check = next(check for check in report.checks if check.name == "ffmpeg")
    assert ffmpeg_check.status == "fail"
    assert ffmpeg_check.source == "config"
    assert ffmpeg_check.fix == (
        "Update or unset AUTOCLIPPER_FFMPEG_PATH in .env or the environment."
    )
    assert "Use the download button above." not in (ffmpeg_check.fix or "")


def test_run_preflight_warns_when_neither_deno_nor_node_is_available(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_which(monkeypatch, set())

    result = check_youtube_runtime(get_settings())

    assert result.status == "warn"
    assert result.source is None
    assert "Neither Deno 2.3.0+ nor Node.js 22+ is installed" in result.message
    assert result.fix is not None
    assert "--tool deno" in result.fix


def test_twitch_downloader_and_youtube_checks_use_safe_config_messages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing = tmp_path / "private-bin" / f"{TOOL_NAME}.exe"
    monkeypatch.setenv("AUTOCLIPPER_TWITCH_DOWNLOADER_PATH", str(missing))
    _patch_which(monkeypatch, set())
    get_settings.cache_clear()
    settings = get_settings()

    result = preflight.check_twitch_downloader(settings)

    assert result.status == "warn"
    assert result.source == "config"
    assert "AUTOCLIPPER_TWITCH_DOWNLOADER_PATH does not exist." in result.message
    assert "private-bin" not in result.model_dump_json()
