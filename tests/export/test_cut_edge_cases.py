"""Adversarial tests for export interval planning."""

import math

import pytest

from autoclipper.export.cut import (
    MIN_CLIP_DURATION_S,
    ContextPadding,
    Interval,
    IntervalTooShortError,
    InvalidIntervalError,
    plan_cut,
)


@pytest.mark.parametrize(
    ("requested", "media_start_s", "padding", "message"),
    [
        # The whole request lies before the media starts; padding after reaches inside.
        (Interval(1.0, 2.0), 10.0, ContextPadding(0.0, 20.0), "before the start of the media"),
        # Touching the media start has no overlap either.
        (Interval(5.0, 10.0), 10.0, ContextPadding(0.0, 5.0), "before the start of the media"),
    ],
)
def test_a_request_entirely_before_the_media_start_is_rejected_even_with_padding(
    requested: Interval,
    media_start_s: float,
    padding: ContextPadding,
    message: str,
) -> None:
    with pytest.raises(IntervalTooShortError, match=message):
        plan_cut(requested, 60.0, media_start_s=media_start_s, padding=padding)


def test_a_request_overlapping_the_media_start_by_a_sliver_is_kept() -> None:
    plan = plan_cut(
        Interval(9.9, 10.1), 60.0, media_start_s=10.0, padding=ContextPadding(0.0, 60.0)
    )

    assert plan.actual == Interval(10.0, 60.0)
    assert plan.clamped_start
    assert plan.clamped_end


def test_enormous_padding_does_not_overflow_the_clamped_interval() -> None:
    plan = plan_cut(
        Interval(10.0, 20.0),
        100.0,
        padding=ContextPadding(before_s=1e308, after_s=1e308),
    )

    assert plan.actual == Interval(0.0, 100.0)
    assert plan.clamped_start
    assert plan.clamped_end


def test_a_non_positive_zero_length_interval_is_rejected() -> None:
    with pytest.raises(InvalidIntervalError):
        Interval(3.0, 3.0)
    with pytest.raises(InvalidIntervalError):
        Interval(-1.0, 0.0)


def test_a_tiny_positive_interval_is_valid_but_too_short_to_export() -> None:
    tiny = Interval(3.0, 3.0 + 1e-9)
    assert tiny.duration_s == pytest.approx(1e-9)

    with pytest.raises(IntervalTooShortError, match=r"needs at least 0\.5 s"):
        plan_cut(tiny, 60.0)


def test_the_minimum_duration_tolerates_epsilon_but_not_a_measurable_shortfall() -> None:
    allowed = MIN_CLIP_DURATION_S - 1e-6
    plan = plan_cut(Interval(1.0, 1.0 + allowed), 60.0)
    assert plan.actual == Interval(1.0, 1.0 + allowed)

    with pytest.raises(IntervalTooShortError):
        plan_cut(Interval(1.0, 1.0 + allowed - 2e-6), 60.0)


def test_padding_that_only_reaches_the_media_boundary_is_flagged_as_clamped() -> None:
    plan = plan_cut(Interval(4.0, 59.0), 60.0, media_start_s=2.0, padding=ContextPadding(2.0, 2.0))

    assert plan.actual == Interval(2.0, 60.0)
    assert plan.clamped_start is False  # padded start is exactly media_start_s
    assert plan.clamped_end is True


@pytest.mark.parametrize("min_duration_s", [0.0, 1e-6])
def test_custom_minimum_duration_allows_short_intervals(min_duration_s: float) -> None:
    plan = plan_cut(
        Interval(5.0, 5.0 + min_duration_s / 2 + 1e-6), 60.0, min_duration_s=min_duration_s
    )

    assert plan.actual.duration_s > 0


def test_starting_at_the_media_start_with_padding_is_not_clamped() -> None:
    plan = plan_cut(Interval(0.0, 5.0), 60.0, padding=ContextPadding(1.0, 1.0))

    assert plan.actual == Interval(0.0, 6.0)
    assert plan.clamped_start is True  # padded start is negative
    assert plan.clamped_end is False


def test_non_finite_minimum_duration_is_not_silently_accepted() -> None:
    with pytest.raises(InvalidIntervalError):
        plan_cut(Interval(0.0, 1.0), 60.0, min_duration_s=math.nan)
