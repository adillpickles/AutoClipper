"""Tests for the automatic and explicit clip counts (api-contract.md § 3.1)."""

import math

import pytest

from autoclipper.clip_count import (
    AUTO_CLIP_COUNT_MAX,
    AUTO_CLIP_COUNT_MIN,
    MAX_CLIP_COUNT,
    MIN_CLIP_COUNT,
    auto_clip_count,
    resolve_clip_count,
    validate_clip_count,
)


@pytest.mark.parametrize(
    ("minutes", "expected"),
    [
        (1, 5),
        (15, 5),
        (20, 5),
        (30, 6),
        (60, 8),
        (120, 10),
        (180, 12),
        (360, 17),
        (600, 20),
    ],
)
def test_auto_clip_count_scales_with_the_analyzed_length(minutes: int, expected: int) -> None:
    assert auto_clip_count(minutes * 60.0) == expected


def test_auto_clip_count_is_clamped_to_its_minimum_and_maximum() -> None:
    assert (MIN_CLIP_COUNT, MAX_CLIP_COUNT) == (1, 20)
    assert AUTO_CLIP_COUNT_MIN == 5
    assert AUTO_CLIP_COUNT_MAX == 20
    assert auto_clip_count(1.0) == AUTO_CLIP_COUNT_MIN
    assert auto_clip_count(60.0 * 60.0 * 24.0) == AUTO_CLIP_COUNT_MAX


def test_resolve_clip_count_uses_the_choice_or_the_automatic_count() -> None:
    assert resolve_clip_count(None, 3600.0) == 8
    assert resolve_clip_count(1, 3600.0) == 1
    assert resolve_clip_count(MAX_CLIP_COUNT, 60.0) == 20


@pytest.mark.parametrize("value", [0, -1, 21, 100, True, 2.5, "3"])
def test_validate_clip_count_rejects_values_outside_1_to_20(value: object) -> None:
    with pytest.raises(ValueError, match="clip_count"):
        validate_clip_count(value)  # type: ignore[arg-type]


@pytest.mark.parametrize("value", [0.0, -5.0, math.nan, math.inf, True])
def test_auto_clip_count_rejects_non_positive_or_non_finite_durations(value: float) -> None:
    with pytest.raises(ValueError, match="analyzed_duration_s"):
        auto_clip_count(value)
