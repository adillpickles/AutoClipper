"""Tests for the chat replay coverage check (#240)."""

import pytest

from autoclipper.ingest.chat_coverage import MIN_GAP_S, STRETCH_S, ChatCoverage, chat_coverage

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
    """The demo VOD's shape: chat in a few stretches, half-hour holes between them."""
    offsets = every(1.0, 0.0, 300.0) + every(1.0, 1800.0, 2400.0) + every(1.0, 3300.0, 3600.0)

    coverage = chat_coverage(offsets, HOUR_S)

    assert coverage.gaps == ((300.0, 1800.0), (2400.0, 3300.0))
    assert (coverage.n_covered, coverage.n_stretches) == (4, 12)
    assert coverage.partly_missing
    assert coverage.missing_s == 2400.0
    assert coverage.describe_gaps() == "5-30, 40-55 min"
    message = coverage.warning_message()
    assert "minutes 5-30, 40-55 of the VOD" in message
    assert "4 of 12 five-minute stretches" in message
    assert "interim/chat" in message


def test_a_gap_shorter_than_the_minimum_is_not_reported() -> None:
    # Two empty stretches (10 minutes) in a busy hour.
    offsets = every(1.0, 0.0, 1200.0) + every(1.0, 1200.0 + 2 * STRETCH_S, HOUR_S)

    coverage = chat_coverage(offsets, HOUR_S)

    assert 2 * STRETCH_S < MIN_GAP_S
    assert coverage.n_covered == 10
    assert coverage.gaps == ()
    assert not coverage.partly_missing


def test_a_quiet_stream_with_gaps_is_not_flagged() -> None:
    # 50 messages in an hour: fewer than 10 a stretch on average, so silences can be real.
    offsets = every(6.0, 0.0, 300.0)[:50]

    coverage = chat_coverage(offsets, HOUR_S)

    assert coverage.gaps == ((300.0, HOUR_S),)
    assert not coverage.has_busy_chat
    assert not coverage.partly_missing


def test_a_trailing_gap_ends_at_the_vod_end() -> None:
    duration = 3000.0  # 50 min: 10 stretches; no chat after minute 20
    coverage = chat_coverage(every(1.0, 0.0, 1200.0), duration)

    assert coverage.gaps == ((1200.0, 3000.0),)
    assert coverage.partly_missing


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


def test_an_empty_replay_covers_nothing_but_is_not_flagged() -> None:
    coverage = chat_coverage([], HOUR_S)

    assert coverage == ChatCoverage(HOUR_S, 0, 12, 0, ((0.0, HOUR_S),))
    assert not coverage.partly_missing
