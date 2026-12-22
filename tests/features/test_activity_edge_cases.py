"""Edge cases of timeline activity edge cases (docs/ml/features.md § Timeline activity)."""

import math
from datetime import UTC, datetime

import polars as pl
import pytest

from autoclipper.analysis import (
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
    n = math.ceil(HOUR_S / step_s)
    return [0.0 if 300.0 <= i * step_s < 1800.0 else 2.0 for i in range(n)]


@pytest.mark.parametrize(
    "duration_s", [float("nan"), float("inf"), -10.0], ids=["nan", "inf", "negative"]
)
def test_step_rejects_non_finite_and_negative_durations(duration_s: float) -> None:
    with pytest.raises(ValueError, match="duration_s"):
        activity_step_s(duration_s)


def test_step_rejects_non_positive_max_points_and_rounds_up_to_a_stride_multiple() -> None:
    with pytest.raises(ValueError, match="max_points"):
        activity_step_s(60.0, max_points=-1)
    assert activity_step_s(25.0, max_points=1) == 30.0
    assert activity_step_s(3001.0) == 20.0
    assert activity_step_s(6 * HOUR_S) == 80.0
    assert MAX_POINTS == 300


def test_point_values_are_rounded_and_loudness_is_clamped_to_dbfs() -> None:
    windows = make_windows("v", 40.0)  # 4 windows, two per 20 s point
    activity = timeline_activity(
        windows,
        chat_frame(windows, [0.1234, 0.1234, 0.5, 0.5]),
        audio_frame(windows, [2.0, 2.0, 0.5, 0.001]),
        duration_s=40.0,
        max_points=2,
    )

    assert activity is not None
    assert activity.step_s == 20.0
    assert activity.chat == (0.123, 0.5)
    # Mean RMS 2.0 is clamped to full scale (0 dBFS); the second mean is ~0.2505 (-12.0 dBFS).
    assert activity.loudness == (0.0, -12.0)


def test_real_silence_is_measured_at_the_loudness_floor() -> None:
    windows = make_windows("v", 10.0)
    activity = timeline_activity(
        windows,
        None,
        audio_frame(windows, [0.0], silence=[1.0]),
        duration_s=10.0,
    )

    assert activity is not None
    assert activity.chat is None
    assert activity.loudness == (-60.0,)


def test_a_point_without_windows_is_none_not_zero() -> None:
    windows = make_windows("v", 40.0).filter(pl.col("start_s") >= 20.0)
    activity = timeline_activity(
        windows,
        chat_frame(windows, [0.5, 0.5]),
        audio_frame(windows, [0.5, 0.5]),
        duration_s=40.0,
        max_points=2,
    )

    assert activity is not None
    assert activity.step_s == 20.0
    assert activity.chat == (None, 0.5)
    assert activity.loudness == (None, -6.0)


def test_all_muted_audio_is_none_while_chat_stays_measured() -> None:
    windows = make_windows("v", 30.0)
    n = windows.height
    activity = timeline_activity(
        windows,
        chat_frame(windows, [1.0] * n),
        audio_frame(windows, [0.1] * n, muted=[1.0] * n),
        duration_s=30.0,
    )

    assert activity is not None
    assert activity.chat == (1.0, 1.0, 1.0)
    assert activity.loudness == (None, None, None)


def test_lost_chat_from_the_start_of_the_vod_is_unmeasured() -> None:
    windows = make_windows("v", HOUR_S)
    rates = rates_with_chat_in(windows, (1800.0, HOUR_S))

    activity = timeline_activity(windows, chat_frame(windows, rates), None, duration_s=HOUR_S)

    assert activity is not None
    assert activity.step_s == 20.0
    assert activity.chat is not None
    assert activity.chat[0] is None
    assert activity.chat[89] is None  # point at 1780 s, before the gap ends at 1800 s
    assert activity.chat[90:] == (1.0,) * (len(activity.chat) - 90)
    assert 90 * activity.step_s == 1800.0


def test_mark_missing_chat_leaves_results_without_chat_series_unchanged() -> None:
    base = saved_result([2.0] * 120)
    no_chat = base.model_copy(
        update={"activity": Activity(step_s=30.0, chat=None, loudness=(-20.0,) * 120)}
    )

    assert mark_missing_chat(no_chat) is no_chat


def test_mark_missing_chat_returns_same_result_when_nothing_changes() -> None:
    # The gap is already blank and outside the analyzed range, so no warning or edit is needed.
    already_blank = [None if 300.0 <= i * 30.0 < 1800.0 else 2.0 for i in range(120)]
    late = AnalysisRange(start_s=2400.0, end_s=HOUR_S)
    result = saved_result(already_blank, analysis_range=late)

    assert mark_missing_chat(result) is result


def test_mark_missing_chat_keeps_loudness_and_uses_whole_vod_wording() -> None:
    chat = gappy_chat()
    base = saved_result(
        chat,
        analysis_range=AnalysisRange(start_s=0.0, end_s=HOUR_S),
    ).model_copy(
        update={
            "activity": Activity(
                step_s=30.0,
                chat=tuple(chat),
                loudness=(-20.0,) * len(chat),
            )
        }
    )

    marked = mark_missing_chat(base)

    assert marked.activity is not None
    assert marked.activity.chat is not None
    assert marked.activity.chat[10:60] == (None,) * 50
    assert marked.activity.loudness == (-20.0,) * len(chat)
    assert [w.code for w in marked.warnings] == ["chat_partly_missing"]
    message = marked.warnings[-1].message
    assert "of this stream" in message
    assert "selected part" not in message
