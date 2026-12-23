"""Tests for frame-by-frame facecam detection with the memory (#301), on synthetic frames.

Frames are 640x360 grayscale: gameplay is a dark blocky pattern that changes every frame, the
webcam overlay is a bright box in the top-right corner, and a face is a patch of noise that
changes every frame (so it's live). A fake face detector reports the boxes each frame was made
with, and `read_frames` is replaced by a fake that serves each file's frames in order.
"""

from collections.abc import Sequence
from pathlib import Path

import numpy as np
import pytest

from autoclipper.export import facecam as facecam_module
from autoclipper.export.cut import Interval
from autoclipper.export.facecam import (
    MOTION_COLUMNS,
    MOTION_ROWS,
    FaceBox,
    FacecamCache,
    FacecamDetection,
    FacecamSample,
    GrayFrame,
    Region,
    _border_in_frame,  # pyright: ignore[reportPrivateUsage]
    _Candidate,  # pyright: ignore[reportPrivateUsage]
    _classify,  # pyright: ignore[reportPrivateUsage]
    _Clip,  # pyright: ignore[reportPrivateUsage]
    _fits,  # pyright: ignore[reportPrivateUsage]
    _is_webcam,  # pyright: ignore[reportPrivateUsage]
    _own_overlay,  # pyright: ignore[reportPrivateUsage]
    _resolve,  # pyright: ignore[reportPrivateUsage]
    appearance_distance,
    auto_sample_count,
    detect_facecam,
    face_appearance,
    locate_facecam,
    motion_grid,
    scan_vod_facecam,
    vod_of,
)
from autoclipper.export.facecam_memory import FacecamMemory, RememberedFacecam

WIDTH, HEIGHT = 640, 360
CAM: Region = (0.74, 0.0, 0.26, 0.45)
FACE: Region = (0.83, 0.08, 0.08, 0.15)
# A second streamer's webcam inside the content (a co-stream), and their face.
OTHER_CAM: Region = (0.1, 0.15, 0.2, 0.3)
OTHER_FACE: Region = (0.16, 0.22, 0.06, 0.11)
BIG_FACE: Region = (0.4, 0.25, 0.2, 0.36)
SEVEN = Interval(0.0, 17.5)  # 7 samples (auto_sample_count)


def _px(region: Region) -> FaceBox:
    x, y, w, h = region
    return (round(x * WIDTH), round(y * HEIGHT), round(w * WIDTH), round(h * HEIGHT))


class Scenes:
    """Builds frames and remembers which faces each one has."""

    def __init__(self, seed: int = 3) -> None:
        self.rng = np.random.default_rng(seed)
        self.faces: dict[int, list[FaceBox]] = {}

    def _frame(self, faces: Sequence[Region], *, base: GrayFrame) -> GrayFrame:
        frame = base.copy()
        boxes: list[FaceBox] = []
        for face in faces:
            x, y, w, h = _px(face)
            frame[y : y + h, x : x + w] = self.rng.integers(140, 255, size=(h, w), dtype=np.uint8)
            boxes.append((x, y, w, h))
        self.faces[id(frame)] = boxes
        return frame

    def _gameplay(self) -> GrayFrame:
        blocks = self.rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
        return np.kron(blocks, np.ones((40, 40), dtype=np.uint8))

    def _with_box(self, frame: GrayFrame, region: Region, level: int = 200) -> GrayFrame:
        x, y, w, h = _px(region)
        frame[y : y + h, x : x + w] = level
        return frame

    def overlay(
        self, *, face: bool = True, other: bool = False, other_face: Region = OTHER_FACE
    ) -> GrayFrame:
        """Gameplay with the top-right webcam (and its face), optionally a co-streamer's too."""
        base = self._with_box(self._gameplay(), CAM)
        faces: list[Region] = [FACE] if face else []
        if other:
            base = self._with_box(base, OTHER_CAM, 170)
            faces.append(other_face)
        return self._frame(faces, base=base)

    def full_camera(self, face: Region = BIG_FACE) -> GrayFrame:
        """The webcam filling the frame: a still room and a large face."""
        room = np.full((HEIGHT, WIDTH), 120, dtype=np.uint8)
        room[:, : WIDTH // 3] = 90
        return self._frame([face], base=room)

    def gameplay(self) -> GrayFrame:
        """No webcam at all (a hand-held camera, a scene without the overlay)."""
        return self._frame([], base=self._gameplay())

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


def _detect(
    source: Path,
    scenes: Scenes,
    memory: FacecamMemory | None = None,
    **kwargs: object,
) -> FacecamDetection:
    return detect_facecam(
        source,
        SEVEN,
        cache=FacecamCache(),
        face_detector=scenes.detector,
        memory=memory,
        **kwargs,  # pyright: ignore[reportArgumentType]
    )


def _states(detection: FacecamDetection) -> str:
    letters = {"facecam": "F", "full_camera": "C", "no_face": "-"}
    return "".join(letters[s.state] for s in detection.samples)


def _segment(root: Path, video_id: str, begin: int, end: int) -> Path:
    return root / "data" / "raw" / "video" / video_id / f"segment-{begin}-{end}.mp4"


# --- Memory ------------------------------------------------------------------------------------


def test_a_facecam_found_in_one_clip_is_used_for_the_vods_other_clips(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    clear = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    # The face is seen in only two frames of the next clip (turned away, hands in front).
    shy = [scenes.overlay(face=i in (1, 4)) for i in range(7)]
    hard = files.add(tmp_path / "b.mp4", shy)
    elsewhere = files.add(tmp_path / "c.mp4", shy)

    first = _detect(clear, scenes, memory, video_id="111")
    second = _detect(hard, scenes, memory, video_id="111")
    unknown = _detect(elsewhere, scenes, memory, video_id="999")

    assert (first.status, first.origin) == ("found", "clip")
    assert second.status == "found"
    assert second.origin == "vod"
    assert second.region == pytest.approx(first.region)
    # Frames without a detected face still show the overlay's border, so the facecam stays.
    assert _states(second) == "FFFFFFF"
    assert unknown.status == "not_found"


def test_the_channels_facecam_is_a_prior_for_a_new_vod(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    clear = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    shy = files.add(tmp_path / "b.mp4", [scenes.overlay(face=i in (2, 5)) for i in range(7)])

    _detect(clear, scenes, memory, video_id="111", channel="Streamer")
    later = _detect(shy, scenes, memory, video_id="222", channel="streamer")

    assert (later.status, later.origin) == ("found", "channel")


def test_the_vod_is_read_from_a_downloaded_segments_path(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    segment = files.add(_segment(tmp_path, "4242", 100, 205), [scenes.overlay() for _ in range(7)])

    _detect(segment, scenes, memory)

    assert vod_of(segment) == "4242"
    assert vod_of(tmp_path / "vod.mp4") is None
    assert memory.recall("4242", None) is not None


def test_a_remembered_facecam_must_be_confirmed_in_the_clip(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    clear = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    hand_held = files.add(tmp_path / "b.mp4", [scenes.gameplay() for _ in range(7)])

    _detect(clear, scenes, memory, video_id="111")
    later = _detect(hand_held, scenes, memory, video_id="111")

    assert later.status == "not_found"
    assert later.region is None
    assert _states(later) == "-------"


def test_a_clip_is_detected_again_once_a_facecam_is_learned_and_then_cached(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect() -> FacecamDetection:
        return detect_facecam(
            clip, SEVEN, cache=cache, face_detector=scenes.detector, memory=memory, video_id="1"
        )

    first = detect()
    again = detect()  # asked with what was just learned: the same answer, from the cache

    assert again == first
    assert files.reads == ["a.mp4"]


# --- Whose face it is --------------------------------------------------------------------------


def test_with_two_steady_faces_the_larger_one_is_the_streamers() -> None:
    scenes = Scenes()
    frames = [scenes.overlay(other=True) for _ in range(7)]

    found = locate_facecam(frames, face_detector=scenes.detector)

    assert found.status == "found"
    assert found.face == pytest.approx(FACE, abs=0.01)


def test_with_two_faces_the_remembered_facecam_is_the_streamers(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    learn = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    # A co-stream where the other streamer's face is the larger one on screen.
    bigger_other: Region = (0.13, 0.2, 0.12, 0.2)
    co_stream = [scenes.overlay(other=True, other_face=bigger_other) for _ in range(7)]
    both = files.add(tmp_path / "b.mp4", co_stream)

    _detect(learn, scenes, memory, video_id="111")
    picked = _detect(both, scenes, memory, video_id="111")

    assert (picked.status, picked.origin) == ("found", "vod")
    assert picked.region is not None
    assert picked.region[0] > 0.6  # the top-right facecam, not the co-streamer's
    assert picked.face == pytest.approx(FACE, abs=0.01)


# --- Frame by frame ----------------------------------------------------------------------------


def test_a_webcam_only_shot_is_full_camera(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    # The streamer moves around in the frame, so the face isn't in one place.
    places = [(0.2 + 0.08 * i, 0.2 + 0.02 * (i % 2), 0.2, 0.36) for i in range(7)]
    clip = files.add(tmp_path / "a.mp4", [scenes.full_camera(p) for p in places])

    found = _detect(clip, scenes)

    assert found.status == "full_camera"
    assert _states(found) == "CCCCCCC"
    assert found.region is None


def test_a_webcam_full_screened_mid_clip_is_seen_frame_by_frame(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    frames = [scenes.overlay() for _ in range(3)] + [scenes.full_camera() for _ in range(4)]
    clip = files.add(tmp_path / "a.mp4", frames)

    found = _detect(clip, scenes)

    assert found.status == "found"
    assert found.region is not None
    assert found.region == pytest.approx(CAM, abs=0.02)
    assert _states(found) == "FFFCCCC"
    big = [s.face for s in found.samples if s.state == "full_camera"]
    assert big[0] == pytest.approx(BIG_FACE, abs=0.01)


def test_a_hand_held_camera_without_a_face_has_no_facecam(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    clip = files.add(tmp_path / "a.mp4", [scenes.gameplay() for _ in range(7)])

    found = _detect(clip, scenes)

    assert found.status == "not_found"
    assert _states(found) == "-------"
    assert all(len(s.motion) == MOTION_ROWS * MOTION_COLUMNS for s in found.samples)


def test_samples_carry_their_times_in_file_seconds(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    found = _detect(clip, scenes)

    assert [s.time_s for s in found.samples] == pytest.approx([1.25 + 2.5 * i for i in range(7)])


# --- The VOD-wide search -----------------------------------------------------------------------


def test_the_vods_other_segments_find_a_facecam_the_clip_cant(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    # The clip's own segment shows the face twice: too little to find the overlay alone.
    clip = files.add(
        _segment(tmp_path, "555", 0, 105), [scenes.overlay(face=i in (0, 3)) for i in range(7)]
    )
    for begin in (300, 600):
        files.add(
            _segment(tmp_path, "555", begin, begin + 105), [scenes.overlay() for _ in range(4)]
        )

    found = _detect(clip, scenes, memory)

    assert (found.status, found.origin) == ("found", "vod")
    assert memory.scanned_files("555") == {
        "segment-0-105.mp4:5:custom",
        "segment-300-405.mp4:5:custom",
        "segment-600-705.mp4:5:custom",
    }
    reads = len(files.reads)
    _detect(clip, scenes, memory, samples=8)  # another sample count: detected again
    assert len(files.reads) == reads + 1  # the clip's frames, no new search


def test_one_segment_alone_isnt_searched_again(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    clip = files.add(_segment(tmp_path, "556", 0, 105), [scenes.gameplay() for _ in range(7)])

    _detect(clip, scenes, FacecamMemory(tmp_path / "memory"))

    assert files.reads == ["segment-0-105.mp4"]


# --- Pieces ------------------------------------------------------------------------------------


def test_detections_with_samples_round_trip_through_json() -> None:
    sample = FacecamSample(1.25, "facecam", (0.8, 0.1, 0.05, 0.1), (1.0, 2.5))
    detection = FacecamDetection(
        "found",
        CAM,
        FACE,
        7,
        6,
        "ok",
        samples=(sample, FacecamSample(3.75, "no_face")),
        origin="vod",
    )

    assert FacecamDetection.from_json(detection.to_json()) == detection


def test_old_cache_entries_without_samples_still_read() -> None:
    detection = FacecamDetection.from_json(
        {"status": "found", "region": list(CAM), "face": None, "frames": 7, "face_frames": 7}
    )

    assert (detection.samples, detection.origin) == ((), "clip")


def test_the_sample_count_grows_with_the_clip() -> None:
    assert auto_sample_count(Interval(0.0, 5.0)) == 7
    assert auto_sample_count(Interval(0.0, 45.0)) == 18
    assert auto_sample_count(Interval(0.0, 90.0)) == 24


def test_the_motion_grid_shows_where_the_picture_changed() -> None:
    before = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)
    after = before.copy()
    after[:, : WIDTH // 4] = 100  # the left quarter changed

    grid = np.array(motion_grid(before, after)).reshape(MOTION_ROWS, MOTION_COLUMNS)

    assert grid[:, :4] == pytest.approx(100.0)
    assert grid[:, 4:] == pytest.approx(0.0)
    assert motion_grid(before, np.zeros((10, 10), dtype=np.uint8)) == ()


def test_an_overlays_border_is_seen_in_one_frame() -> None:
    scenes = Scenes()

    assert _border_in_frame(scenes.overlay(face=False), CAM)
    assert not _border_in_frame(scenes.gameplay(), CAM)
    assert not _border_in_frame(scenes.overlay(face=False), (0.0, 0.0, 1.0, 1.0))


def test_faces_of_different_colours_look_different() -> None:
    frame = np.zeros((100, 200, 3), dtype=np.uint8)
    frame[:, :100] = (40, 80, 200)  # a warm face (BGR)
    frame[:, 100:] = (200, 120, 40)  # a blue one
    warm = face_appearance(frame, (10, 10, 80, 80))
    blue = face_appearance(frame, (110, 10, 80, 80))

    assert appearance_distance(warm, warm) == pytest.approx(0.0, abs=1e-6)
    assert appearance_distance(warm, blue) > 0.9
    assert appearance_distance(warm, ()) == 0.0  # unknown: no reason to refuse


def test_a_clips_own_whole_box_widens_a_narrower_remembered_one(
    tmp_path: Path, files: Files
) -> None:
    from autoclipper.export.facecam_memory import FacecamObservation

    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    narrow: Region = (0.8, 0.02, 0.2, 0.3)  # stopped short of the webcam's left and bottom
    memory.learn("111", None, FacecamObservation(narrow, FACE, "found", 6.0, source="test"))
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    found = _detect(clip, scenes, memory, video_id="111")

    assert (found.status, found.origin) == ("found", "vod")
    assert found.region is not None
    assert found.region == pytest.approx(CAM, abs=0.02)


def test_a_box_ends_where_its_side_border_ends_not_at_a_line_under_the_webcam() -> None:
    # A dark webcam over a black panel, with a bright bar further down: the webcam's bottom
    # border is faint, the bar's edge strong, and only the webcam's side border ends there.
    rng = np.random.default_rng(5)
    cam: Region = (0.6, 0.0, 0.4, 0.45)
    face: Region = (0.75, 0.1, 0.08, 0.15)
    frames: list[GrayFrame] = []
    boxes: dict[int, list[FaceBox]] = {}
    for _ in range(7):
        frame = rng.integers(120, 255, size=(HEIGHT, WIDTH), dtype=np.uint8)
        frame[round(0.45 * HEIGHT) : round(0.55 * HEIGHT), round(0.55 * WIDTH) :] = 10
        frame[round(0.55 * HEIGHT) : round(0.65 * HEIGHT), round(0.55 * WIDTH) :] = 230
        x, y, w, h = _px(cam)
        frame[y : y + h, x : x + w] = 25
        fx, fy, fw, fh = _px(face)
        frame[fy : fy + fh, fx : fx + fw] = rng.integers(140, 255, size=(fh, fw), dtype=np.uint8)
        boxes[id(frame)] = [(fx, fy, fw, fh)]
        frames.append(frame)

    found = locate_facecam(frames, face_detector=lambda frame: boxes[id(frame)])

    assert found.status == "found"
    assert found.region == pytest.approx(cam, abs=0.02)


class _Named:
    """A fake face detector with a name, as `face_model.detector_name` reads it."""

    def __init__(self, scenes: Scenes, name: str) -> None:
        self.scenes = scenes
        self.detector_name = name

    def __call__(self, frame: GrayFrame) -> list[FaceBox]:
        return self.scenes.detector(frame)


def test_a_vod_searched_with_the_fallback_detector_is_searched_again_by_a_better_one(
    tmp_path: Path, files: Files
) -> None:
    from autoclipper.export.facecam import scan_vod_facecam

    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    clip = files.add(_segment(tmp_path, "777", 0, 105), [scenes.gameplay() for _ in range(4)])
    files.add(_segment(tmp_path, "777", 300, 405), [scenes.gameplay() for _ in range(4)])

    first = scan_vod_facecam(memory, "777", None, clip, face_detector=_Named(scenes, "haar"))
    reads = len(files.reads)
    again = scan_vod_facecam(memory, "777", None, clip, face_detector=_Named(scenes, "haar"))
    better = scan_vod_facecam(memory, "777", None, clip, face_detector=_Named(scenes, "yunet"))

    assert (first, again, better) == (False, False, False)
    assert len(files.reads) == reads + 2  # not again with the fallback; again with YuNet


# --- Questions about a render don't write (#313) --------------------------------------------


def test_a_read_only_detection_saves_nothing_until_a_render_gets_its_answer(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip,
            SEVEN,
            cache=cache,
            face_detector=scenes.detector,
            memory=memory,
            video_id="111",
            learn=learn,
        )

    asked = detect(learn=False)
    assert asked.status == "found"
    assert memory.recall("111", None) is None  # a question saved nothing
    assert not (tmp_path / "memory" / "vods" / "111.json").exists()

    rendered = detect(learn=True)  # the render gets the same answer from the cache...

    assert rendered == asked
    assert files.reads == ["a.mp4"]
    remembered = memory.recall("111", None)  # ...and saves what the question found
    assert remembered is not None
    assert remembered.region == pytest.approx(asked.region)


def test_a_read_only_detection_runs_no_vod_wide_search(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    root = tmp_path / "data" / "raw" / "video" / "4242"
    for begin in (100, 300, 500):
        files.add(root / f"segment-{begin}-{begin + 105}.mp4", [scenes.overlay() for _ in range(7)])
    blind = files.add(root / "segment-700-805.mp4", [scenes.gameplay() for _ in range(7)])

    found = _detect(blind, scenes, memory, learn=False)

    assert found.status == "not_found"
    assert files.reads == ["segment-700-805.mp4"]  # no other segment was read
    assert memory.scanned_files("4242") == frozenset()


def test_a_clip_rendered_again_leaves_its_own_earlier_sighting_out(
    tmp_path: Path, files: Files
) -> None:
    """Its own box mustn't count twice: an edge only it reached would be taken as agreed."""
    from autoclipper.export.facecam_memory import FacecamObservation

    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    tall: Region = (0.74, 0.0, 0.26, 0.53)  # runs on past the webcam
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    # Three other clips saw the webcam; this clip, the first one rendered, saw it too tall.
    for i in range(3):
        memory.learn(
            "111",
            None,
            FacecamObservation(CAM, FACE, "found", 7.0, source=f"b.mp4@{i}.0-1.0", video_id="111"),
        )
    memory.learn(
        "111",
        None,
        FacecamObservation(tall, FACE, "found", 7.0, source="a.mp4@0.0-17.5", video_id="111"),
    )

    found = _detect(clip, scenes, memory, video_id="111", learn=False)

    assert found.region is not None
    assert found.region == pytest.approx(CAM, abs=0.02)


def test_a_question_first_doesnt_keep_the_render_from_searching_the_vod(
    tmp_path: Path, files: Files
) -> None:
    """A read-only answer skipped the VOD-wide search; the render must still run it (#313)."""
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()
    clip = files.add(
        _segment(tmp_path, "555", 0, 105), [scenes.overlay(face=i in (0, 3)) for i in range(7)]
    )
    for begin in (300, 600):
        files.add(
            _segment(tmp_path, "555", begin, begin + 105), [scenes.overlay() for _ in range(4)]
        )

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            clip, SEVEN, cache=cache, face_detector=scenes.detector, memory=memory, learn=learn
        )

    asked = detect(learn=False)
    rendered = detect(learn=True)
    asked_again = detect(learn=False)

    assert asked.status == "not_found"  # the question didn't search
    assert (rendered.status, rendered.origin) == ("found", "vod")  # the render did
    assert asked_again == rendered  # and a question now gets the render's answer


def test_the_same_span_of_another_vod_is_another_clip_s_sighting(
    tmp_path: Path, files: Files
) -> None:
    """Only a clip's own sighting (its VOD and span) is left out when it joins the memory."""
    from autoclipper.export.facecam_memory import FacecamObservation

    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    tall: Region = (0.74, 0.0, 0.26, 0.53)
    clip = files.add(tmp_path / "a.mp4", [scenes.overlay() for _ in range(7)])
    # Two other VODs of the channel saw the webcam run on below; one of them in a file and
    # span named like this clip's.
    for vod, span in (("111", "a.mp4@0.0-17.5"), ("112", "c.mp4@5.0-20.0")):
        memory.learn(
            None,
            "streamer",
            FacecamObservation(tall, FACE, "found", 3.0, source=span, video_id=vod),
        )

    found = _detect(clip, scenes, memory, video_id="222", channel="streamer", learn=False)

    # Both other VODs' sightings count, so the edge they agree on stays.
    assert found.origin == "channel"
    assert found.region is not None
    assert found.region == pytest.approx(tall, abs=0.02)


# --- The memory's appearance check -------------------------------------------------------------

# BGR colour ranges of two people's faces: the streamer's warm skin and another person's
# blue-lit one (a reaction video's webcam).
_WARM = ((30, 60), (70, 110), (170, 230))
_BLUE = ((170, 230), (100, 140), (20, 60))
# The streamer's webcam after it moved to the left of the screen, with a larger face (so the
# clip's own detection picks it), and the top-right box now holding someone else's webcam.
_MOVED_FACE: Region = (0.13, 0.2, 0.12, 0.2)


def _colour_frame(
    scenes: Scenes, faces: Sequence[tuple[Region, Sequence[tuple[int, int]]]]
) -> GrayFrame:
    """Gameplay in colour (BGR) with the two webcam boxes, each face a live patch of its colour."""
    gray = scenes._with_box(scenes._with_box(scenes._gameplay(), CAM), OTHER_CAM, 170)
    frame = np.repeat(gray[:, :, None], 3, axis=2)
    boxes: list[FaceBox] = []
    for face, colour in faces:
        x, y, w, h = _px(face)
        for channel, (low, high) in enumerate(colour):
            frame[y : y + h, x : x + w, channel] = scenes.rng.integers(
                low, high, size=(h, w), dtype=np.uint8
            )
        boxes.append((x, y, w, h))
    scenes.faces[id(frame)] = boxes
    return frame


def _streamer_look(scenes: Scenes) -> tuple[float, ...]:
    frame = _colour_frame(scenes, [(FACE, _WARM)])
    return tuple(float(v) for v in face_appearance(frame, _px(FACE)))


@pytest.mark.parametrize(
    ("top_right", "expected_x"),
    [
        pytest.param(_WARM, 0.74, id="the-streamer-in-the-remembered-place"),
        pytest.param(_BLUE, 0.1, id="someone-else-in-the-remembered-place"),
    ],
)
def test_the_memory_wins_only_when_its_place_shows_the_streamer(
    tmp_path: Path, files: Files, top_right: Sequence[tuple[int, int]], expected_x: float
) -> None:
    """A VOD whose webcam changed corners: the clip's own overlay is on the left, and the
    remembered top-right box shows a face. The streamer there (a co-stream, as today): the
    memory wins. Another person there (a reaction scene's webcam): the clip's own overlay does,
    so the other webcam never lands in the facecam pane."""
    from autoclipper.export.facecam_memory import FacecamObservation

    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    look = _streamer_look(scenes)
    memory.learn(
        "111", None, FacecamObservation(CAM, FACE, "found", 6.0, appearance=look, source="t")
    )
    left = _BLUE if top_right is _WARM else _WARM  # the other face is the streamer's
    frames = [_colour_frame(scenes, [(FACE, top_right), (_MOVED_FACE, left)]) for _ in range(7)]
    clip = files.add(tmp_path / "clip.mp4", frames)

    found = _detect(clip, scenes, memory, video_id="111")

    assert found.status == "found"
    assert found.region is not None
    assert found.region[0] == pytest.approx(expected_x, abs=0.03)
    assert found.origin == ("vod" if expected_x > 0.5 else "clip")


def test_the_two_looks_are_told_apart_by_the_appearance_limit() -> None:
    """The limit the check uses (`APPEARANCE_MATCH`): the same streamer in another frame is
    well inside it, another person's face well outside."""
    from autoclipper.export.facecam import APPEARANCE_MATCH

    scenes = Scenes()
    one = _colour_frame(scenes, [(FACE, _WARM)])
    two = _colour_frame(scenes, [(FACE, _WARM)])
    other = _colour_frame(scenes, [(FACE, _BLUE)])
    streamer = face_appearance(one, _px(FACE))

    assert appearance_distance(streamer, face_appearance(two, _px(FACE))) < APPEARANCE_MATCH / 2
    assert appearance_distance(streamer, face_appearance(other, _px(FACE))) > APPEARANCE_MATCH


# --- A face past the remembered box's corner (#301) --------------------------------------------

# A bottom-left webcam as a real VOD's memory has it, and its usual face.
_LEFT_CAM: Region = (0.0, 0.4875, 0.3234, 0.5125)
_LEFT_FACE: Region = (0.0969, 0.6, 0.1047, 0.225)
# The streamer's face in the frames of the demo's clip 1, where the camera fills the frame
# (YuNet's boxes, on the real VOD): above and right of that box, never inside the webcam.
_CAMERA_FACES: tuple[Region, ...] = (
    (0.3516, 0.2333, 0.1141, 0.2889),
    (0.3625, 0.2139, 0.125, 0.2889),
    (0.3516, 0.3472, 0.1156, 0.225),
    (0.3297, 0.2167, 0.1141, 0.25),
    (0.3109, 0.2667, 0.1062, 0.2278),
    (0.3031, 0.2778, 0.1141, 0.2333),
    (0.3047, 0.2944, 0.1109, 0.2333),
)


def _remembered_left_cam() -> RememberedFacecam:
    return RememberedFacecam(_LEFT_CAM, _LEFT_FACE, "found", (), 9.0, "vod")


def _resolved(scenes: Scenes, frames: Sequence[GrayFrame]) -> FacecamDetection:
    from autoclipper.export.facecam import (
        _Clip,  # pyright: ignore[reportPrivateUsage]
        _resolve,  # pyright: ignore[reportPrivateUsage]
    )

    clip = _Clip(
        [2.5 * i for i in range(len(frames))], frames, [scenes.detector(f) for f in frames]
    )
    whole = locate_facecam(frames, face_detector=scenes.detector)
    detection, _ = _resolve(clip, whole, _remembered_left_cam())
    return detection


def test_a_face_past_the_remembered_facecams_corner_is_the_camera_not_the_facecam() -> None:
    """Regression (demo clip 1): a bottom-left webcam is remembered, then the streamer's camera
    fills the frame with their face above and right of that box. A webcam shows only what's in
    it, and a box holding both would be larger than any overlay: the camera, so no facecam pane
    with a shoulder in it."""
    scenes = Scenes()
    frames = [scenes.full_camera(face) for face in _CAMERA_FACES]

    found = _resolved(scenes, frames)

    assert found.status == "full_camera"
    assert _states(found) == "CCCCCCC"
    assert found.region is None


def test_a_lean_past_the_remembered_boxs_corner_keeps_the_facecam() -> None:
    """The remembered box covers only part of a larger webcam overlay, and the streamer leans so
    the face's center is just past the box's top-right corner while most of the face still
    overlaps it (the audit's repro). Still the facecam, through the whole clip."""
    scenes = Scenes()
    overlay: Region = (0.0, 0.30, 0.40, 0.70)
    lean: Region = (0.28, 0.388, 0.12, 0.17)
    frames = [
        scenes._frame([lean], base=scenes._with_box(scenes._gameplay(), overlay)) for _ in range(7)
    ]

    found = _resolved(scenes, frames)

    assert (found.status, found.origin) == ("found", "vod")
    assert _states(found) == "FFFFFFF"


def test_where_a_face_past_the_corner_still_counts() -> None:
    from autoclipper.export.facecam import (
        _Candidate,  # pyright: ignore[reportPrivateUsage]
        _fits,  # pyright: ignore[reportPrivateUsage]
    )

    webcam = _Candidate(_LEFT_CAM, _LEFT_FACE, "found", "vod")

    # Inside the box, and leaning past its right side: the facecam.
    assert _fits((0.1, 0.62, 0.1, 0.2), webcam)
    assert _fits((0.29, 0.62, 0.1, 0.2), webcam)
    # Just past the corner, most of the face over the box: a lean.
    assert _fits((0.28, 0.388, 0.12, 0.17), webcam)
    # Well past it, almost none of the face over the box: the camera filling the frame.
    for face in _CAMERA_FACES:
        assert not _fits(face, webcam)


# --- Coverage: scan edge paths, classification fallbacks and resolution -------------------------


def test_a_segment_that_cant_be_statd_is_skipped_in_the_scan(
    tmp_path: Path, files: Files, monkeypatch: pytest.MonkeyPatch
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    source = tmp_path / "missing" / "video" / "777" / "segment-0-10.mp4"
    monkeypatch.setattr(facecam_module, "_vod_files", lambda _source: [(source, 10.0)])  # pyright: ignore[reportPrivateUsage]

    assert scan_vod_facecam(memory, "777", None, source, face_detector=scenes.detector) is False
    assert files.reads == []
    assert memory.scanned_files("777") == frozenset()


def test_a_vod_scan_reads_at_most_twelve_files(tmp_path: Path, files: Files) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    root = tmp_path / "data" / "raw" / "video" / "808"
    source: Path | None = None
    for index in range(15):
        begin = index * 100
        path = files.add(
            root / f"segment-{begin}-{begin + 50}.mp4",
            [scenes.gameplay() for _ in range(2)],
        )
        if source is None:
            source = path
    assert source is not None

    found = scan_vod_facecam(
        memory, "808", None, source, face_detector=scenes.detector, max_frames=24
    )

    assert found is False
    assert len(files.reads) == 12
    assert len(set(files.reads)) == 12


def test_a_steady_large_face_is_not_taken_for_a_partial_overlay() -> None:
    scenes = Scenes()
    huge: Region = (0.3, 0.2, 0.3, 0.4)
    frames = [scenes._frame([huge], base=scenes._gameplay()) for _ in range(3)] + [
        scenes.gameplay() for _ in range(4)
    ]
    clip = _Clip(
        [float(index) for index in range(7)],
        frames,
        [scenes.detector(frame) for frame in frames],
    )
    whole = FacecamDetection("inconsistent", None, None, 7, 3, "not one place")

    assert _own_overlay(clip, whole) is None


def test_a_small_face_where_a_steady_full_camera_face_was_is_full_camera() -> None:
    scenes = Scenes()
    small: Region = (0.3, 0.3, 0.03, 0.08)
    frame = scenes._frame([small], base=scenes._gameplay())
    clip = _Clip([0.0], [frame], [[_px(small)]])
    whole = FacecamDetection("full_camera", None, small, 7, 7, "full camera")

    assert _classify(clip, None, whole, ()) == [("full_camera", _px(small))]


def test_a_steady_face_much_larger_than_the_streamers_memory_is_the_camera() -> None:
    scenes = Scenes()
    own_region: Region = (0.0, 0.5, 0.35, 0.5)
    own_face: Region = (0.08, 0.62, 0.2, 0.3)
    frames = [scenes._frame([own_face], base=scenes._gameplay()) for _ in range(7)]
    clip = _Clip(
        [2.5 * index for index in range(7)],
        frames,
        [scenes.detector(frame) for frame in frames],
    )
    whole = FacecamDetection("found", own_region, own_face, 7, 7, "found")
    remembered = RememberedFacecam(CAM, FACE, "found", (), 6.0, "vod")

    detection, learned = _resolve(clip, whole, remembered)

    assert detection.status == "full_camera"
    assert detection.region is None
    assert _states(detection) == "CCCCCCC"
    assert learned is None


def test_a_padded_own_box_keeps_the_remembered_region_without_merging() -> None:
    scenes = Scenes()
    face: Region = (0.82, 0.68, 0.12, 0.2)
    frames = [scenes._frame([face], base=scenes._gameplay()) for _ in range(7)]
    clip = _Clip(
        [2.5 * index for index in range(7)],
        frames,
        [scenes.detector(frame) for frame in frames],
    )
    padded: Region = (0.64, 0.52, 0.36, 0.48)
    whole = FacecamDetection("found_padded", padded, face, 7, 7, "padded")
    remembered = RememberedFacecam(padded, face, "found", (), 6.0, "vod")

    detection, _learned = _resolve(clip, whole, remembered)

    assert (detection.status, detection.origin) == ("found", "vod")
    assert detection.region == pytest.approx(padded)


def test_a_consensus_box_larger_than_an_overlay_keeps_the_remembered_box() -> None:
    scenes = Scenes()
    frames = [scenes.overlay() for _ in range(7)]
    clip = _Clip(
        [2.5 * index for index in range(7)],
        frames,
        [scenes.detector(frame) for frame in frames],
    )
    huge_region: Region = (0.4, 0.0, 0.6, 0.6)
    whole = FacecamDetection("found", huge_region, FACE, 7, 7, "found")
    remembered = RememberedFacecam(
        CAM,
        FACE,
        "found",
        (),
        6.0,
        "vod",
        sightings=((CAM, 6.0),),
        sources=("|test",),
    )

    detection, _learned = _resolve(clip, whole, remembered)

    assert (detection.status, detection.origin) == ("found", "vod")
    assert detection.region == pytest.approx(CAM)


def test_a_second_read_only_question_gets_the_cached_answer_without_searching(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    root = tmp_path / "data" / "raw" / "video" / "444"
    for begin in (100, 300):
        files.add(
            root / f"segment-{begin}-{begin + 105}.mp4",
            [scenes.gameplay() for _ in range(7)],
        )
    blind = files.add(root / "segment-700-805.mp4", [scenes.gameplay() for _ in range(7)])
    cache = FacecamCache()

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            blind,
            SEVEN,
            cache=cache,
            face_detector=scenes.detector,
            memory=memory,
            learn=learn,
        )

    first = detect(learn=False)
    reads = len(files.reads)
    second = detect(learn=False)

    assert second == first
    assert len(files.reads) == reads
    assert memory.scanned_files("444") == frozenset()


def test_a_render_adopts_a_read_only_answer_when_the_vod_search_finds_nothing(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    root = tmp_path / "data" / "raw" / "video" / "445"
    files.add(root / "segment-100-205.mp4", [scenes.gameplay() for _ in range(4)])
    blind = files.add(root / "segment-700-805.mp4", [scenes.gameplay() for _ in range(7)])
    cache = FacecamCache()

    def detect(*, learn: bool) -> FacecamDetection:
        return detect_facecam(
            blind,
            SEVEN,
            cache=cache,
            face_detector=scenes.detector,
            memory=memory,
            learn=learn,
        )

    asked = detect(learn=False)
    rendered = detect(learn=True)

    assert rendered == asked
    assert memory.scanned_files("445") != frozenset()
    assert len(files.reads) == 3  # the question read its clip, then the search read both segments


def test_a_clip_with_too_little_weight_for_the_channel_memory_is_still_answered(
    tmp_path: Path, files: Files
) -> None:
    scenes = Scenes()
    memory = FacecamMemory(tmp_path / "memory")
    clip = files.add(
        tmp_path / "a.mp4", [scenes.overlay(face=index in (0, 1, 2)) for index in range(7)]
    )

    found = _detect(clip, scenes, memory, video_id="", channel="streamer")

    assert found.status == "found"
    assert memory.recall(None, "streamer") is None


def test_an_empty_face_list_has_no_mean_look() -> None:
    assert _Clip([], [], []).mean_look([]) == ()


def test_fits_accepts_a_face_without_a_known_face_size_and_rejects_one_too_wide() -> None:
    no_face = _Candidate((0.0, 0.0, 0.3, 0.4), None, "found", "clip")

    assert _fits((0.05, 0.05, 0.1, 0.12), no_face)
    assert not _fits((0.05, 0.05, 0.25, 0.1), no_face)


def test_a_face_box_outside_the_frame_has_no_appearance() -> None:
    frame = np.zeros((100, 100), dtype=np.uint8)

    look = face_appearance(frame, (200, 200, 20, 20))

    assert look.shape == (48,)
    assert not look.any()


def test_the_motion_grid_needs_a_full_grid_cell_size() -> None:
    flat = np.zeros((5, 40), dtype=np.uint8)
    narrow = np.zeros((40, 5), dtype=np.uint8)

    assert motion_grid(flat, flat) == ()
    assert motion_grid(narrow, narrow) == ()


def test_border_in_frame_checks_all_inner_sides_and_rejects_tiny_regions() -> None:
    scenes = Scenes()
    region: Region = (0.2, 0.2, 0.4, 0.4)
    frame = scenes._with_box(scenes._gameplay(), region, 200)

    assert _border_in_frame(frame, region)
    assert not _border_in_frame(frame, (0.5, 0.5, 0.002, 0.2))


# --- People on a stage aren't webcams ------------------------------------------------------------


def _found_alone(scenes: Scenes, frames: Sequence[GrayFrame]) -> FacecamDetection:
    """What a clip of `frames` shows by itself, with nothing remembered."""
    faces = [scenes.detector(frame) for frame in frames]
    clip = _Clip([2.5 * i for i in range(len(frames))], frames, faces)
    return _resolve(clip, locate_facecam(frames, face_detector=scenes.detector), None)[0]


def _stage(scenes: Scenes, face: Region, *, screen: Region | None = None) -> GrayFrame:
    """A wide shot of a stage from a still camera: a person, small, maybe before a screen."""
    room = np.full((HEIGHT, WIDTH), 60, dtype=np.uint8)
    if screen is not None:
        room = scenes._with_box(room, screen, 130)  # pyright: ignore[reportPrivateUsage]
    return scenes._frame([face], base=room)  # pyright: ignore[reportPrivateUsage]


def test_a_speaker_before_a_screen_in_part_of_a_clip_isnt_a_facecam() -> None:
    """The wide shot's lines stay put around the speaker like an overlay's borders."""
    scenes = Scenes()
    screen: Region = (0.42, 0.1, 0.16, 0.34)
    speaker: Region = (0.475, 0.16, 0.05, 0.1)
    wide = [_stage(scenes, speaker, screen=screen) for _ in range(6)]
    close = [scenes.full_camera() for _ in range(6)]
    # The wide shot alone would give the screen as the webcam.
    assert locate_facecam(wide, face_detector=scenes.detector).status == "found"

    found = _found_alone(scenes, [*wide, *close])

    assert found.region is None
    assert "facecam" not in {sample.state for sample in found.samples}


# Where a face was in each frame it showed in, in face sizes from its usual spot, as measured in
# real videos: a speaker pacing a stage, and a streamer who leans about in a borderless webcam.
PACING = [
    *((0.72, 0.0), (-1.09, -0.07), (-1.09, -0.07), (0.0, -0.21), (0.0, -0.21), (-0.84, 0.16)),
    *((-0.84, 0.16), (1.25, -0.28), (1.25, -0.28), (-0.76, 0.0), (-0.76, 0.0), (1.05, 0.15)),
    (1.05, 0.15),
]
LEANING = [
    *((1.64, 0.93), (-0.08, -0.12), (0.38, 0.02), (0.29, -0.07)),
    *((0.08, -0.02), (-0.29, 0.49), (-0.24, -0.61), (-1.62, 1.07)),
]


def _moving(
    scenes: Scenes, face: Region, moves: Sequence[tuple[float, float]], *, still: bool
) -> list[GrayFrame]:
    """`face` moved by `moves` (in face sizes): in a still room, or over a game that changes."""
    x, y, w, h = face
    return [
        scenes._frame(  # pyright: ignore[reportPrivateUsage]
            [(x + dx * w, y + dy * h, w, h)],
            base=np.full((HEIGHT, WIDTH), 60 if still else 8 * i, dtype=np.uint8),
        )
        for i, (dx, dy) in enumerate(moves)
    ]


def test_a_speaker_pacing_near_a_corner_isnt_a_facecam() -> None:
    scenes = Scenes()
    wide = _moving(scenes, (0.86, 0.12, 0.05, 0.1), PACING, still=True)
    close = [scenes.full_camera() for _ in range(5)]

    found = _found_alone(scenes, [*wide, *close])

    assert found.region is None
    assert "facecam" not in {sample.state for sample in found.samples}


def test_a_streamer_who_leans_about_in_a_borderless_webcam_is_found() -> None:
    """Regression: the webcam of a stream's first clip was refused, so the clip had none."""
    scenes = Scenes()
    shown = _moving(scenes, (0.07, 0.25, 0.04, 0.08), LEANING, still=False)
    without = [scenes.gameplay() for _ in range(10)]

    found = _found_alone(scenes, [*shown, *without])

    assert found.status == "found_padded"
    assert _states(found).count("F") >= 7


@pytest.mark.parametrize(("others", "webcam"), [(8, False), (0, True)], ids=["part", "throughout"])
def test_a_close_up_near_a_corner_is_a_facecam_only_if_its_always_there(
    others: int, webcam: bool
) -> None:
    """A speaker filmed close up now and then gives a box as wide as a large webcam's."""
    scenes = Scenes()
    close = _moving(scenes, (0.8, 0.15, 0.12, 0.22), [(0.0, 0.0)] * 10, still=False)
    frames = [*close, *(scenes.gameplay() for _ in range(others))]
    candidate = _Candidate((0.62, 0.0, 0.38, 0.55), (0.8, 0.15, 0.12, 0.22), "found_padded", "clip")
    faces = [scenes.detector(frame) for frame in frames]
    clip = _Clip([2.5 * i for i in range(len(frames))], frames, faces)

    assert _is_webcam(clip, candidate) is webcam


@pytest.mark.parametrize(("shown", "webcam"), [(4, False), (5, True)])
def test_a_borderless_webcam_shows_its_face_in_five_frames(shown: int, webcam: bool) -> None:
    """Four frames of a still face can be someone in the audience."""
    scenes = Scenes()
    seen = _moving(scenes, FACE, [(0.0, 0.0)] * shown, still=False)
    frames = [*seen, *(scenes.gameplay() for _ in range(8))]
    candidate = _Candidate(CAM, FACE, "found_padded", "clip")
    faces = [scenes.detector(frame) for frame in frames]
    clip = _Clip([2.5 * i for i in range(len(frames))], frames, faces)

    assert _is_webcam(clip, candidate) is webcam


@pytest.mark.parametrize("border", [True, False], ids=["bordered", "borderless"])
def test_a_webcam_on_screen_for_part_of_a_clip_is_still_a_facecam(border: bool) -> None:
    scenes = Scenes()

    def cutout(level: int) -> GrayFrame:
        """A webcam without a border, over a game that changes."""
        game = np.full((HEIGHT, WIDTH), level, dtype=np.uint8)
        return scenes._frame([FACE], base=game)  # pyright: ignore[reportPrivateUsage]

    shown = [scenes.overlay() if border else cutout(10 * i) for i in range(7)]
    close = [scenes.full_camera() for _ in range(7)]

    found = _found_alone(scenes, [*shown, *close])

    assert found.status == ("found" if border else "found_padded")
    assert _states(found) == "F" * 7 + "C" * 7
