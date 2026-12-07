"""Reading only chosen streamers' rows from a built dataset (#346)."""

import hashlib
from pathlib import Path

import polars as pl
import pytest

from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed, scan_allowed


@pytest.fixture
def tables(tmp_path: Path) -> Path:
    pl.DataFrame(
        {"video_id": ["10", "11", "20", "30"], "broadcaster_id": ["a", "a", "b", "c"]}
    ).write_parquet(tmp_path / "vods.parquet")
    pl.DataFrame(
        {"video_id": ["10", "20", "30", "110"], "clip_id": ["x", "y", "z", "w"]}
    ).write_parquet(tmp_path / "clips.parquet")
    pl.DataFrame(
        {"window_id": ["10:0", "10:1", "11:0", "110:0", "20:0", "30:0"], "f": [1, 2, 3, 4, 5, 6]}
    ).write_parquet(tmp_path / "features.parquet")
    pl.DataFrame({"other": [1]}).write_parquet(tmp_path / "bad.parquet")
    return tmp_path


def test_allowed_video_ids_are_the_chosen_streamers_vods(tables: Path) -> None:
    assert allowed_video_ids(tables, ["b", "a"]) == ["10", "11", "20"]
    assert allowed_video_ids(tables, []) == []


def test_scan_keeps_only_allowed_vods_by_video_id_or_window_prefix(tables: Path) -> None:
    allowed = ["10", "11"]

    clips = scan_allowed(tables / "clips.parquet", allowed).collect()
    features = scan_allowed(tables / "features.parquet", allowed).collect()

    assert clips["clip_id"].to_list() == ["x"]
    # "110:0" shares the text prefix "1" and "11" but is another VOD: matched on the whole ID.
    assert features["window_id"].to_list() == ["10:0", "10:1", "11:0"]


def test_a_later_filter_never_reaches_the_reader_after_read_allowed(tables: Path) -> None:
    path = tables / "features.parquet"
    lazy = scan_allowed(path, ["10"]).filter(pl.col("f") > 1).explain()
    read = read_allowed(path, ["10"]).lazy().filter(pl.col("f") > 1)

    # On a lazy scan Polars pushes the caller's filter into the reader's predicate.
    assert 'col("f")' in next(line for line in lazy.splitlines() if "SELECTION" in line)
    assert "Parquet SCAN" not in read.explain()
    assert read.collect()["window_id"].to_list() == ["10:1"]


def test_scan_rejects_a_table_without_a_vod_key(tables: Path) -> None:
    with pytest.raises(ValueError, match="no video_id or window_id"):
        scan_allowed(tables / "bad.parquet", ["10"])


def test_file_sha256_is_the_hash_of_the_bytes(tables: Path) -> None:
    path = tables / "vods.parquet"

    assert file_sha256(path) == hashlib.sha256(path.read_bytes()).hexdigest()
