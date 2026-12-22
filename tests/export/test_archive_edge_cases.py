"""Adversarial and edge tests for archive streaming."""

import io
import os
import zipfile
from pathlib import Path

import pytest

from autoclipper.export.archive import MISSING_NOTE_NAME, ArchiveMember, ArchivePlan, stream_archive


def _plan(*members: ArchiveMember, notes: tuple[str, ...] = ()) -> ArchivePlan:
    return ArchivePlan("archive.zip", members, (), notes)


def test_an_empty_plan_is_a_valid_empty_zip_without_a_missing_note() -> None:
    data = b"".join(stream_archive(ArchivePlan("empty.zip", (), (), ())))

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist() == []
        assert archive.testzip() is None


def test_unicode_member_names_round_trip_and_are_flagged_utf8(tmp_path: Path) -> None:
    clip = tmp_path / "exp_unicode.mp4"
    payload = b"clip bytes"
    clip.write_bytes(payload)
    name = "\u65e5\u672c\u8a9e_\U0001f3ae_streamer_clip.mp4"

    data = b"".join(stream_archive(_plan(ArchiveMember(clip, name, "gone"))))

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.infolist()[0]
        assert info.filename == name
        assert info.flag_bits & 0x800
        assert archive.read(name) == payload


def test_a_pre_1980_timestamp_is_clamped_not_dropped(tmp_path: Path) -> None:
    clip = tmp_path / "exp_old.mp4"
    clip.write_bytes(b"old clip")
    try:
        os.utime(clip, (0, 0))
    except OSError:
        pytest.skip("this file system refuses a 1970 timestamp")

    data = b"".join(stream_archive(_plan(ArchiveMember(clip, "Old.mp4", "gone"))))

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist() == ["Old.mp4"]
        assert archive.infolist()[0].date_time[0] == 1980
        assert archive.read("Old.mp4") == b"old clip"


def test_a_directory_member_is_reported_as_missing_not_crashing(tmp_path: Path) -> None:
    folder = tmp_path / "exp_folder.mp4"
    folder.mkdir()

    data = b"".join(stream_archive(_plan(ArchiveMember(folder, "Folder.mp4", "Clip: a folder"))))

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist() == [MISSING_NOTE_NAME]
        assert "Clip: a folder" in archive.read(MISSING_NOTE_NAME).decode()


def test_duplicate_member_names_are_both_stored_under_their_entries(tmp_path: Path) -> None:
    first = tmp_path / "exp_1.mp4"
    second = tmp_path / "exp_2.mp4"
    first.write_bytes(b"one")
    second.write_bytes(b"two")

    with pytest.warns(UserWarning, match="Duplicate name"):
        data = b"".join(
            stream_archive(
                _plan(
                    ArchiveMember(first, "Same.mp4", "1 gone"),
                    ArchiveMember(second, "Same.mp4", "2 gone"),
                )
            )
        )

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.namelist() == ["Same.mp4", "Same.mp4"]
        assert archive.read("Same.mp4") == b"two"
