"""Tests for the chat replay coverage check (#240)."""

import pytest

from autoclipper.ingest.chat_coverage import (
    MIN_EDGE_MESSAGES,
    MIN_GAP_S,
    STRETCH_S,
    ChatCoverage,
    chat_coverage,
    partly_missing_warning,
)

HOUR_S = 3600.0


def every(step_s: float, start_s: float, end_s: float) -> list[float]:
    """One message every `step_s` seconds in ``[start_s, end_s)``."""
    count = round((end_s - start_s) / step_s)
    return [start_s + i * step_s for i in range(count)]


def test_a_full_replay_covers_every_stretch() -> None:
    coverage = chat_coverage(every(5.0, 0.0, HOUR_S), HOUR_S)

    assert (coverage.n_stretches, coverage.n_covered, coverage.n_messages) == (12, 12, 720)
    assert coverage.share_covered == 1.0
    assert coverage.gaps == ()
    assert not coverage.partly_missing


def test_a_busy_replay_with_long_gaps_is_partly_missing() -> None:
    """The demo VOD's shape: busy chat in a few stretches, half-hour holes between them."""
    offsets = every(1.0, 0.0, 300.0) + every(1.0, 1800.0, 2400.0) + every(1.0, 3300.0, 3600.0)

    coverage = chat_coverage(offsets, HOUR_S)

    assert coverage.gaps == ((300.0, 1800.0), (2400.0, 3300.0))
    assert coverage.suspect_gaps == coverage.gaps
    assert (coverage.n_covered, coverage.n_stretches) == (4, 12)
    assert coverage.partly_missing
    assert coverage.missing_s == 2400.0
    assert coverage.describe_gaps() == "5-30, 40-55 min"
    assert coverage.describe_gaps(compact=True) == "5-30,40-55"  # one key=value token in logs
    message = coverage.warning_message()
    assert "minutes 5-30, 40-55 of the VOD" in message
    assert "4 of 12 five-minute stretches" in message
    assert "delete the VOD's file in interim/chat" in message
    assert "Analyzing the VOD again" not in message  # analyze alone doesn't refetch it


def test_a_quiet_stream_ending_in_a_raid_burst_is_not_flagged() -> None:
    """Review of #251: a quiet 3-hour stream with a raid at the end passed the old whole-VOD
    average and was flagged. Its gaps sit between quiet stretches, so they aren't suspect."""
    duration = 3 * HOUR_S
    trickle = [float(minute * 60) for minute in range(0, 170, 25)]  # a message every 25 min
    raid = every(0.25, duration - 600.0, duration)  # 2,400 messages in the last 10 minutes

    coverage = chat_coverage(trickle + raid, duration)

    assert coverage.n_messages >= MIN_EDGE_MESSAGES * coverage.n_stretches  # the old rule fired
    assert coverage.gaps, "the trickle leaves 15-minute gaps"
    assert coverage.suspect_gaps == ()
    assert not coverage.partly_missing


def test_a_gap_needs_busy_chat_on_both_sides() -> None:
    busy_before = every(1.0, 0.0, 300.0)
    quiet_after = [1500.0, 1510.0]  # 2 messages in the stretch after the gap
    coverage = chat_coverage(busy_before + quiet_after + every(1.0, 1800.0, HOUR_S), HOUR_S)

    assert coverage.gaps == ((300.0, 1500.0),)
    assert coverage.suspect_gaps == ()


def test_an_edge_at_the_threshold_counts_as_busy() -> None:
    edge = [float(i) for i in range(MIN_EDGE_MESSAGES)]  # exactly 10 in the first stretch
    coverage = chat_coverage(edge + every(1.0, 1500.0, HOUR_S), HOUR_S)

    assert coverage.suspect_gaps == ((300.0, 1500.0),)


def test_a_gap_shorter_than_the_minimum_is_not_reported() -> None:
    # Two empty stretches (10 minutes) in a busy hour.
    offsets = every(1.0, 0.0, 1200.0) + every(1.0, 1200.0 + 2 * STRETCH_S, HOUR_S)

    coverage = chat_coverage(offsets, HOUR_S)

    assert 2 * STRETCH_S < MIN_GAP_S
    assert coverage.n_covered == 10
    assert coverage.gaps == ()
    assert not coverage.partly_missing


def test_a_trailing_gap_after_busy_chat_is_suspect() -> None:
    duration = 3000.0  # 50 min: 10 stretches; no chat after minute 20 (a cut-off download)
    coverage = chat_coverage(every(1.0, 0.0, 1200.0), duration)

    assert coverage.suspect_gaps == ((1200.0, 3000.0),)
    assert coverage.partly_missing


def test_a_leading_gap_before_busy_chat_is_suspect() -> None:
    coverage = chat_coverage(every(1.0, 1200.0, HOUR_S), HOUR_S)

    assert coverage.suspect_gaps == ((0.0, 1200.0),)


def test_a_short_final_stretch_counts_toward_the_gap_by_its_real_length() -> None:
    # 32 min VOD, chat for the first 20: the empty tail is 12 minutes, under the minimum.
    coverage = chat_coverage(every(1.0, 0.0, 1200.0), 1920.0)

    assert coverage.n_stretches == 7
    assert coverage.gaps == ()


def test_offsets_outside_the_vod_are_left_out() -> None:
    coverage = chat_coverage([-1.0, 0.0, 60.0, 600.0, 601.0], 600.0)

    assert coverage.n_messages == 3  # 0, 60 and exactly the end (in the last stretch)
    assert coverage.n_covered == 2


@pytest.mark.parametrize("duration", [0.0, -5.0, float("nan"), float("inf")])
def test_a_vod_length_must_be_positive(duration: float) -> None:
    with pytest.raises(ValueError, match="duration_s"):
        chat_coverage([1.0], duration)


@pytest.mark.parametrize("duration", [0.0, -5.0, float("nan")])
def test_no_warning_is_made_for_a_vod_without_a_length(duration: float) -> None:
    assert partly_missing_warning(every(1.0, 0.0, 300.0), duration) is None


def test_the_warning_helper_matches_the_coverage() -> None:
    gappy = every(1.0, 0.0, 300.0) + every(1.0, 1800.0, HOUR_S)

    assert partly_missing_warning(gappy, HOUR_S) == chat_coverage(gappy, HOUR_S).warning_message()
    assert partly_missing_warning(every(5.0, 0.0, HOUR_S), HOUR_S) is None


def test_a_range_warns_only_about_the_gaps_it_overlaps() -> None:
    """#265 review: a ranged analysis names only the holes inside its range. Gaps are still
    found over the whole VOD: the edges that make a gap suspect can lie outside the range."""
    gappy = every(1.0, 0.0, 300.0) + every(1.0, 1800.0, 2400.0) + every(1.0, 3300.0, HOUR_S)

    both = partly_missing_warning(gappy, HOUR_S)
    late = partly_missing_warning(gappy, HOUR_S, span=(2000.0, 3000.0))
    inside = partly_missing_warning(gappy, HOUR_S, span=(600.0, 1200.0))  # inside the first gap

    assert both is not None
    assert "minutes 5-30, 40-55 of the VOD" in both
    assert late is not None
    assert "minutes 40-55 of the VOD" in late
    assert "5-30" not in late
    assert inside is not None
    assert "minutes 5-30 of the VOD" in inside
    assert partly_missing_warning(gappy, HOUR_S, span=(1800.0, 2400.0)) is None  # touches both
    assert partly_missing_warning(gappy, HOUR_S, span=(0.0, 300.0)) is None
    assert partly_missing_warning(gappy, HOUR_S, span=(0.0, HOUR_S)) == both


def test_the_gaps_in_a_span_overlap_it() -> None:
    coverage = chat_coverage(every(1.0, 0.0, 300.0) + every(1.0, 1800.0, HOUR_S), HOUR_S)

    assert coverage.suspect_gaps_in(None) == ((300.0, 1800.0),)
    assert coverage.suspect_gaps_in((1799.0, 2000.0)) == ((300.0, 1800.0),)
    assert coverage.suspect_gaps_in((1800.0, 2000.0)) == ()  # touching isn't overlapping
    assert coverage.describe_gaps(compact=True, span=(0.0, 400.0)) == "5-30"


def test_an_empty_replay_covers_nothing_but_is_not_flagged() -> None:
    coverage = chat_coverage([], HOUR_S)

    assert coverage == ChatCoverage(HOUR_S, 0, 12, 0, ((0.0, HOUR_S),), ())
    assert not coverage.partly_missing
