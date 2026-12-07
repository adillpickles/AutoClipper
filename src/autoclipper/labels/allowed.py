"""Read a built dataset's rows for chosen streamers only (#346).

Training and the rotation evaluation must never use a fold's test streamer. They select the
allowed VODs first and read every other table filtered to them, so no row of another VOD is
materialized:

- `allowed_video_ids` reads two columns of ``vods.parquet``, ``video_id`` and
  ``broadcaster_id``, for every VOD (the dataset's only VOD-to-streamer map), and keeps the
  chosen streamers' VODs.
- `scan_allowed` scans a table with a filter on those VODs, pushed into the Parquet reader with
  Polars' ``prefiltered`` strategy: the reader decodes the key column of every row (``video_id``,
  or ``window_id``, whose ``{video_id}:{index}`` prefix names the VOD), builds a mask, and decodes
  the other columns for the kept rows only. Other VODs' rows never reach a frame.
- `read_allowed` collects that scan at once. A caller's later filter (say on
  ``train_eligible``) then runs on the kept rows in memory; on a lazy scan Polars would push it
  into the reader's predicate, and the reader would decode that column for every row first.

The tables' SHA-256 checks (`file_sha256`) read every byte of each file as opaque bytes and
parse nothing, and the dataset's manifest (shared by all streamers: VOD list, folds, coverage,
quality counts and the table checksums) is read whole. That is the boundary: other VODs' bytes
are hashed, their manifest entries read and their key column decoded, nothing more.
"""

import hashlib
from collections.abc import Iterable
from pathlib import Path

import polars as pl

_VOD_OF_WINDOW = pl.col("window_id").str.replace(r":\d+$", "")


def file_sha256(path: Path) -> str:
    """The SHA-256 of a file's bytes, read in blocks without parsing them."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def allowed_video_ids(directory: Path, streamers: Iterable[str]) -> list[str]:
    """The sorted VOD IDs of `streamers`, from ``vods.parquet``'s two ID columns only."""
    wanted = sorted(set(streamers))
    return (
        pl.scan_parquet(directory / "vods.parquet")
        .select("video_id", "broadcaster_id")
        .filter(pl.col("broadcaster_id").is_in(wanted))
        .select("video_id")
        .sort("video_id")
        .collect()["video_id"]
        .to_list()
    )


def scan_allowed(path: Path, video_ids: Iterable[str]) -> pl.LazyFrame:
    """A lazy scan of `path` holding only the rows of `video_ids`.

    Tables with a ``video_id`` column are filtered on it; the others (labels, features) on the
    VOD part of ``window_id``.

    Raises:
        ValueError: The table has neither column.
    """
    keep = sorted(set(video_ids))
    scan = pl.scan_parquet(path, parallel="prefiltered")
    columns = scan.collect_schema().names()
    if "video_id" in columns:
        return scan.filter(pl.col("video_id").is_in(keep))
    if "window_id" in columns:
        return scan.filter(_VOD_OF_WINDOW.is_in(keep))
    raise ValueError(f"{path.name} has no video_id or window_id column to select VODs by")


def read_allowed(path: Path, video_ids: Iterable[str]) -> pl.DataFrame:
    """The rows of `video_ids` in `path`, read now with only the VOD filter in the reader."""
    return scan_allowed(path, video_ids).collect()


__all__ = ["allowed_video_ids", "file_sha256", "read_allowed", "scan_allowed"]
