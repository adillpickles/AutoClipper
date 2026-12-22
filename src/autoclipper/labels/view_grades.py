"""Grade each window by how viewed the best clip covering it was, within its VOD (#371).

The window labels (`autoclipper.labels.dataset`) say whether a window was clipped at all. Views
are far more concentrated than clips: a VOD's most-viewed clip usually holds about half of all
its clip views. `view_grades` turns that into a training target for a ranking model
(docs/data/labeling.md § 4a):

1. A VOD's clips are ranked by views (ties to the smaller clip ID), as the evaluation chooses
   its top clips. A clip listed twice counts once, with its higher view count.
2. A clip's grade follows its rank through `GRADE_CUTS`: 4 for the 3 most-viewed clips, 3 for
   the 4th and 5th, 2 for the 6th to 20th, 1 for every other clip.
3. A window gets the highest grade among the clips whose **own** interval overlaps it
   (`autoclipper.labels.moments.clip_interval`), and 0 when none does. Clips are not merged into
   moments first: a merged moment can run for minutes, the clip viewers watched is about 30 s.

Ranks are within one VOD, so channel size cancels out. A clip without a usable VOD position
keeps its rank and grades no window.
"""

from typing import Final

import numpy as np
import polars as pl

from autoclipper.labels.moments import (
    CLIP_POSITION_RULE,
    ClipPositionRule,
    clip_interval,
    valid_clip_interval,
)

VIEW_GRADE_VERSION: Final = "view-grades-v1"

GRADE_CUTS: Final = (3, 5, 20)
"""Clip ranks (1-based, inclusive) that end grades 4, 3 and 2; every later clip is grade 1."""
MAX_GRADE: Final = len(GRADE_CUTS) + 1

WINDOW_COLUMNS: Final = ("window_id", "video_id", "start_s", "end_s")
CLIP_COLUMNS: Final = ("clip_id", "video_id", "vod_offset_s", "duration_s", "view_count")


def view_grades(
    windows: pl.DataFrame, clips: pl.DataFrame, *, rule: ClipPositionRule = CLIP_POSITION_RULE
) -> pl.DataFrame:
    """Grade every window from 0 to `MAX_GRADE` by its best clip's view rank in the VOD.

    Args:
        windows: Rows of the ``windows`` table, one or more VODs.
        clips: The pinned clip snapshot's rows for those VODs (at least `CLIP_COLUMNS`). Clips
            of other VODs, or without a VOD, are ignored.
        rule: How a clip's reported position becomes its interval.

    Returns:
        ``window_id`` and ``view_grade`` (Int64), one row per window, in the given order.

    Raises:
        ValueError: A column is missing.
    """
    for frame, columns, name in (
        (windows, WINDOW_COLUMNS, "windows"),
        (clips, CLIP_COLUMNS, "clips"),
    ):
        missing = sorted(set(columns) - set(frame.columns))
        if missing:
            raise ValueError(f"{name} is missing columns: {', '.join(missing)}")
    ranked = (
        clips.select(CLIP_COLUMNS)
        .filter(pl.col("video_id").is_not_null())
        .with_columns(pl.col("view_count").fill_null(0))
        .sort(["clip_id", "view_count"], descending=[False, True])
        .unique(subset="clip_id", keep="first", maintain_order=True)
        .sort(["video_id", "view_count", "clip_id"], descending=[False, True, False])
        .with_columns(rank=pl.int_range(1, pl.len() + 1).over("video_id"))
    )
    grade = pl.lit(1)
    for value, cut in zip(range(2, MAX_GRADE + 1), reversed(GRADE_CUTS), strict=True):
        grade = pl.when(pl.col("rank") <= cut).then(value).otherwise(grade)
    placed = (
        clip_interval(ranked.with_columns(grade=grade), rule)
        .filter(valid_clip_interval() & (pl.col("end_s") > pl.col("start_s")))
        .partition_by("video_id", as_dict=True)
    )
    grades = np.zeros(windows.height, dtype=np.int64)
    positions = windows.select(WINDOW_COLUMNS).with_row_index("row")
    for (video_id,), part in positions.partition_by("video_id", as_dict=True).items():
        vod_clips = placed.get((video_id,))
        if vod_clips is None:
            continue
        part = part.sort("start_s")
        rows = part["row"].to_numpy()
        starts, ends = part["start_s"].to_numpy(), part["end_s"].to_numpy()
        # Windows overlapping [a, b): the first whose end is after a, up to the last starting
        # before b. Windows of a VOD don't overlap, so both bounds are sorted.
        first = np.searchsorted(ends, vod_clips["start_s"].to_numpy(), side="right")
        last = np.searchsorted(starts, vod_clips["end_s"].to_numpy(), side="left")
        for lo, hi, value in zip(first, last, vod_clips["grade"].to_list(), strict=True):
            grades[rows[lo:hi]] = np.maximum(grades[rows[lo:hi]], value)
    return pl.DataFrame(
        {"window_id": windows["window_id"], "view_grade": grades},
        schema={"window_id": pl.String, "view_grade": pl.Int64},
    )
