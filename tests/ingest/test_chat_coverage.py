"""Tests for the chat replay coverage check (#240) and its binned form (#304)."""

import math
from collections import Counter

import pytest

from autoclipper.ingest.chat_coverage import (
    MIN_EDGE_MESSAGES,
    MIN_GAP_S,
    STRETCH_S,
    ChatCoverage,
    binned_chat_coverage,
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
    # One plain sentence for the user: where, how much, and what it did to the ranking. The
    # technical detail (stretch counts, the second download) stays in the ingest log, and no
    # retry is offered: analyzing again reuses the saved replay, which was already fetched twice.
    assert message == (
        "Twitch's chat replay is missing about 40 minutes of this stream (5-30 and 40-55 min), "
        "so moments there could only rank on their audio and viewer clips."
    )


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
    assert "about 40 minutes of this stream (5-30 and 40-55 min)" in both
    assert late is not None
    # Only the part of a gap inside the range is named (the 40-55 gap from minute 40 to 50).
    assert "about 10 minutes of the selected part of this stream (40-50 min)" in late
    assert "5-30" not in late
    assert inside is not None
    assert "about 10 minutes of the selected part of this stream (10-20 min)" in inside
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


def test_a_saved_result_warning_says_to_reanalyze() -> None:
    """#304: a result saved before ingest checked its chat gets the fix that works for it."""
    coverage = chat_coverage(every(1.0, 0.0, 300.0) + every(1.0, 1800.0, HOUR_S), HOUR_S)

    message = coverage.warning_message(saved_result=True)

    assert "about 25 minutes of this stream (5-30 min)" in message
    # True whether re-analyzing downloads the chat again or reuses a copy downloaded since: it
    # rebuilds the scores without counting the lost chat as quiet chat.
    assert message.endswith(
        "This result is older than the check for lost chat. Re-analyze to update it."
    )
    assert "interim/chat" not in message
    assert "re-analyze" not in coverage.warning_message().lower()  # a new result can't improve


def per_window(offsets: list[float], window_s: float = 10.0) -> tuple[list[float], list[float]]:
    """The messages counted per `window_s` window: ``(starts_s, counts)`` of non-empty windows."""
    counter = Counter(math.floor(offset / window_s) for offset in offsets)
    starts = sorted(counter)
    return [index * window_s for index in starts], [float(counter[i]) for i in starts]


@pytest.mark.parametrize(
    "offsets",
    [
        every(1.0, 0.0, HOUR_S),  # whole
        every(1.0, 0.0, 300.0) + every(1.0, 1800.0, 2400.0) + every(1.0, 3300.0, HOUR_S),
        every(1.0, 1200.0, HOUR_S),  # leading gap
        [float(minute * 60) for minute in range(0, 60, 25)],  # a trickle: gaps, none suspect
        [],
    ],
)
def test_counts_per_window_measure_the_same_coverage_as_the_offsets(offsets: list[float]) -> None:
    """Feature windows (10 s) never cross a five-minute stretch, so counting them is exact."""
    starts, counts = per_window(offsets)

    assert binned_chat_coverage(starts, counts, HOUR_S) == chat_coverage(offsets, HOUR_S)


def test_binned_counts_are_rounded_to_whole_messages() -> None:
    # A rate times a length: 0.1 messages a second over 10 s is 1.0000000000000002 messages.
    starts = [0.0, 10.0, 20.0]
    coverage = binned_chat_coverage(starts, [0.1 * 10.0, 0.3 * 10.0, 0.2], HOUR_S)

    assert coverage.n_messages == 4  # 1 + 3 + 0: a fifth of a message is no message
    assert coverage.n_covered == 1


def test_a_bin_counts_toward_the_stretch_holding_its_start() -> None:
    # Without ends, an 80 s point starting at 280 s counts in the first stretch.
    coverage = binned_chat_coverage([280.0, 3500.0], [20.0, 20.0], HOUR_S)

    assert coverage.n_covered == 2
    assert coverage.suspect_gaps == ((300.0, 3300.0),)


def points(
    step_s: float, *chat: tuple[float, float], duration_s: float = HOUR_S
) -> tuple[list[float], list[float], list[float]]:
    """``(starts_s, counts, ends_s)`` of `step_s` timeline points over 10 s windows with one
    message a second in the windows starting inside `chat`, none elsewhere."""
    n = math.ceil(duration_s / step_s)
    starts = [i * step_s for i in range(n)]
    ends = [min(start + step_s, duration_s) for start in starts]
    counts = [
        10.0 * sum(1 for w in range(int(a // 10), math.ceil(b / 10)) if _in(w * 10.0, chat))
        for a, b in zip(starts, ends, strict=True)
    ]
    return starts, counts, ends


def _in(offset_s: float, spans: tuple[tuple[float, float], ...]) -> bool:
    return any(lo <= offset_s < hi for lo, hi in spans)


def test_a_point_crossing_a_gaps_end_counts_on_the_chat_side() -> None:
    """#304 review: chat lost from minute 10 to 25. The 80 s point at 1,440 s holds the gap's
    last minute and the first chat after it. Counted by its start it lands in the gap's last
    stretch, the gap shrinks to 10 minutes and isn't found; counted on its chat side the gap
    keeps its 15 minutes."""
    starts, counts, ends = points(80.0, (0.0, 600.0), (1500.0, HOUR_S))

    by_start = binned_chat_coverage(starts, counts, HOUR_S)
    by_side = binned_chat_coverage(starts, counts, HOUR_S, ends_s=ends)

    assert by_start.suspect_gaps == ()
    assert by_side.suspect_gaps == ((600.0, 1500.0),)


def test_a_point_crossing_a_gaps_start_counts_on_the_chat_side() -> None:
    # The point at 560 s holds the last chat before the gap (from 600 s): it stays before it.
    starts, counts, ends = points(80.0, (0.0, 600.0), (1500.0, HOUR_S))

    coverage = binned_chat_coverage(starts, counts, HOUR_S, ends_s=ends)

    assert starts[7] == 560.0
    assert counts[7] > 0
    assert coverage.suspect_gaps[0][0] == 600.0


def test_crossing_points_match_the_windows_wherever_the_gap_lies() -> None:
    """Any 15-to-20-minute gap gives the same suspect gap from 40, 70 and 80 s points as from
    the 10 s windows underneath them."""
    for step_s in (40.0, 70.0, 80.0):
        for gap_start in range(300, 1800, 300):
            for length in (900, 1200):
                spans = ((0.0, float(gap_start)), (float(gap_start + length), HOUR_S))
                windows = points(10.0, *spans)
                starts, counts, ends = points(step_s, *spans)

                exact = binned_chat_coverage(windows[0], windows[1], HOUR_S)
                coarse = binned_chat_coverage(starts, counts, HOUR_S, ends_s=ends)

                assert coarse.suspect_gaps == exact.suspect_gaps, (step_s, gap_start, length)


def test_a_crossing_point_between_two_quiet_stretches_counts_by_its_start() -> None:
    # One message, in the 80 s point at 560 s (560-640 s): neither side has other chat.
    starts, counts, ends = points(80.0, (590.0, 600.0), duration_s=HOUR_S)

    coverage = binned_chat_coverage(starts, counts, HOUR_S, ends_s=ends)

    assert coverage.n_messages == 10
    assert coverage.n_covered == 1
    assert coverage.gaps == ((600.0, HOUR_S),)  # the message stays in minutes 5-10


def test_points_inside_one_stretch_count_the_same_with_or_without_ends() -> None:
    # 30 s points line up with five-minute stretches: none crosses a boundary.
    starts, counts, ends = points(30.0, (0.0, 300.0), (1800.0, HOUR_S))

    assert binned_chat_coverage(starts, counts, HOUR_S, ends_s=ends) == binned_chat_coverage(
        starts, counts, HOUR_S
    )


def test_bins_outside_the_vod_are_left_out() -> None:
    coverage = binned_chat_coverage([-10.0, 0.0, HOUR_S + 10.0], [5.0, 5.0, 5.0], HOUR_S)

    assert coverage.n_messages == 5


@pytest.mark.parametrize("count", [-1.0, float("nan"), float("inf")])
def test_a_bin_count_must_be_finite_and_not_negative(count: float) -> None:
    with pytest.raises(ValueError, match="counts"):
        binned_chat_coverage([0.0], [count], HOUR_S)


def test_bins_need_one_count_per_start() -> None:
    with pytest.raises(ValueError, match="same length"):
        binned_chat_coverage([0.0, 10.0], [1.0], HOUR_S)
    with pytest.raises(ValueError, match="same length"):
        binned_chat_coverage([0.0, 10.0], [1.0, 1.0], HOUR_S, ends_s=[10.0])


def test_binned_coverage_needs_a_vod_length() -> None:
    with pytest.raises(ValueError, match="duration_s"):
        binned_chat_coverage([0.0], [1.0], 0.0)
