"""Sound-event features per time window: detector probabilities and their VOD percentiles (#371).

`compute_sound_event_features` takes the per-window event probabilities of
`autoclipper.features.audio_events` (laughter, scream, cheer, music; YAMNet through the optional
``audio-events`` extra) and adds what a ranking model needs (docs/ml/features.md § Sound-event
features). For each event:

- ``sound_<event>``: the window's probability, as detected;
- ``sound_<event>_next30``: the highest probability in this window and the next two, since a
  scream can come a few seconds after the window the moment starts in;
- ``sound_<event>_pct``: the percentile of ``_next30`` among the VOD's windows, so a stream that
  is all shouting and one that is quiet give comparable numbers.

A window the detector didn't score (null) counts as 0.
"""

from typing import Final

import numpy as np
import polars as pl

from autoclipper.features.audio_events import AUDIO_EVENTS_FEATURE_VERSION
from autoclipper.features.audio_events import FEATURE_COLUMNS as EVENT_COLUMNS
from autoclipper.features.reactions import NEXT_WINDOWS, next_max, vod_percentile

SOUND_FEATURE_VERSION: Final = f"sound-events-v1+{AUDIO_EVENTS_FEATURE_VERSION}"

EVENTS: Final = tuple(column.removeprefix("audio_evt_") for column in EVENT_COLUMNS)
"""The detected events: ``laughter``, ``scream``, ``cheer`` and ``music``."""

FEATURE_COLUMNS: Final = tuple(
    f"sound_{event}{suffix}" for event in EVENTS for suffix in ("", "_next30", "_pct")
)
"""The ``features_sound_events`` feature columns, all Float64, in output order."""


def compute_sound_event_features(windows: pl.DataFrame, events: pl.DataFrame) -> pl.DataFrame:
    """Compute the sound-event features of every window.

    Args:
        windows: Rows of the ``windows`` table, one or more VODs (``window_id``, ``video_id``,
            ``start_s``).
        events: ``window_id`` and the ``audio_evt_*`` columns for those windows, from
            `autoclipper.features.audio_events.compute_audio_event_features`.

    Returns:
        One row per window, in ``video_id`` and window order: ``window_id``, the
        `FEATURE_COLUMNS` (Float64, never null) and ``feature_version``.

    Raises:
        ValueError: A column is missing, or a window has no row in `events`.
    """
    missing = sorted({"window_id", *EVENT_COLUMNS} - set(events.columns))
    if missing:
        raise ValueError(f"events is missing columns: {', '.join(missing)}")
    frame = (
        windows.select("window_id", "video_id", "start_s")
        .sort(["video_id", "start_s"])
        .join(events.select("window_id", *EVENT_COLUMNS), on="window_id", how="left")
    )
    known = set(events["window_id"].to_list())
    unknown = [w for w in frame["window_id"].to_list() if w not in known]
    if unknown:
        raise ValueError(f"events has no row for window {unknown[0]!r}")
    parts: list[pl.DataFrame] = []
    for part in frame.partition_by("video_id", maintain_order=True):
        out: dict[str, pl.Series | np.ndarray] = {"window_id": part["window_id"]}
        for event in EVENTS:
            value = part[f"audio_evt_{event}"].fill_null(0.0).to_numpy().astype(np.float64)
            ahead = next_max(value, NEXT_WINDOWS)
            out[f"sound_{event}"] = value
            out[f"sound_{event}_next30"] = ahead
            out[f"sound_{event}_pct"] = vod_percentile(ahead)
        parts.append(pl.DataFrame(out))
    schema = {"window_id": pl.String, **dict.fromkeys(FEATURE_COLUMNS, pl.Float64)}
    table = pl.concat(parts) if parts else pl.DataFrame(schema=schema)
    return table.select(
        "window_id",
        *(pl.col(c).cast(pl.Float64) for c in FEATURE_COLUMNS),
        feature_version=pl.lit(SOUND_FEATURE_VERSION),
    )
