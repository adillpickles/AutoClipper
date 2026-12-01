"""Chat and loudness over the whole stream, for the results timeline (#213).

`timeline_activity` downsamples features the pipeline already computed — ``chat_msg_rate``
(`autoclipper.features.chat`) and ``audio_rms_mean`` (`autoclipper.features.audio`) — into an
`Activity` of at most `MAX_POINTS` points, so the timeline can draw why the top moments stand
out. No new signal is measured here.

- ``step_s`` is the smallest multiple of the window stride that keeps the series within
  `MAX_POINTS` points: 10 s for VODs up to 50 minutes, 80 s for a 6-hour VOD. Point ``i``
  covers ``[i * step_s, (i + 1) * step_s)``; a window belongs to the point holding its start.
  The series ends at the last point a window starts in, so the short tail `make_windows` leaves
  without a window (under half a window) isn't a point.
- ``chat``: the mean ``chat_msg_rate`` (messages per second) of the point's measured windows.
  A window with no messages is a measured 0, unless it lies inside a suspect gap of the replay
  (`autoclipper.ingest.chat_coverage`, measured from the windows' own message counts): 15
  minutes or more without a message between busy chat means the download lost those messages,
  so those windows are unmeasured (#304). Drawing them as 0 made lost chat look like a quiet
  stream.
- ``loudness``: the mean ``audio_rms_mean`` of the point's measured windows in dBFS, clamped
  to [-60, 0]. A window is unmeasured when Twitch muted it (``audio_is_muted``) or it had no
  audio frames (the audio ended early: ``audio_rms_mean`` and ``audio_silence_frac`` both 0,
  which real silence never gives, since silent frames count toward ``audio_silence_frac``).
- A point with no measured window is ``None``; a family that didn't arrive is ``None`` as a
  whole. Neither is ever filled with zeros.

`mark_missing_chat` applies the same rule to a result saved before it (#304): those have zeros
where their replay lost chat, and no ``chat_partly_missing`` warning.
"""

import math
from collections.abc import Sequence
from typing import Final

import numpy as np
import numpy.typing as npt
import polars as pl

from autoclipper.analysis import LOUDNESS_FLOOR_DBFS, Activity, AnalysisResult, AnalysisWarning
from autoclipper.ingest.chat_coverage import binned_chat_coverage
from autoclipper.labels.windows import STRIDE_S

CHAT_PARTLY_MISSING: Final = "chat_partly_missing"
"""The analysis warning for a replay with suspect gaps (api-contract.md § 3.5)."""

MAX_POINTS: Final = 300
CHAT_DECIMALS: Final = 3
LOUDNESS_DECIMALS: Final = 1

type _Floats = npt.NDArray[np.float64]


def activity_step_s(duration_s: float, *, max_points: int = MAX_POINTS) -> float:
    """The point spacing: the smallest multiple of the window stride giving <= `max_points`."""
    if not math.isfinite(duration_s) or duration_s <= 0:
        raise ValueError(f"duration_s must be a positive number of seconds, got {duration_s!r}")
    if max_points < 1:
        raise ValueError(f"max_points must be at least 1, got {max_points}")
    return STRIDE_S * max(1, math.ceil(duration_s / (max_points * STRIDE_S)))


def timeline_activity(
    windows: pl.DataFrame,
    chat_features: pl.DataFrame | None,
    audio_features: pl.DataFrame | None,
    *,
    duration_s: float,
    max_points: int = MAX_POINTS,
) -> Activity | None:
    """Downsample one VOD's per-window chat rate and loudness for the timeline.

    Args:
        windows: The VOD's ``windows`` (at least ``window_id``, ``start_s`` and ``end_s``).
        chat_features: Its chat features (``window_id``, ``chat_msg_rate``), or None when no
            chat replay arrived.
        audio_features: Its audio features (``window_id``, ``audio_rms_mean``,
            ``audio_silence_frac``, ``audio_is_muted``), or None when no audio arrived.
        duration_s: The VOD's length in seconds.
        max_points: Most points per series.

    Returns:
        The `Activity`, or None when neither family arrived or the VOD has no windows.
    """
    if (chat_features is None and audio_features is None) or windows.height == 0:
        return None
    step_s = activity_step_s(duration_s, max_points=max_points)
    # Up to the last point a window starts in: the tail after the last window (shorter than half
    # a window, see make_windows) gets no point, so it can't read as an unmeasured stretch.
    last_start_s = float(windows["start_s"].to_numpy().max())
    n_points = math.floor(last_start_s / step_s + 1e-9) + 1
    chat = None
    if chat_features is not None:
        frame = windows.select("window_id", "start_s", "end_s").join(
            chat_features.select("window_id", "chat_msg_rate"), on="window_id"
        )
        starts_s = frame["start_s"].to_numpy().astype(np.float64)
        rates = frame["chat_msg_rate"].to_numpy().astype(np.float64)
        # Each window's message count (chat_msg_rate is its count over its length), so the
        # replay's coverage can be measured from the features alone.
        counts = rates * (frame["end_s"].to_numpy().astype(np.float64) - starts_s)
        coverage = binned_chat_coverage(starts_s, counts, duration_s)
        measured = ~_in_gaps(starts_s, coverage.suspect_gaps)
        chat = _binned(
            starts_s[measured], rates[measured], step_s, n_points, decimals=CHAT_DECIMALS
        )
    loudness = None
    if audio_features is not None:
        frame = (
            windows.select("window_id", "start_s")
            .join(
                audio_features.select(
                    "window_id", "audio_rms_mean", "audio_silence_frac", "audio_is_muted"
                ),
                on="window_id",
            )
            .filter(
                (pl.col("audio_is_muted") == 0)
                & ~((pl.col("audio_rms_mean") == 0) & (pl.col("audio_silence_frac") == 0))
            )
        )
        mean_rms = _bin_means(
            frame["start_s"].to_numpy(), frame["audio_rms_mean"].to_numpy(), step_s, n_points
        )
        floor = 10 ** (LOUDNESS_FLOOR_DBFS / 20)
        # NaN (no measured window) stays NaN through clip and log10, and becomes None.
        loudness = _rounded(20 * np.log10(np.clip(mean_rms, floor, 1.0)), LOUDNESS_DECIMALS)
    return Activity(step_s=step_s, chat=chat, loudness=loudness)


def mark_missing_chat(result: AnalysisResult) -> AnalysisResult:
    """A saved result whose replay lost chat, with that chat shown as missing, not quiet (#304).

    Results analyzed before #304 have ``0`` chat points where the download lost messages (often
    replays saved before #240's single-thread download), and no warning. This measures
    the suspect gaps in the result's own chat series (each point's messages, its rate times its
    length, counted by `binned_chat_coverage`; a point crossing a stretch boundary counts on its
    chat side), makes the empty points starting inside one ``None`` and, when a gap overlaps the
    analyzed part of the VOD and the result has no ``chat_partly_missing`` warning yet, adds one
    that says to re-analyze. A point with chat is never blanked: one at a gap's edge mixes the
    lost windows with measured ones, as `timeline_activity` would keep it.

    A result without chat activity, or whose chat has no suspect gap, comes back as is; so does
    one this already marked, and a new result (`timeline_activity` already leaves the gaps
    out, and `autoclipper.analyze` warns about them).
    """
    activity = result.activity
    duration_s = result.vod.duration_s
    if activity is None or activity.chat is None or not duration_s > 0:
        return result
    step_s = activity.step_s
    starts_s = np.arange(activity.n_points, dtype=np.float64) * step_s
    ends_s = np.minimum(starts_s + step_s, duration_s)
    lengths_s = np.clip(ends_s - starts_s, 0.0, None)
    rates = np.array([0.0 if v is None else v for v in activity.chat], dtype=np.float64)
    coverage = binned_chat_coverage(starts_s, rates * lengths_s, duration_s, ends_s=ends_s)
    if not coverage.partly_missing:
        return result
    lost = _in_gaps(starts_s, coverage.suspect_gaps) & (rates == 0)
    chat = tuple(None if gone else v for v, gone in zip(activity.chat, lost, strict=True))
    warnings = result.warnings
    span = (
        None
        if result.analysis_range is None
        else (result.analysis_range.start_s, result.analysis_range.end_s)
    )
    if coverage.suspect_gaps_in(span) and all(w.code != CHAT_PARTLY_MISSING for w in warnings):
        message = coverage.warning_message(span=span, saved_result=True)
        warnings = (*warnings, AnalysisWarning(code=CHAT_PARTLY_MISSING, message=message))
    if chat == activity.chat and warnings == result.warnings:
        return result
    return result.model_copy(
        update={"activity": activity.model_copy(update={"chat": chat}), "warnings": warnings}
    )


def _in_gaps(starts_s: _Floats, gaps: Sequence[tuple[float, float]]) -> npt.NDArray[np.bool_]:
    """Which `starts_s` lie inside one of `gaps` (``[start_s, end_s)``)."""
    inside = np.zeros(starts_s.shape, dtype=np.bool_)
    for start_s, end_s in gaps:
        inside |= (starts_s >= start_s) & (starts_s < end_s)
    return inside


def _bin_means(starts_s: _Floats, values: _Floats, step_s: float, n_points: int) -> _Floats:
    """Mean of `values` per point; NaN where a point has no value."""
    slot = np.clip(np.floor(starts_s / step_s + 1e-9).astype(np.int64), 0, n_points - 1)
    total = np.bincount(slot, weights=values, minlength=n_points)
    count = np.bincount(slot, minlength=n_points)
    return np.divide(total, count, out=np.full(n_points, np.nan), where=count > 0)


def _binned(
    starts_s: _Floats, values: _Floats, step_s: float, n_points: int, *, decimals: int
) -> tuple[float | None, ...]:
    return _rounded(_bin_means(starts_s, values, step_s, n_points), decimals)


def _rounded(values: _Floats, decimals: int) -> tuple[float | None, ...]:
    return tuple(None if math.isnan(v) else round(float(v), decimals) for v in values)
