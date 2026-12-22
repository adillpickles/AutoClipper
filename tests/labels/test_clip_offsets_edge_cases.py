import wave
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest

from autoclipper.labels import alignment_study as study
from autoclipper.labels import clip_offsets as co
from autoclipper.labels.moments import CLIP_START, merge_clips_into_moments

RATE = co.SAMPLE_RATE_HZ
T0 = datetime(2026, 10, 1, 18, 0, tzinfo=UTC)


def write_wav(path: Path, samples: np.ndarray) -> Path:
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(RATE)
        writer.writeframes(pcm.tobytes())
    return path


def clips_frame(rows: list[dict[str, Any]], duration_s: float = 100.0) -> pl.DataFrame:
    ended_at = T0 + timedelta(seconds=duration_s)
    records = []
    for row in rows:
        offset = float(row["vod_offset_s"])
        post = bool(row.get("post", False))
        records.append(
            {
                "clip_id": row["clip_id"],
                "video_id": row.get("video_id", "v"),
                "vod_offset_s": offset,
                "duration_s": float(row.get("duration_s", 20.0)),
                "view_count": int(row.get("view_count", 10)),
                "created_at": ended_at + timedelta(days=1) if post else T0 + timedelta(seconds=10),
                "fetched_at": T0 + timedelta(days=5),
                "ended_at": ended_at,
            }
        )
    schema = {
        "clip_id": pl.String,
        "video_id": pl.String,
        "vod_offset_s": pl.Float64,
        "duration_s": pl.Float64,
        "view_count": pl.Int64,
        "created_at": pl.Datetime("us", "UTC"),
        "fetched_at": pl.Datetime("us", "UTC"),
        "ended_at": pl.Datetime("us", "UTC"),
    }
    return pl.DataFrame(records, schema=schema)


def make_vod(
    login: str,
    video_id: str,
    rows: list[dict[str, Any]],
    *,
    duration_s: float = 100.0,
) -> study.VodData:
    clips = clips_frame(rows, duration_s=duration_s)
    return study.VodData(
        video_id=video_id,
        login=login,
        duration_s=duration_s,
        clips=clips,
        moments=merge_clips_into_moments(clips, rule=CLIP_START).moments,
        series=pl.DataFrame(),
        n_clips=clips.height,
        n_clips_without_offset=0,
        n_clips_dropped=0,
        n_clips_cut=0,
        n_chat_after_end=0,
    )


def match_frame(rows: list[dict[str, Any]]) -> pl.DataFrame:
    base = {
        "video_id": "a1",
        "login": "a",
        "clip_class": "live",
        "duration_s": 30.0,
        "created_s": 1000.0,
        "true_start_s": 970.0,
        "shift_s": -30.0,
        "corr": 0.99,
        "margin": 0.5,
        "at_search_edge": False,
    }
    return pl.DataFrame(
        [{**base, **row} for row in rows],
        schema_overrides={
            "true_start_s": pl.Float64,
            "shift_s": pl.Float64,
            "corr": pl.Float64,
            "margin": pl.Float64,
            "at_search_edge": pl.Boolean,
        },
    )


def test_read_wav_empty_ranges_and_out_of_bounds(tmp_path: Path) -> None:
    path = write_wav(tmp_path / "one.wav", np.zeros(RATE))
    samples, start = co.read_wav(path, 5.0)
    assert (samples.size, start) == (0, 1.0)
    samples, start = co.read_wav(path, 0.5, 0.2)
    assert (samples.size, start) == (0, 0.5)
    samples, start = co.read_wav(path, -1.0)
    assert (samples.size, start) == (RATE, 0.0)


def test_match_clip_returns_none_when_audio_is_too_short(tmp_path: Path) -> None:
    path = write_wav(tmp_path / "one.wav", np.zeros(RATE))
    assert co.match_clip(np.zeros(100), path, reported_s=0.1, search_s=0.1) is None
    clip = np.random.default_rng(0).normal(size=2 * RATE)
    assert co.match_clip(clip, path, reported_s=0.0, search_s=0.0) is None


def test_match_clip_with_no_far_candidate_has_runner_up_minus_one(tmp_path: Path) -> None:
    path = write_wav(tmp_path / "noise.wav", np.random.default_rng(1).normal(size=5 * RATE))
    clip = np.random.default_rng(2).normal(size=320)
    match = co.match_clip(clip, path, reported_s=2.0, search_s=0.05)
    assert match is not None
    assert match.runner_up == -1.0
    assert match.margin == pytest.approx(match.corr + 1.0)
    assert match.clip_length_s == pytest.approx(0.02)


def test_select_clips_fills_what_it_can_with_per_vod_limit(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "loud.wav", np.full(100 * RATE, 0.2))
    vods = [
        make_vod(
            "a",
            "v1",
            [
                {"clip_id": "a1", "vod_offset_s": 10.0, "duration_s": 10.0, "view_count": 100},
                {"clip_id": "a2", "vod_offset_s": 30.0, "duration_s": 10.0, "view_count": 50},
            ],
        ),
        make_vod(
            "a",
            "v2",
            [{"clip_id": "a3", "vod_offset_s": 10.0, "duration_s": 10.0, "view_count": 10}],
        ),
        make_vod("b", "v3", []),
    ]
    paths = {"v1": wav, "v2": wav, "v3": wav}
    selection = co.select_clips(
        vods,
        wav_paths=paths,
        muted={},
        per_channel=10,
        live_per_channel=2,
        max_per_vod=1,
    )
    assert selection.clips["clip_id"].to_list() == ["a1", "a3"]
    assert selection.clips.schema == co.CANDIDATE_SCHEMA
    assert (selection.n_skipped_muted, selection.n_skipped_silent) == (0, 0)


def test_select_clips_and_candidates_handle_no_vods() -> None:
    selection = co.select_clips(
        [], wav_paths={}, muted={}, per_channel=3, live_per_channel=2, max_per_vod=1
    )
    assert selection.clips.height == 0
    assert selection.clips.schema == co.CANDIDATE_SCHEMA
    assert co.clip_candidates([]).schema == co.CANDIDATE_SCHEMA


def test_select_stratified_clips_rotates_cells_and_handles_empty_channels(
    tmp_path: Path,
) -> None:
    wav = write_wav(tmp_path / "loud.wav", np.full(100 * RATE, 0.2))
    vods = [
        make_vod(
            "a",
            "va",
            [
                {"clip_id": "a_live", "vod_offset_s": 10.0, "duration_s": 10.0},
                {"clip_id": "a_post", "vod_offset_s": 40.0, "duration_s": 10.0, "post": True},
            ],
        ),
        make_vod(
            "b",
            "vb",
            [
                {"clip_id": "b_live", "vod_offset_s": 10.0, "duration_s": 10.0},
                {"clip_id": "b_post", "vod_offset_s": 40.0, "duration_s": 10.0, "post": True},
            ],
        ),
        make_vod("c", "vc", []),
    ]
    paths = {"va": wav, "vb": wav, "vc": wav}
    selection = co.select_stratified_clips(
        vods,
        wav_paths=paths,
        muted={},
        exclude=set(),
        cell_counts=[(1, 0, 0, 0), (0, 0, 0, 1)],
        max_per_vod=9,
        max_silent_fraction=0.5,
        seed=3,
    )
    assert selection.clips["clip_id"].to_list() == ["a_live", "b_post"]
    assert selection.clips["stratum"].to_list() == ["top", "low"]
    assert selection.clips.schema == pl.Schema({**co.CANDIDATE_SCHEMA, "stratum": pl.String})


def test_select_stratified_clips_skips_used_per_vod_and_muted(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "loud.wav", np.full(100 * RATE, 0.2))
    used = make_vod(
        "used",
        "vu",
        [{"clip_id": "u1", "vod_offset_s": 10.0, "duration_s": 10.0, "view_count": 10}],
    )
    selection = co.select_stratified_clips(
        [used],
        wav_paths={"vu": wav},
        muted={},
        exclude=set(),
        cell_counts=[(1, 0, 1, 0)],
        max_per_vod=9,
        max_silent_fraction=0.5,
        seed=1,
    )
    assert selection.clips["clip_id"].to_list() == ["u1"]

    limited = make_vod(
        "limited",
        "vl",
        [
            {"clip_id": "d1", "vod_offset_s": 10.0, "duration_s": 10.0, "view_count": 100},
            {"clip_id": "d2", "vod_offset_s": 30.0, "duration_s": 10.0, "view_count": 50},
        ],
    )
    selection = co.select_stratified_clips(
        [limited],
        wav_paths={"vl": wav},
        muted={},
        exclude=set(),
        cell_counts=[(1, 0, 1, 0)],
        max_per_vod=1,
        max_silent_fraction=0.5,
        seed=1,
    )
    assert selection.clips["clip_id"].to_list() == ["d1"]

    muted = make_vod(
        "muted",
        "vm",
        [{"clip_id": "m1", "vod_offset_s": 20.0, "duration_s": 10.0}],
    )
    selection = co.select_stratified_clips(
        [muted],
        wav_paths={"vm": wav},
        muted={"vm": [(15.0, 5.0)]},
        exclude=set(),
        cell_counts=[(1, 0, 0, 0), (0, 1, 0, 0)],
        max_per_vod=9,
        max_silent_fraction=0.5,
        seed=1,
    )
    assert selection.clips.height == 0
    assert selection.n_skipped_muted == 1


def test_shift_vod_cuts_clips_at_the_vod_start() -> None:
    base = make_vod(
        "a",
        "v",
        [
            {"clip_id": "kept", "vod_offset_s": 5.0, "duration_s": 20.0},
            {"clip_id": "gone", "vod_offset_s": 2.0, "duration_s": 5.0},
        ],
    )
    moved = co.shift_vod(base, {"live": -10.0})
    assert moved.clips["clip_id"].to_list() == ["kept"]
    row = moved.clips.row(0, named=True)
    assert (row["vod_offset_s"], row["duration_s"]) == (0.0, 15.0)
    assert moved.moments["start_s"].to_list() == [0.0]
    assert moved.moments["end_s"].to_list() == [15.0]


def test_summarize_matches_with_no_strong_matches() -> None:
    frame = match_frame(
        [
            {"corr": 0.2, "margin": 0.5},
            {"corr": 0.9, "margin": 0.05},
            {"corr": 0.9, "margin": 0.5, "at_search_edge": True},
            {
                "clip_class": "post_stream",
                "true_start_s": None,
                "shift_s": None,
                "corr": None,
                "margin": None,
                "at_search_edge": None,
            },
        ]
    )
    summary = co.summarize_matches(
        frame, min_corr=0.6, min_margin=0.1, consistent_iqr_s=10, seed=1, n_resamples=10
    )
    assert (summary["n_strong"], summary["n_weak"]) == (0, 4)
    assert summary["weak_by_reason"] == {
        "no_match": 1,
        "low_corr": 1,
        "low_margin": 1,
        "at_search_edge": 1,
    }
    assert summary["corr_of_strong_p10"] is None
    assert summary["shift"]["all"] is None
    assert summary["end_residual"]["all"] is None
    assert summary["shift_vs_duration"] is None
    assert summary["live_true_end_minus_created_s"] is None


def test_summarize_matches_constant_shift_fit_and_audio_length_fallback() -> None:
    frame = match_frame(
        [
            {"duration_s": 10.0, "shift_s": -5.0, "true_start_s": 995.0},
            {"duration_s": 20.0, "shift_s": -5.0, "true_start_s": 995.0},
            {"duration_s": 30.0, "shift_s": -5.0, "true_start_s": 995.0},
        ]
    ).with_columns(clip_length_s=pl.Series([None, 20.0, 31.0]))
    summary = co.summarize_matches(
        frame, min_corr=0.6, min_margin=0.1, consistent_iqr_s=10, seed=1, n_resamples=10
    )
    fit = summary["shift_vs_duration"]
    assert fit is not None
    assert fit["slope"] == pytest.approx(0.0)
    assert fit["intercept_s"] == pytest.approx(-5.0)
    assert fit["r"] is None
    assert fit["residual_iqr_s"] == pytest.approx(0.0)
    audio = summary["end_residual"]["all"]
    metadata = summary["end_residual_metadata"]["all"]
    assert (audio["min_s"], audio["max_s"]) == (5.0, 26.0)
    assert (metadata["min_s"], metadata["max_s"]) == (5.0, 25.0)


def test_strong_matches_flags_nulls_and_search_edges() -> None:
    frame = match_frame(
        [
            {"clip_id": "ok"},
            {"clip_id": "edge", "at_search_edge": True},
            {"clip_id": "null-edge", "at_search_edge": None},
        ]
    )
    flagged, strong = co.strong_matches(frame, min_corr=0.6, min_margin=0.1)
    assert flagged["strong"].to_list() == [True, False, False]
    assert strong.height == 1


def test_summaries_handle_zero_resamples() -> None:
    frame = match_frame(
        [
            {"video_id": "v1", "shift_s": -30.0, "true_start_s": 970.0},
            {"video_id": "v2", "shift_s": -30.0, "true_start_s": 970.0},
        ]
    )
    summary = co.summarize_matches(
        frame, min_corr=0.6, min_margin=0.1, consistent_iqr_s=10, seed=1, n_resamples=0
    )
    stats = summary["shift"]["all"]
    assert stats is not None
    assert (stats["low_s"], stats["high_s"]) == (None, None)

    evaluation = co.evaluate_end_rule(
        frame,
        tolerance_s=2.0,
        max_median_abs_error_s=2.0,
        min_share_within_tolerance=0.7,
        min_corr=0.6,
        min_margin=0.1,
        seed=1,
        n_resamples=0,
    )
    overall = evaluation["overall"]
    assert overall is not None
    assert overall["median_abs_error_low_s"] is None
    assert overall["median_abs_error_high_s"] is None
    assert overall["share_within_tolerance_low"] is None
    assert overall["share_within_tolerance_high"] is None
    assert evaluation["result"] == "PASS"


def test_evaluate_end_rule_without_stratum_column() -> None:
    frame = match_frame(
        [
            {"video_id": "v1", "clip_class": "live"},
            {"video_id": "v2", "clip_class": "post_stream"},
        ]
    )
    result = co.evaluate_end_rule(
        frame,
        tolerance_s=2.0,
        max_median_abs_error_s=2.0,
        min_share_within_tolerance=0.7,
        min_corr=0.6,
        min_margin=0.1,
        seed=1,
        n_resamples=10,
    )
    assert result["result"] == "PASS"
    assert set(result["breakdown"]) == {"clip_class", "channel"}
