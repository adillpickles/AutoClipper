"""Tests for view grades per window (docs/data/labeling.md § 4a, #371)."""

import polars as pl
import pytest

from autoclipper.labels.moments import CLIP_START
from autoclipper.labels.view_grades import MAX_GRADE, view_grades
from autoclipper.labels.windows import make_windows


def clips(*rows: tuple[str, float | None, float, int], video_id: str | None = "v") -> pl.DataFrame:
    """Clips as (clip_id, vod_offset_s, duration_s, view_count)."""
    return pl.DataFrame(
        {
            "clip_id": [r[0] for r in rows],
            "video_id": [video_id] * len(rows),
            "vod_offset_s": [r[1] for r in rows],
            "duration_s": [r[2] for r in rows],
            "view_count": [r[3] for r in rows],
        },
        schema={
            "clip_id": pl.String,
            "video_id": pl.String,
            "vod_offset_s": pl.Float64,
            "duration_s": pl.Float64,
            "view_count": pl.Int64,
        },
    )


def grades(duration_s: float, table: pl.DataFrame) -> list[int]:
    return view_grades(make_windows("v", duration_s), table)["view_grade"].to_list()


def test_grades_follow_the_clip_view_rank_within_the_vod() -> None:
    # 21 clips, one per window, most viewed first: ranks 1-3, 4-5, 6-20 and 21.
    table = clips(*[(f"c{i:02d}", 10.0 * (i + 1), 10.0, 1000 - i) for i in range(21)])

    assert MAX_GRADE == 4
    assert grades(230.0, table) == [4] * 3 + [3] * 2 + [2] * 15 + [1] + [0] * 2


def test_a_clip_covers_its_own_interval_ending_at_its_offset() -> None:
    # vod_offset_s is where the clip ends: [25, 55) touches windows 2 to 5.
    assert grades(80.0, clips(("a", 55.0, 30.0, 9))) == [0, 0, 4, 4, 4, 4, 0, 0]
    start_rule = view_grades(make_windows("v", 80.0), clips(("a", 20.0, 30.0, 9)), rule=CLIP_START)
    assert start_rule["view_grade"].to_list() == [0, 0, 4, 4, 4, 0, 0, 0]


def test_a_window_takes_its_best_clip() -> None:
    table = clips(
        ("top", 20.0, 10.0, 100),
        ("b", 100.0, 10.0, 90),
        ("c", 110.0, 10.0, 80),
        ("d", 120.0, 10.0, 70),
        ("e", 130.0, 10.0, 60),
        ("low", 25.0, 20.0, 1),  # rank 6, overlaps the top clip's window
    )

    assert grades(40.0, table) == [2, 4, 2, 0]


def test_view_ties_go_to_the_smaller_clip_id() -> None:
    table = clips(*[(name, 10.0 * (i + 1), 10.0, 5) for i, name in enumerate("dcba")])

    # Ranks by ID: a, b, c are the top 3; d is 4th.
    assert grades(40.0, table) == [3, 4, 4, 4]


def test_a_clip_listed_twice_counts_once_with_its_higher_views() -> None:
    table = pl.concat(
        [
            clips(("a", 10.0, 10.0, 1), ("b", 20.0, 10.0, 50), ("c", 30.0, 10.0, 40)),
            clips(("a", 10.0, 10.0, 99), ("d", 40.0, 10.0, 30), ("e", 50.0, 10.0, 20)),
        ]
    )

    # "a" ranks first with 99 views, so "d" is 4th and "e" 5th.
    assert grades(50.0, table) == [4, 4, 4, 3, 3]


def test_a_clip_without_a_position_keeps_its_rank_and_grades_nothing() -> None:
    table = clips(
        ("lost", None, 10.0, 100),
        ("a", 10.0, 10.0, 90),
        ("b", 20.0, 10.0, 80),
        ("c", 30.0, 10.0, 70),
    )

    assert grades(40.0, table) == [4, 4, 3, 0]


def test_other_vods_and_unlinked_clips_are_ignored() -> None:
    table = pl.concat(
        [
            clips(("a", 10.0, 10.0, 5)),
            clips(("x", 20.0, 10.0, 500), video_id="other"),
            clips(("y", 20.0, 10.0, 500), video_id=None),
        ]
    )
    windows = make_windows("v", 20.0)

    result = view_grades(windows, table)

    assert result.columns == ["window_id", "view_grade"]
    assert result["window_id"].to_list() == windows["window_id"].to_list()
    assert result["view_grade"].to_list() == [4, 0]
    assert view_grades(windows, clips())["view_grade"].to_list() == [0, 0]


def test_the_given_window_order_is_kept() -> None:
    windows = make_windows("v", 30.0).sort("start_s", descending=True)

    result = view_grades(windows, clips(("a", 10.0, 10.0, 5)))

    assert result["window_id"].to_list() == ["v:2", "v:1", "v:0"]
    assert result["view_grade"].to_list() == [0, 0, 4]


def test_missing_columns_are_errors() -> None:
    with pytest.raises(ValueError, match="clips is missing columns: view_count"):
        view_grades(make_windows("v", 10.0), clips().drop("view_count"))
