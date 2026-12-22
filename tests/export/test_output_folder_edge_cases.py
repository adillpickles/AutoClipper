"""Adversarial tests for output folder validation and copying."""

import errno
import os
import tempfile
import threading
from pathlib import Path

import pytest

from autoclipper.export.filenames import collision_key
from autoclipper.export.output_folder import (
    STALE_PARTIAL_AGE_S,
    CopyCancelled,
    OutputFolderError,
    copy_into_folder,
    remove_stale_partials,
    validate_output_folder,
)


def test_blank_and_relative_folder_paths_are_not_absolute() -> None:
    for raw in ["", "   ", ".", "relative/folder"]:
        with pytest.raises(OutputFolderError) as caught:
            validate_output_folder(raw)
        assert caught.value.reason == "not_absolute"


def test_a_folder_that_cannot_be_created_reports_not_creatable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(self: Path, *args: object, **kwargs: object) -> None:
        raise OSError(errno.EROFS, "Read-only file system")

    monkeypatch.setattr(Path, "mkdir", refuse)
    with pytest.raises(OutputFolderError) as caught:
        validate_output_folder(str(tmp_path / "new"))

    assert caught.value.reason == "not_creatable"
    assert str(tmp_path) not in caught.value.message


def test_a_write_check_file_that_cannot_be_removed_only_logs_a_warning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    original_unlink = Path.unlink

    def fail_probe(self: Path, missing_ok: bool = False) -> None:
        if self.name.startswith(".autoclipper-"):
            raise OSError(errno.EIO, "I/O error")
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_probe)
    with caplog.at_level("WARNING", logger="autoclipper.export.output_folder"):
        folder = validate_output_folder(str(tmp_path))

    assert folder == tmp_path
    assert any(
        "couldn't remove the output folder's write check file" in r.message for r in caplog.records
    )


def test_copying_into_a_path_that_is_a_file_is_rejected(tmp_path: Path) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    not_a_folder = tmp_path / "occupied"
    not_a_folder.write_bytes(b"file")

    with pytest.raises(OutputFolderError) as caught:
        copy_into_folder(source, not_a_folder, "clip.mp4")

    assert caught.value.reason == "not_creatable"


def test_a_partial_file_that_cannot_be_created_reports_not_writable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    folder = tmp_path / "out"
    folder.mkdir()

    def refuse(*args: object, **kwargs: object) -> object:
        raise OSError(errno.ENOSPC, "No space left")

    monkeypatch.setattr(tempfile, "NamedTemporaryFile", refuse)
    with pytest.raises(OutputFolderError) as caught:
        copy_into_folder(source, folder, "clip.mp4")

    assert caught.value.reason == "not_writable"
    assert list(folder.iterdir()) == []


def test_stale_partials_from_a_missing_or_non_directory_folder_are_ignored(tmp_path: Path) -> None:
    assert remove_stale_partials(tmp_path / "missing") == 0
    file_path = tmp_path / "a-file"
    file_path.write_bytes(b"x")
    assert remove_stale_partials(file_path) == 0


def test_a_stale_partial_that_cannot_be_deleted_is_logged_and_kept(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    stale = tmp_path / ".autoclipper-stuck.part"
    stale.write_bytes(b"\0")
    old = 0.0
    os.utime(stale, (old, old))
    original_unlink = Path.unlink

    def fail_stale(self: Path, missing_ok: bool = False) -> None:
        if self == stale:
            raise OSError(errno.EACCES, "in use")
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_stale)
    with caplog.at_level("WARNING", logger="autoclipper.export.output_folder"):
        assert remove_stale_partials(tmp_path, older_than_s=STALE_PARTIAL_AGE_S) == 0

    assert stale.exists()
    assert any("couldn't remove stale partial copy" in r.message for r in caplog.records)


def test_a_copy_stopped_with_an_empty_source_is_cancelled(
    tmp_path: Path,
) -> None:
    source = tmp_path / "exp_empty.mp4"
    source.write_bytes(b"")
    folder = tmp_path / "out"
    folder.mkdir()
    stop = threading.Event()
    stop.set()

    with pytest.raises(CopyCancelled):
        copy_into_folder(source, folder, "empty.mp4", stop=stop)

    assert list(folder.iterdir()) == []


@pytest.mark.parametrize(
    ("raw_name", "expected"),
    [
        ("clip.mp4.", "clip.mp4"),
        ("clip.mp4 ", "clip.mp4"),
        ("clip.mp4. . ", "clip.mp4"),
        ("clip. ", "clip"),
    ],
)
def test_trailing_dots_and_spaces_are_stripped_from_copy_names(
    tmp_path: Path, raw_name: str, expected: str
) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    folder = tmp_path / "out"
    folder.mkdir()

    copied = copy_into_folder(source, folder, raw_name)

    assert copied.name == expected
    assert copied.parent == folder
    assert [entry.name for entry in folder.iterdir()] == [expected]
    assert copied.read_bytes() == b"clip"


@pytest.mark.parametrize(
    "bad_name",
    ["../escaped.mp4", "sub/clip.mp4", "..\\escaped.mp4", "..", ".", ""],
)
def test_copy_refuses_a_filename_that_could_escape_the_folder(
    tmp_path: Path, bad_name: str
) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    folder = tmp_path / "out"
    folder.mkdir()

    with pytest.raises(ValueError, match="filename"):
        copy_into_folder(source, folder, bad_name)

    assert not (tmp_path / "escaped.mp4").exists()
    assert list(folder.iterdir()) == []


def test_a_name_created_between_the_listing_and_the_link_still_gets_a_suffix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"new clip")
    folder = tmp_path / "out"
    folder.mkdir()
    real_link = os.link
    raced = False

    def race_link(src: Path, dst: Path) -> None:
        nonlocal raced
        if not raced and dst.name == "clip.mp4":
            raced = True
            dst.write_bytes(b"other file")
            raise FileExistsError("taken")
        real_link(src, dst)

    monkeypatch.setattr(os, "link", race_link)
    copied = copy_into_folder(source, folder, "clip.mp4")

    assert copied.name == "clip_2.mp4"
    assert copied.read_bytes() == b"new clip"
    assert (folder / "clip.mp4").read_bytes() == b"other file"


def test_a_target_created_during_a_no_link_rename_fallback_still_gets_a_suffix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"new clip")
    folder = tmp_path / "out"
    folder.mkdir()
    raced = False

    def race_link(src: Path, dst: Path) -> None:
        nonlocal raced
        if not raced:
            raced = True
            dst.write_bytes(b"other file")
        raise OSError(errno.EPERM, "no hard links")

    monkeypatch.setattr(os, "link", race_link)
    copied = copy_into_folder(source, folder, "clip.mp4")

    assert copied.name == "clip_2.mp4"
    assert copied.read_bytes() == b"new clip"
    assert (folder / "clip.mp4").read_bytes() == b"other file"


def test_many_duplicate_names_keep_counting_past_single_digits(tmp_path: Path) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    folder = tmp_path / "out"
    folder.mkdir()

    names = [copy_into_folder(source, folder, "clip.mp4").name for _ in range(12)]

    assert names[:3] == ["clip.mp4", "clip_2.mp4", "clip_3.mp4"]
    assert len(set(names)) == len(names)
    assert names[-1] == "clip_12.mp4"
    assert all(name.endswith(".mp4") for name in names)


def test_unicode_nfc_and_nfd_names_collide_case_insensitively(tmp_path: Path) -> None:
    source = tmp_path / "exp.mp4"
    source.write_bytes(b"clip")
    folder = tmp_path / "out"
    folder.mkdir()
    (folder / "e\u0301.mp4").write_bytes(b"existing NFD")
    (folder / "\u03a3.mp4").write_bytes(b"existing capital sigma")

    first = copy_into_folder(source, folder, "\u00e9.mp4")
    second = copy_into_folder(source, folder, "\u03c2.mp4")

    assert first.name == "\u00e9_2.mp4"
    assert second.name == "\u03c2_2.mp4"
    assert collision_key(first.name) != collision_key("\u00e9.mp4")


def test_copying_a_directory_as_source_leaves_the_folder_clean(tmp_path: Path) -> None:
    source_dir = tmp_path / "source-dir"
    source_dir.mkdir()
    folder = tmp_path / "out"
    folder.mkdir()

    with pytest.raises(OSError, match=r"Permission denied|Is a directory"):
        copy_into_folder(source_dir, folder, "clip.mp4")

    assert list(folder.iterdir()) == []


def test_a_directory_with_a_partial_like_name_is_not_removed(tmp_path: Path) -> None:
    decoy = tmp_path / ".autoclipper-folder.part"
    decoy.mkdir()

    assert remove_stale_partials(tmp_path, older_than_s=0) == 0
    assert decoy.is_dir()
