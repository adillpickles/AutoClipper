"""The setup page's choices in the analyze pipeline (#265): part of a VOD, clip length, and the
signal strength behind the results' grades.

The synthetic dataset is an ingested data dir (its catalog says every step ok), so each run
analyzes for real without any network.
"""

import json
import math
from datetime import UTC, datetime
from pathlib import Path

import polars as pl
import pytest
from typer.testing import CliRunner

from autoclipper.analysis import AnalysisRange, AnalysisResult
from autoclipper.analyze import AnalyzeError, analyze_vod, result_path
from autoclipper.cli import ExitCode, app, parse_range, parse_time_s
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ingest.twitch_api import Broadcaster
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import CLIP_LENGTHS_S, ClipLength
from autoclipper.synthetic import generate_dataset

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
NOW = datetime(2026, 10, 10, 12, 0, 0, tzinfo=UTC)


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, str, float]:
    """The synthetic dataset's first VOD (256 s, six viewer clips) as an ingested data dir."""
    root = tmp_path_factory.mktemp("options") / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _write_clip_snapshot(root, video_id)
    return root, video_id, float(vods["duration_s"][0])


def _write_clip_snapshot(root: Path, video_id: str) -> None:
    """This VOD's clip snapshot as ingest writes it, so the clips step counts as done."""
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    ).filter(pl.col("video_id") == video_id)
    snapshot_id = f"{video_id}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    captured = "2026-10-10T12:00:00Z"
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": video_id,
        "broadcaster_id": str(clips["broadcaster_id"][0]),
        "file": parquet.name,
        "capture_started_at": captured,
        "capture_ended_at": captured,
        "search_started_at": captured,
        "search_ended_at": captured,
        "n_ranges_queried": 1,
        "saturated_ranges": [],
        "complete": True,
        "n_clips": clips.height,
        "n_without_vod_offset": int(clips.filter(pl.col("vod_offset_s").is_null()).height),
        "vod_created_at": captured,
        "vod_age_days": 9.0,
        "mature": True,
        "stage_version": "1",
    }
    parquet.with_suffix(".json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")


def run(
    dataset: tuple[Path, str, float], lexicon: Lexicon, artifacts: Path, **options: object
) -> AnalysisResult:
    root, video_id, _ = dataset
    return analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=artifacts,
        tools=IngestTools(),  # every step is done; no client is ever called
        lexicon=lexicon,
        clock=lambda: NOW,
        **options,  # type: ignore[arg-type]
    )


# --- Part of a VOD --------------------------------------------------------------------------------


def test_a_ranged_analysis_ranks_only_inside_the_range(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    _, video_id, duration_s = dataset
    full = run(dataset, lexicon, tmp_path / "full")
    ranged = run(dataset, lexicon, tmp_path / "ranged", range_start_s=100.0)

    assert ranged.analysis_range == AnalysisRange(start_s=100.0, end_s=duration_s)
    assert full.analysis_range is None
    assert ranged.candidates
    assert all(100.0 <= c.start_s < c.end_s <= duration_s for c in ranged.candidates)
    # The full analysis ranks moments before 100 s, viewer clips among them: they're gone.
    skipped = [c for c in full.candidates if c.start_s < 100.0]
    assert any(c.n_viewer_clips for c in skipped)
    assert sum(c.n_viewer_clips for c in ranged.candidates) < sum(
        c.n_viewer_clips for c in full.candidates
    )
    # Only the range's windows were scored; the timeline still shows the whole stream.
    assert ranged.n_windows is not None
    assert full.n_windows is not None
    assert full.n_windows == 26
    assert ranged.n_windows == 16  # 100-250 s in 10 s windows, and the VOD's 6 s tail
    assert ranged.activity == full.activity
    assert ranged.n_viewer_clips_total == full.n_viewer_clips_total
    assert ranged.n_chat_messages == full.n_chat_messages
    # The result on disk records the range.
    saved = json.loads(result_path(tmp_path / "ranged", video_id).read_text(encoding="utf-8"))
    assert saved["analysis_range"] == {"start_s": 100.0, "end_s": duration_s}


def test_a_range_with_both_ends_keeps_candidates_between_them(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    ranged = run(dataset, lexicon, tmp_path, range_start_s=60.0, range_end_s=200.0)

    assert ranged.analysis_range == AnalysisRange(start_s=60.0, end_s=200.0)
    assert ranged.candidates
    assert all(60.0 <= c.start_s < c.end_s <= 200.0 for c in ranged.candidates)
    assert ranged.n_windows == 14


@pytest.mark.parametrize(
    ("start", "end"),
    [(0.0, None), (None, 256.0), (0.0, 10_000.0), (None, None)],
    ids=["from-0", "to-the-end", "past-the-end", "none"],
)
def test_a_full_range_request_gives_exactly_the_default_result(
    dataset: tuple[Path, str, float],
    lexicon: Lexicon,
    tmp_path: Path,
    start: float | None,
    end: float | None,
) -> None:
    _, video_id, duration_s = dataset
    assert duration_s == 256.0
    run(dataset, lexicon, tmp_path / "default")
    run(dataset, lexicon, tmp_path / "full", range_start_s=start, range_end_s=end)

    default_json = result_path(tmp_path / "default", video_id).read_bytes()
    full_json = result_path(tmp_path / "full", video_id).read_bytes()
    assert full_json == default_json
    assert b"analysis_range" not in full_json


@pytest.mark.parametrize(
    ("start", "end"),
    [(-5.0, None), (100.0, 50.0), (None, 0.0), (math.nan, None), (10.0, math.inf)],
)
def test_a_malformed_range_is_invalid_range_before_anything_runs(
    dataset: tuple[Path, str, float],
    lexicon: Lexicon,
    tmp_path: Path,
    start: float | None,
    end: float | None,
) -> None:
    stages: list[str] = []

    with pytest.raises(AnalyzeError) as caught:
        run(
            dataset,
            lexicon,
            tmp_path,
            range_start_s=start,
            range_end_s=end,
            on_stage=stages.append,
        )

    assert caught.value.code == "invalid_range"
    assert stages == []
    assert not (tmp_path / "analysis").exists()


def test_a_range_starting_at_the_vod_s_end_is_invalid_range_at_resolving_vod(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    stages: list[str] = []

    with pytest.raises(AnalyzeError) as caught:
        run(dataset, lexicon, tmp_path, range_start_s=256.0, on_stage=stages.append)

    assert caught.value.code == "invalid_range"
    # The VOD's length as h:mm:ss; a start exactly at the end is "at or after" it.
    assert "starts at 4:16, at or after the VOD ends (4:16)" in caught.value.message
    assert stages == ["resolving_vod"]
    assert not (tmp_path / "analysis").exists()


# --- Clip count (default and explicit) ----------------------------------------------------------


def test_auto_clip_count_and_an_explicit_count_are_recorded_on_the_result(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    auto = run(dataset, lexicon, tmp_path / "auto")
    assert auto.clip_count == 5  # 256 s: the automatic minimum

    explicit = run(dataset, lexicon, tmp_path / "explicit", clip_count=2)
    assert explicit.clip_count == 2
    # The result keeps its ranked candidate list (up to MAX_CANDIDATES), not just the shown 2.
    assert len(explicit.candidates) > 2

    ranged = run(dataset, lexicon, tmp_path / "ranged", range_start_s=100.0)
    assert ranged.clip_count == 5


def test_a_bad_clip_count_is_refused_before_anything_runs(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    stages: list[str] = []
    with pytest.raises(ValueError, match="clip_count"):
        run(dataset, lexicon, tmp_path, clip_count=0, on_stage=stages.append)
    with pytest.raises(ValueError, match="clip_count"):
        run(dataset, lexicon, tmp_path, clip_count=21, on_stage=stages.append)
    assert stages == []
    assert not (tmp_path / "analysis").exists()


# --- Clip length and signal strength --------------------------------------------------------------


@pytest.mark.parametrize("clip_length", list(CLIP_LENGTHS_S))
def test_each_clip_length_yields_candidates_within_its_bounds(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path, clip_length: ClipLength
) -> None:
    result = run(dataset, lexicon, tmp_path, clip_length=clip_length)

    min_len_s, max_len_s = CLIP_LENGTHS_S[clip_length]
    assert result.candidates
    assert any(c.source != "discovered" for c in result.candidates)  # viewer clips too
    for candidate in result.candidates:
        assert min_len_s <= candidate.end_s - candidate.start_s <= max_len_s, candidate


def test_a_ranged_long_clip_analysis_keeps_both_rules(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    result = run(
        dataset, lexicon, tmp_path, range_start_s=60.0, range_end_s=240.0, clip_length="long"
    )

    assert result.candidates
    for candidate in result.candidates:
        assert 60.0 <= candidate.start_s < candidate.end_s <= 240.0
        assert 60.0 <= candidate.end_s - candidate.start_s <= 90.0


def test_new_results_carry_signal_strength(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    result = run(dataset, lexicon, tmp_path)

    assert result.candidates
    for candidate in result.candidates:
        assert candidate.signal_strength is not None
        assert candidate.signal_strength.chat_z is not None
        assert candidate.signal_strength.audio_z is not None
    top = result.candidates[0].signal_strength
    assert top is not None
    assert top.chat_z is not None
    assert top.chat_z >= 1.0  # the planted highlight
    assert '"signal_strength"' in result.model_dump_json()


# --- The CLI ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "seconds"),
    [("90", 90.0), ("90.5", 90.5), ("1:30", 90.0), ("1:02:03", 3723.0), ("0:00:07.25", 7.25)],
)
def test_times_are_seconds_or_h_mm_ss(text: str, seconds: float) -> None:
    assert parse_time_s(text) == seconds


@pytest.mark.parametrize("text", ["", "1:", ":30", "1:60", "1:02:60", "1:2:3:4", "-5", "1h"])
def test_malformed_times_are_rejected(text: str) -> None:
    with pytest.raises(ValueError, match="time"):
        parse_time_s(text)


def test_ranges_may_leave_out_either_end() -> None:
    assert parse_range("10:00-1:30:00") == (600.0, 5400.0)
    assert parse_range("10:00-") == (600.0, None)
    assert parse_range("-1:00:00") == (None, 3600.0)
    for bad in ("-", "600", "600-60", "1:00-1:00"):
        with pytest.raises(ValueError, match=r"range|end after"):
            parse_range(bad)


@pytest.mark.parametrize(
    ("value", "message"),
    [("1:00-1:30", "at least 60 s"), ("2:00-1:00", "end after it starts"), ("ten-", "time")],
)
def test_the_cli_rejects_a_bad_range(value: str, message: str) -> None:
    result = CliRunner().invoke(app, ["analyze", "9100000001", f"--range={value}"])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "invalid_range" in result.output
    assert message in result.output


@pytest.mark.parametrize("text", ["9" * 400, "9" * 400 + ":00", "9" * 400 + ":00:00"])
def test_a_time_too_large_for_a_float_is_rejected(text: str) -> None:
    with pytest.raises(ValueError, match="too large"):
        parse_time_s(text)


@pytest.mark.parametrize(
    ("value", "start", "end"),
    [
        ("0-1:30", None, 90.0),  # a start of 0 is no start
        ("0.0004-61.23456", None, 61.235),  # milliseconds; 0.0004 rounds to 0
        ("10.12345-", 10.123, None),
    ],
)
def test_the_cli_normalizes_a_range_like_the_api(
    value: str,
    start: float | None,
    end: float | None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review of #280: the CLI's range goes through the API's normalization (§ 4.6)."""
    seen: dict[str, object] = {}

    def fake_analyze_vod(video_id: str, **kwargs: object) -> AnalysisResult:
        seen.update(kwargs)
        raise AnalyzeError("invalid_range", "stopped by the test")

    monkeypatch.setattr("autoclipper.analyze.analyze_vod", fake_analyze_vod)
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))

    result = CliRunner().invoke(
        app,
        [
            "analyze",
            "9100000001",
            f"--range={value}",
            "--clip-length=long",
            "--clip-count=12",
            "--lexicon",
            str(LEXICON_PATH),
        ],
    )

    assert result.exit_code == ExitCode.USER_ERROR, result.output
    assert "stopped by the test" in result.output
    assert (seen["range_start_s"], seen["range_end_s"], seen["clip_length"]) == (start, end, "long")
    assert seen["clip_count"] == 12


def test_the_cli_analyzes_part_of_a_vod_at_a_clip_length(
    dataset: tuple[Path, str, float],
    lexicon: Lexicon,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root, video_id, _ = dataset
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(root))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))

    def ingest_tools(**kwargs: object) -> IngestTools:
        del kwargs  # every step is already done; no client is needed
        return IngestTools(clock=lambda: NOW)

    monkeypatch.setattr("autoclipper.ingest.vod.IngestTools", ingest_tools)

    result = CliRunner().invoke(
        app,
        [
            "analyze",
            video_id,
            "--range",
            "1:00-3:20",
            "--clip-length",
            "short",
            "--lexicon",
            str(LEXICON_PATH),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert f"Analyzed {video_id} in 60-200 s" in result.output
    saved = AnalysisResult.model_validate_json(
        result_path(artifacts, video_id).read_text(encoding="utf-8")
    )
    assert saved.clip_count == 5
    assert saved.analysis_range == AnalysisRange(start_s=60.0, end_s=200.0)
    assert saved.candidates
    for candidate in saved.candidates:
        assert 60.0 <= candidate.start_s < candidate.end_s <= 200.0
        assert 15.0 <= candidate.end_s - candidate.start_s <= 30.0


def test_the_channel_is_reported_before_the_result_is_written(
    dataset: tuple[Path, str, float], lexicon: Lexicon, tmp_path: Path
) -> None:
    """`on_broadcaster` gets the channel the result names; without Helix, the cached row."""
    seen: list[object] = []

    result = run(dataset, lexicon, tmp_path, on_broadcaster=seen.append)

    (channel,) = seen
    assert isinstance(channel, Broadcaster)
    assert channel.broadcaster_id == result.vod.broadcaster_id
    assert channel.display_name == result.vod.broadcaster_display_name
    assert channel.login
