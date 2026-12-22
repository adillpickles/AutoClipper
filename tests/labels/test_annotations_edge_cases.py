import math
from datetime import UTC, datetime

import polars as pl
import pytest

from autoclipper.labels.annotations import label_windows
from autoclipper.labels.moments import merge_clips_into_moments
from autoclipper.labels.windows import make_windows


def clips_frame(*rows: tuple[str, float, float, int]) -> pl.DataFrame:
    """Clips as (clip_id, start_s, duration_s, view_count) of VOD ``v`` ending at `start_s`."""
    return pl.DataFrame(
        [
            {
                "clip_id": cid,
                "video_id": "v",
                "broadcaster_id": "b",
                "vod_offset_s": start + duration,
                "duration_s": duration,
                "view_count": views,
                "created_at": datetime(2026, 1, 1, tzinfo=UTC),
                "fetched_at": datetime(2026, 1, 10, tzinfo=UTC),
            }
            for cid, start, duration, views in rows
        ],
        schema={
            "clip_id": pl.String,
            "video_id": pl.String,
            "broadcaster_id": pl.String,
            "vod_offset_s": pl.Float64,
            "duration_s": pl.Float64,
            "view_count": pl.Int64,
            "created_at": pl.Datetime("us", "UTC"),
            "fetched_at": pl.Datetime("us", "UTC"),
        },
    )


def call(
    windows: pl.DataFrame,
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    *,
    broadcaster_id: str = "b",
) -> pl.DataFrame:
    return label_windows(
        windows,
        moments,
        clips,
        broadcaster_id=broadcaster_id,
        split="train",
        mature=True,
    )


def test_label_windows_checks_moments_and_clips_schema_and_keys() -> None:
    clips = clips_frame(("a", 100, 20, 10))
    moments = merge_clips_into_moments(clips).moments
    win = make_windows("v", 30)
    with pytest.raises(ValueError, match=r"moment_id: missing columns \['max_views'\]"):
        call(win, moments.drop("max_views"), clips)
    with pytest.raises(ValueError, match=r"clip_id: missing columns \['view_count'\]"):
        call(win, moments, clips.drop("view_count"))
    with pytest.raises(ValueError, match="window_id must be unique"):
        call(pl.concat([win, win.head(1)]), moments, clips)
    with pytest.raises(ValueError, match="moment_id must be unique"):
        call(win, pl.concat([moments, moments.head(1)]), clips)
    null_views = moments.with_columns(max_views=pl.lit(None, dtype=pl.Int64))
    with pytest.raises(ValueError, match="max_views must not be null"):
        call(win, null_views, clips)
    null_clip_views = clips.with_columns(view_count=pl.lit(None, dtype=pl.Int64))
    with pytest.raises(ValueError, match="view_count must not be null"):
        call(win, moments, null_clip_views)
    bad_moment = moments.with_columns(start_s=pl.lit(-1.0))
    with pytest.raises(ValueError, match="moment_id: invalid interval"):
        call(win, bad_moment, clips)
    nan_moment = moments.with_columns(end_s=pl.lit(math.nan))
    with pytest.raises(ValueError, match="moment_id: invalid interval"):
        call(win, nan_moment, clips)


def test_null_video_id_and_unplaced_clips_are_allowed() -> None:
    clips = clips_frame(("a", 100, 20, 10))
    unplaced = clips.head(1).with_columns(
        clip_id=pl.lit("unplaced"), vod_offset_s=pl.lit(None, dtype=pl.Float64)
    )
    no_video = clips.head(1).with_columns(
        clip_id=pl.lit("no-video"), video_id=pl.lit(None, dtype=pl.String)
    )
    all_clips = pl.concat([clips, unplaced, no_video])
    frame = call(make_windows("v", 300), merge_clips_into_moments(clips).moments, all_clips)
    assert frame.filter(pl.col("label_pos"))["window_id"].to_list() == ["v:10", "v:11"]
    assert frame.height == 30


def test_no_clips_for_the_broadcaster_uses_the_strength_floor() -> None:
    clips = clips_frame(("a", 100, 20, 10))
    moments = merge_clips_into_moments(clips).moments
    other_channel = clips.with_columns(broadcaster_id=pl.lit("other"))
    frame = call(make_windows("v", 300), moments, other_channel)
    row = frame.filter(pl.col("window_id") == "v:10").row(0, named=True)
    assert row["label_pos"] is True
    assert row["label_n_clips"] == 0
    assert row["moment_strength"] == 10.0
    assert row["sample_weight"] == pytest.approx(1 + math.log1p(10.0))
