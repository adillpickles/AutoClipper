"""Edge-case tests for `autoclipper.eval.bootstrap` beyond test_metrics.py."""

import numpy as np
import pytest

from autoclipper.eval.bootstrap import Interval, bootstrap_mean


@pytest.mark.parametrize("confidence", [0.0, 1.0, -0.5, 1.5])
def test_bootstrap_rejects_confidence_outside_the_open_unit_interval(confidence: float) -> None:
    with pytest.raises(ValueError, match="confidence must be between 0 and 1"):
        bootstrap_mean([0.5, 0.6], seed=0, confidence=confidence)


@pytest.mark.parametrize("n_resamples", [0, -1, -1000])
def test_bootstrap_rejects_too_few_resamples(n_resamples: int) -> None:
    with pytest.raises(ValueError, match="n_resamples must be at least 1"):
        bootstrap_mean([0.5], seed=0, n_resamples=n_resamples)


@pytest.mark.parametrize("bad", [float("inf"), float("-inf"), float("nan")])
def test_bootstrap_rejects_non_finite_values(bad: float) -> None:
    with pytest.raises(ValueError, match="values must be finite"):
        bootstrap_mean([0.5, bad], seed=0)


def test_bootstrap_validates_settings_before_the_empty_check() -> None:
    with pytest.raises(ValueError, match="n_resamples"):
        bootstrap_mean([], seed=0, n_resamples=0)
    with pytest.raises(ValueError, match="confidence"):
        bootstrap_mean([], seed=0, confidence=1.0)


def test_a_single_resample_gives_a_point_interval_at_a_resampled_mean() -> None:
    interval = bootstrap_mean([0.0, 1.0], seed=0, n_resamples=1)

    assert interval is not None
    assert interval.mean == 0.5
    assert interval.low == interval.high
    assert interval.low in (0.0, 0.5, 1.0)


def test_a_narrower_confidence_gives_a_narrower_or_equal_interval() -> None:
    values = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]

    wide = bootstrap_mean(values, seed=3)
    narrow = bootstrap_mean(values, seed=3, confidence=0.5)

    assert wide is not None
    assert narrow is not None
    assert (wide.mean, narrow.mean) == pytest.approx((0.5, 0.5))
    assert narrow.low >= wide.low
    assert narrow.high <= wide.high


def test_bootstrap_accepts_tuples_and_arrays_and_returns_an_interval() -> None:
    from_tuple = bootstrap_mean((0.2, 0.4), seed=0, n_resamples=10)
    from_array = bootstrap_mean(np.array([0.2, 0.4]), seed=0, n_resamples=10)  # pyright: ignore[reportArgumentType]

    assert from_tuple == from_array
    assert from_tuple is not None
    assert from_tuple.mean == pytest.approx(0.3)
    assert from_tuple == Interval(from_tuple.mean, from_tuple.low, from_tuple.high)
    assert from_tuple.low <= from_tuple.mean <= from_tuple.high
