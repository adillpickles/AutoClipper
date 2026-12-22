"""Tests for `autoclipper.disk_space`: free-space checks with a fake `shutil.disk_usage`."""

import logging
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from autoclipper.disk_space import (
    MARGIN_BYTES,
    InsufficientDiskSpaceError,
    check_free_space,
    free_bytes,
)


def fake_disk_usage(
    monkeypatch: pytest.MonkeyPatch, free: int, seen: list[Path] | None = None
) -> None:
    def disk_usage(path: str | Path) -> SimpleNamespace:
        if seen is not None:
            seen.append(Path(path))
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)


def test_free_bytes_checks_the_nearest_existing_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[Path] = []
    fake_disk_usage(monkeypatch, 1234, seen)

    assert free_bytes(tmp_path / "not" / "there" / "yet") == 1234
    assert seen == [tmp_path]


def test_free_bytes_falls_back_to_the_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[Path] = []
    fake_disk_usage(monkeypatch, 42, seen)

    def never_exists(_self: Path) -> bool:
        return False

    monkeypatch.setattr(Path, "exists", never_exists)

    assert free_bytes(tmp_path / "missing") == 42
    assert seen == [Path.cwd()]


def test_check_passes_with_exactly_the_estimate_and_margin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_disk_usage(monkeypatch, MARGIN_BYTES + 1000)

    check_free_space(tmp_path, 1000, what="render this clip")  # no exception


def test_check_raises_with_needed_and_free_gb_in_a_plain_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    free = 100 * 1024 * 1024
    fake_disk_usage(monkeypatch, free)

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        check_free_space(tmp_path, 1000, what="render this clip")

    error = caught.value
    assert error.what == "render this clip"
    assert error.needed_bytes == 1000 + MARGIN_BYTES
    assert error.free_bytes == free
    assert error.message == (
        "Not enough disk space to render this clip. It needs about 0.3 GB and 0.1 GB is free. "
        "Free some space and try again."
    )
    assert str(error) == error.message
    assert str(tmp_path) not in error.message


def test_unknown_free_space_allows_the_work_and_logs_debug(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        raise OSError("network drive gone")

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)

    with caplog.at_level(logging.DEBUG, logger="autoclipper.disk_space"):
        assert free_bytes(tmp_path) is None
        check_free_space(tmp_path, 10**12, what="render this clip")

    assert "could not read free space" in caplog.text
    assert "network drive gone" in caplog.text
