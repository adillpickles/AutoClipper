"""Raise the moments viewers already clipped (docs/ml/modeling-plan.md § 3, exp-012).

A Twitch VOD's viewer clips say which moments people cared about: how many different people
clipped one, and how often those clips were watched. `apply_clip_boost` adds that to any
scorer's window scores, before candidates are made:

- **Signal.** For each window, the clips whose own interval overlaps it give a number of people
  (distinct clippers) and a number of views (their sum). Each becomes ``trust x share``:
  ``trust`` = ``n / (n + half)``, so one clip with 3 views is worth little however quiet the
  VOD is, and ``share`` = ``log(1 + n) / log(1 + the VOD's highest n)``, so on a heavily clipped
  stream only its most clipped moments stand out. The two are averaged by `ClipBoost.views_share`.
- **Boost.** ``weight x spread x signal``, where the spread is the distance from the VOD's
  90th-percentile window score to its top one. It is measured on the scores themselves, so the
  boost means the same for every scorer: at weight 1, the strongest possible clip signal lifts an
  ordinary busy window as high as the best one.

A window nobody clipped keeps its score, so moments without clips still rank, and a VOD without
clips keeps every score exactly as it was.
"""

import math
from dataclasses import dataclass
from typing import Final

import numpy as np
import polars as pl
from numpy.typing import NDArray

from autoclipper.labels.moments import clip_interval, valid_clip_interval

CLIP_COLUMNS: Final = ("clip_id", "creator_hash", "vod_offset_s", "duration_s", "view_count")
"""The ``clips`` columns `apply_clip_boost` reads."""

_LOW_QUANTILE: Final = 0.9
_MIN_SPREAD: Final = 1e-9


@dataclass(frozen=True, slots=True)
class ClipBoost:
    """How strongly viewer clips raise a window's score.

    Attributes:
        weight: The boost of a full clip signal, in spreads of the VOD's window scores.
        views_share: The part of the signal that comes from views; the rest is people.
        people_half: Distinct clippers at which the people signal is half trusted.
        views_half: Views at which the view signal is half trusted.
    """

    weight: float = 1.0
    views_share: float = 0.5
    people_half: float = 5.0
    views_half: float = 100.0

    def __post_init__(self) -> None:
        if not (math.isfinite(self.weight) and self.weight >= 0):
            raise ValueError("weight must be a finite number of at least 0")
        if not 0 <= self.views_share <= 1:
            raise ValueError("views_share must be between 0 and 1")
        if not (self.people_half > 0 and self.views_half > 0):
            raise ValueError("people_half and views_half must be above 0")


def apply_clip_boost(
    scores: pl.DataFrame, clips: pl.DataFrame, boost: ClipBoost | None = None
) -> pl.DataFrame:
    """`scores` with the clipped windows raised; the same frame when no clip touches a window.

    Args:
        scores: One VOD's window scores: ``window_id``, ``start_s``, ``end_s``, ``score``.
        clips: That VOD's rows of the ``clips`` table (at least `CLIP_COLUMNS`). Clips without a
            position in the VOD are ignored.
        boost: The strength; defaults to `ClipBoost()`.
    """
    boost = boost or ClipBoost()
    signal = clip_signal(scores, clips, boost)
    if not signal.any():
        return scores
    values = scores["score"].to_numpy()
    spread = float(values.max() - np.quantile(values, _LOW_QUANTILE))
    if spread <= _MIN_SPREAD:  # nothing else tells the windows apart: the clips alone rank
        spread = 1.0
    return scores.with_columns(score=pl.Series(values + boost.weight * spread * signal))


def clip_signal(
    windows: pl.DataFrame, clips: pl.DataFrame, boost: ClipBoost
) -> NDArray[np.float64]:
    """How strongly viewers clipped each window, 0 (nobody) to 1, in row order."""
    placed = (
        clip_interval(clips.select(CLIP_COLUMNS))
        .filter(valid_clip_interval() & (pl.col("end_s") > pl.col("start_s")))
        # A clip whose creator is unknown counts as one person of its own.
        .select("start_s", "end_s", "view_count", person=pl.coalesce("creator_hash", "clip_id"))
    )
    spans = windows.select(row=pl.int_range(pl.len()), window_start="start_s", window_end="end_s")
    counts = (
        placed.join_where(
            spans,
            pl.col("start_s") < pl.col("window_end"),
            pl.col("end_s") > pl.col("window_start"),
        )
        .group_by("row")
        .agg(people=pl.col("person").n_unique(), views=pl.col("view_count").sum())
    )
    people, views = np.zeros(windows.height), np.zeros(windows.height)
    rows = counts["row"].to_numpy()
    people[rows] = counts["people"].to_numpy()
    views[rows] = counts["views"].to_numpy()
    return (1 - boost.views_share) * _trusted_share(people, boost.people_half) + (
        boost.views_share * _trusted_share(views, boost.views_half)
    )


def _trusted_share(n: NDArray[np.float64], half: float) -> NDArray[np.float64]:
    top = float(n.max(initial=0.0))
    if top <= 0:
        return np.zeros(len(n))
    return (n / (n + half)) * (np.log1p(n) / math.log1p(top))
