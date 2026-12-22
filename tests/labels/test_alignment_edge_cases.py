from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.features.chat import load_lexicon
from autoclipper.labels import alignment as al

LEXICON = Path(__file__).resolve().parents[2] / "configs" / "lexicon.yaml"


def test_series_frame_of_a_vod_shorter_than_a_window_is_empty(tmp_path: Path) -> None:
    series = al.series_frame(
        "v",
        0.2,
        pl.DataFrame(),
        tmp_path / "missing.wav",
        lexicon=load_lexicon(LEXICON),
    )
    assert series.height == 0
    assert series.schema == al.SERIES_SCHEMA


def test_standardize_handles_an_empty_array() -> None:
    out = al.standardize(np.zeros(0))
    assert out.size == 0
    assert out.dtype == np.float64


def test_peak_lag_rejects_an_empty_lag_list() -> None:
    with pytest.raises(ValueError, match="non-empty"):
        al.peak_lag([], np.zeros(0))


def test_mean_profile_requires_a_matrix() -> None:
    with pytest.raises(ValueError, match="two-dimensional"):
        al.mean_profile(np.array([1.0, 2.0]))


def test_half_max_span_stops_at_the_ends_and_non_finite_neighbours() -> None:
    offsets = list(range(5))
    left_peak = al.Peak(0, 5.0)
    left = al.half_max_span(offsets, np.array([5.0, 4.0, 3.0, 2.0, 1.0]), left_peak, (4, 4))
    assert left == (0, 2)
    right_peak = al.Peak(4, 5.0)
    right = al.half_max_span(offsets, np.array([1.0, 2.0, 3.0, 4.0, 5.0]), right_peak, (0, 0))
    assert right == (2, 4)
    gap_offsets = [-2, -1, 0, 1, 2]
    gap_profile = np.array([1.0, 5.0, np.nan, 5.0, 1.0])
    assert al.half_max_span(gap_offsets, gap_profile, al.Peak(-1, 5.0), (-2, -2)) == (-1, -1)


def test_window_signals_of_a_series_but_no_windows() -> None:
    series = pl.DataFrame(
        {
            "video_id": ["v"],
            "start_s": [0.0],
            "end_s": [1.0],
            "chat_count": [1.0],
            "rms_max": [0.1],
        },
        schema=al.SERIES_SCHEMA,
    )
    signals = al.window_signals(series, 0.2, 10.0)
    assert signals.height == 0
    assert signals.schema == al.WINDOW_SIGNAL_SCHEMA


def test_window_signals_constant_chat_and_bins_outside_windows() -> None:
    series = pl.DataFrame(
        {
            "video_id": ["v"] * 4,
            "start_s": [0.0, 5.0, 10.0, 15.0],
            "end_s": [1.0, 6.0, 11.0, 16.0],
            "chat_count": [2.0, 2.0, 10.0, 10.0],
            "rms_max": [0.5, 0.5, 0.9, 0.9],
        },
        schema=al.SERIES_SCHEMA,
    )
    signals = al.window_signals(series, 14.0, 10.0)
    assert signals.height == 1
    assert signals["chat_rate"].to_list() == [0.4]
    assert signals["chat_z"].to_list() == [0.0]
    assert signals["rms_max"].to_list() == [0.5]
    assert signals["audio_z"].to_list() == [0.0]


def test_spikes_reject_non_finite_statistics_and_keep_earlier_ties() -> None:
    assert al.bootstrap_statistic(2, lambda _idx: float("nan"), seed=0, n_resamples=5) is None
    starts = np.array([0.0, 10.0])
    ends = starts + 10.0
    kept = al.spikes(np.array([3.0, 3.0]), starts, ends, threshold=3.0, suppress_s=10.0)
    assert kept.tolist() == [0]


def test_bootstrap_statistic_skips_infinite_values() -> None:
    def stat(idx: np.ndarray) -> float:
        return 1.0 if int(idx[0]) == 0 else float("inf")

    interval = al.bootstrap_statistic(2, stat, seed=1, n_resamples=20)
    assert interval == (1.0, 1.0)
