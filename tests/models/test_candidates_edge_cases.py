"""Edge cases of `autoclipper.models.candidates`: validation and edge bounds."""

from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.labels.windows import make_windows
from autoclipper.models import candidates as candidates_mod
from autoclipper.models.candidates import (
    CandidateParams,
    _Draft,
    _top_signals,
    generate_candidates,
    generate_candidates_with_trace,
)


def scores_with_peaks(
    duration_s: float, peaks: dict[int, float], base: float = 0.0
) -> pl.DataFrame:
    windows = make_windows("v", duration_s)
    values = np.full(windows.height, base)
    for index, value in peaks.items():
        values[index] = value
    return windows.select("window_id", "start_s", "end_s").with_columns(score=pl.Series(values))


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"smooth_windows": 0}, "smooth_windows and shortlist_k"),
        ({"shortlist_k": 0}, "smooth_windows and shortlist_k"),
        ({"max_signals": -1}, "smooth_windows and shortlist_k"),
        ({"min_gap_s": -1.0}, "gap, padding and lengths"),
        ({"pre_s": float("nan")}, "gap, padding and lengths"),
        ({"post_s": -0.1}, "gap, padding and lengths"),
        ({"min_len_s": 0.0}, "need 0 < min_len_s <= max_len_s"),
        ({"min_len_s": 50.0, "max_len_s": 45.0}, "need 0 < min_len_s <= max_len_s"),
        ({"half_peak": -0.1}, "half_peak must be between 0 and 1"),
        ({"half_peak": 1.1}, "half_peak must be between 0 and 1"),
    ],
)
def test_candidate_params_reject_invalid_values(kwargs: dict[str, float], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        CandidateParams(**kwargs)  # pyright: ignore[reportArgumentType]


def test_invalid_duration_and_bounds_are_rejected() -> None:
    scores = scores_with_peaks(100.0, {})

    for duration in (0.0, -1.0, float("nan")):
        with pytest.raises(ValueError, match="duration_s must be positive"):
            generate_candidates(scores, duration_s=duration)
    for bounds in ((float("nan"), 100.0), (0.0, float("inf"))):
        with pytest.raises(ValueError, match="bounds_s"):
            generate_candidates(scores, duration_s=100.0, bounds_s=bounds)


def test_scores_with_nulls_are_rejected() -> None:
    scores = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2"],
            "start_s": [0.0, 10.0, 20.0],
            "end_s": [10.0, 20.0, 30.0],
            "score": pl.Series([1.0, None, 0.0], dtype=pl.Float64),
        }
    )

    with pytest.raises(ValueError, match="nulls in: score"):
        generate_candidates(scores, duration_s=30.0)


def test_features_without_window_id_and_no_signals_requested(tmp_path: Path) -> None:
    scores = scores_with_peaks(300.0, {10: 5.0})
    features_without_id = pl.DataFrame({"chat_msg_rate_z": [3.0] * 30})
    candidates = generate_candidates(scores, duration_s=300.0, features=features_without_id)
    assert candidates[0].top_signals == ()

    features = scores.select("window_id").with_columns(
        chat_msg_rate_z=pl.lit(3.0), audio_rms_max_z=pl.lit(2.0)
    )
    candidates = generate_candidates(
        scores,
        duration_s=300.0,
        features=features,
        params=CandidateParams(max_signals=0),
        audio_path=tmp_path / "missing.wav",
    )
    assert candidates[0].top_signals == ()


def test_a_tail_peak_beyond_the_shortlist_is_not_snapped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[float, float]] = []

    def fake_snap(
        wav_path: Path, start_s: float, end_s: float, **kwargs: object
    ) -> tuple[float, float]:
        del wav_path, kwargs
        calls.append((start_s, end_s))
        return start_s, end_s

    monkeypatch.setattr(candidates_mod, "snap_interval_to_wav", fake_snap)
    wav = tmp_path / "vod.wav"
    wav.write_bytes(b"x")
    scores = scores_with_peaks(600.0, {10: 9.0, 40: 5.0})

    candidates = generate_candidates(
        scores,
        duration_s=600.0,
        params=CandidateParams(smooth_windows=1, shortlist_k=1),
        audio_path=wav,
    )

    assert len(candidates) == 1
    assert candidates[0].score == 9.0
    assert len(calls) == 1
    assert calls[0][0] == 80.0


def test_max_length_clamp_keeps_the_peak_end_inside_the_clip() -> None:
    scores = scores_with_peaks(300.0, {10: 5.0})
    params = CandidateParams(
        smooth_windows=1, pre_s=20.0, post_s=10.0, min_len_s=20.0, max_len_s=25.0
    )

    (candidate,) = generate_candidates(scores, duration_s=300.0, params=params)

    assert (candidate.start_s, candidate.end_s) == (85.0, 110.0)


def test_top_signals_with_no_overlapping_windows_is_empty() -> None:
    starts = np.array([0.0, 10.0])
    ends = np.array([10.0, 20.0])
    draft = _Draft(
        score=1.0,
        start=50.0,
        end=60.0,
        peak=(50.0, 60.0),
        peak_index=0,
        source="discovered",
        clip_ids=set(),
    )
    signals = (["chat_msg_rate_z"], np.ones((2, 1)))

    assert _top_signals(signals, starts, ends, draft, CandidateParams()) == ()


def test_one_window_trace_uses_the_window_length_as_stride() -> None:
    scores = pl.DataFrame(
        {
            "window_id": ["v:w0"],
            "start_s": [0.0],
            "end_s": [10.0],
            "score": [3.0],
        }
    )

    candidates, trace = generate_candidates_with_trace(scores, duration_s=10.0)

    assert candidates
    assert trace is not None
    assert trace.stride_s == 10.0
    assert trace.window_s == 10.0
