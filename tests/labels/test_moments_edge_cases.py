from datetime import UTC, datetime, timedelta

import polars as pl
import pytest

from autoclipper.labels.moments import (
    CLIP_START,
    MOMENTS_SCHEMA,
    clip_interval,
    merge_clips_into_moments,
)

T0 = datetime(2026, 10, 1, 18, 0, tzinfo=UTC)
FETCHED = datetime(2026, 10, 9, 18, 0, tzinfo=UTC)


def clips(*rows: tuple[str, str | None, float | None, float | None]) -> pl.DataFrame:
    n = len(rows)
    return pl.DataFrame(
        {
            "clip_id": [r[0] for r in rows],
            "video_id": [r[1] for r in rows],
            "vod_offset_s": [r[2] for r in rows],
            "duration_s": [r[3] for r in rows],
            "view_count": [10 * (i + 1) for i in range(n)],
            "created_at": [T0 + timedelta(minutes=i) for i in range(n)],
            "fetched_at": [FETCHED + timedelta(seconds=i) for i in range(n)],
        },
        schema={
            "clip_id": pl.String,
            "video_id": pl.String,
            "vod_offset_s": pl.Float64,
            "duration_s": pl.Float64,
            "view_count": pl.Int64,
            "created_at": pl.Datetime("us", "UTC"),
            "fetched_at": pl.Datetime("us", "UTC"),
        },
    )


def test_clip_interval_keeps_null_offsets_null() -> None:
    frame = clips(("a", "v", None, 20.0), ("b", "v", 130.0, 30.0))
    out = clip_interval(frame)
    assert out["start_s"].to_list() == [None, 100.0]
    assert out["end_s"].to_list() == [None, 130.0]


def test_start_rule_rejects_negative_offsets() -> None:
    frame = clips(("a", "v", -1.0, 30.0))
    with pytest.raises(ValueError, match=r"clip\(s\) have a vod_offset_s"):
        merge_clips_into_moments(frame, rule=CLIP_START)


def test_non_datetime_timestamp_is_rejected() -> None:
    frame = clips(("a", "v", 130.0, 30.0)).with_columns(pl.col("created_at").cast(pl.String))
    with pytest.raises(ValueError, match="created_at must be a timezone-aware"):
        merge_clips_into_moments(frame)


def test_all_unplaceable_clips_give_empty_moments_and_counts() -> None:
    frame = clips(("a", "v", None, 10.0), ("b", None, None, 10.0))
    result = merge_clips_into_moments(frame)
    assert result.moments.height == 0
    assert result.moments.schema == MOMENTS_SCHEMA
    assert (result.n_without_video, result.n_without_vod_offset) == (1, 1)


def test_zero_gap_merges_touching_clips_only() -> None:
    touching = clips(("a", "v", 130.0, 30.0), ("b", "v", 140.0, 10.0))
    apart = clips(("a", "v", 130.0, 30.0), ("b", "v", 140.01, 10.0))
    assert merge_clips_into_moments(touching, gap_s=0.0).moments.height == 1
    assert merge_clips_into_moments(apart, gap_s=0.0).moments.height == 2
