"""Commands and settings given bad files, paths or numbers answer with an error, not a traceback."""

from datetime import UTC, datetime
from pathlib import Path

import polars as pl
import pytest
import uvicorn
from typer.testing import CliRunner

from autoclipper.analysis import AnalysisResult, ScorerInfo, VodSummary
from autoclipper.cli import ExitCode, app
from autoclipper.config import ConfigError, get_settings
from autoclipper.schemas import PreflightReport

runner = CliRunner()
REPO = Path(__file__).resolve().parents[2]


def _result(video_id: str = "123456") -> AnalysisResult:
    return AnalysisResult(
        vod=VodSummary(
            video_id=video_id,
            broadcaster_id="99",
            broadcaster_display_name="Streamer",
            title="Test Stream",
            duration_s=60.0,
            created_at=datetime(2026, 10, 1, 12, 0, tzinfo=UTC),
        ),
        generated_at=datetime(2026, 10, 2, 12, 0, tzinfo=UTC),
        scorer=ScorerInfo(name="chat_loudness", kind="heuristic"),
        n_viewer_clips_total=0,
        candidates=(),
    )


def _clean_failure(result: object) -> None:
    exception = result.exception  # type: ignore[attr-defined]
    # Click's CliRunner records the expected SystemExit for a non-zero exit as `exception`.
    assert exception is None or (
        isinstance(exception, SystemExit) and exception.code == ExitCode.USER_ERROR
    ), repr(exception)
    assert result.exit_code == ExitCode.USER_ERROR  # type: ignore[attr-defined]
    assert "Error:" in result.output  # type: ignore[attr-defined]


# --- config: AUTOCLIPPER_MODEL_DIR -------------------------------------------------------------


def test_model_dir_expands_tilde_and_resolves_relative_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("AUTOCLIPPER_MODEL_DIR", "~/models")
    get_settings.cache_clear()

    settings = get_settings()

    assert settings.model_dir is not None
    assert settings.model_dir == home / "models"
    assert settings.model_dir.is_absolute()


@pytest.mark.parametrize("value", ["   ", "bad\nname"])
def test_model_dir_rejects_blank_and_control_character_paths(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_MODEL_DIR", value)
    get_settings.cache_clear()

    with pytest.raises(ConfigError, match="AUTOCLIPPER_MODEL_DIR"):
        get_settings()


# --- CLI commands that let errors escape as tracebacks -----------------------------------------


def test_highlights_reports_unreadable_result_file_cleanly(tmp_path: Path) -> None:
    result_file = tmp_path / "result.json"
    result_file.write_bytes(b"\xff\xfe not utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(app, ["highlights", str(result_file), "--video", str(video)])

    _clean_failure(result)


def test_highlights_reports_invalid_result_video_id_cleanly(tmp_path: Path) -> None:
    result_file = tmp_path / "result.json"
    result_file.write_text(_result("not-a-video-id").model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(app, ["highlights", str(result_file), "--video", str(video)])

    _clean_failure(result)


def test_speech_features_reports_unreadable_result_file_cleanly(tmp_path: Path) -> None:
    result_file = tmp_path / "result.json"
    result_file.write_bytes(b"\xff\xfe not utf-8")

    result = runner.invoke(app, ["speech-features", str(result_file)])

    _clean_failure(result)


def test_export_reports_malformed_channels_yaml_cleanly(tmp_path: Path) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    channels = tmp_path / "bad-channels.yaml"
    channels.write_text("channels: [unclosed\n", encoding="utf-8")

    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "0",
            "--end",
            "5",
            "--channel",
            "demo",
            "--channels",
            str(channels),
        ],
    )

    _clean_failure(result)


def test_serve_reports_malformed_channels_yaml_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    channels = tmp_path / "bad-channels.yaml"
    channels.write_text("channels: [unclosed\n", encoding="utf-8")
    monkeypatch.setenv("AUTOCLIPPER_SCORER", "chat_loudness")
    monkeypatch.setattr(
        "autoclipper.preflight.run_preflight",
        lambda settings, **kwargs: PreflightReport(status="ok", checks=()),
    )
    monkeypatch.setattr(
        uvicorn,
        "run",
        lambda *_args, **_kwargs: pytest.fail("uvicorn.run must not start with invalid channels"),
    )

    result = runner.invoke(
        app,
        [
            "serve",
            "--jobs",
            "pipeline",
            "--lexicon",
            str(REPO / "configs" / "lexicon.yaml"),
            "--ranking-rules",
            str(REPO / "configs" / "ranking.yaml"),
            "--channels",
            str(channels),
        ],
    )

    _clean_failure(result)


@pytest.mark.parametrize(
    ("start", "end"),
    [
        pytest.param("nan", "5", id="nan-start"),
        pytest.param("0", "inf", id="inf-end"),
    ],
)
def test_export_rejects_non_finite_bounds_cleanly(tmp_path: Path, start: str, end: str) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")

    result = runner.invoke(app, ["export", str(video), "--start", start, "--end", end])

    _clean_failure(result)


def test_ingest_reports_twenty_one_digit_vod_id_cleanly() -> None:
    result = runner.invoke(app, ["ingest", "1" * 21])

    _clean_failure(result)


def test_evaluate_reports_unwritable_report_dir_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    candidates = tmp_path / "candidates.parquet"
    pl.DataFrame(
        {
            "video_id": ["1"],
            "candidate_id": ["c1"],
            "start_s": [0.0],
            "end_s": [5.0],
            "score": [1.0],
        }
    ).write_parquet(candidates)
    moments = tmp_path / "moments.parquet"
    pl.DataFrame(
        {
            "video_id": pl.Series([], dtype=pl.String),
            "moment_id": pl.Series([], dtype=pl.String),
            "start_s": pl.Series([], dtype=pl.Float64),
            "end_s": pl.Series([], dtype=pl.Float64),
            "clip_ids": pl.Series([], dtype=pl.List(pl.String)),
            "clip_position": pl.Series([], dtype=pl.String),
        }
    ).write_parquet(moments)
    clips = tmp_path / "clips.parquet"
    pl.DataFrame(
        {
            "clip_id": pl.Series([], dtype=pl.String),
            "video_id": pl.Series([], dtype=pl.String),
            "view_count": pl.Series([], dtype=pl.Int64),
        }
    ).write_parquet(clips)
    artifacts_file = tmp_path / "artifacts-is-a-file"
    artifacts_file.write_bytes(b"not a directory")
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts_file))
    get_settings.cache_clear()

    result = runner.invoke(
        app,
        [
            "evaluate",
            "--candidates",
            str(candidates),
            "--moments",
            str(moments),
            "--clips",
            str(clips),
            "--dataset-version",
            "v1",
            "--scorer",
            "chat_spike",
        ],
    )

    _clean_failure(result)
