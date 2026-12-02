"""Tests for the timeline's downsampled chat and loudness (#213), and lost chat in it (#304)."""

import math
from datetime import UTC, datetime

import numpy as np
import polars as pl
import pytest

from autoclipper.analysis import (
    MAX_ACTIVITY_POINTS,
    Activity,
    AnalysisRange,
    AnalysisResult,
    AnalysisWarning,
    ScorerInfo,
    VodSummary,
)
from autoclipper.features.activity import (
    MAX_POINTS,
    activity_step_s,
    mark_missing_chat,
    timeline_activity,
)
from autoclipper.labels.windows import make_windows

HOUR_S = 3600.0


def chat_frame(windows: pl.DataFrame, rates: list[float]) -> pl.DataFrame:
    return pl.DataFrame({"window_id": windows["window_id"], "chat_msg_rate": rates})


def rates_with_chat_in(windows: pl.DataFrame, *spans: tuple[float, float]) -> list[float]:
    """1 message a second in the windows starting inside `spans`, none elsewhere."""
    return [
        1.0 if any(lo <= start < hi for lo, hi in spans) else 0.0
        for start in windows["start_s"].to_list()
    ]


def audio_frame(
    windows: pl.DataFrame,
    rms: list[float],
    *,
    silence: list[float] | None = None,
    muted: list[float] | None = None,
) -> pl.DataFrame:
    n = windows.height
    return pl.DataFrame(
        {
            "window_id": windows["window_id"],
            "audio_rms_mean": rms,
            "audio_silence_frac": silence if silence is not None else [0.0] * n,
            "audio_is_muted": muted if muted is not None else [0.0] * n,
        }
    )


@pytest.mark.parametrize(
    ("duration_s", "step_s", "n_points"),
    [
        (5.0, 10.0, 1),
        (360.0, 10.0, 36),
        (3000.0, 10.0, 300),
        (3001.0, 20.0, 151),
        (7200.0, 30.0, 240),
        (6 * 3600.0, 80.0, 270),
        (12 * 3600.0, 150.0, 288),
    ],
)
def test_step_is_a_multiple_of_the_stride_within_max_points(
    duration_s: float, step_s: float, n_points: int
) -> None:
    assert activity_step_s(duration_s) == step_s
    assert math.ceil(duration_s / step_s) == n_points <= MAX_POINTS <= MAX_ACTIVITY_POINTS


def test_step_rejects_bad_inputs() -> None:
    with pytest.raises(ValueError, match="duration_s"):
        activity_step_s(0.0)
    with pytest.raises(ValueError, match="max_points"):
        activity_step_s(60.0, max_points=0)


def test_windows_average_into_points_with_rates_and_dbfs() -> None:
    windows = make_windows("v", 40.0)  # 4 windows
    activity = timeline_activity(
        windows,
        chat_frame(windows, [1.0, 3.0, 0.0, 0.5]),
        audio_frame(windows, [0.1, 0.1, 1.0, 0.001]),
        duration_s=40.0,
        max_points=2,
    )
    assert activity is not None
    assert activity.step_s == 20.0
    assert activity.chat == (2.0, 0.25)
    # mean RMS 0.1 is -20 dBFS; (1.0 + 0.001) / 2 is about -6 dBFS.
    assert activity.loudness == (-20.0, -6.0)


def test_a_missing_family_is_none_not_zeros() -> None:
    windows = make_windows("v", 30.0)
    only_audio = timeline_activity(windows, None, audio_frame(windows, [0.1] * 3), duration_s=30.0)
    assert only_audio is not None
    assert only_audio.chat is None
    assert only_audio.loudness == (-20.0, -20.0, -20.0)

    only_chat = timeline_activity(windows, chat_frame(windows, [0.0] * 3), None, duration_s=30.0)
    assert only_chat is not None
    assert only_chat.loudness is None
    assert only_chat.chat == (0.0, 0.0, 0.0)  # a quiet chat is a measured zero

    assert timeline_activity(windows, None, None, duration_s=30.0) is None


def test_muted_and_frameless_windows_are_gaps_but_silence_is_measured() -> None:
    windows = make_windows("v", 40.0)
    activity = timeline_activity(
        windows,
        None,
        audio_frame(
            windows,
            [0.1, 0.1, 0.0, 0.0],
            silence=[0.0, 0.0, 1.0, 0.0],  # window 2 is digital silence, window 3 has no frames
            muted=[0.0, 1.0, 0.0, 0.0],
        ),
        duration_s=40.0,
    )
    assert activity is not None
    assert activity.loudness == (-20.0, None, -60.0, None)


@pytest.mark.parametrize(
    ("duration_s", "n_points"), [(44.0, 4), (1234.0, 123), (3604.0, 180), (7203.0, 240)]
)
def test_the_tail_without_a_window_gets_no_point(duration_s: float, n_points: int) -> None:
    # The last few seconds are shorter than half a window, so no window starts there; a
    # fully measured VOD must not end in a null point (#221 review).
    windows = make_windows("v", duration_s)
    activity = timeline_activity(
        windows,
        chat_frame(windows, [1.0] * windows.height),
        audio_frame(windows, [0.1] * windows.height),
        duration_s=duration_s,
    )
    assert activity is not None
    assert activity.n_points == n_points
    assert activity.chat is not None
    assert activity.loudness is not None
    assert None not in activity.chat
    assert None not in activity.loudness


def test_a_point_without_windows_inside_the_vod_is_null() -> None:
    # Points coarser than windows only lack a window when windows are missing, e.g. dropped.
    windows = make_windows("v", 60.0).filter(pl.col("start_s") != 20.0)
    activity = timeline_activity(
        windows, chat_frame(windows, [1.0] * windows.height), None, duration_s=60.0
    )
    assert activity is not None
    assert activity.chat == (1.0, 1.0, None, 1.0, 1.0, 1.0)


def test_a_vod_without_windows_has_no_activity() -> None:
    windows = make_windows("v", 4.0)
    assert windows.height == 0
    assert timeline_activity(windows, chat_frame(windows, []), None, duration_s=4.0) is None


def test_chat_a_download_lost_is_unmeasured_not_a_quiet_zero() -> None:
    """#304: a partly downloaded replay (busy chat, then half an hour of nothing, then busy chat
    again) was drawn as a flat, quiet chat. The lost stretch is None now; the rest is kept."""
    windows = make_windows("v", HOUR_S)
    rates = rates_with_chat_in(windows, (0.0, 300.0), (1800.0, HOUR_S))

    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=HOUR_S)

    assert activity is not None
    assert activity.chat is not None
    assert activity.step_s == 20.0
    starts = [i * activity.step_s for i in range(activity.n_points)]
    by_start = dict(zip(starts, activity.chat, strict=True))
    assert all(by_start[s] == 1.0 for s in by_start if s < 300.0 or s >= 1800.0)
    assert all(by_start[s] is None for s in by_start if 300.0 <= s < 1800.0)


def test_a_quiet_stretch_of_a_quiet_chat_stays_a_measured_zero() -> None:
    """A gap between quiet stretches isn't lost chat: a slow chat really is quiet there."""
    windows = make_windows("v", HOUR_S)
    rates = [0.0] * windows.height
    for start in (0.0, 1500.0, 3000.0):  # one message every 25 minutes
        rates[int(start // 10)] = 0.1

    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=HOUR_S)

    assert activity is not None
    assert activity.chat is not None
    assert None not in activity.chat
    assert activity.chat.count(0.0) == activity.n_points - 3


def test_a_short_empty_stretch_in_busy_chat_stays_a_measured_zero() -> None:
    # Ten minutes without chat (a break screen) is under the 15-minute gap: it's real.
    windows = make_windows("v", HOUR_S)
    rates = rates_with_chat_in(windows, (0.0, 1200.0), (1800.0, HOUR_S))

    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=HOUR_S)

    assert activity is not None
    assert activity.chat is not None
    assert None not in activity.chat


def test_lost_chat_at_the_end_of_a_long_vod_leaves_straddling_points_measured() -> None:
    # 6 hours: 80 s points, which don't line up with five-minute stretches. The point holding
    # the gap's first window keeps the mean of its windows before the gap.
    duration_s = 6 * HOUR_S
    cut_s = 4 * HOUR_S + 300.0  # the download stopped after 4 h 5 min
    windows = make_windows("v", duration_s)
    rates = rates_with_chat_in(windows, (0.0, cut_s))

    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=duration_s)

    assert activity is not None
    assert activity.chat is not None
    assert activity.step_s == 80.0
    boundary = int(cut_s // 80)  # the point at 14,640 s straddles 14,700 s
    assert boundary * 80 < cut_s < (boundary + 1) * 80
    assert activity.chat[:boundary] == (1.0,) * boundary
    assert activity.chat[boundary] == 1.0  # only its windows before the gap count
    assert set(activity.chat[boundary + 1 :]) == {None}


def saved_result(
    chat: list[float | None],
    *,
    step_s: float = 30.0,
    duration_s: float = HOUR_S,
    warnings: tuple[AnalysisWarning, ...] = (),
    analysis_range: AnalysisRange | None = None,
) -> AnalysisResult:
    return AnalysisResult(
        generated_at=datetime(2026, 11, 28, 12, tzinfo=UTC),
        vod=VodSummary(
            video_id="9000000001",
            title="Synthetic stream",
            broadcaster_id="9100000001",
            broadcaster_display_name="user_001",
            duration_s=duration_s,
            created_at=datetime(2026, 11, 27, 18, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        warnings=warnings,
        candidates=(),
        activity=Activity(step_s=step_s, chat=tuple(chat), loudness=None),
        analysis_range=analysis_range,
    )


def gappy_chat(step_s: float = 30.0) -> list[float | None]:
    """An hour of chat at 2 a second, with nothing from minute 5 to minute 30."""
    n = math.ceil(HOUR_S / step_s)
    return [0.0 if 300.0 <= i * step_s < 1800.0 else 2.0 for i in range(n)]


def test_a_saved_result_shows_its_lost_chat_as_missing_with_a_warning() -> None:
    """#304: results analyzed from a partial download have zeros where chat was lost and no
    warning; loading one marks those points missing and says to re-analyze."""
    old = saved_result(
        gappy_chat(), warnings=(AnalysisWarning(code="audio_partly_silent", message="x"),)
    )

    marked = mark_missing_chat(old)

    assert marked.activity is not None
    assert marked.activity.chat == tuple(
        None if 300.0 <= i * 30.0 < 1800.0 else 2.0 for i in range(120)
    )
    assert marked.activity.loudness is None
    assert [w.code for w in marked.warnings] == ["audio_partly_silent", "chat_partly_missing"]
    message = marked.warnings[-1].message
    assert "about 25 minutes of this stream (5-30 min)" in message
    assert message.endswith("Re-analyze to update it.")
    assert "interim/chat" not in message
    # Marking it again changes nothing, and the result still passes the contract's checks.
    assert mark_missing_chat(marked) is marked
    assert AnalysisResult.model_validate_json(marked.model_dump_json()) == marked


def test_a_saved_result_with_whole_chat_is_unchanged() -> None:
    whole = saved_result([2.0] * 120)
    # A slow chat: one message every 25 minutes. Its long empty stretches are real.
    quiet = saved_result([0.033 if i in (0, 50, 100) else 0.0 for i in range(120)])
    no_chat = saved_result([0.0] * 120).model_copy(update={"activity": None})

    assert mark_missing_chat(whole) is whole
    assert mark_missing_chat(quiet) is quiet
    assert mark_missing_chat(no_chat) is no_chat


def test_a_saved_result_with_the_warning_already_gets_no_second_one() -> None:
    warned = saved_result(
        gappy_chat(),
        warnings=(AnalysisWarning(code="chat_partly_missing", message="already said"),),
    )

    marked = mark_missing_chat(warned)

    assert [w.message for w in marked.warnings] == ["already said"]
    assert marked.activity is not None
    assert marked.activity.chat is not None
    assert marked.activity.chat[10:60] == (None,) * 50


def test_a_ranged_result_warns_only_about_gaps_in_its_range() -> None:
    late = AnalysisRange(start_s=2400.0, end_s=HOUR_S)
    marked = mark_missing_chat(saved_result(gappy_chat(), analysis_range=late))

    assert marked.warnings == ()  # the gap is outside the range...
    assert marked.activity is not None
    assert marked.activity.chat is not None
    assert None in marked.activity.chat  # ...but the whole-VOD timeline still shows it missing


def old_style_chat(windows: pl.DataFrame, rates: list[float], step_s: float) -> list[float | None]:
    """The chat series a result saved before #304 has: every window's rate averaged into its
    point, lost windows included as zeros."""
    starts = windows["start_s"].to_numpy()
    slot = np.floor(starts / step_s + 1e-9).astype(np.int64)
    total = np.bincount(slot, weights=np.asarray(rates))
    count = np.bincount(slot)
    return [round(float(t / c), 3) for t, c in zip(total, count, strict=True)]


@pytest.mark.parametrize(
    ("duration_s", "lost"),
    [
        (6 * HOUR_S, (7200.0, 8100.0)),  # #304 review: 80 s points, a 15-minute gap
        (6 * HOUR_S, (7500.0, 8700.0)),  # crossing points at both ends
        (20000.0, (3000.0, 3900.0)),  # 70 s points
        (10000.0, (1500.0, 2700.0)),  # 40 s points
    ],
)
def test_an_old_long_vod_result_is_marked_where_the_pipeline_would_mark_it(
    duration_s: float, lost: tuple[float, float]
) -> None:
    """#304 review: with points of 40, 70 or 80 s, the point crossing a gap's end holds the
    first chat after it. Counted by its start, it shrank a 15-minute gap below the minimum and
    the old result got no marking and no warning."""
    windows = make_windows("v", duration_s)
    rates = rates_with_chat_in(windows, (0.0, lost[0]), (lost[1], duration_s))
    new = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=duration_s)
    assert new is not None
    assert new.chat is not None
    step_s = new.step_s
    old_chat = old_style_chat(windows, rates, step_s)
    old = saved_result(old_chat, step_s=step_s, duration_s=duration_s)

    marked = mark_missing_chat(old)

    assert marked.activity is not None
    assert marked.activity.chat is not None
    nulls = [i for i, v in enumerate(marked.activity.chat) if v is None]
    assert nulls == [i for i, v in enumerate(new.chat) if v is None]
    assert len(nulls) >= math.floor((lost[1] - lost[0]) / step_s) - 1
    assert [w.code for w in marked.warnings] == ["chat_partly_missing"]
    # The points at the gap's edges keep their (lower) old values: nothing measured is blanked.
    edges = [nulls[0] - 1, nulls[-1] + 1]
    assert [marked.activity.chat[i] for i in edges] == [old_chat[i] for i in edges]


def test_a_new_result_is_already_marked() -> None:
    """The pipeline's activity and the loading-time check agree: nothing left to mark."""
    windows = make_windows("v", HOUR_S)
    rates = rates_with_chat_in(windows, (0.0, 300.0), (1800.0, HOUR_S))
    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=HOUR_S)
    assert activity is not None
    new = saved_result(
        list(activity.chat or ()),
        step_s=activity.step_s,
        warnings=(AnalysisWarning(code="chat_partly_missing", message="from analyze"),),
    )

    assert mark_missing_chat(new) is new


def test_a_long_vod_stays_small() -> None:
    duration_s = 6 * 3600.0
    windows = make_windows("v", duration_s)
    activity = timeline_activity(
        windows,
        chat_frame(windows, [2.0] * windows.height),
        audio_frame(windows, [0.05] * windows.height),
        duration_s=duration_s,
    )
    assert activity is not None
    assert activity.step_s == 80.0
    assert activity.n_points == 270
    assert len(activity.model_dump_json()) < 6000
