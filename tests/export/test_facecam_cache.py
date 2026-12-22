"""Tests for the facecam detection cache on disk (#356): its size, its files and restarts.

`autoclipper serve` keeps every detection as JSON in ``<artifacts dir>/cache/facecam``. These
cover what a long-lived folder needs: it stays bounded (the least recently used entries go),
a failed or interrupted write leaves nothing behind, a broken entry is a miss, two writers of
one entry don't collide, and what a read-only detection would have learned outlives a restart.
"""

import json
import logging
import os
import threading
import time
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import pytest

from autoclipper.export import facecam as facecam_module
from autoclipper.export.cut import Interval
from autoclipper.export.facecam import (
    FaceBox,
    FacecamCache,
    FacecamDetection,
    GrayFrame,
    Region,
    detect_facecam,
)
from autoclipper.export.facecam_memory import FacecamMemory, FacecamObservation

WIDTH, HEIGHT = 640, 360
CAM: Region = (0.74, 0.0, 0.26, 0.45)
FACE: Region = (0.83, 0.08, 0.08, 0.15)
SEVEN = Interval(0.0, 17.5)  # 7 samples (auto_sample_count)
FOUND = FacecamDetection("found", (0.0, 0.6, 0.3, 0.4), (0.1, 0.6, 0.1, 0.2), 7, 6, "ok")


def _key(number: int) -> str:
    """A cache key as `FacecamCache.key` makes them: 32 hex digits."""
    return f"{number:032x}"


def _px(region: Region) -> FaceBox:
    x, y, w, h = region
    return (round(x * WIDTH), round(y * HEIGHT), round(w * WIDTH), round(h * HEIGHT))


class Scenes:
    """Frames of gameplay with a top-right webcam and a live face, and a detector for them."""

    def __init__(self, seed: int = 3) -> None:
        self.rng = np.random.default_rng(seed)
        self.faces: dict[int, list[FaceBox]] = {}

    def overlay(self) -> GrayFrame:
        blocks = self.rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
        frame = np.kron(blocks, np.ones((40, 40), dtype=np.uint8))
        x, y, w, h = _px(CAM)
        frame[y : y + h, x : x + w] = 200
        x, y, w, h = _px(FACE)
        frame[y : y + h, x : x + w] = self.rng.integers(140, 255, size=(h, w), dtype=np.uint8)
        self.faces[id(frame)] = [(x, y, w, h)]
        return frame

    def detector(self, frame: GrayFrame) -> list[FaceBox]:
        return list(self.faces[id(frame)])


class Files:
    """A fake `read_frames`: each file's frames in order, the same for any times asked for."""

    def __init__(self) -> None:
        self.frames: dict[str, list[GrayFrame]] = {}
        self.reads: list[str] = []

    def add(self, path: Path, frames: Sequence[GrayFrame]) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"video")
        self.frames[path.name] = list(frames)
        return path

    def __call__(
        self, source: Path, times: Sequence[float], *, runner: object = None
    ) -> list[tuple[float, GrayFrame]]:
        self.reads.append(source.name)
        frames = self.frames[source.name]
        return [(t, frames[i % len(frames)]) for i, t in enumerate(times)]


@pytest.fixture
def files(monkeypatch: pytest.MonkeyPatch) -> Files:
    fake = Files()
    monkeypatch.setattr(facecam_module, "read_frames", fake)
    return fake


def _restart() -> None:
    """Forget what a process keeps in memory about read-only detections, as a restart does."""
    with facecam_module._PENDING_LOCK:  # pyright: ignore[reportPrivateUsage]
        facecam_module._PENDING.clear()  # pyright: ignore[reportPrivateUsage]


# --- A read-only detection's sighting outlives a restart (#356) --------------------------------


def test_a_render_after_a_restart_learns_what_a_question_found_before_it(
    tmp_path: Path, files: Files
) -> None:
    """The editor framed the clip, the server restarted, then the clip was rendered."""
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache_dir = tmp_path / "cache"
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip,
            SEVEN,
            cache=FacecamCache(cache_dir),
            face_detector=scenes.detector,
            memory=memory,
            video_id="111",
            channel="streamer",
            learn=learn,
        )

    asked = detect(learn=False)
    assert asked.status == "found"
    assert memory.recall("111", "streamer") is None  # a question saved nothing

    _restart()
    rendered = detect(learn=True)  # the answer comes from the disk...

    assert rendered == asked
    assert files.reads == ["a.mp4"]
    remembered = memory.recall("111", None)  # ...and its sighting is still learned
    assert remembered is not None
    assert remembered.region == pytest.approx(asked.region)
    channel_file = json.loads(
        (tmp_path / "memory" / "channels" / "streamer.json").read_text(encoding="utf-8")
    )
    assert [item["source"] for item in channel_file["observations"]] == ["a.mp4@0.0-17.5"]


def test_a_sighting_kept_on_disk_is_learned_once(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache_dir = tmp_path / "cache"
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip,
            SEVEN,
            cache=FacecamCache(cache_dir),
            face_detector=scenes.detector,
            memory=memory,
            video_id="111",
            learn=learn,
        )

    detect(learn=False)
    assert list(cache_dir.glob("*.pending.json"))  # kept next to the answer
    _restart()
    detect(learn=True)

    assert not list(cache_dir.glob("*.pending.json"))  # learned: nothing left to learn again
    saved = json.loads((tmp_path / "memory" / "vods" / "111.json").read_text(encoding="utf-8"))
    assert len(saved["observations"]) == 1


def test_a_question_after_a_restart_leaves_the_sighting_for_the_render(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache_dir = tmp_path / "cache"
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip,
            SEVEN,
            cache=FacecamCache(cache_dir),
            face_detector=scenes.detector,
            memory=memory,
            video_id="111",
            learn=learn,
        )

    detect(learn=False)
    _restart()
    detect(learn=False)  # another question: still nothing saved

    assert memory.recall("111", None) is None
    _restart()
    detect(learn=True)
    assert memory.recall("111", None) is not None


def test_an_unreadable_saved_sighting_is_ignored(
    tmp_path: Path, files: Files, caplog: pytest.LogCaptureFixture
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache_dir = tmp_path / "cache"
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip,
            SEVEN,
            cache=FacecamCache(cache_dir),
            face_detector=scenes.detector,
            memory=memory,
            video_id="111",
            learn=learn,
        )

    asked = detect(learn=False)
    for sidecar in cache_dir.glob("*.pending.json"):
        sidecar.write_text('{"observation": {"kind": "nonsense"}}', encoding="utf-8")
    _restart()

    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam"):
        rendered = detect(learn=True)  # the render still gets its answer

    assert rendered == asked
    assert memory.recall("111", None) is None
    assert not list(cache_dir.glob("*.pending.json"))  # and the broken file is gone


# --- The folder stays bounded ------------------------------------------------------------------


def test_the_disk_cache_keeps_only_its_newest_entries(tmp_path: Path) -> None:
    cache = FacecamCache(tmp_path, max_disk_entries=5, prune_every=1)

    for number in range(12):
        cache.put(_key(number), FOUND)
        stamp = 1_700_000_000 + number  # written a second apart
        os.utime(tmp_path / f"{_key(number)}.json", (stamp, stamp))
    cache.put(_key(12), FOUND)

    kept = sorted(path.name for path in tmp_path.glob("*.json"))
    assert kept == [f"{_key(number)}.json" for number in range(8, 13)]


def test_an_entry_read_again_outlives_older_ones(tmp_path: Path) -> None:
    writer = FacecamCache(tmp_path, max_disk_entries=3, prune_every=1)
    for number in range(3):
        writer.put(_key(number), FOUND)
        stamp = 1_700_000_000 + number
        os.utime(tmp_path / f"{_key(number)}.json", (stamp, stamp))

    # A fresh process reads the oldest entry (from the disk), then writes two more.
    reader = FacecamCache(tmp_path, max_disk_entries=3, prune_every=1)
    assert reader.get(_key(0)) == FOUND
    reader.put(_key(3), FOUND)
    reader.put(_key(4), FOUND)

    kept = sorted(path.name for path in tmp_path.glob("*.json"))
    assert kept == [f"{_key(number)}.json" for number in (0, 3, 4)]


def test_the_default_cache_is_bounded() -> None:
    assert 0 < FacecamCache().max_disk_entries <= 10_000


def test_pruning_runs_on_the_first_write_and_then_only_now_and_then(tmp_path: Path) -> None:
    for number in range(6):
        (tmp_path / f"{_key(number)}.json").write_text(json.dumps(FOUND.to_json()), "utf-8")
        stamp = 1_700_000_000 + number
        os.utime(tmp_path / f"{_key(number)}.json", (stamp, stamp))
    cache = FacecamCache(tmp_path, max_disk_entries=4, prune_every=3)

    cache.put(_key(10), FOUND)  # the first write of this process prunes what earlier ones left
    assert len(list(tmp_path.glob("*.json"))) == 4

    cache.put(_key(11), FOUND)
    cache.put(_key(12), FOUND)
    assert len(list(tmp_path.glob("*.json"))) == 6  # not on every write
    cache.put(_key(13), FOUND)
    assert len(list(tmp_path.glob("*.json"))) == 4


def test_pruning_leaves_other_files_alone(tmp_path: Path) -> None:
    """Only the cache's own files (32 hex digits) are ever deleted from its folder."""
    others = ["notes.json", "settings.json", "a.txt", "0123.json", f"{_key(1)}.json.bak"]
    for name in others:
        (tmp_path / name).write_text("{}", encoding="utf-8")
        os.utime(tmp_path / name, (1_600_000_000, 1_600_000_000))
    (tmp_path / "folder.json").mkdir()
    cache = FacecamCache(tmp_path, max_disk_entries=1, prune_every=1)

    for number in range(4):
        cache.put(_key(number), FOUND)

    assert all((tmp_path / name).exists() for name in others)
    assert (tmp_path / "folder.json").is_dir()
    assert len([p for p in tmp_path.glob("*.json") if len(p.stem) == 32]) == 1


def test_a_dead_writers_temporary_file_is_removed_and_a_live_ones_is_kept(tmp_path: Path) -> None:
    stale = tmp_path / f"{_key(1)}.{_key(99)}.tmp"
    fresh = tmp_path / f"{_key(2)}.{_key(98)}.tmp"
    stale.write_text("{", encoding="utf-8")
    fresh.write_text("{", encoding="utf-8")
    long_ago = time.time() - 2 * 3600
    os.utime(stale, (long_ago, long_ago))

    FacecamCache(tmp_path).put(_key(3), FOUND)

    assert not stale.exists()
    assert fresh.exists()  # another process may be writing it right now


def test_an_entry_pruned_from_the_disk_is_detected_again_by_a_fresh_process(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    cache_dir = tmp_path / "cache"
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect() -> FacecamDetection:
        cache = FacecamCache(cache_dir, max_disk_entries=1, prune_every=1)
        return detect_facecam(clip, SEVEN, cache=cache, face_detector=scenes.detector)

    first = detect()
    # Older than the next entry whatever the clock's resolution, so it's the one pruned.
    (entry,) = cache_dir.glob("*.json")
    os.utime(entry, (1_600_000_000, 1_600_000_000))
    FacecamCache(cache_dir, max_disk_entries=1, prune_every=1).put(_key(7), FOUND)
    again = detect()

    assert again == first
    assert files.reads == ["a.mp4", "a.mp4"]


# --- Writes ------------------------------------------------------------------------------------


def test_a_failed_write_leaves_no_temporary_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def refuse(src: Path, dst: Path) -> None:
        raise PermissionError("locked")

    monkeypatch.setattr(facecam_module, "replace_with_retry", refuse)
    cache = FacecamCache(tmp_path)

    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam"):
        cache.put(_key(1), FOUND)  # logged, not raised

    assert "couldn't write facecam cache entry" in caplog.text
    assert list(tmp_path.iterdir()) == []
    assert cache.get(_key(1)) == FOUND  # still answered from memory


def test_a_write_that_fails_part_way_leaves_no_temporary_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = Path.write_text

    def full_disk(self: Path, data: str, *args: object, **kwargs: object) -> int:
        real(self, data[:10], encoding="utf-8")
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(Path, "write_text", full_disk)

    FacecamCache(tmp_path).put(_key(1), FOUND)

    monkeypatch.undo()
    assert list(tmp_path.iterdir()) == []


def test_many_writers_of_one_entry_leave_one_whole_file(tmp_path: Path) -> None:
    """Two jobs (or the CLI next to the server) can cache the same detection at once."""
    caches = [FacecamCache(tmp_path) for _ in range(8)]
    start = threading.Barrier(len(caches))
    errors: list[BaseException] = []

    def write(cache: FacecamCache) -> None:
        try:
            start.wait(timeout=10)
            for _ in range(20):
                cache.put(_key(1), FOUND)
                assert FacecamCache(tmp_path).get(_key(1)) in (FOUND, None)
        except BaseException as exc:  # reported by the main thread
            errors.append(exc)

    threads = [threading.Thread(target=write, args=(cache,)) for cache in caches]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)

    assert errors == []
    assert [path.name for path in tmp_path.iterdir()] == [f"{_key(1)}.json"]
    assert FacecamCache(tmp_path).get(_key(1)) == FOUND


# --- Broken entries ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "content",
    [
        "",  # a write cut off before any byte
        '{"status": "found", "region": [0.0, 0.6',  # ...or part-way
        "[]",
        "null",
        '"found"',
        '{"status": "found"}',
        '{"status": "nonsense", "region": null, "face": null, "frames": 7, "face_frames": 0}',
        '{"status": "found", "region": [0, 0, 1], "face": null, "frames": 7, "face_frames": 6}',
        '{"status": "found", "region": "x", "face": null, "frames": 7, "face_frames": 6}',
        '{"status": "found", "region": null, "face": null, "frames": "7", "face_frames": 6}',
        # A facecam that was found always has its region, and only then.
        '{"status": "found", "region": null, "face": null, "frames": 7, "face_frames": 6}',
        '{"status": "not_found", "region": [0.1, 0.1, 0.2, 0.2], "face": null, "frames": 7,'
        ' "face_frames": 0}',
        '{"status": "found", "region": [NaN, 0, 0.2, 0.2], "face": null, "frames": 7,'
        ' "face_frames": 6}',
        '{"status": "found", "region": [0.1, 0.1, 0.2, 0.2], "face": null, "frames": 7,'
        ' "face_frames": 6, "samples": [{"time_s": 0.0, "state": "sideways"}]}',
        '{"status": "found", "region": [0.1, 0.1, 0.2, 0.2], "face": null, "frames": 7,'
        ' "face_frames": 6, "samples": [3]}',
    ],
)
def test_a_broken_entry_is_a_miss_and_is_written_over(tmp_path: Path, content: str) -> None:
    (tmp_path / f"{_key(1)}.json").write_text(content, encoding="utf-8")
    cache = FacecamCache(tmp_path)

    assert cache.get(_key(1)) is None

    cache.put(_key(1), FOUND)
    assert FacecamCache(tmp_path).get(_key(1)) == FOUND


def test_an_entry_that_isnt_text_is_a_miss(tmp_path: Path) -> None:
    (tmp_path / f"{_key(1)}.json").write_bytes(b"\xff\xfe\x00\x00 not utf-8 \x80")

    assert FacecamCache(tmp_path).get(_key(1)) is None


def test_a_detection_with_samples_round_trips_through_the_disk(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    cache_dir = tmp_path / "cache"

    first = detect_facecam(
        clip, SEVEN, cache=FacecamCache(cache_dir), face_detector=scenes.detector
    )
    again = detect_facecam(
        clip, SEVEN, cache=FacecamCache(cache_dir), face_detector=scenes.detector
    )

    assert len(first.samples) == 7
    assert again == first
    assert files.reads == ["a.mp4"]


# --- Keys --------------------------------------------------------------------------------------


def test_a_key_is_short_enough_for_any_windows_path(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")

    key = FacecamCache.key(source, SEVEN, 7, context="yunet|vod:found:0.740,0.000,0.260,0.450")

    assert len(key) == 32
    assert set(key) <= set("0123456789abcdef")


def test_a_replaced_or_edited_source_gets_another_key(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    first = FacecamCache.key(source, SEVEN, 7)
    stat = source.stat()

    os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
    touched = FacecamCache.key(source, SEVEN, 7)
    source.write_bytes(b"another video")
    os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    resized = FacecamCache.key(source, SEVEN, 7)

    assert len({first, touched, resized}) == 3
    assert FacecamCache.key(source, Interval(0.0, 17.501), 7) != resized
    assert FacecamCache.key(source, SEVEN, 8) != resized
    assert FacecamCache.key(source, SEVEN, 7, context="haar|-") != FacecamCache.key(
        source, SEVEN, 7, context="yunet|-"
    )


def test_a_key_changes_with_the_detector_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    before = FacecamCache.key(source, SEVEN, 7)

    monkeypatch.setattr(facecam_module, "DETECTOR_VERSION", facecam_module.DETECTOR_VERSION + 1)

    assert FacecamCache.key(source, SEVEN, 7) != before


# --- The memory's own files --------------------------------------------------------------------


def test_a_memory_write_that_fails_part_way_leaves_no_temporary_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    memory = FacecamMemory(tmp_path / "memory")
    real = Path.write_text

    def full_disk(self: Path, data: str, *args: object, **kwargs: object) -> int:
        real(self, data[:10], encoding="utf-8")
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(Path, "write_text", full_disk)

    memory.learn("111", None, FacecamObservation(CAM, FACE, "found", 7.0))  # never raises

    monkeypatch.undo()
    assert sorted(path.name for path in (tmp_path / "memory" / "vods").iterdir()) == [
        "111.json.lock"
    ]
