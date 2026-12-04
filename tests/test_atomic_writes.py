"""Regression tests for #246: the demo path's atomic writes wait out a brief Windows lock.

Antivirus or the search indexer can hold a file the app just wrote, or the file it replaces,
for a moment; Windows then refuses the rename with ``PermissionError``. Each writer here must
retry through `autoclipper.fsutil` instead of failing. `refuse_twice` makes the first two
renames fail that way (as on Windows, whatever platform runs the test) and checks the write
still lands.
"""

import json
import os
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import pytest

from autoclipper import fsutil
from autoclipper.analysis import AnalysisResult, ScorerInfo, VodSummary
from autoclipper.analyze import _write_result
from autoclipper.api.store import write_result_json
from autoclipper.export import encode
from autoclipper.export.output_folder import copy_into_folder
from autoclipper.tools import installer

type StrPath = str | os.PathLike[str]
type Mover = Callable[[StrPath, StrPath], None]

REFUSALS = 2
"""How many renames `refuse_twice` refuses: fewer than `fsutil.LOCK_RETRY_DELAYS_S` allows."""


@pytest.fixture
def refuse_twice(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Refuse the next two `os.replace` / `os.rename` calls like a briefly locked file.

    Returns the names of the refused calls, so a test can check the refusals happened.
    """
    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", True)
    refused: list[str] = []
    for name in ("replace", "rename"):
        real = getattr(os, name)

        def refusing(src: StrPath, dst: StrPath, *, _real: Mover = real, _name: str = name) -> None:
            if len(refused) < REFUSALS:
                refused.append(_name)
                raise PermissionError(13, "Access is denied", os.fspath(dst))
            _real(src, dst)

        monkeypatch.setattr(os, name, refusing)
    return refused


def _result() -> AnalysisResult:
    return AnalysisResult(
        generated_at=datetime(2026, 10, 19, 15, 2, 41, tzinfo=UTC),
        vod=VodSummary(
            video_id="9000000001",
            title="Synthetic stream 1",
            broadcaster_id="9100000001",
            broadcaster_display_name="user_001",
            duration_s=360.0,
            created_at=datetime(2026, 10, 12, 18, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="mock", name="mock"),
        n_viewer_clips_total=0,
        candidates=(),
    )


def _leftovers(folder: Path, keep: Path) -> list[str]:
    """Names in `folder` other than `keep`: a temporary file left behind would show here."""
    return sorted(p.name for p in folder.iterdir() if p != keep)


def test_analysis_result_write_waits_out_a_lock(tmp_path: Path, refuse_twice: list[str]) -> None:
    path = tmp_path / "9000000001.json"
    path.write_text("old", encoding="utf-8")

    _write_result(path, _result())

    assert refuse_twice == ["replace"] * REFUSALS
    assert AnalysisResult.model_validate_json(path.read_text(encoding="utf-8")) == _result()
    assert _leftovers(tmp_path, path) == []


def test_backend_result_write_waits_out_a_lock(tmp_path: Path, refuse_twice: list[str]) -> None:
    path = tmp_path / "result.json"
    path.write_text("old", encoding="utf-8")

    write_result_json(path, _result())

    assert refuse_twice == ["replace"] * REFUSALS
    assert AnalysisResult.model_validate_json(path.read_text(encoding="utf-8")) == _result()
    assert _leftovers(tmp_path, path) == []


def test_export_replacing_an_earlier_file_waits_out_a_lock(
    tmp_path: Path, refuse_twice: list[str]
) -> None:
    temp, output = tmp_path / ".clip.mp4.part", tmp_path / "clip.mp4"
    temp.write_bytes(b"new clip")
    output.write_bytes(b"old clip")

    encode.publish_output(temp, output, overwrite=True)

    assert refuse_twice == ["replace"] * REFUSALS
    assert output.read_bytes() == b"new clip"
    assert not temp.exists()


@pytest.mark.skipif(sys.platform != "win32", reason="the rename fallback is Windows-only")
def test_export_without_hard_links_waits_out_a_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, refuse_twice: list[str]
) -> None:
    # FAT and exFAT drives have no hard links, so the export is renamed into place instead.
    def no_links(_src: StrPath, _dst: StrPath) -> None:
        raise OSError(1, "Incorrect function")

    monkeypatch.setattr(os, "link", no_links)
    temp, output = tmp_path / ".clip.mp4.part", tmp_path / "clip.mp4"
    temp.write_bytes(b"new clip")

    encode.publish_output(temp, output, overwrite=False)

    assert refuse_twice == ["rename"] * REFUSALS
    assert output.read_bytes() == b"new clip"
    assert not temp.exists()


def test_output_folder_copy_keeps_the_replaced_name_through_a_lock(
    tmp_path: Path, refuse_twice: list[str]
) -> None:
    # Without the retry, a refused replace falls back to a new name (clip_2.mp4) and leaves the
    # earlier copy behind.
    source, folder = tmp_path / "render.mp4", tmp_path / "out"
    source.write_bytes(b"new clip")
    folder.mkdir()
    earlier = folder / "clip.mp4"
    earlier.write_bytes(b"old clip")

    copied = copy_into_folder(source, folder, "clip.mp4", replacing=earlier)

    assert refuse_twice == ["replace"] * REFUSALS
    assert copied == earlier
    assert earlier.read_bytes() == b"new clip"
    assert _leftovers(folder, earlier) == []


def test_tools_manifest_save_waits_out_a_lock(tmp_path: Path, refuse_twice: list[str]) -> None:
    tools = tmp_path / "tools"
    tools.mkdir()
    manifest = installer.manifest_path(tools)
    manifest.write_text("{}", encoding="utf-8")
    entry = {"version": "7.1", "path": "ffmpeg/bin/ffmpeg.exe"}

    installer._save_manifest(tools, {"ffmpeg": entry})

    assert refuse_twice == ["replace"] * REFUSALS
    assert json.loads(manifest.read_text(encoding="utf-8"))["tools"] == {"ffmpeg": entry}
    assert _leftovers(tools, manifest) == []
