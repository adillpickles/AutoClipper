"""Tests for candidate generation on synthetic window scores with planted peaks."""

import json
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.analysis import AnalysisResult, Candidate, ScorerInfo, VodSummary
from autoclipper.labels.moments import merge_clips_into_moments
from autoclipper.labels.windows import make_windows, windows_for_vods
from autoclipper.models.candidates import (
    EXPORT_MAX_LEN_S,
    CandidateParams,
    MomentInput,
    candidate_params_for,
    generate_candidates,
    generate_candidates_with_trace,
)
from autoclipper.schemas import CLIP_LENGTHS_S, ClipLength
from autoclipper.synthetic import generate_dataset


def scores_with_peaks(
    duration_s: float, peaks: dict[int, float], base: float = 0.0
) -> pl.DataFrame:
    """10 s windows scoring `base`, with a planted score at the given window indexes."""
    windows = make_windows("v", duration_s)
    values = np.full(windows.height, base)
    for index, value in peaks.items():
        values[index] = value
    return windows.select("window_id", "start_s", "end_s").with_columns(score=pl.Series(values))


def test_planted_peaks_become_ranked_candidates_starting_20_s_before() -> None:
    scores = scores_with_peaks(600.0, {10: 5.0, 30: 9.0, 50: 3.0})

    candidates = generate_candidates(scores, duration_s=600.0)

    assert [(c.rank, c.score) for c in candidates[:3]] == [(1, 9.0), (2, 5.0), (3, 3.0)]
    top = candidates[0]
    assert top.start_s == 300.0 - 20.0
    assert 20.0 <= top.end_s - top.start_s <= 45.0
    assert top.start_s <= 300.0
    assert top.end_s >= 310.0
    assert all(c.source == "discovered" and c.n_viewer_clips == 0 for c in candidates)
    assert [c.candidate_id for c in candidates] == [
        f"c{i:03d}" for i in range(1, len(candidates) + 1)
    ]


def test_peaks_within_60_s_of_a_higher_one_are_suppressed() -> None:
    # Peaks at 100 s and 150 s (50 s apart): only the higher survives; 300 s is far enough.
    scores = scores_with_peaks(600.0, {10: 4.0, 15: 6.0, 30: 2.0})

    candidates = generate_candidates(
        scores, duration_s=600.0, params=CandidateParams(smooth_windows=1)
    )

    assert [c.score for c in candidates[:2]] == [6.0, 2.0]
    assert all(abs(c.start_s - (100.0 - 20.0)) > 1 for c in candidates)


def test_a_long_high_stretch_extends_the_end_but_stays_under_45_s() -> None:
    scores = scores_with_peaks(600.0, dict.fromkeys(range(20, 30), 5.0))

    (first, *_) = generate_candidates(
        scores, duration_s=600.0, params=CandidateParams(smooth_windows=1)
    )

    assert first.start_s == 200.0 - 20.0
    assert first.end_s - first.start_s == 45.0


def test_a_peak_at_the_vod_start_is_moved_inside_the_vod() -> None:
    scores = scores_with_peaks(300.0, {0: 7.0})

    (first, *_) = generate_candidates(scores, duration_s=300.0)

    assert first.start_s == 0.0
    assert 20.0 <= first.end_s <= 45.0


def test_a_peak_at_the_vod_end_ends_with_the_vod() -> None:
    scores = scores_with_peaks(300.0, {29: 7.0})

    (first, *_) = generate_candidates(scores, duration_s=300.0)

    assert first.end_s == 300.0
    assert first.start_s <= 290.0


def test_shortlist_keeps_the_best_50() -> None:
    peaks = {i: float(i) for i in range(0, 600, 7)}  # 86 peaks 70 s apart
    scores = scores_with_peaks(6000.0, peaks, base=-1.0)

    candidates = generate_candidates(
        scores, duration_s=6000.0, params=CandidateParams(smooth_windows=1)
    )

    assert len(candidates) == 50
    assert candidates[0].score == 595.0
    assert min(c.score for c in candidates) == float(sorted(peaks.values())[-50])


def test_a_flat_vod_gives_one_candidate_and_an_empty_one_none() -> None:
    assert len(generate_candidates(scores_with_peaks(300.0, {}), duration_s=300.0)) == 1
    empty = scores_with_peaks(300.0, {}).clear()
    assert generate_candidates(empty, duration_s=300.0) == []


def test_viewer_clip_moments_mark_overlaps_as_both_and_add_the_rest() -> None:
    scores = scores_with_peaks(600.0, {30: 9.0, 45: 2.5})
    moments = [
        MomentInput("v:m0", 290.0, 320.0, ("a", "b")),  # overlaps the 300 s candidate
        MomentInput("v:m1", 500.0, 530.0, ("c",)),  # nothing discovered there
    ]

    candidates = generate_candidates(scores, duration_s=600.0, moments=moments)

    by_source = {c.source: c for c in candidates}
    assert by_source["both"].n_viewer_clips == 2
    assert by_source["both"].score == 9.0
    clipped = by_source["viewer_clips"]
    assert clipped.n_viewer_clips == 1
    assert clipped.start_s >= 500.0 - 20.0
    assert clipped.end_s <= 600.0
    assert 20.0 <= clipped.end_s - clipped.start_s <= 45.0


def test_a_vod_with_zero_viewer_clips_gives_only_discovered_candidates() -> None:
    candidates = generate_candidates(
        scores_with_peaks(600.0, {20: 4.0}), duration_s=600.0, moments=[]
    )

    assert candidates
    assert {c.source for c in candidates} == {"discovered"}


def test_top_signals_name_the_strong_features_strongest_first() -> None:
    scores = scores_with_peaks(300.0, {10: 5.0})
    features = scores.select("window_id").with_columns(
        chat_msg_rate_z=pl.Series([3.0 if i == 10 else 0.0 for i in range(30)]),
        audio_rms_max_z=pl.Series([1.5 if i == 11 else 0.0 for i in range(30)]),
        chat_unique_rate_z=pl.Series([0.5] * 30),  # below the 1.0 threshold
    )

    candidates = generate_candidates(scores, duration_s=300.0, features=features)

    assert candidates[0].top_signals == ("chat_msg_rate_z", "audio_rms_max_z")


def test_without_features_top_signals_are_empty() -> None:
    candidates = generate_candidates(scores_with_peaks(300.0, {10: 5.0}), duration_s=300.0)

    assert all(c.top_signals == () for c in candidates)


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda s: s.drop("score"), "missing columns: score"),
        (lambda s: s.with_columns(score=pl.lit(float("nan"))), "finite"),
        (lambda s: pl.concat([s, s]), "overlap"),
    ],
)
def test_bad_scores_are_rejected(change: object, message: str) -> None:
    scores = scores_with_peaks(100.0, {})

    with pytest.raises(ValueError, match=message):
        generate_candidates(change(scores), duration_s=100.0)  # type: ignore[operator]


def test_candidates_make_a_valid_analysis_result_on_the_synthetic_dataset(tmp_path: Path) -> None:
    # Score = chat burst + loudness, like the chat_loudness baseline, from planted signals.
    dataset = generate_dataset(tmp_path / "synthetic", seed=1)
    root = dataset.out_dir
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    clips = pl.read_parquet(root / "processed" / "clips" / "synthetic-seed-1.parquet")
    moments = merge_clips_into_moments(clips).moments

    for vod in manifest["vods"]:
        video_id = vod["video_id"]
        windows = windows_for_vods(vods.filter(pl.col("video_id") == video_id))
        planted = [e["time_s"] for e in vod["planted_events"]]
        scores = windows.select(
            "window_id",
            "start_s",
            "end_s",
            score=pl.sum_horizontal(
                *[
                    ((pl.col("start_s") <= t) & (pl.col("end_s") > t)).cast(pl.Float64) * 3
                    for t in planted
                ]
            ),
        )
        own = [
            MomentInput(r["moment_id"], r["start_s"], r["end_s"], tuple(r["clip_ids"]))
            for r in moments.filter(pl.col("video_id") == video_id).iter_rows(named=True)
        ]
        row = vods.filter(pl.col("video_id") == video_id).row(0, named=True)
        candidates = generate_candidates(scores, duration_s=row["duration_s"], moments=own)

        result = AnalysisResult(
            generated_at=datetime(2026, 11, 4, tzinfo=UTC),
            vod=VodSummary(
                video_id=video_id,
                title=row["title"],
                broadcaster_id=row["broadcaster_id"],
                broadcaster_display_name="user_001",
                duration_s=row["duration_s"],
                created_at=row["created_at"],
            ),
            scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
            n_viewer_clips_total=sum(len(m.clip_ids) for m in own),
            candidates=tuple(candidates),
        )
        # Every planted highlight is inside one of the top candidates.
        for t in planted:
            assert any(c.start_s <= t < c.end_s for c in result.candidates[: len(planted)]), (
                video_id,
                t,
            )
        if not own:
            assert {c.source for c in result.candidates} == {"discovered"}
        json.loads(result.model_dump_json())  # serializes


def test_a_sharp_spike_next_to_a_broad_stretch_keeps_the_highest_window() -> None:
    # Raw 9 at window 30, 5 at windows 33-35: smoothed, the stretch is higher, but the ranking
    # uses raw scores, so the spike must not be suppressed by it.
    scores = scores_with_peaks(600.0, {30: 9.0, 33: 5.0, 34: 5.0, 35: 5.0})

    (first, *_) = generate_candidates(scores, duration_s=600.0)

    assert first.score == 9.0
    assert first.start_s <= 300.0 < first.end_s


def test_score_ties_rank_the_earlier_start_first() -> None:
    scores = scores_with_peaks(600.0, {40: 4.0, 10: 4.0})

    candidates = generate_candidates(
        scores, duration_s=600.0, params=CandidateParams(smooth_windows=1)
    )

    assert [c.start_s for c in candidates[:2]] == [80.0, 380.0]


def test_a_climb_and_a_flat_start_are_not_peaks() -> None:
    # Flat zeros, a step up to 2 for 10 windows (100 s), then the spike: one candidate only.
    peaks = dict.fromkeys(range(10, 20), 2.0) | {20: 6.0}
    scores = scores_with_peaks(300.0, peaks)

    candidates = generate_candidates(
        scores, duration_s=300.0, params=CandidateParams(smooth_windows=1)
    )

    assert [c.score for c in candidates] == [6.0]


def test_moments_merge_into_discovered_candidates_only_whatever_their_order() -> None:
    flat = scores_with_peaks(600.0, {})
    moments = [MomentInput("m0", 400.0, 405.0, ("a",)), MomentInput("m1", 412.0, 418.0, ("b",))]

    forward = generate_candidates(flat, duration_s=600.0, moments=moments)
    backward = generate_candidates(flat, duration_s=600.0, moments=moments[::-1])

    clipped = [c for c in forward if c.source == "viewer_clips"]
    assert len(clipped) == 2
    assert all(c.n_viewer_clips == 1 for c in clipped)
    assert [(c.start_s, c.end_s) for c in forward] == [(c.start_s, c.end_s) for c in backward]


def test_a_moment_over_several_candidates_marks_each_both() -> None:
    scores = scores_with_peaks(600.0, {20: 5.0, 27: 4.0})
    moments = [MomentInput("m0", 190.0, 290.0, ("a", "b", "c"))]

    candidates = generate_candidates(
        scores,
        duration_s=600.0,
        moments=moments,
        params=CandidateParams(smooth_windows=1, min_gap_s=60.0),
    )

    both = [c for c in candidates if c.source == "both"]
    assert len(both) == 2
    assert all(c.n_viewer_clips == 3 for c in both)


def test_a_viewer_clip_candidate_is_cut_around_its_best_window() -> None:
    # A 120 s moment with its best window at 200-210 s: cut to 45 s starting 20 s before it.
    scores = scores_with_peaks(600.0, {20: 3.0, 50: 9.0})
    moments = [MomentInput("m0", 150.0, 270.0, ("a",))]

    candidates = generate_candidates(
        scores,
        duration_s=600.0,
        moments=moments,
        params=CandidateParams(smooth_windows=1, shortlist_k=1),
    )

    # The 9.0 peak is the whole shortlist; the moment covers only the 3.0 peak, which is a
    # surviving peak outside the shortlist, so it comes back as `both`.
    clip_backed = [c for c in candidates if c.n_viewer_clips]
    assert [c.source for c in clip_backed] == ["both"]
    assert clip_backed[0].score == 3.0


def test_a_viewer_clip_that_starts_inside_its_best_window_does_not_cut_it() -> None:
    # 500-510 s scores best over the clips' span, and is no candidate of its own: 450 s, less
    # than a minute before it, scores higher.
    scores = scores_with_peaks(600.0, {10: 7.0, 45: 9.0, 50: 5.0})
    params = CandidateParams(smooth_windows=1)

    def candidates(*moments: MomentInput) -> list[Candidate]:
        return generate_candidates(scores, duration_s=600.0, moments=moments, params=params)

    def clipped(start_s: float) -> Candidate:
        found = candidates(MomentInput("m0", start_s, 530.0, ("a",)))
        # Nothing but the viewers' own candidate depends on their clips.
        spans = [(c.start_s, c.end_s, c.score) for c in found if c.source == "discovered"]
        assert spans == [(c.start_s, c.end_s, c.score) for c in candidates()]
        (own,) = [c for c in found if c.source == "viewer_clips"]
        return own

    assert clipped(508.0).start_s == 500.0
    # Clips that start before their best window, or with it, start where they did.
    assert clipped(500.0).start_s == 500.0
    assert clipped(494.0).start_s == 494.0


def test_empty_and_out_of_range_moments_are_skipped() -> None:
    scores = scores_with_peaks(300.0, {10: 5.0})
    moments = [MomentInput("empty", 100.0, 110.0, ()), MomentInput("late", 400.0, 420.0, ("a",))]

    candidates = generate_candidates(scores, duration_s=300.0, moments=moments)

    assert {c.source for c in candidates} == {"discovered"}


def test_a_moment_reaching_into_a_range_by_less_than_a_window_still_marks_its_candidate(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A range edge off the 10 s grid leaves a strip before the first ranked window. A moment
    ending in that strip can't become a candidate, but a discovered one stretched into the
    strip still overlaps it and is `both`. Its drop is logged at info, not warned about."""
    import logging

    caplog.set_level(logging.INFO)
    span = (1004.37, 1800.0)
    starts = [float(s) for s in range(1010, 1800, 10)]  # the windows fully inside the range
    scores = pl.DataFrame(
        {
            "window_id": [f"w{int(s)}" for s in starts],
            "start_s": starts,
            "end_s": [s + 10.0 for s in starts],
            "score": [5.0 if s == 1010.0 else 0.0 for s in starts],
        }
    )
    moment = MomentInput("m1", 985.0, 1008.0, ("clip_a",))

    candidates = generate_candidates(scores, duration_s=3600.0, moments=[moment], bounds_s=span)

    top = candidates[0]
    assert top.start_s < 1008.0
    assert (top.source, top.n_viewer_clips) == ("both", 1)
    assert not [
        r
        for r in caplog.records
        if r.name == "autoclipper.models.candidates" and r.levelno >= logging.WARNING
    ]


def test_duplicate_feature_rows_are_rejected() -> None:
    scores = scores_with_peaks(100.0, {5: 1.0})
    features = pl.concat([scores.select("window_id")] * 2).with_columns(chat_msg_rate_z=pl.lit(1.0))

    with pytest.raises(ValueError, match="window_id more than once"):
        generate_candidates(scores, duration_s=100.0, features=features)


def test_independent_discovery_finds_the_planted_synthetic_highlights(tmp_path: Path) -> None:
    # No moments passed: the chat + loudness signals alone must put every planted highlight in
    # the top candidates.
    from autoclipper.features.audio import compute_audio_features
    from autoclipper.features.chat import compute_chat_features, load_lexicon

    dataset = generate_dataset(tmp_path / "synthetic", seed=1)
    root = dataset.out_dir
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    lexicon = load_lexicon(Path(__file__).parents[2] / "configs" / "lexicon.yaml")
    for vod in manifest["vods"]:
        video_id = vod["video_id"]
        windows = windows_for_vods(vods.filter(pl.col("video_id") == video_id))
        chat = compute_chat_features(
            windows,
            pl.read_parquet(root / "interim" / "chat" / f"{video_id}.parquet"),
            lexicon=lexicon,
        )
        audio = compute_audio_features(windows, root / "interim" / "audio" / f"{video_id}.wav")
        features = chat.drop("feature_version").join(audio.drop("feature_version"), on="window_id")
        scores = windows.join(features, on="window_id").select(
            "window_id",
            "start_s",
            "end_s",
            score=pl.col("chat_msg_rate_z") + pl.col("audio_rms_max_z"),
        )

        candidates = generate_candidates(scores, duration_s=vod["duration_s"], features=features)

        planted = [e["time_s"] for e in vod["planted_events"]]
        top = candidates[: len(planted) + 1]
        for t in planted:
            assert any(c.start_s <= t < c.end_s for c in top), (video_id, t)
        assert all(c.source == "discovered" for c in candidates)
        assert top[0].top_signals  # the strongest candidate is explained


# --- Clip length and the analyzed range (#265) ---------------------------------------------------


def test_the_export_maximum_caps_every_clip_length() -> None:
    from autoclipper.export.clip import MAX_CLIP_DURATION_S

    assert EXPORT_MAX_LEN_S == MAX_CLIP_DURATION_S
    assert candidate_params_for("auto") == CandidateParams()
    for clip_length, (min_len_s, max_len_s) in CLIP_LENGTHS_S.items():
        params = candidate_params_for(clip_length)
        assert (params.min_len_s, params.max_len_s) == (min_len_s, max_len_s)
        assert params.max_len_s <= EXPORT_MAX_LEN_S
    with pytest.raises(ValueError, match="unknown clip length"):
        candidate_params_for("huge")  # type: ignore[arg-type]


@pytest.mark.parametrize("clip_length", list(CLIP_LENGTHS_S))
def test_each_clip_length_s_bounds_hold(clip_length: ClipLength) -> None:
    """Spikes, long stretches, a peak at either edge and viewer-clip moments of every size."""
    duration_s = 3000.0
    peaks = {0: 8.0, 40: 6.0, 299: 7.0} | dict.fromkeys(range(100, 118), 5.0)
    peaks |= {200: 9.0, 201: 8.5, 250: 4.0}
    scores = scores_with_peaks(duration_s, peaks)
    moments = [
        MomentInput("v:m0", 1500.0, 1505.0, ("a",)),  # a 5 s clip
        MomentInput("v:m1", 2000.0, 2120.0, ("b", "c")),  # a 2 min stretch of clips
    ]
    params = candidate_params_for(clip_length)

    candidates = generate_candidates(scores, duration_s=duration_s, moments=moments, params=params)

    min_len_s, max_len_s = CLIP_LENGTHS_S[clip_length]
    assert {c.source for c in candidates} >= {"discovered", "viewer_clips"}
    for candidate in candidates:
        assert min_len_s <= candidate.end_s - candidate.start_s <= max_len_s, candidate


def test_candidates_stay_inside_the_analyzed_range() -> None:
    duration_s = 3000.0
    span = (600.0, 1800.0)
    # Only the range's windows are ranked; peaks right at both of its edges.
    scores = scores_with_peaks(duration_s, {60: 9.0, 100: 5.0, 179: 8.0}).filter(
        (pl.col("start_s") >= span[0]) & (pl.col("end_s") <= span[1])
    )
    moments = [
        MomentInput("v:m0", 590.0, 615.0, ("a",)),  # straddles the start
        MomentInput("v:m1", 1300.0, 1330.0, ("b",)),
    ]

    for clip_length in CLIP_LENGTHS_S:
        candidates = generate_candidates(
            scores,
            duration_s=duration_s,
            moments=moments,
            params=candidate_params_for(clip_length),
            bounds_s=span,
        )

        assert candidates
        assert all(span[0] <= c.start_s < c.end_s <= span[1] for c in candidates)
        top = candidates[0]
        assert (top.score, top.start_s) == (9.0, 600.0)  # moved inside, not before the range


def test_the_whole_vod_as_bounds_changes_nothing() -> None:
    scores = scores_with_peaks(600.0, {0: 7.0, 30: 9.0, 59: 6.0})
    moments = [MomentInput("v:m0", 500.0, 530.0, ("c",))]

    default = generate_candidates(scores, duration_s=600.0, moments=moments)
    whole = generate_candidates(scores, duration_s=600.0, moments=moments, bounds_s=(0.0, 600.0))

    assert whole == default


@pytest.mark.parametrize("bounds", [(-1.0, 100.0), (100.0, 100.0), (0.0, 700.0), (5.0, 1.0)])
def test_bounds_outside_the_vod_are_rejected(bounds: tuple[float, float]) -> None:
    with pytest.raises(ValueError, match="bounds_s"):
        generate_candidates(scores_with_peaks(600.0, {}), duration_s=600.0, bounds_s=bounds)


def test_trace_preserves_full_precision_on_near_tie_and_partial_edge_smoothing() -> None:
    """Four-decimal rounding would flatten `[0, 0.00001, 0.00004, 0.00001, 0]` into zeros even
    though window 2 wins and carries score `0.00004` (#354)."""
    raw = [0.0, 0.00001, 0.00004, 0.00001, 0.0]
    scores = pl.DataFrame(
        {
            "window_id": [f"v:w{i}" for i in range(len(raw))],
            "start_s": [i * 10.0 for i in range(len(raw))],
            "end_s": [(i + 1) * 10.0 for i in range(len(raw))],
            "score": raw,
        }
    )

    candidates, trace = generate_candidates_with_trace(scores, duration_s=50.0)

    assert trace is not None
    assert list(trace.scores) == raw
    expected_smoothed = [
        (raw[0] + raw[1]) / 2,
        (raw[0] + raw[1] + raw[2]) / 3,
        (raw[1] + raw[2] + raw[3]) / 3,
        (raw[2] + raw[3] + raw[4]) / 3,
        (raw[3] + raw[4]) / 2,
    ]
    assert list(trace.smoothed) == pytest.approx(expected_smoothed, rel=1e-12, abs=0.0)
    assert trace.peak_indices == (2,)
    assert trace.kept_peak_indices == (2,)
    assert len(candidates) == 1
    assert candidates[0].score == 0.00004
    assert trace.scores[2] == candidates[0].score

    # JSON roundtrip must keep the winner distinct from its neighbours.
    doc = AnalysisResult(
        generated_at=datetime(2026, 10, 19, 15, 0, tzinfo=UTC),
        vod=VodSummary(
            video_id="v",
            title="t",
            broadcaster_id="b",
            broadcaster_display_name="B",
            duration_s=50.0,
            created_at=datetime(2026, 10, 19, 14, 0, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        candidates=tuple(candidates),
        n_windows=5,
        window_scores=trace,
    )
    reloaded = AnalysisResult.model_validate_json(doc.model_dump_json())
    assert reloaded.window_scores is not None
    assert reloaded.window_scores.scores[2] > reloaded.window_scores.scores[1] > 0.0
    assert reloaded.window_scores.scores[2] == reloaded.candidates[0].score


def test_trace_rejects_variable_end_times_but_keeps_short_vod_tail() -> None:
    """`WindowScores` reconstructs window `i` as `[start_s + i*stride_s, min(...+window_s, dur))`,
    so variable middle ends must omit the trace while a clamped final VOD tail is kept (#354)."""
    variable_ends = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2"],
            "start_s": [0.0, 10.0, 20.0],
            "end_s": [10.0, 16.0, 30.0],
            "score": [0.5, 3.0, 0.2],
        }
    )
    candidates_var, trace_var = generate_candidates_with_trace(variable_ends, duration_s=30.0)
    assert candidates_var
    assert trace_var is None

    short_tail = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2"],
            "start_s": [0.0, 10.0, 20.0],
            "end_s": [10.0, 20.0, 26.0],
            "score": [0.5, 3.0, 0.2],
        }
    )
    candidates_tail, trace_tail = generate_candidates_with_trace(short_tail, duration_s=26.0)
    assert candidates_tail
    assert trace_tail is not None
    assert (trace_tail.start_s, trace_tail.window_s, trace_tail.stride_s) == (0.0, 10.0, 10.0)
    assert len(trace_tail.scores) == 3

    # Late in a long VOD (~5.5 h), default relative tolerance would hide a 0.1 s short middle
    # window (20019.9 vs 20020.0); rtol=0 with absolute tolerance rejects it while keeping a tail.
    late_short_middle = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2"],
            "start_s": [20000.0, 20010.0, 20020.0],
            "end_s": [20010.0, 20019.9, 20030.0],
            "score": [0.5, 3.0, 0.2],
        }
    )
    candidates_late_var, trace_late_var = generate_candidates_with_trace(
        late_short_middle, duration_s=20030.0
    )
    assert candidates_late_var
    assert trace_late_var is None

    late_valid_tail = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2"],
            "start_s": [20000.0, 20010.0, 20020.0],
            "end_s": [20010.0, 20020.0, 20026.0],
            "score": [0.5, 3.0, 0.2],
        }
    )
    candidates_late_tail, trace_late_tail = generate_candidates_with_trace(
        late_valid_tail, duration_s=20026.0
    )
    assert candidates_late_tail
    assert trace_late_tail is not None
    assert trace_late_tail.start_s == 20000.0
