"""Tests for the facecam memory (#301): per VOD, per channel, on disk, under concurrency."""

import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from autoclipper.export import facecam_memory as memory_module
from autoclipper.export.facecam_memory import (
    MIN_CHANNEL_WEIGHT,
    MIN_VOD_WEIGHT,
    FacecamKind,
    FacecamMemory,
    FacecamObservation,
    Region,
    iou,
    summarize,
)

TOP_RIGHT = (0.74, 0.0, 0.26, 0.45)
TOP_RIGHT_FACE = (0.84, 0.08, 0.05, 0.09)
BOTTOM_LEFT = (0.0, 0.6, 0.3, 0.4)


def seen(
    region: tuple[float, float, float, float] = TOP_RIGHT,
    weight: float = 6.0,
    *,
    kind: str = "found",
    appearance: tuple[float, ...] = (0.5, 0.5),
) -> FacecamObservation:
    assert kind in ("found", "found_padded")
    return FacecamObservation(
        region=region,
        face=TOP_RIGHT_FACE if region == TOP_RIGHT else (0.1, 0.7, 0.08, 0.14),
        kind="found" if kind == "found" else "found_padded",
        weight=weight,
        appearance=appearance,
        source="test",
    )


def test_a_facecam_seen_once_with_confidence_is_remembered_for_the_vod(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)

    memory.learn("123", None, seen(weight=MIN_VOD_WEIGHT))
    remembered = memory.recall("123", None)

    assert remembered is not None
    assert remembered.scope == "vod"
    assert remembered.region == pytest.approx(TOP_RIGHT)
    assert remembered.face == pytest.approx(TOP_RIGHT_FACE)
    assert remembered.kind == "found"
    assert memory.recall("456", None) is None


def test_too_little_evidence_is_not_remembered(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)

    memory.learn("123", None, seen(weight=MIN_VOD_WEIGHT - 1))

    assert memory.recall("123", None) is None


def test_the_memory_persists_on_disk_for_a_new_instance(tmp_path: Path) -> None:
    FacecamMemory(tmp_path).learn("123", "SomeStreamer", seen())

    again = FacecamMemory(tmp_path)

    assert again.recall("123", None) is not None
    assert (tmp_path / "vods" / "123.json").is_file()
    assert (tmp_path / "channels" / "somestreamer.json").is_file()  # logins are lowercased


def test_a_channels_facecam_is_a_prior_for_its_next_vod(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)
    memory.learn("111", "streamer", seen(weight=MIN_CHANNEL_WEIGHT / 2))
    assert memory.recall("222", "streamer") is None  # not enough for a channel prior yet

    memory.learn("112", "streamer", seen(weight=MIN_CHANNEL_WEIGHT / 2))
    prior = memory.recall("222", "streamer")

    assert prior is not None
    assert prior.scope == "channel"
    assert prior.region == pytest.approx(TOP_RIGHT)


def test_the_vods_own_facecam_beats_the_channel_prior(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)
    memory.learn("111", "streamer", seen(TOP_RIGHT, weight=20))
    memory.learn("222", None, seen(BOTTOM_LEFT, weight=5))

    remembered = memory.recall("222", "streamer")

    assert remembered is not None
    assert remembered.scope == "vod"
    assert remembered.region == pytest.approx(BOTTOM_LEFT)


def test_the_place_with_the_most_weight_wins() -> None:
    observations = [seen(TOP_RIGHT, 10), seen(BOTTOM_LEFT, 4), seen(TOP_RIGHT, 3)]

    remembered = summarize(observations, "vod")

    assert remembered is not None
    assert remembered.region == pytest.approx(TOP_RIGHT)
    assert remembered.weight == pytest.approx(13)


def test_no_place_with_most_of_the_weight_is_not_remembered() -> None:
    observations = [seen(TOP_RIGHT, 5), seen(BOTTOM_LEFT, 4), seen((0.4, 0.0, 0.2, 0.2), 4)]

    assert summarize(observations, "vod") is None


def test_regions_that_overlap_merge_into_their_median() -> None:
    shifted = (0.75, 0.01, 0.25, 0.44)

    remembered = summarize([seen(TOP_RIGHT, 4), seen(shifted, 5), seen(TOP_RIGHT, 4)], "vod")

    assert remembered is not None
    assert iou(remembered.region, TOP_RIGHT) > 0.9


def test_estimated_boxes_count_as_estimated_unless_outweighed() -> None:
    padded = summarize([seen(weight=4, kind="found_padded")], "vod")
    mixed = summarize([seen(weight=4, kind="found_padded"), seen(weight=5)], "vod")

    assert padded is not None
    assert padded.kind == "found_padded"
    assert mixed is not None
    assert mixed.kind == "found"


def test_the_appearance_is_the_weighted_mean() -> None:
    remembered = summarize(
        [seen(weight=3, appearance=(1.0, 0.0)), seen(weight=1, appearance=(0.0, 1.0))], "vod"
    )

    assert remembered is not None
    assert remembered.appearance == pytest.approx((0.75, 0.25))


def test_scanned_files_are_noted(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)
    assert memory.scanned_files("123") == frozenset()

    memory.mark_scanned("123", ["a.mp4:10"])
    memory.mark_scanned("123", ["b.mp4:20"])
    memory.learn("123", None, seen())

    assert memory.scanned_files("123") == {"a.mp4:10", "b.mp4:20"}
    assert memory.recall("123", None) is not None


def test_an_unreadable_file_counts_as_empty(tmp_path: Path) -> None:
    (tmp_path / "vods").mkdir()
    (tmp_path / "vods" / "123.json").write_text("{not json", encoding="utf-8")
    memory = FacecamMemory(tmp_path)

    assert memory.recall("123", None) is None
    memory.learn("123", None, seen())  # replaces the broken file
    assert memory.recall("123", None) is not None


def test_a_bad_entry_is_skipped(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)
    memory.learn("123", None, seen())
    path = tmp_path / "vods" / "123.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["observations"].append({"region": [0, 0, -1, 1], "kind": "found", "weight": 3})
    path.write_text(json.dumps(data), encoding="utf-8")

    assert memory.recall("123", None) is not None


def test_names_cant_escape_the_memory_directory(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path / "memory")

    memory.learn("../../evil", "../x", seen())

    assert not list(tmp_path.glob("*.json"))
    assert len(list((tmp_path / "memory").rglob("*.json"))) == 2


def test_concurrent_writers_in_threads_lose_nothing(tmp_path: Path) -> None:
    # Separate processes are tested below (`test_writers_in_separate_processes_lose_nothing`).
    writers = 8
    per_writer = 5
    barrier = threading.Barrier(writers)

    def write(index: int) -> None:
        memory = FacecamMemory(tmp_path)
        barrier.wait()
        for _ in range(per_writer):
            memory.learn("123", None, seen(weight=float(index + 1)))

    threads = [threading.Thread(target=write, args=(i,)) for i in range(writers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    data = json.loads((tmp_path / "vods" / "123.json").read_text(encoding="utf-8"))
    assert len(data["observations"]) == writers * per_writer
    assert not list((tmp_path / "vods").glob("*.tmp"))


def test_the_default_memory_lives_under_the_artifacts_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "art"))

    memory = memory_module.default_facecam_memory()

    assert memory is not None
    assert memory.directory == tmp_path / "art" / "facecam"


WHOLE = (0.733, 0.0, 0.267, 0.29)


def test_one_sighting_running_past_the_webcam_doesnt_stretch_the_box() -> None:
    too_tall = (0.733, 0.0, 0.267, 0.40)  # ran on to a line under the webcam

    remembered = summarize([seen(WHOLE, 6), seen(WHOLE, 6), seen(too_tall, 6)], "vod")

    assert remembered is not None
    assert remembered.region == pytest.approx(WHOLE)


def test_sightings_of_the_two_halves_make_the_whole_webcam() -> None:
    # Each stopped at a line in the room behind the streamer, one on each side of the face.
    left_part = (0.733, 0.0, 0.167, 0.29)
    right_part = (0.83, 0.04, 0.17, 0.25)

    remembered = summarize([seen(left_part, 6), seen(right_part, 6)], "vod")

    assert remembered is not None
    assert remembered.region == pytest.approx(WHOLE)
    assert len(remembered.sightings) == 2


def test_a_lone_sighting_is_its_own_box() -> None:
    from autoclipper.export.facecam_memory import consensus_box

    assert consensus_box([(WHOLE, 3.0)]) == pytest.approx(WHOLE)


def test_overlapping_sightings_are_one_place_even_with_little_overlap() -> None:
    from autoclipper.export.facecam_memory import same_place

    assert same_place((0.733, 0.0, 0.167, 0.29), (0.83, 0.04, 0.17, 0.25))
    assert not same_place(WHOLE, (0.0, 0.6, 0.3, 0.4))


def test_an_estimate_doesnt_widen_a_bordered_box() -> None:
    padded = (0.7, 0.0, 0.3, 0.3)

    remembered = summarize([seen(TOP_RIGHT, 6), seen(padded, 6, kind="found_padded")], "vod")

    assert remembered is not None
    assert remembered.region == pytest.approx(TOP_RIGHT)


# --- Separate processes ------------------------------------------------------------------------

_WRITER = """
import sys
from pathlib import Path
from autoclipper.export.facecam_memory import FacecamMemory, FacecamObservation

memory = FacecamMemory(Path(sys.argv[1]), lock_timeout_s=float(sys.argv[3]))
for _ in range(int(sys.argv[2])):
    memory.learn("123", None, FacecamObservation((0.74, 0.0, 0.26, 0.45), None, "found", 3.0))
"""

_HOLDER = """
import os
import sys
from pathlib import Path
from autoclipper.export.facecam_memory import FacecamMemory

memory = FacecamMemory(Path(sys.argv[1]))
path = memory._path("vods", "123")
with memory._locked(path):
    print("locked", flush=True)
    os._exit(0)  # dies holding the lock
"""


def _observations(directory: Path) -> int:
    path = directory / "vods" / "123.json"
    if not path.is_file():
        return 0
    return len(json.loads(path.read_text(encoding="utf-8"))["observations"])


def test_writers_in_separate_processes_lose_nothing(tmp_path: Path) -> None:
    writers = [
        subprocess.Popen([sys.executable, "-c", _WRITER, str(tmp_path), "5", "30"])
        for _ in range(4)
    ]

    assert [writer.wait(timeout=120) for writer in writers] == [0, 0, 0, 0]
    assert _observations(tmp_path) == 20


def test_another_process_waits_for_the_lock_then_gives_up(tmp_path: Path) -> None:
    memory = FacecamMemory(tmp_path)
    path = memory._path("vods", "123")  # pyright: ignore[reportPrivateUsage]

    with memory._locked(path):  # pyright: ignore[reportPrivateUsage]
        blocked = subprocess.run(
            [sys.executable, "-c", _WRITER, str(tmp_path), "1", "0.3"], timeout=60, check=True
        )
    assert blocked.returncode == 0  # the update is dropped, never raised
    assert _observations(tmp_path) == 0

    subprocess.run([sys.executable, "-c", _WRITER, str(tmp_path), "1", "5"], timeout=60, check=True)
    assert _observations(tmp_path) == 1


def test_a_lock_held_by_a_process_that_died_is_free_at_once(tmp_path: Path) -> None:
    died = subprocess.run(
        [sys.executable, "-c", _HOLDER, str(tmp_path)],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    assert "locked" in died.stdout

    started = time.monotonic()
    FacecamMemory(tmp_path, lock_timeout_s=5.0).learn("123", None, seen())

    assert time.monotonic() - started < 2.0
    assert _observations(tmp_path) == 1


def test_a_file_system_without_locks_doesnt_stall_the_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno

    def no_locks(_fd: int) -> None:
        raise OSError(errno.ENOLCK, "no locks available")

    monkeypatch.setattr(memory_module, "_os_lock", no_locks)
    started = time.monotonic()

    FacecamMemory(tmp_path, lock_timeout_s=5.0).learn("123", "streamer", seen())

    assert time.monotonic() - started < 2.0
    assert FacecamMemory(tmp_path).recall("123", None) is not None


def test_a_busy_lock_is_waited_for(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import errno

    def busy(_fd: int) -> None:
        raise OSError(errno.EACCES, "locked by another process")

    monkeypatch.setattr(memory_module, "_os_lock", busy)

    FacecamMemory(tmp_path, lock_timeout_s=0.2).learn("123", None, seen())

    monkeypatch.undo()
    assert FacecamMemory(tmp_path).recall("123", None) is None  # dropped after the timeout


def test_boxes_from_the_fallback_detector_yield_to_a_better_detectors() -> None:
    from dataclasses import replace

    haar = replace(seen((0.7, 0.0, 0.3, 0.35), 20), detector="haar")
    yunet = replace(seen(WHOLE, 4), detector="yunet")

    remembered = summarize([haar, yunet], "vod")
    only_haar = summarize([haar], "vod")

    assert remembered is not None
    assert remembered.region == pytest.approx(WHOLE)
    assert only_haar is not None
    assert only_haar.region == pytest.approx((0.7, 0.0, 0.3, 0.35))


def test_the_detector_is_kept_with_a_sighting(tmp_path: Path) -> None:
    from dataclasses import replace

    FacecamMemory(tmp_path).learn("123", None, replace(seen(), detector="haar"))

    data = json.loads((tmp_path / "vods" / "123.json").read_text(encoding="utf-8"))
    assert data["observations"][0]["detector"] == "haar"


def test_a_clip_seen_again_replaces_its_earlier_sighting(tmp_path: Path) -> None:
    """One clip rendered again counts once (#313); a different clip, or VOD, counts on its own."""
    from dataclasses import replace

    memory = FacecamMemory(tmp_path)
    first = replace(seen(weight=4.0), source="a.mp4@10.0-40.0", video_id="123")
    memory.learn("123", "streamer", first)
    memory.learn("123", "streamer", replace(first, weight=5.0))
    memory.learn("123", "streamer", replace(first, source="a.mp4@50.0-80.0"))
    memory.learn("124", "streamer", replace(first, video_id="124"))

    vod = json.loads((tmp_path / "vods" / "123.json").read_text(encoding="utf-8"))
    channel = json.loads((tmp_path / "channels" / "streamer.json").read_text(encoding="utf-8"))
    assert [(o["source"], o["weight"]) for o in vod["observations"]] == [
        ("a.mp4@10.0-40.0", 5.0),
        ("a.mp4@50.0-80.0", 4.0),
    ]
    assert len(channel["observations"]) == 3


@pytest.mark.parametrize(
    ("data", "error", "match"),
    [
        pytest.param(["not", "an", "object"], TypeError, "must be an object", id="not-object"),
        pytest.param(
            {"region": [0, 0, 0.2, 0.2], "kind": "other", "weight": 3},
            ValueError,
            "bad kind",
            id="bad-kind",
        ),
        pytest.param(
            {"region": [0, 0, 0.2, 0.2], "kind": "found", "weight": 0},
            ValueError,
            "bad weight",
            id="zero-weight",
        ),
        pytest.param(
            {"region": [0, 0, 0.2, 0.2], "kind": "found", "weight": float("inf")},
            ValueError,
            "bad weight",
            id="infinite-weight",
        ),
        pytest.param(
            {
                "region": [0, 0, 0.2, 0.2],
                "kind": "found",
                "weight": 3,
                "appearance": "nope",
            },
            TypeError,
            "appearance must be a list",
            id="appearance-not-list",
        ),
        pytest.param(
            {"region": [0, 0, 0.2], "kind": "found", "weight": 3},
            ValueError,
            "bad region",
            id="short-region",
        ),
        pytest.param(
            {"region": "nope", "kind": "found", "weight": 3},
            ValueError,
            "bad region",
            id="region-not-list",
        ),
    ],
)
def test_malformed_observations_are_rejected(
    data: object, error: type[Exception], match: str
) -> None:
    with pytest.raises(error, match=match):
        FacecamObservation.from_json(data)


def test_union_holds_both_regions() -> None:
    from autoclipper.export.facecam_memory import union

    assert union((0.1, 0.2, 0.2, 0.2), (0.5, 0.6, 0.1, 0.1)) == pytest.approx((0.1, 0.2, 0.5, 0.5))


def test_an_oversized_remembered_box_is_replaced_by_the_median() -> None:
    accurate = (0.7, 0.0, 0.3, 0.3)
    too_big = (0.5, 0.0, 0.5, 0.6)  # consensus would cover 30% of the frame

    remembered = summarize([seen(accurate, 3), seen(too_big, 3)], "vod")

    assert remembered is not None
    # The weighted median is (0.5, 0.0, 0.5, 0.3), not the oversized consensus box.
    assert remembered.region == pytest.approx((0.5, 0.0, 0.5, 0.3))


def test_memory_updates_that_fail_to_write_are_logged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    memory = FacecamMemory(tmp_path)

    def boom(self: FacecamMemory, path: Path, data: dict[str, object]) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(FacecamMemory, "_write", boom)
    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam_memory"):
        memory.mark_scanned("123", ["a.mp4:10"])
        memory.learn("123", None, seen())

    messages = [record.getMessage() for record in caplog.records]
    assert sum("couldn't update the facecam memory" in message for message in messages) == 2
    assert memory.recall("123", None) is None


def test_observations_that_are_not_a_list_are_ignored(tmp_path: Path) -> None:
    path = tmp_path / "vods" / "123.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"version": 1, "observations": "oops"}), encoding="utf-8")

    assert FacecamMemory(tmp_path).recall("123", None) is None


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param([1, 2], id="not-an-object"),
        pytest.param({"version": 99, "observations": [seen().to_json()]}, id="wrong-version"),
    ],
)
def test_files_of_another_shape_or_version_count_as_empty(tmp_path: Path, payload: object) -> None:
    path = tmp_path / "vods" / "123.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(payload), encoding="utf-8")
    memory = FacecamMemory(tmp_path)

    assert memory.recall("123", None) is None
    memory.learn("123", None, seen())
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["version"] == 1
    assert len(data["observations"]) == 1


def test_a_temporary_replace_conflict_is_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    memory = FacecamMemory(tmp_path)
    original = Path.replace
    attempts: list[int] = []

    def flaky(self: Path, target: Path) -> Path:
        attempts.append(1)
        if len(attempts) == 1:
            raise PermissionError("a reader has the file open")
        return original(self, target)

    monkeypatch.setattr(Path, "replace", flaky)
    monkeypatch.setattr(memory_module.time, "sleep", lambda _seconds: None)

    memory.learn("123", None, seen())

    assert len(attempts) == 2
    assert memory.recall("123", None) is not None


def test_a_replace_that_keeps_conflicting_is_logged_and_dropped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    memory = FacecamMemory(tmp_path)
    attempts: list[int] = []

    def always_busy(self: Path, target: Path) -> Path:
        attempts.append(1)
        raise PermissionError("locked")

    monkeypatch.setattr(Path, "replace", always_busy)
    monkeypatch.setattr(memory_module.time, "sleep", lambda _seconds: None)
    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam_memory"):
        memory.learn("123", None, seen())

    assert len(attempts) == memory_module._REPLACE_ATTEMPTS  # pyright: ignore[reportPrivateUsage]
    assert memory.recall("123", None) is None
    assert not list((tmp_path / "vods").glob("*.tmp"))
    assert any("couldn't update the facecam memory" in r.getMessage() for r in caplog.records)


def test_a_thread_lock_timeout_drops_the_update(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    memory = FacecamMemory(tmp_path, lock_timeout_s=0.05)
    path = memory._path("vods", "123")  # pyright: ignore[reportPrivateUsage]
    held = memory_module._thread_lock(path.resolve())  # pyright: ignore[reportPrivateUsage]
    assert held.acquire(timeout=1.0)
    try:
        with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam_memory"):
            memory.learn("123", None, seen())
    finally:
        held.release()

    assert memory.recall("123", None) is None
    assert any("couldn't update the facecam memory" in r.getMessage() for r in caplog.records)


def test_a_file_system_without_locks_warns_once_per_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import errno
    import logging

    def no_locks(_fd: int) -> None:
        raise OSError(errno.ENOLCK, "no locks available")

    monkeypatch.setattr(memory_module, "_os_lock", no_locks)
    monkeypatch.setattr(memory_module, "_no_os_lock_warned", set())
    memory = FacecamMemory(tmp_path)

    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam_memory"):
        memory.learn("123", None, seen())
        memory.learn("123", None, seen())

    warnings = [r.getMessage() for r in caplog.records if "can't lock" in r.getMessage()]
    assert len(warnings) == 1
    assert memory.recall("123", None) is not None


def test_the_default_memory_is_none_when_settings_cannot_load(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    import autoclipper.config as config

    def broken() -> object:
        raise RuntimeError("bad .env")

    monkeypatch.setattr(config, "get_settings", broken)
    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam_memory"):
        assert memory_module.default_facecam_memory() is None

    assert any("facecam memory unavailable" in r.getMessage() for r in caplog.records)


def test_doubtful_sightings_saved_by_earlier_versions_are_left_out(tmp_path: Path) -> None:
    """A person on a stage was once saved as a webcam: an estimate, or a box far from the sides."""
    memory = FacecamMemory(tmp_path)
    corner: Region = (0.0, 0.6, 0.3, 0.4)
    middle: Region = (0.42, 0.1, 0.16, 0.34)
    saved: list[tuple[str, FacecamKind, Region]] = [
        ("1", "found", corner),
        ("2", "found_padded", corner),
        ("3", "found", middle),
    ]
    for vod, kind, region in saved:
        memory.learn(vod, None, FacecamObservation(region, None, kind, 9.0, source="a.mp4@0-45"))
        assert memory.recall(vod, None) is not None
        path = tmp_path / "vods" / f"{vod}.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        for item in data["observations"]:
            del item["rules"]  # as saved before
        path.write_text(json.dumps(data), encoding="utf-8")

    assert [memory.recall(vod, None) is not None for vod in "123"] == [True, False, False]
