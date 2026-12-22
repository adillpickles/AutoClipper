"""Unit tests for `autoclipper` CLI subcommand dispatch, validation and error handling."""

import functools
import json
import logging
import re
import shutil
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import polars as pl
import pytest
import uvicorn
from typer.testing import CliRunner

import autoclipper.analyze as analyze_mod
import autoclipper.api.app as api_app_mod
import autoclipper.api.service as api_service_mod
import autoclipper.cli as cli_mod
import autoclipper.export.clip as export_clip_mod
import autoclipper.export.highlights as export_highlights_mod
import autoclipper.export.timeline as export_timeline_mod
import autoclipper.features.audio_events as audio_events_mod
import autoclipper.features.speech as speech_mod
import autoclipper.ffmpeg as ffmpeg_mod
import autoclipper.ingest.media as ingest_media_mod
import autoclipper.ingest.twitch_api as twitch_api_mod
import autoclipper.ingest.vod as ingest_vod_mod
from autoclipper.analysis import (
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    ScorerInfo,
    SpeechFeatures,
    VodSummary,
)
from autoclipper.analyze import AnalyzeError
from autoclipper.cli import ExitCode, app
from autoclipper.config import get_settings
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.export.captions import CaptioningError
from autoclipper.export.clip import ClipSpec
from autoclipper.export.cut import ContextPadding, CutPlan, Interval
from autoclipper.export.encode import ExportResult
from autoclipper.export.errors import ExportError
from autoclipper.export.framing import ClipFraming, FramedPart
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.export.reframe import (
    FixedRegion,
    LayoutPart,
    PixelRect,
    ReframePlan,
    StackedLayout,
    TimedLayout,
)
from autoclipper.features.audio_events import AUDIO_EVENTS_FEATURE_VERSION, AudioEventsError
from autoclipper.ffmpeg import FFmpegError, MediaInfo, VideoStream
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestReport, IngestTools, StepResult
from autoclipper.models.app_model import AppModelResolver
from autoclipper.models.base import ScorerError
from autoclipper.tools.installer import InstallProgress, ToolInstallError, ToolInstallOutcome
from autoclipper.tools.manifest import UnsupportedPlatformError

runner = CliRunner()
_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _plain(text: str) -> str:
    return _ANSI_ESCAPE.sub("", text)


def _sample_analysis_result(duration_s: float = 120.0) -> AnalysisResult:
    return AnalysisResult(
        vod=VodSummary(
            video_id="123456",
            broadcaster_id="99",
            broadcaster_display_name="Streamer",
            title="Test Stream",
            duration_s=duration_s,
            created_at=datetime(2026, 10, 1, 12, 0, tzinfo=UTC),
        ),
        generated_at=datetime(2026, 10, 2, 12, 0, tzinfo=UTC),
        scorer=ScorerInfo(name="chat_loudness", kind="heuristic"),
        n_viewer_clips_total=0,
        candidates=(
            Candidate(
                candidate_id="c001",
                rank=1,
                start_s=10.0,
                end_s=35.0,
                score=2.5,
                source="discovered",
                n_viewer_clips=0,
                top_signals=("chat_rate",),
            ),
        ),
    )


def _sample_export_result(output: Path) -> ExportResult:
    interval = Interval(1.0, 5.0)
    return ExportResult(
        output=output,
        cut=CutPlan(
            requested=interval,
            padding=ContextPadding(),
            actual=interval,
            clamped_start=False,
            clamped_end=False,
        ),
        layout=FixedRegion(0.0, 0.0, 0.5, 1.0, fit="crop"),
        reframe=ReframePlan(
            crop=PixelRect(0, 0, 540, 960),
            scaled_width=1080,
            scaled_height=1920,
        ),
        duration_s=4.0,
        width=1080,
        height=1920,
        video_codec="h264",
        audio_codec="aac",
        silent_audio=False,
    )


# --- synth & build-dataset & evaluate -----------------------------------------------------------


def test_synth_ffmpeg_error_exits_with_external_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _fail(*_args: object, **_kwargs: object) -> object:
        raise FFmpegError("ffmpeg crashed")

    monkeypatch.setattr("autoclipper.synthetic.generate_dataset", _fail)

    result = runner.invoke(app, ["synth", "--seed", "1"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "ffmpeg crashed" in _plain(result.output)


def test_build_dataset_prints_alert_when_null_offset_rate_exceeds_threshold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "label_rules_version": "v1",
                "clip_position": "end",
                "quality": {"null_offset_alert": True, "null_offset_rate": 0.25},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr("autoclipper.labels.dataset.build_dataset", lambda *_a, **_kw: manifest)

    result = runner.invoke(app, ["build-dataset", "--dataset-version", "v-alert"])

    assert result.exit_code == ExitCode.SUCCESS
    assert "ALERT: more than 20% of clips lack a VOD offset" in _plain(result.output)
    assert "Label rules v1: viewer-clip positions read as clip ends" in _plain(result.output)
    assert str(manifest) in _plain(result.output)


def test_evaluate_missing_vods_file_exits_with_user_error(tmp_path: Path) -> None:
    dummy = tmp_path / "dummy.parquet"
    dummy.write_bytes(b"")

    result = runner.invoke(
        app,
        [
            "evaluate",
            "--candidates",
            str(dummy),
            "--moments",
            str(dummy),
            "--clips",
            str(dummy),
            "--dataset-version",
            "v1",
            "--scorer",
            "chat_spike",
            "--vods",
            str(tmp_path / "missing-vods.txt"),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert "input not found" in _plain(result.output)


# --- export -------------------------------------------------------------------------------------


def test_export_facecam_region_builds_stacked_layout_and_passes_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    out = tmp_path / "out.mp4"
    captured: list[ClipSpec] = []

    def _fake_render(spec: ClipSpec, **_kwargs: object) -> ExportResult:
        captured.append(spec)
        return _sample_export_result(spec.output)

    monkeypatch.setattr(export_clip_mod, "render_clip", _fake_render)

    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "1",
            "--end",
            "5",
            "--layout",
            "stacked",
            "--facecam-region",
            "0.02,0.04,0.22,0.28",
            "--output",
            str(out),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert len(captured) == 1
    assert isinstance(captured[0].stacked_layout, StackedLayout)
    assert captured[0].stacked_layout.facecam == FixedRegion(0.02, 0.04, 0.22, 0.28, fit="crop")


@pytest.mark.parametrize(
    "bad_region",
    [
        pytest.param("0.1,0.2,0.3", id="too-few-numbers"),
        pytest.param("0.1,0.2,abc,0.4", id="non-numeric"),
        pytest.param("0.8,0.0,0.5,0.5", id="outside-frame"),
    ],
)
def test_export_rejects_invalid_facecam_region(tmp_path: Path, bad_region: str) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "0",
            "--end",
            "5",
            "--layout",
            "stacked",
            "--facecam-region",
            bad_region,
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert "invalid --facecam-region" in _plain(result.output)


def test_export_rejects_an_invalid_channels_file_and_remembers_an_unknown_channel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    bad_yaml = tmp_path / "bad-channels.yaml"
    bad_yaml.write_text("- not-a-mapping\n", encoding="utf-8")
    bad_res = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "0",
            "--end",
            "5",
            "--layout",
            "stacked",
            "--channel",
            "demo",
            "--channels",
            str(bad_yaml),
        ],
    )
    assert bad_res.exit_code == ExitCode.USER_ERROR
    assert "YAML mapping" in _plain(bad_res.output)

    # A channel without a preset still keys the facecam memory (#301).
    captured: list[ClipSpec] = []

    def _fake_render(spec: ClipSpec, **_kwargs: object) -> ExportResult:
        captured.append(spec)
        return _sample_export_result(spec.output)

    monkeypatch.setattr(export_clip_mod, "render_clip", _fake_render)
    empty_yaml = tmp_path / "empty-channels.yaml"
    empty_yaml.write_text("channels: []\n", encoding="utf-8")
    missing_res = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "0",
            "--end",
            "5",
            "--layout",
            "stacked",
            "--channel",
            "unknown_streamer",
            "--channels",
            str(empty_yaml),
        ],
    )
    assert missing_res.exit_code == ExitCode.SUCCESS, missing_res.output
    assert "no stacked_layout preset found for channel 'unknown_streamer'" in _plain(
        missing_res.output
    )
    assert (captured[0].channel, captured[0].stacked_fallback) == ("unknown_streamer", None)


def test_export_ffmpeg_error_exits_with_external_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    def _fail(*_args: object, **_kwargs: object) -> ExportResult:
        raise FFmpegError("encoder failed")

    monkeypatch.setattr(export_clip_mod, "render_clip", _fail)

    result = runner.invoke(app, ["export", str(video), "--start", "0", "--end", "5"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "encoder failed" in _plain(result.output)


def test_export_not_enough_disk_space_prints_the_plain_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)

    result = runner.invoke(
        app,
        ["export", str(video), "--start", "0", "--end", "5", "--output", str(tmp_path / "c.mp4")],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert "Not enough disk space to render this clip." in output
    assert "GB" in output


# --- highlights ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("segments_text", "expected_error"),
    [
        pytest.param("{not json", "can't read", id="invalid-json"),
        pytest.param(json.dumps({"other": []}), "no 'segments' list", id="missing-segments-key"),
        pytest.param(
            json.dumps({"segments": [{"candidate_id": "c001", "start_s": 10.0}]}),
            "without candidate_id, start_s and end_s",
            id="missing-end-s",
        ),
        pytest.param(
            json.dumps({"segments": []}),
            "needs 1-20",
            id="empty-segments",
        ),
    ],
)
def test_highlights_rejects_malformed_segments_file(
    tmp_path: Path, segments_text: str, expected_error: str
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seg_file = tmp_path / "segments.json"
    seg_file.write_text(segments_text, encoding="utf-8")

    result = runner.invoke(
        app,
        [
            "highlights",
            str(analysis_file),
            "--video",
            str(video),
            "--segments",
            str(seg_file),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert expected_error in _plain(result.output)


def test_highlights_reports_unreadable_video_and_duration_mismatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result(120.0).model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    def _fail_probe(_path: Path) -> MediaInfo:
        raise FFmpegError("corrupt container")

    monkeypatch.setattr(ffmpeg_mod, "probe", _fail_probe)
    unreadable = runner.invoke(app, ["highlights", str(analysis_file), "--video", str(video)])
    assert unreadable.exit_code == ExitCode.USER_ERROR
    assert "invalid_video_path" in _plain(unreadable.output)

    def _short_probe(path: Path) -> MediaInfo:
        return MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=50.0,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        )

    monkeypatch.setattr(ffmpeg_mod, "probe", _short_probe)
    monkeypatch.setattr(export_timeline_mod, "corrected_duration_s", lambda _path: 50.0)
    mismatch = runner.invoke(app, ["highlights", str(analysis_file), "--video", str(video)])
    assert mismatch.exit_code == ExitCode.USER_ERROR
    assert "video_mismatch" in _plain(mismatch.output)


def test_highlights_accepts_video_when_corrected_duration_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result(120.0).model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    out = tmp_path / "highlights.mp4"

    monkeypatch.setattr(
        ffmpeg_mod,
        "probe",
        lambda path: MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=30.0,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        ),
    )
    monkeypatch.setattr(export_timeline_mod, "corrected_duration_s", lambda _path: 120.5)
    monkeypatch.setattr(
        export_highlights_mod,
        "render_highlights",
        lambda req: HighlightsResult(
            output=req.output,
            segments=tuple(req.segments),
            order=req.order,
            captions=req.captions,
            duration_s=25.0,
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        ),
    )

    result = runner.invoke(
        app,
        ["highlights", str(analysis_file), "--video", str(video), "--out", str(out)],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert str(out) in _plain(result.output)


def test_highlights_rejects_unknown_candidate_id_in_segments_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result(120.0).model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seg_file = tmp_path / "segments.json"
    seg_file.write_text(
        json.dumps({"segments": [{"candidate_id": "c999", "start_s": 10.0, "end_s": 25.0}]}),
        encoding="utf-8",
    )

    def _unexpected_render(_req: HighlightsRequest) -> HighlightsResult:
        pytest.fail("render_highlights should not be called for an unknown candidate_id")

    monkeypatch.setattr(export_highlights_mod, "render_highlights", _unexpected_render)

    result = runner.invoke(
        app,
        [
            "highlights",
            str(analysis_file),
            "--video",
            str(video),
            "--segments",
            str(seg_file),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert "c999" in _plain(result.output)


@pytest.mark.parametrize(
    ("exc", "expected_code"),
    [
        pytest.param(CaptioningError("whisper missing"), "captioning_failed", id="captioning"),
        pytest.param(ExportError("bad layout"), "render_failed", id="export"),
        pytest.param(FFmpegError("ffmpeg failed"), "render_failed", id="ffmpeg"),
        pytest.param(
            InsufficientDiskSpaceError(
                what="render the highlights video",
                needed_bytes=300_000_000,
                free_bytes=100_000_000,
            ),
            "insufficient_disk_space",
            id="disk",
        ),
    ],
)
def test_highlights_maps_render_errors_to_user_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
    expected_code: str,
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result(120.0).model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    monkeypatch.setattr(
        ffmpeg_mod,
        "probe",
        lambda path: MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=120.0,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        ),
    )

    def _raise(req: HighlightsRequest) -> HighlightsResult:
        raise exc

    monkeypatch.setattr(export_highlights_mod, "render_highlights", _raise)

    result = runner.invoke(app, ["highlights", str(analysis_file), "--video", str(video)])

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert expected_code in output
    assert str(exc) in output


# --- ingest & analyze ---------------------------------------------------------------------------


def test_ingest_closes_helix_client_and_exits_0_when_all_steps_succeed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    closed: list[bool] = []

    class _FakeHelix:
        def __init__(self, _creds: object) -> None:
            pass

        def close(self) -> None:
            closed.append(True)

    monkeypatch.setenv("TWITCH_CLIENT_ID", "fake-id")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "fake-salt")
    monkeypatch.setattr(twitch_api_mod, "HelixClient", _FakeHelix)
    monkeypatch.setattr(
        ingest_vod_mod,
        "ingest_vod",
        lambda video_id, **_kwargs: IngestReport(
            video_id=video_id,
            steps=(StepResult("vod_meta", "ok", "saved"),),
        ),
    )

    result = runner.invoke(app, ["ingest", "123456"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert closed == [True]
    assert "vod_meta: ok - saved" in _plain(result.output)


def test_ingest_not_enough_disk_space_prints_the_plain_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeHelix:
        def __init__(self, _creds: object) -> None:
            pass

        def close(self) -> None:
            pass

    def _no_space(*_args: object, **_kwargs: object) -> IngestReport:
        raise InsufficientDiskSpaceError(
            what="download the chat replay",
            needed_bytes=320_000_000,
            free_bytes=10_000_000,
        )

    monkeypatch.setenv("TWITCH_CLIENT_ID", "fake-id")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "fake-salt")
    monkeypatch.setattr(twitch_api_mod, "HelixClient", _FakeHelix)
    monkeypatch.setattr(ingest_vod_mod, "ingest_vod", _no_space)

    result = runner.invoke(app, ["ingest", "123456"])

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert "Not enough disk space to download the chat replay." in output
    assert "GB" in output


def test_analyze_not_enough_disk_space_exits_1_with_code_and_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeHelix:
        def __init__(self, _creds: object) -> None:
            pass

        def close(self) -> None:
            pass

    def _no_space(*_args: object, **_kwargs: object) -> AnalysisResult:
        raise AnalyzeError(
            "insufficient_disk_space",
            "Not enough disk space to download this video's audio. It needs about 2.3 GB and "
            "1.1 GB is free. Free some space and try again.",
        )

    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    monkeypatch.setenv("TWITCH_CLIENT_ID", "fake-id")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setattr(twitch_api_mod, "HelixClient", _FakeHelix)
    monkeypatch.setattr(analyze_mod, "analyze_vod", _no_space)

    result = runner.invoke(app, ["analyze", "123456", "--lexicon", str(lexicon_path)])

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert (
        "insufficient_disk_space: Not enough disk space to download this video's audio." in output
    )
    assert "2.3 GB" in output


def test_analyze_rejects_missing_model_dir_and_bad_lexicon(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _unexpected_analyze(*_args: object, **_kwargs: object) -> AnalysisResult:
        pytest.fail("analyze_vod should not be called when CLI input validation fails")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _unexpected_analyze)

    missing_model = runner.invoke(
        app, ["analyze", "123456", "--model", str(tmp_path / "no-such-model")]
    )
    assert missing_model.exit_code == ExitCode.USER_ERROR
    assert "no trained model run" in _plain(missing_model.output)

    bad_lexicon = tmp_path / "bad-lexicon.yaml"
    bad_lexicon.write_text("not_a_valid_lexicon: true\n", encoding="utf-8")
    bad_lex_res = runner.invoke(app, ["analyze", "123456", "--lexicon", str(bad_lexicon)])
    assert bad_lex_res.exit_code == ExitCode.USER_ERROR
    assert "Error:" in _plain(bad_lex_res.output)
    assert "lexicon" in _plain(bad_lex_res.output).lower()


def test_analyze_closes_helix_and_maps_scorer_error_when_salt_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    closed: list[bool] = []
    seen_tools: list[IngestTools] = []

    class _FakeHelix:
        def __init__(self, _creds: object) -> None:
            pass

        def close(self) -> None:
            closed.append(True)

    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    monkeypatch.setenv("TWITCH_CLIENT_ID", "fake-id")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setattr(twitch_api_mod, "HelixClient", _FakeHelix)

    def _fail_scorer(*_args: object, **kwargs: Any) -> AnalysisResult:  # noqa: ANN401
        tools = kwargs["tools"]
        assert isinstance(tools, IngestTools)
        seen_tools.append(tools)
        raise ScorerError("unknown baseline scorer")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _fail_scorer)

    result = runner.invoke(app, ["analyze", "123456", "--lexicon", str(lexicon_path)])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "unknown baseline scorer" in _plain(result.output)
    assert closed == [True]
    assert len(seen_tools) == 1
    assert seen_tools[0].salt is None
    assert "AUTOCLIPPER_CHAT_HASH_SALT" in (seen_tools[0].missing_salt or "")


# --- serve --------------------------------------------------------------------------------------


def test_serve_exits_with_external_failure_when_sample_media_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _fail_samples(_dir: Path) -> api_service_mod.SampleMedia:
        raise FFmpegError("ffmpeg missing")

    monkeypatch.setattr(api_service_mod, "ensure_sample_media", _fail_samples)

    result = runner.invoke(app, ["serve", "--jobs", "mock"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "can't generate the sample videos" in _plain(result.output)


def test_serve_pipeline_starts_without_generating_sample_media(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Pipeline mode makes the sample video on first use, so startup never waits on FFmpeg (#70).
    def _fail_samples(_dir: Path) -> api_service_mod.SampleMedia:
        raise AssertionError("pipeline serve must not generate the sample video at startup")

    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    channels_path = Path(__file__).resolve().parents[1] / "configs" / "channels.yaml"
    uvicorn_calls: list[tuple[str, int]] = []
    app_kwargs: list[dict[str, object]] = []
    service_kwargs: list[dict[str, Any]] = []

    def _service(**kwargs: object) -> object:
        service_kwargs.append(kwargs)
        return object()

    def _create_app(*_args: object, **kwargs: object) -> object:
        app_kwargs.append(kwargs)
        return object()

    monkeypatch.setattr(api_service_mod, "ensure_sample_media", _fail_samples)
    monkeypatch.setattr(api_service_mod, "MockService", _service)
    monkeypatch.setattr(api_app_mod, "create_app", _create_app)
    monkeypatch.setenv("AUTOCLIPPER_DESKTOP_SESSION_TOKEN", "desktop-test-token-" + "1" * 32)
    monkeypatch.setattr(
        uvicorn,
        "run",
        lambda _app, *, host, port, **_kwargs: uvicorn_calls.append((host, port)),
    )

    result = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "pipeline",
            "--port",
            "8124",
            "--lexicon",
            str(lexicon_path),
            "--channels",
            str(channels_path),
            "--allowed-hosts",
            "127.0.0.1:8124, localhost:8124",
            "--instance-id",
            "launch-1",
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert uvicorn_calls == [("127.0.0.1", 8124)]
    assert service_kwargs[0]["samples"].preview.name == "preview.mp4"
    assert app_kwargs[0]["allowed_hosts"] == ["127.0.0.1:8124", " localhost:8124"]
    assert app_kwargs[0]["instance_id"] == "launch-1"
    assert str(app_kwargs[0]["desktop_session_token"]) == "**********"
    # Facecam detections outlive a restart, where `autoclipper export` keeps them (#356).
    from autoclipper.export import facecam as facecam_mod

    cache_dir = facecam_mod._DEFAULT_CACHE.directory  # pyright: ignore[reportPrivateUsage]
    assert cache_dir == get_settings().artifacts_dir / "cache" / "facecam"


def test_serve_refuses_desktop_authentication_on_a_non_loopback_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token = "desktop-test-token-" + "1" * 32
    monkeypatch.setenv("AUTOCLIPPER_DESKTOP_SESSION_TOKEN", token)

    result = runner.invoke(app, ["serve", "--host", "0.0.0.0"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "requires a loopback address" in _plain(result.output)
    assert token not in result.output


def test_serve_pipeline_exits_with_user_error_for_bad_lexicon(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_path = tmp_path / "preview.mp4"
    sample_path.write_bytes(b"stub")
    monkeypatch.setattr(
        api_service_mod,
        "ensure_sample_media",
        lambda _dir: api_service_mod.SampleMedia(sample_path),
    )

    def _unexpected_run(*_args: object, **_kwargs: object) -> None:
        pytest.fail("uvicorn.run should not be called when the lexicon is invalid")

    monkeypatch.setattr(uvicorn, "run", _unexpected_run)
    bad_lexicon = tmp_path / "bad-lexicon.yaml"
    bad_lexicon.write_text("bad: 1\n", encoding="utf-8")

    result = runner.invoke(app, ["serve", "--jobs", "pipeline", "--lexicon", str(bad_lexicon)])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error:" in _plain(result.output)
    assert "lexicon" in _plain(result.output).lower()


def test_serve_mock_starts_without_lexicon_or_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_path = tmp_path / "preview.mp4"
    sample_path.write_bytes(b"stub")
    captured_service_kwargs: dict[str, Any] = {}
    uvicorn_calls: list[tuple[str, int]] = []

    monkeypatch.setattr(
        api_service_mod,
        "ensure_sample_media",
        lambda _dir: api_service_mod.SampleMedia(sample_path),
    )

    class _FakeService:
        def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
            captured_service_kwargs.update(kwargs)

    monkeypatch.setattr(api_service_mod, "MockService", _FakeService)
    monkeypatch.setattr(api_app_mod, "create_app", lambda *_args, **_kwargs: object())

    def _fake_run(_app: object, *, host: str, port: int, **_kwargs: object) -> None:
        uvicorn_calls.append((host, port))

    monkeypatch.setattr(uvicorn, "run", _fake_run)

    result = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "mock",
            "--host",
            "127.0.0.1",
            "--port",
            "8123",
            "--lexicon",
            str(tmp_path / "ignored-missing-lexicon.yaml"),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert captured_service_kwargs["job_runner"] == "mock"
    assert "tools_for" not in captured_service_kwargs
    assert uvicorn_calls == [("127.0.0.1", 8123)]


@pytest.mark.parametrize(("env", "expected"), [(None, 7), ("3", 3)])
def test_serve_passes_the_worker_counts_to_the_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, env: str | None, expected: int
) -> None:
    sample_path = tmp_path / "preview.mp4"
    sample_path.write_bytes(b"stub")
    captured: dict[str, Any] = {}
    monkeypatch.setattr(
        api_service_mod,
        "ensure_sample_media",
        lambda _dir: api_service_mod.SampleMedia(sample_path),
    )

    class _FakeService:
        def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
            captured.update(kwargs)

    monkeypatch.setattr(api_service_mod, "MockService", _FakeService)
    # Unset, serve asks the CPU-based default; a sentinel shows that value is the one passed.
    monkeypatch.setattr(api_service_mod, "default_render_workers", lambda: 7)
    monkeypatch.setattr(api_app_mod, "create_app", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(uvicorn, "run", lambda *_args, **_kwargs: None)
    if env is not None:
        monkeypatch.setenv("AUTOCLIPPER_RENDER_WORKERS", env)
        monkeypatch.setenv("AUTOCLIPPER_ANALYSIS_WORKERS", "3")
    cli_mod.get_settings.cache_clear()

    result = runner.invoke(app, ["serve", "--jobs", "mock"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert captured["render_workers"] == expected
    # The analysis workers come straight from the setting (2 when unset, #262).
    assert captured["analysis_workers"] == (2 if env is None else 3)


def test_serve_pipeline_wires_tools_for_and_segment_fetcher(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_path = tmp_path / "preview.mp4"
    sample_path.write_bytes(b"stub")
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    channels_path = Path(__file__).resolve().parents[1] / "configs" / "channels.yaml"
    captured_service_kwargs: dict[str, Any] = {}
    segment_calls: list[tuple[str, float, float, Path]] = []

    monkeypatch.setattr(
        api_service_mod,
        "ensure_sample_media",
        lambda _dir: api_service_mod.SampleMedia(sample_path),
    )

    class _FakeService:
        def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
            captured_service_kwargs.update(kwargs)

    monkeypatch.setattr(api_service_mod, "MockService", _FakeService)
    monkeypatch.setattr(api_app_mod, "create_app", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(uvicorn, "run", lambda *_args, **_kwargs: None)

    segment_stops: list[object] = []

    def _fake_download_segment(
        video_id: str,
        *,
        begin_s: float,
        end_s: float,
        output_dir: Path,
        stop: object = None,
    ) -> VideoSegment:
        segment_calls.append((video_id, begin_s, end_s, output_dir))
        segment_stops.append(stop)
        return VideoSegment(path=output_dir / "seg.mp4", begin_s=begin_s, end_s=end_s)

    monkeypatch.setattr(ingest_media_mod, "download_video_segment", _fake_download_segment)

    # First run without credentials/salt to verify missing_* messages.
    res_missing = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "pipeline",
            "--lexicon",
            str(lexicon_path),
            "--channels",
            str(channels_path),
        ],
    )
    assert res_missing.exit_code == ExitCode.SUCCESS, res_missing.output
    tools_missing = captured_service_kwargs["tools_for"]()
    assert tools_missing.helix is None
    assert tools_missing.salt is None
    assert "TWITCH_CLIENT_ID" in (tools_missing.missing_helix or "")
    assert "AUTOCLIPPER_CHAT_HASH_SALT" in (tools_missing.missing_salt or "")

    # Verify segment_fetcher routes into <data_dir>/raw/video/<video_id>.
    seg = captured_service_kwargs["segment_fetcher"]("987654", 10.0, 40.0)
    assert seg.begin_s == 10.0
    assert seg.end_s == 40.0
    assert segment_calls == [("987654", 10.0, 40.0, tmp_path / "data" / "raw" / "video" / "987654")]
    # The fetcher waits on the service's stop event, which `close()` sets (#299).
    assert segment_stops == [captured_service_kwargs["download_stop"]]

    # Second run with credentials/salt configured to verify HelixClient and salt are wired.
    seen_creds: list[Any] = []

    class _FakeHelix:
        def __init__(self, creds: Any) -> None:  # noqa: ANN401
            seen_creds.append(creds)

        def close(self) -> None:
            pass

    monkeypatch.setattr(twitch_api_mod, "HelixClient", _FakeHelix)
    monkeypatch.setenv("TWITCH_CLIENT_ID", "fake-id")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "fake-secret")
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "fake-salt")
    cli_mod.get_settings.cache_clear()

    res_configured = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "pipeline",
            "--lexicon",
            str(lexicon_path),
            "--channels",
            str(channels_path),
        ],
    )
    assert res_configured.exit_code == ExitCode.SUCCESS, res_configured.output
    tools_ok = captured_service_kwargs["tools_for"]()
    assert isinstance(tools_ok.helix, _FakeHelix)
    assert len(seen_creds) == 1
    assert seen_creds[0].client_id.get_secret_value() == "fake-id"
    assert seen_creds[0].client_secret.get_secret_value() == "fake-secret"
    assert tools_ok.salt is not None
    assert tools_ok.salt.get_secret_value() == "fake-salt"


# --- ranking rules (#192) -----------------------------------------------------------------------


def test_analyze_passes_the_ranking_rules_file_and_rejects_a_bad_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.models.ranking_rules import RankingRules

    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    seen: list[object] = []

    def _capture(*_args: object, **kwargs: Any) -> AnalysisResult:  # noqa: ANN401
        seen.append(kwargs["ranking_rules"])
        raise ScorerError("stop here")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _capture)
    rules = tmp_path / "ranking.yaml"
    rules.write_text("version: 1\nintro_s: 60\nenabled: false\n", encoding="utf-8")
    bad = tmp_path / "bad-ranking.yaml"
    bad.write_text("version: 1\nintro_seconds: 60\n", encoding="utf-8")

    base = ["analyze", "123456", "--lexicon", str(lexicon_path)]
    runner.invoke(app, [*base, "--ranking-rules", str(rules)])
    runner.invoke(app, base)  # no option: configs/ranking.yaml or the equal built-in defaults
    rejected = runner.invoke(app, [*base, "--ranking-rules", str(bad)])

    assert seen == [RankingRules(intro_s=60.0, enabled=False), RankingRules()]
    assert rejected.exit_code == ExitCode.USER_ERROR
    assert "unknown keys: intro_seconds" in _plain(rejected.output)


def test_serve_hands_edited_ranking_rules_to_pipeline_jobs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import functools

    from autoclipper.models.ranking_rules import RankingRules

    sample_path = tmp_path / "preview.mp4"
    sample_path.write_bytes(b"stub")
    configs = Path(__file__).resolve().parents[1] / "configs"
    captured: list[dict[str, Any]] = []
    monkeypatch.setattr(
        api_service_mod,
        "ensure_sample_media",
        lambda _dir: api_service_mod.SampleMedia(sample_path),
    )

    class _FakeService:
        def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
            captured.append(kwargs)

    monkeypatch.setattr(api_service_mod, "MockService", _FakeService)
    monkeypatch.setattr(api_app_mod, "create_app", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(uvicorn, "run", lambda *_args, **_kwargs: None)
    edited = tmp_path / "ranking.yaml"
    edited.write_text("version: 1\nedge_factor: 0.25\n", encoding="utf-8")
    base = ["serve", "--jobs", "pipeline", "--lexicon", str(configs / "lexicon.yaml")]
    base += ["--channels", str(configs / "channels.yaml")]

    default = runner.invoke(app, [*base, "--ranking-rules", str(configs / "ranking.yaml")])
    custom = runner.invoke(app, [*base, "--ranking-rules", str(edited)])
    monkeypatch.setenv("AUTOCLIPPER_SCORER", "chat_loudness")
    get_settings.cache_clear()
    rules_only = runner.invoke(app, [*base, "--ranking-rules", str(configs / "ranking.yaml")])

    assert default.exit_code == ExitCode.SUCCESS, default.output
    assert custom.exit_code == ExitCode.SUCCESS, custom.output
    assert rules_only.exit_code == ExitCode.SUCCESS, rules_only.output
    # The shipped rules are analyze_vod's own defaults; only the app's model is passed (#47).
    shipped = captured[0]["analyze"]
    assert isinstance(shipped, functools.partial)
    assert set(shipped.keywords) == {"app_model"}
    assert isinstance(shipped.keywords["app_model"], AppModelResolver)
    partial = captured[1]["analyze"]
    assert isinstance(partial, functools.partial)
    assert partial.func is analyze_mod.analyze_vod
    assert partial.keywords["ranking_rules"] == RankingRules(edge_factor=0.25)
    # AUTOCLIPPER_SCORER=chat_loudness: the ranking before #47, nothing extra passed.
    assert "analyze" not in captured[2]


def test_analyze_uses_the_app_model_only_for_the_default_ranking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    seen: list[tuple[str | None, object]] = []

    def _capture(*_args: object, **kwargs: Any) -> AnalysisResult:  # noqa: ANN401
        seen.append((kwargs["baseline"], kwargs["app_model"]))
        raise ScorerError("stop here")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _capture)
    model_dir = tmp_path / "run"
    model_dir.mkdir()
    base = ["analyze", "123456", "--lexicon", str(lexicon_path)]

    runner.invoke(app, base)
    runner.invoke(app, [*base, "--scorer", "chat_loudness"])
    runner.invoke(app, [*base, "--model", str(model_dir)])
    monkeypatch.setenv("AUTOCLIPPER_SCORER", "chat_loudness")
    get_settings.cache_clear()
    runner.invoke(app, base)

    assert [baseline for baseline, _ in seen] == [None, "chat_loudness", None, None]
    resolvers = [resolver for _, resolver in seen]
    assert isinstance(resolvers[0], AppModelResolver)
    assert resolvers[1:] == [None, None, None]


def _speech_features() -> SpeechFeatures:
    return SpeechFeatures(
        speech_word_rate=1.0,
        speech_exclaim_density=0.0,
        speech_question_density=0.0,
        speech_keyword_rate=0.0,
        speech_frac=0.5,
        speech_peak_loudness_align=0.5,
    )


def _matched_probe(duration_s: float) -> Callable[[Path], MediaInfo]:
    def _probe(path: Path) -> MediaInfo:
        return MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=duration_s,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        )

    return _probe


# --- export error paths and output notices ------------------------------------------------------


@pytest.mark.parametrize(
    ("args", "message"),
    [
        pytest.param(["--start", "5", "--end", "5"], "--end must be after --start", id="end"),
        pytest.param(
            [
                "--start",
                "0",
                "--end",
                "5",
                "--facecam-crop",
                "0,0,0.5,0.5",
                "--facecam-region",
                "0,0,0.5,0.5",
            ],
            "pass --facecam-crop or --facecam-region, not both",
            id="both-facecam-flags",
        ),
        pytest.param(
            ["--start", "0", "--end", "5", "--crop", "0.1,0.2,abc,0.4"],
            "invalid --crop: expected four numbers",
            id="crop-not-numbers",
        ),
        pytest.param(
            ["--start", "0", "--end", "5", "--facecam-crop", "0,0,640,360"],
            "invalid --facecam-crop",
            id="crop-pixels",
        ),
    ],
)
def test_export_rejects_bad_bounds_and_crop_flags(
    tmp_path: Path, args: list[str], message: str
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(app, ["export", str(video), *args])

    assert result.exit_code == ExitCode.USER_ERROR
    assert message in _plain(result.output)


@pytest.mark.parametrize(
    ("exc", "expected_code"),
    [
        pytest.param(
            CaptioningError("whisper missing"), ExitCode.EXTERNAL_FAILURE, id="captioning"
        ),
        pytest.param(ExportError("bad layout"), ExitCode.USER_ERROR, id="export"),
    ],
)
def test_export_maps_render_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
    expected_code: ExitCode,
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    def _fail(*_args: object, **_kwargs: object) -> ExportResult:
        raise exc

    monkeypatch.setattr(export_clip_mod, "render_clip", _fail)
    result = runner.invoke(
        app,
        ["export", str(video), "--start", "0", "--end", "5", "--output", str(tmp_path / "o.mp4")],
    )

    assert result.exit_code == expected_code
    assert str(exc) in _plain(result.output)


def test_export_existing_output_exits_user_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    out = tmp_path / "existing.mp4"

    def _fail(*_args: object, **_kwargs: object) -> ExportResult:
        raise FileExistsError("exists")

    monkeypatch.setattr(export_clip_mod, "render_clip", _fail)
    result = runner.invoke(
        app,
        ["export", str(video), "--start", "0", "--end", "5", "--output", str(out)],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert f"Error: {out} exists; pass --overwrite to replace it" in _plain(result.output)


def test_export_only_notes_a_missing_channel_preset_for_split_layouts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    channels = tmp_path / "channels.yaml"
    channels.write_text("channels: []\n", encoding="utf-8")
    captured: list[ClipSpec] = []

    def _fake_render(spec: ClipSpec, **_kwargs: object) -> ExportResult:
        captured.append(spec)
        return _sample_export_result(spec.output)

    monkeypatch.setattr(export_clip_mod, "render_clip", _fake_render)
    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "1",
            "--end",
            "5",
            "--channel",
            "unknown_streamer",
            "--channels",
            str(channels),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "no stacked_layout preset" not in _plain(result.output)
    assert (captured[0].channel, captured[0].stacked_fallback) == ("unknown_streamer", None)


def test_export_prints_facecam_region_and_framing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    out = tmp_path / "out.mp4"
    stacked = StackedLayout(facecam=FixedRegion(0.02, 0.04, 0.22, 0.28, fit="crop"))
    timed = TimedLayout(parts=(LayoutPart(0.0, 4.0, stacked),))
    captured: list[ClipSpec] = []

    def _fake_render(
        spec: ClipSpec,
        *,
        on_framing: Callable[[ClipFraming], None],
        **_kwargs: object,
    ) -> ExportResult:
        captured.append(spec)
        on_framing(
            ClipFraming(
                parts=(FramedPart(1.0, 5.0, "facecam", stacked),),
                remembered="vod",
            )
        )
        return replace(_sample_export_result(spec.output), layout=timed)

    monkeypatch.setattr(export_clip_mod, "render_clip", _fake_render)
    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "1",
            "--end",
            "5",
            "--layout",
            "stacked",
            "--facecam-region",
            "0.02,0.04,0.22,0.28",
            "--output",
            str(out),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "Facecam region: 0.02,0.04,0.22,0.28" in output
    assert "Framing: facecam 1.0-5.0 (facecam remembered from the vod)" in output
    assert f"Wrote {out} (4.00 s, 1080x1920)" in output
    assert len(captured) == 1


# --- highlights error paths ---------------------------------------------------------------------


def test_highlights_reports_missing_files_and_invalid_result_json(tmp_path: Path) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")

    missing_result = runner.invoke(
        app, ["highlights", str(tmp_path / "missing.json"), "--video", str(video)]
    )
    assert missing_result.exit_code == ExitCode.USER_ERROR
    assert "Error: analysis result not found" in _plain(missing_result.output)

    missing_video = runner.invoke(
        app, ["highlights", str(result_file), "--video", str(tmp_path / "missing.mp4")]
    )
    assert missing_video.exit_code == ExitCode.USER_ERROR
    assert "Error: video file not found" in _plain(missing_video.output)

    invalid_file = tmp_path / "invalid.json"
    invalid_file.write_text("{not json", encoding="utf-8")
    invalid = runner.invoke(app, ["highlights", str(invalid_file), "--video", str(video)])
    assert invalid.exit_code == ExitCode.USER_ERROR
    assert "is not a valid analysis result" in _plain(invalid.output)


def test_highlights_reports_invalid_bounds_for_empty_analysis(tmp_path: Path) -> None:
    analysis = _sample_analysis_result().model_copy(update={"candidates": ()})
    result_file = tmp_path / "empty.json"
    result_file.write_text(analysis.model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(app, ["highlights", str(result_file), "--video", str(video)])

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert "invalid_highlights_bounds" in output
    assert "no candidates" in output


def test_highlights_existing_output_and_unexpected_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    analysis_file = tmp_path / "result.json"
    analysis_file.write_text(_sample_analysis_result(120.0).model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    out = tmp_path / "highlights.mp4"
    monkeypatch.setattr(ffmpeg_mod, "probe", _matched_probe(120.0))

    def _exists(_req: HighlightsRequest) -> HighlightsResult:
        raise FileExistsError("exists")

    monkeypatch.setattr(export_highlights_mod, "render_highlights", _exists)
    existing = runner.invoke(
        app, ["highlights", str(analysis_file), "--video", str(video), "--out", str(out)]
    )
    assert existing.exit_code == ExitCode.USER_ERROR
    assert f"Error: {out} exists; pass --overwrite to replace it" in _plain(existing.output)

    def _crash(_req: HighlightsRequest) -> HighlightsResult:
        raise RuntimeError("boom")

    monkeypatch.setattr(export_highlights_mod, "render_highlights", _crash)
    with caplog.at_level(logging.ERROR, logger="autoclipper.cli"):
        crashed = runner.invoke(
            app, ["highlights", str(analysis_file), "--video", str(video), "--out", str(out)]
        )
    assert crashed.exit_code == ExitCode.INTERNAL_ERROR
    output = _plain(crashed.output)
    assert output.rstrip().splitlines()[-1] == (
        "Error: internal_error: something went wrong that shouldn't have; the log has the details"
    )
    assert not any(line.startswith("Error: boom") for line in output.splitlines())
    assert any("highlights failed unexpectedly" in record.getMessage() for record in caplog.records)


# --- analyze validation, error mapping and warnings ---------------------------------------------


def test_analyze_rejects_invalid_vod_link_and_missing_video_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _unexpected(*_args: object, **_kwargs: object) -> AnalysisResult:
        pytest.fail("analyze_vod should not be called for invalid CLI input")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _unexpected)

    bad_vod = runner.invoke(app, ["analyze", "not-a-vod"])
    assert bad_vod.exit_code == ExitCode.USER_ERROR
    assert "Error: invalid_vod_link" in _plain(bad_vod.output)

    missing_video = runner.invoke(
        app, ["analyze", "123456", "--video", str(tmp_path / "missing.mp4")]
    )
    assert missing_video.exit_code == ExitCode.USER_ERROR
    assert "Error: invalid_video_path: video file not found" in _plain(missing_video.output)


def test_analyze_rejects_bad_speech_keywords_before_analyzing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    bad_keywords = tmp_path / "bad-keywords.yaml"
    bad_keywords.write_text("version: 0\nwords: []\n", encoding="utf-8")

    def _unexpected(*_args: object, **_kwargs: object) -> AnalysisResult:
        pytest.fail("analyze_vod should not be called when speech keywords are invalid")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _unexpected)
    result = runner.invoke(
        app,
        [
            "analyze",
            "123456",
            "--lexicon",
            str(lexicon_path),
            "--speech-features",
            "--speech-keywords",
            str(bad_keywords),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert "Error:" in output
    assert "speech keywords" in output


@pytest.mark.parametrize(
    ("code", "expected_code"),
    [
        pytest.param("upstream_unavailable", ExitCode.EXTERNAL_FAILURE, id="upstream"),
        pytest.param("vod_unavailable", ExitCode.USER_ERROR, id="other"),
    ],
)
def test_analyze_maps_analyze_error_codes(
    monkeypatch: pytest.MonkeyPatch, code: analyze_mod.FailureCode, expected_code: ExitCode
) -> None:
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"

    def _fail(*_args: object, **_kwargs: object) -> AnalysisResult:
        raise analyze_mod.AnalyzeError(code, "the source said no")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _fail)
    result = runner.invoke(app, ["analyze", "123456", "--lexicon", str(lexicon_path)])

    assert result.exit_code == expected_code
    assert f"Error: {code}: the source said no" in _plain(result.output)


def test_analyze_logs_unexpected_errors_and_exits_internal_error(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"

    def _boom(*_args: object, **_kwargs: object) -> AnalysisResult:
        raise RuntimeError("boom")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _boom)
    with caplog.at_level(logging.ERROR, logger="autoclipper.cli"):
        result = runner.invoke(app, ["analyze", "123456", "--lexicon", str(lexicon_path)])

    assert result.exit_code == ExitCode.INTERNAL_ERROR
    output = _plain(result.output)
    assert output.rstrip().splitlines()[-1] == (
        "Error: internal_error: something went wrong that shouldn't have; the log has the details"
    )
    assert not any(line.startswith("Error: boom") for line in output.splitlines())
    messages = [record.getMessage() for record in caplog.records]
    assert any(
        "analyze failed unexpectedly" in message and "video_id=123456" in message
        for message in messages
    )


def test_analyze_prints_warnings_and_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    analysis = _sample_analysis_result().model_copy(
        update={
            "warnings": (AnalysisWarning(code="chat_missing", message="chat replay unavailable"),)
        }
    )

    def _fake_analyze(*_args: object, **_kwargs: object) -> AnalysisResult:
        return analysis

    monkeypatch.setattr(analyze_mod, "analyze_vod", _fake_analyze)
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    get_settings.cache_clear()
    result = runner.invoke(app, ["analyze", "123456", "--lexicon", str(lexicon_path)])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "Warning: chat_missing: chat replay unavailable" in output
    assert "Analyzed 123456 with chat_loudness: 1 candidates, best at 10-35 s" in output
    assert f"Wrote {artifacts / 'analysis' / '123456.json'}" in output


# --- serve --------------------------------------------------------------------------------------


def test_serve_passes_configured_title_polisher_to_pipeline_jobs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, Any] = {}

    class _FakeService:
        def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
            captured.update(kwargs)

    lexicon_path = Path(__file__).resolve().parents[1] / "configs" / "lexicon.yaml"
    channels_path = Path(__file__).resolve().parents[1] / "configs" / "channels.yaml"
    monkeypatch.setattr(api_service_mod, "MockService", _FakeService)
    monkeypatch.setattr(api_app_mod, "create_app", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(uvicorn, "run", lambda *_args, **_kwargs: None)
    monkeypatch.setenv("AUTOCLIPPER_SCORER", "chat_loudness")
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setenv("AUTOCLIPPER_TITLE_LLM_MODEL", "local")
    get_settings.cache_clear()

    result = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "pipeline",
            "--lexicon",
            str(lexicon_path),
            "--channels",
            str(channels_path),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    analyze = captured["analyze"]
    assert isinstance(analyze, functools.partial)
    assert analyze.func is analyze_mod.analyze_vod
    assert analyze.keywords["title_polisher"].model == "local"
    assert set(analyze.keywords) == {"title_polisher"}


# --- setup-tools error paths and progress output ------------------------------------------------


def test_setup_tools_show_urls_reports_unsupported_platform(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _unsupported() -> None:
        raise UnsupportedPlatformError(os_name="plan9", arch_name="mips")

    monkeypatch.setattr("autoclipper.tools.manifest.detect_platform", _unsupported)
    result = runner.invoke(app, ["setup-tools", "--show-urls"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error: Unsupported platform 'plan9-mips'" in _plain(result.output)


def test_setup_tools_reports_missing_default_tools_dir(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _no_home() -> Path:
        raise RuntimeError("no home directory")

    monkeypatch.setattr("autoclipper.tools.discovery._default_tools_dir", _no_home)
    result = runner.invoke(app, ["setup-tools", "--tool", "ffmpeg"])

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert "could not determine default tools directory" in output
    assert "no home directory" in output
    assert "AUTOCLIPPER_TOOLS_DIR" in output


def test_setup_tools_prints_download_progress_and_summary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binary = tmp_path / "tools" / "bin" / "ffmpeg.exe"

    def _fake_install(
        selected: object,
        *,
        tools_dir: Path,
        force: bool,
        archive_dir: Path | None,
        on_progress: Callable[[InstallProgress], None],
    ) -> tuple[ToolInstallOutcome, ...]:
        del selected, tools_dir, force, archive_dir
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="checking",
                message="checking pinned release",
            )
        )
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="downloading",
                message="downloading",
                bytes_downloaded=1024 * 1024,
                bytes_total=2 * 1024 * 1024,
            )
        )
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="downloading",
                message="downloading",
                bytes_downloaded=1049000,
                bytes_total=2 * 1024 * 1024,
            )
        )
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="downloading",
                message="downloading",
                bytes_downloaded=2 * 1024 * 1024,
                bytes_total=2 * 1024 * 1024,
            )
        )
        on_progress(
            InstallProgress(
                tool="deno",
                label="Deno",
                stage="downloading",
                message="download started",
                bytes_downloaded=10,
            )
        )
        on_progress(
            InstallProgress(
                tool="deno",
                label="Deno",
                stage="downloading",
                message="still downloading",
                bytes_downloaded=20,
            )
        )
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="verifying",
                message="verifying checksum",
            )
        )
        on_progress(
            InstallProgress(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                stage="verifying",
                message="verifying checksum again",
            )
        )
        return (
            ToolInstallOutcome(
                tool="ffmpeg",
                label="FFmpeg & FFprobe",
                version="9.0.2",
                status="installed",
                source_name="Fake Upstream",
                license="GPL-3.0",
                binaries=(binary,),
            ),
        )

    monkeypatch.setattr("autoclipper.tools.installer.install_tools", _fake_install)
    result = runner.invoke(
        app,
        ["setup-tools", "--tool", "ffmpeg", "--tools-dir", str(tmp_path / "tools")],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "  [FFmpeg & FFprobe] checking pinned release" in output
    assert "  [FFmpeg & FFprobe] downloading 1.0 MB / 2.0 MB (50%)" in output
    assert "  [FFmpeg & FFprobe] downloading 2.0 MB / 2.0 MB (100%)" in output
    assert "  [Deno] download started" in output
    assert "  [Deno] still downloading" not in output
    assert output.count("  [FFmpeg & FFprobe] verifying checksum") == 1
    assert "  [FFmpeg & FFprobe] verifying checksum again" not in output
    assert "[OK] FFmpeg & FFprobe 9.0.2 (installed, GPL-3.0, Fake Upstream)" in output
    assert f"-> {binary}" in output


def test_setup_tools_install_failure_exits_with_external_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _fail(*_args: object, **_kwargs: object) -> tuple[ToolInstallOutcome, ...]:
        raise ToolInstallError("download failed")

    monkeypatch.setattr("autoclipper.tools.installer.install_tools", _fail)
    result = runner.invoke(
        app,
        ["setup-tools", "--tool", "ffmpeg", "--tools-dir", str(tmp_path / "tools")],
    )

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "Error: download failed" in _plain(result.output)


# --- audio-events error paths and default output ------------------------------------------------


def _minimal_audio_inputs(tmp_path: Path) -> tuple[Path, Path]:
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    windows = tmp_path / "windows.parquet"
    pl.DataFrame(
        {
            "window_id": ["123456:0"],
            "video_id": ["123456"],
            "start_s": [0.0],
            "end_s": [10.0],
        }
    ).write_parquet(windows)
    return wav, windows


def test_audio_events_reports_missing_inputs(tmp_path: Path) -> None:
    wav = tmp_path / "v.wav"
    windows = tmp_path / "windows.parquet"

    missing_wav = runner.invoke(app, ["audio-events", str(wav), "--windows", str(windows)])
    assert missing_wav.exit_code == ExitCode.USER_ERROR
    assert "Error: WAV file not found" in _plain(missing_wav.output)

    wav.write_bytes(b"stub")
    missing_windows = runner.invoke(app, ["audio-events", str(wav), "--windows", str(windows)])
    assert missing_windows.exit_code == ExitCode.USER_ERROR
    assert "Error: windows Parquet not found" in _plain(missing_windows.output)

    windows.write_bytes(b"stub")
    scores = tmp_path / "scores.parquet"
    missing_scores = runner.invoke(
        app,
        ["audio-events", str(wav), "--windows", str(windows), "--scores", str(scores)],
    )
    assert missing_scores.exit_code == ExitCode.USER_ERROR
    assert "Error: scores Parquet not found" in _plain(missing_scores.output)


def test_audio_events_reports_unreadable_parquet(tmp_path: Path) -> None:
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    windows = tmp_path / "windows.parquet"
    windows.write_bytes(b"not parquet")

    result = runner.invoke(app, ["audio-events", str(wav), "--windows", str(windows)])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error: can't read input Parquet" in _plain(result.output)


def test_audio_events_writes_default_output_and_reports_progress(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    wav, windows = _minimal_audio_inputs(tmp_path)
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    get_settings.cache_clear()
    extraction = SimpleNamespace(
        features=pl.DataFrame({"window_id": ["123456:0"]}),
        scored_windows=1,
        empty_audio_windows=2,
    )

    def _fake_extract(
        windows_df: pl.DataFrame,
        wav_path: Path,
        *,
        on_progress: Callable[[int, int], None],
        **_kwargs: object,
    ) -> SimpleNamespace:
        del windows_df, wav_path
        on_progress(0, 3)
        on_progress(1, 3)
        return extraction

    monkeypatch.setattr(audio_events_mod, "extract_audio_event_features", _fake_extract)
    result = runner.invoke(app, ["audio-events", str(wav), "--windows", str(windows)])

    target = artifacts / "features" / "123456_audio_events.parquet"
    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert target.is_file()
    assert pl.read_parquet(target).height == 1
    output = _plain(result.stdout)
    assert f"Wrote {target} (1 of 1 windows scored, 2 past audio end" in output
    assert f"feature_version={AUDIO_EVENTS_FEATURE_VERSION}" in output


@pytest.mark.parametrize(
    ("exc", "expected_code"),
    [
        pytest.param(ValueError("bad windows"), ExitCode.USER_ERROR, id="value-error"),
        pytest.param(
            AudioEventsError("onnx missing"), ExitCode.EXTERNAL_FAILURE, id="audio-events"
        ),
    ],
)
def test_audio_events_maps_extraction_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
    expected_code: ExitCode,
) -> None:
    wav, windows = _minimal_audio_inputs(tmp_path)

    def _fail(*_args: object, **_kwargs: object) -> SimpleNamespace:
        raise exc

    monkeypatch.setattr(audio_events_mod, "extract_audio_event_features", _fail)
    result = runner.invoke(
        app,
        [
            "audio-events",
            str(wav),
            "--windows",
            str(windows),
            "--out",
            str(tmp_path / "out.parquet"),
        ],
    )

    assert result.exit_code == expected_code
    assert str(exc) in _plain(result.output)


def test_audio_events_write_failure_cleans_up_temp_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    wav, windows = _minimal_audio_inputs(tmp_path)
    out = tmp_path / "out" / "events.parquet"

    class _FailingFeatures:
        def write_parquet(self, _path: Path) -> None:
            raise OSError("disk full")

    extraction = SimpleNamespace(
        features=_FailingFeatures(), scored_windows=0, empty_audio_windows=0
    )
    monkeypatch.setattr(
        audio_events_mod,
        "extract_audio_event_features",
        lambda *_args, **_kwargs: extraction,
    )
    result = runner.invoke(
        app, ["audio-events", str(wav), "--windows", str(windows), "--out", str(out)]
    )

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert f"Error: can't write {out}" in output
    assert "disk full" in output
    assert not out.exists()
    assert list(out.parent.iterdir()) == []


# --- speech-features error paths and output -----------------------------------------------------


def test_speech_features_reports_missing_files_and_invalid_result_json(tmp_path: Path) -> None:
    missing_result = runner.invoke(app, ["speech-features", str(tmp_path / "missing.json")])
    assert missing_result.exit_code == ExitCode.USER_ERROR
    assert "Error: analysis result not found" in _plain(missing_result.output)

    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not json", encoding="utf-8")
    invalid = runner.invoke(app, ["speech-features", str(bad_json)])
    assert invalid.exit_code == ExitCode.USER_ERROR
    assert "Error: can't read analysis result" in _plain(invalid.output)

    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    missing_wav = runner.invoke(
        app,
        ["speech-features", str(result_file), "--wav", str(tmp_path / "missing.wav")],
    )
    assert missing_wav.exit_code == ExitCode.USER_ERROR
    assert "Error: WAV file not found" in _plain(missing_wav.output)


def test_speech_features_rejects_invalid_inputs_before_extracting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"

    def _unexpected(*_args: object, **_kwargs: object) -> SimpleNamespace:
        pytest.fail("extract_speech_features should not run for invalid input")

    monkeypatch.setattr(speech_mod, "extract_speech_features", _unexpected)
    base = _sample_analysis_result()

    def _write_result(name: str, video_id: str) -> Path:
        analysis = base.model_copy(
            update={"vod": base.vod.model_copy(update={"video_id": video_id})}
        )
        path = tmp_path / name
        path.write_text(analysis.model_dump_json(), encoding="utf-8")
        return path

    bad_vod = _write_result("escape.json", "../escape")
    invalid_id = runner.invoke(app, ["speech-features", str(bad_vod)])
    assert invalid_id.exit_code == ExitCode.USER_ERROR
    assert "Error: invalid video ID" in _plain(invalid_id.output)

    reserved = _write_result("reserved.json", "con")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    unsafe_target = runner.invoke(
        app,
        [
            "speech-features",
            str(reserved),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
        ],
    )
    assert unsafe_target.exit_code == ExitCode.USER_ERROR
    assert "unsafe video_id 'con'" in _plain(unsafe_target.output)

    normal = _write_result("normal.json", "123456")
    bad_keywords = tmp_path / "bad-keywords.yaml"
    bad_keywords.write_text("version: 0\nwords: []\n", encoding="utf-8")
    keywords_error = runner.invoke(
        app,
        [
            "speech-features",
            str(normal),
            "--wav",
            str(wav),
            "--keywords",
            str(bad_keywords),
        ],
    )
    assert keywords_error.exit_code == ExitCode.USER_ERROR
    assert "speech keywords" in _plain(keywords_error.output)

    existing = tmp_path / "existing.parquet"
    existing.write_bytes(b"old")
    overwrite = runner.invoke(
        app,
        [
            "speech-features",
            str(normal),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(existing),
        ],
    )
    assert overwrite.exit_code == ExitCode.USER_ERROR
    assert "exists; pass --force to replace it" in _plain(overwrite.output)


def test_speech_features_writes_chosen_output_with_progress_and_details(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    out = tmp_path / "out" / "speech.parquet"
    extraction = SimpleNamespace(
        features=pl.DataFrame({"candidate_id": ["c001"]}),
        by_candidate_id={"c001": _speech_features()},
        transcribed_candidates=1,
        cached_candidates=0,
        empty_audio_candidates=2,
        skipped_unavailable=False,
        warning=None,
        feature_version="v1+keywords-v1",
    )

    def _fake_extract(
        candidates: object,
        wav_path: Path,
        *,
        on_progress: Callable[[int, int], None],
        **_kwargs: object,
    ) -> SimpleNamespace:
        del candidates, wav_path
        on_progress(0, 1)
        on_progress(1, 1)
        return extraction

    monkeypatch.setattr(speech_mod, "extract_speech_features", _fake_extract)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(out),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert out.is_file()
    assert pl.read_parquet(out).height == 1
    output = _plain(result.stdout)
    expected = (
        f"Wrote {out} (1 of 1 candidates scored: 1 transcribed, 0 cached, 2 past audio end, "
        "feature_version=v1+keywords-v1)"
    )
    assert expected in output


def test_speech_features_maps_extraction_value_error_to_user_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")

    def _fail(*_args: object, **_kwargs: object) -> SimpleNamespace:
        raise ValueError("pad_s must be finite")

    monkeypatch.setattr(speech_mod, "extract_speech_features", _fail)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(tmp_path / "out.parquet"),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error: pad_s must be finite" in _plain(result.output)


def test_speech_features_write_failure_cleans_up_temp_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    out = tmp_path / "out" / "speech.parquet"

    class _FailingFeatures:
        def write_parquet(self, _path: Path) -> None:
            raise OSError("disk full")

    extraction = SimpleNamespace(
        features=_FailingFeatures(),
        by_candidate_id={},
        skipped_unavailable=False,
        warning=None,
    )
    monkeypatch.setattr(speech_mod, "extract_speech_features", lambda *_args, **_kwargs: extraction)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(out),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert f"Error: can't write {out}" in output
    assert "disk full" in output
    assert not out.exists()
    assert list(out.parent.iterdir()) == []


def test_speech_features_update_result_failure_reports_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    original = _sample_analysis_result().model_dump_json()
    result_file.write_text(original, encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    out = tmp_path / "speech.parquet"
    extraction = SimpleNamespace(
        features=pl.DataFrame({"candidate_id": ["c001"]}),
        by_candidate_id={"c001": _speech_features()},
        transcribed_candidates=1,
        cached_candidates=0,
        empty_audio_candidates=0,
        skipped_unavailable=False,
        warning=None,
        feature_version="v1+keywords-v1",
    )
    monkeypatch.setattr(speech_mod, "extract_speech_features", lambda *_args, **_kwargs: extraction)

    def _fail_write_text(self: Path, *_args: object, **_kwargs: object) -> int:
        raise OSError("disk full")

    monkeypatch.setattr(Path, "write_text", _fail_write_text)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(out),
            "--update-result",
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR
    output = _plain(result.output)
    assert f"Error: can't update {result_file}" in output
    assert "disk full" in output
    assert out.is_file()
    assert result_file.read_text(encoding="utf-8") == original
    assert not result_file.with_name(f".{result_file.name}.part").exists()


# --- remaining command paths ------------------------------------------------------------------


def test_synth_pilot_defaults_to_a_pilot_seed_directory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[Path, int, bool, object, bool]] = []

    def _fake_generate(
        out_dir: Path,
        *,
        seed: int,
        pilot: bool,
        video: object,
        force: bool,
    ) -> SimpleNamespace:
        calls.append((out_dir, seed, pilot, video, force))
        return SimpleNamespace(files=("one", "two"), out_dir=out_dir)

    monkeypatch.setattr("autoclipper.synthetic.generate_dataset", _fake_generate)
    result = runner.invoke(app, ["synth", "--pilot", "--seed", "2", "--no-video", "--force"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    out_dir, seed, pilot, video, force = calls[0]
    assert (out_dir.name, out_dir.parent.name) == ("pilot-seed-2", "synthetic")
    assert (seed, pilot, video, force) == (2, True, None, True)
    assert f"Wrote 2 files to {out_dir}" in _plain(result.output)


@pytest.mark.parametrize(
    "error",
    [
        pytest.param(ValueError("bad snapshot"), id="value-error"),
        pytest.param(OSError("disk full"), id="os-error"),
    ],
)
def test_build_dataset_maps_build_errors_to_user_error(
    monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    def _fail(*_args: object, **_kwargs: object) -> Path:
        raise error

    monkeypatch.setattr("autoclipper.labels.dataset.build_dataset", _fail)
    result = runner.invoke(app, ["build-dataset", "--dataset-version", "v-bad"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert f"Error: {error}" in _plain(result.output)


def test_build_dataset_without_null_offset_alert_does_not_warn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "label_rules_version": "v0",
                "clip_position": "start",
                "quality": {"null_offset_alert": False, "null_offset_rate": 0.0},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr("autoclipper.labels.dataset.build_dataset", lambda *_a, **_kw: manifest)
    result = runner.invoke(app, ["build-dataset", "--dataset-version", "v-clean"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "ALERT:" not in output
    assert "Label rules v0: viewer-clip positions read as clip starts" in output
    assert f"Saved dataset and frozen splits: {manifest}" in output


def _write_train_run(out: Path) -> None:
    out.mkdir(parents=True)
    (out / "run.json").write_text(
        json.dumps(
            {
                "metrics": {
                    "train": {"average_precision": 0.91234, "positive_rate": 0.25},
                    "validation": {"average_precision": None, "positive_rate": 0.0},
                }
            }
        ),
        encoding="utf-8",
    )


def test_train_uses_default_run_id_and_prints_metrics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import autoclipper.models.train as train_mod

    out = tmp_path / "artifacts" / "models" / "train-lightgbm-20260101T000000Z"
    _write_train_run(out)
    calls: list[tuple[object, dict[str, Any]]] = []
    config_path = tmp_path / "train.yaml"
    config_path.write_text("dataset_version: v1\nmodel: lightgbm\n", encoding="utf-8")

    monkeypatch.setattr(train_mod, "load_config", lambda _path: SimpleNamespace(model="lightgbm"))
    monkeypatch.setattr(
        "autoclipper.eval.harness.default_run_id", lambda prefix: f"{prefix}-20260101T000000Z"
    )

    def _fake_train(config: object, **kwargs: Any) -> Path:  # noqa: ANN401
        calls.append((config, kwargs))
        return out

    monkeypatch.setattr(train_mod, "train", _fake_train)
    result = runner.invoke(app, ["train", "--config", str(config_path)])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "train average precision: 0.912 (chance 0.250)" in output
    assert "validation average precision: n/a (needs positive and negative windows)" in output
    assert f"Saved model run: {out}" in output
    assert calls[0][1]["run_id"] == "train-lightgbm-20260101T000000Z"
    assert calls[0][1]["force"] is False

    forced = runner.invoke(
        app, ["train", "--config", str(config_path), "--run-id", "custom-run", "--force"]
    )

    assert forced.exit_code == ExitCode.SUCCESS, forced.output
    assert calls[1][1]["run_id"] == "custom-run"
    assert calls[1][1]["force"] is True


def test_train_rejects_unsafe_run_id_before_training(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import autoclipper.models.train as train_mod

    config_path = tmp_path / "train.yaml"
    config_path.write_text("x", encoding="utf-8")
    monkeypatch.setattr(train_mod, "load_config", lambda _path: SimpleNamespace(model="logreg"))

    def _unexpected(*_args: object, **_kwargs: object) -> Path:
        pytest.fail("train should not run with an invalid run id")

    monkeypatch.setattr(train_mod, "train", _unexpected)
    result = runner.invoke(app, ["train", "--config", str(config_path), "--run-id", "../escape"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error: --run-id" in _plain(result.output)


@pytest.mark.parametrize("kind", ["value-error", "run-exists"])
def test_train_maps_training_errors_to_user_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    import autoclipper.models.train as train_mod

    config_path = tmp_path / "train.yaml"
    config_path.write_text("x", encoding="utf-8")
    monkeypatch.setattr(train_mod, "load_config", lambda _path: SimpleNamespace(model="lightgbm"))
    error: Exception = (
        ValueError("dataset missing")
        if kind == "value-error"
        else train_mod.RunExistsError("run exists")
    )

    def _fail(*_args: object, **_kwargs: object) -> Path:
        raise error

    monkeypatch.setattr(train_mod, "train", _fail)
    result = runner.invoke(
        app, ["train", "--config", str(config_path), "--run-id", "my-run", "--force"]
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert f"Error: {error}" in _plain(result.output)


def test_ingest_rejects_invalid_vod_link_and_missing_media(tmp_path: Path) -> None:
    from autoclipper.schemas import INVALID_VOD_LINK_MESSAGE

    bad = runner.invoke(app, ["ingest", "not-a-vod-link"])
    assert bad.exit_code == ExitCode.USER_ERROR
    assert f"Error: {INVALID_VOD_LINK_MESSAGE}" in _plain(bad.output)

    missing_media = tmp_path / "missing.mp4"
    no_media = runner.invoke(app, ["ingest", "123456", "--media", str(missing_media)])
    assert no_media.exit_code == ExitCode.USER_ERROR
    assert f"Error: media file not found: {missing_media}" in _plain(no_media.output)


def test_ingest_passes_missing_credentials_and_salt_to_tools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[IngestTools] = []

    def _fake_ingest(video_id: str, **kwargs: Any) -> IngestReport:  # noqa: ANN401
        tools = kwargs["tools"]
        assert isinstance(tools, IngestTools)
        seen.append(tools)
        return IngestReport(
            video_id=video_id,
            steps=(StepResult("vod_meta", "ok", "saved"),),
        )

    def _unexpected_helix(*_args: object, **_kwargs: object) -> object:
        pytest.fail("HelixClient should not be built without Twitch credentials")

    monkeypatch.setattr(ingest_vod_mod, "ingest_vod", _fake_ingest)
    monkeypatch.setattr(twitch_api_mod, "HelixClient", _unexpected_helix)
    result = runner.invoke(app, ["ingest", "123456"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert len(seen) == 1
    assert seen[0].helix is None
    assert "TWITCH_CLIENT_ID" in (seen[0].missing_helix or "")
    assert seen[0].salt is None
    assert "AUTOCLIPPER_CHAT_HASH_SALT" in (seen[0].missing_salt or "")
    assert "vod_meta: ok - saved" in _plain(result.output)


def test_ingest_failed_step_exits_with_external_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _failed_ingest(video_id: str, **_kwargs: object) -> IngestReport:
        return IngestReport(
            video_id=video_id,
            steps=(StepResult("chat", "failed", "rate limited"),),
        )

    monkeypatch.setattr(ingest_vod_mod, "ingest_vod", _failed_ingest)
    result = runner.invoke(app, ["ingest", "123456"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    output = _plain(result.output)
    assert "chat: failed - rate limited" in output
    assert "Some steps failed; run the same command again to retry them." in output


def test_analyze_rejects_speech_top_n_without_speech_features(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _unexpected(*_args: object, **_kwargs: object) -> AnalysisResult:
        pytest.fail("analyze_vod should not be called for --speech-top-n alone")

    monkeypatch.setattr(analyze_mod, "analyze_vod", _unexpected)
    result = runner.invoke(app, ["analyze", "123456", "--speech-top-n", "10"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "Error: --speech-top-n requires --speech-features" in _plain(result.output)


def test_speech_features_writes_default_output_with_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    extraction = SimpleNamespace(
        features=pl.DataFrame({"candidate_id": ["c001"]}),
        by_candidate_id={"c001": _speech_features()},
        transcribed_candidates=1,
        cached_candidates=0,
        empty_audio_candidates=0,
        skipped_unavailable=False,
        warning="speech model unavailable",
        feature_version="v1+keywords-v1",
    )

    def _fake_extract(*_args: object, **kwargs: object) -> SimpleNamespace:
        assert kwargs["video_id"] == "123456"
        return extraction

    monkeypatch.setattr(speech_mod, "extract_speech_features", _fake_extract)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
        ],
    )

    target = artifacts / "features" / "123456_speech.parquet"
    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert target.is_file()
    assert pl.read_parquet(target).height == 1
    output = _plain(result.output)
    assert "Warning: speech model unavailable" in output
    expected = (
        f"Wrote {target} (1 of 1 candidates scored: 1 transcribed, 0 cached, "
        "feature_version=v1+keywords-v1)"
    )
    assert expected in output
    assert "past audio end" not in output


def test_speech_features_skips_output_when_whisper_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    extraction = SimpleNamespace(
        features=pl.DataFrame({"candidate_id": []}),
        by_candidate_id={},
        transcribed_candidates=0,
        cached_candidates=0,
        empty_audio_candidates=0,
        skipped_unavailable=True,
        warning="faster-whisper not installed",
        feature_version="v1+keywords-v1",
    )
    monkeypatch.setattr(speech_mod, "extract_speech_features", lambda *_args, **_kwargs: extraction)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = _plain(result.output)
    assert "Warning: faster-whisper not installed" in output
    assert "Wrote " not in output
    assert not (artifacts / "features" / "123456_speech.parquet").exists()


def test_speech_features_updates_analysis_result_atomically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    keywords = Path(__file__).resolve().parents[1] / "configs" / "speech_keywords.yaml"
    result_file = tmp_path / "result.json"
    result_file.write_text(_sample_analysis_result().model_dump_json(), encoding="utf-8")
    wav = tmp_path / "v.wav"
    wav.write_bytes(b"stub")
    out = tmp_path / "speech.parquet"
    features = _speech_features()
    extraction = SimpleNamespace(
        features=pl.DataFrame({"candidate_id": ["c001"]}),
        by_candidate_id={"c001": features},
        transcribed_candidates=1,
        cached_candidates=0,
        empty_audio_candidates=0,
        skipped_unavailable=False,
        warning=None,
        feature_version="v1+keywords-v1",
    )
    monkeypatch.setattr(speech_mod, "extract_speech_features", lambda *_args, **_kwargs: extraction)
    result = runner.invoke(
        app,
        [
            "speech-features",
            str(result_file),
            "--wav",
            str(wav),
            "--keywords",
            str(keywords),
            "--out",
            str(out),
            "--update-result",
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert out.is_file()
    updated = json.loads(result_file.read_text(encoding="utf-8"))
    assert updated["candidates"][0]["speech_features"] == features.model_dump()
    assert f"; updated {result_file}" in _plain(result.output)
    assert not result_file.with_name(f".{result_file.name}.part").exists()
