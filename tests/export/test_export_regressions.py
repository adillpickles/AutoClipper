"""Regression tests for exports: facecam detection reuse, letterboxing, output paths and caches."""

import os
from collections.abc import Callable, Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

from autoclipper.export import facecam as facecam_module
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest, UnsupportedSourceError, export_clip
from autoclipper.export.facecam import (
    FaceBox,
    FacecamCache,
    FacecamDetection,
    GrayFrame,
    detect_facecam,
    face_appearance,
)
from autoclipper.export.facecam_memory import (
    FacecamMemory,
    FacecamObservation,
    RememberedFacecam,
)
from autoclipper.export.highlights import (
    HighlightsRequest,
    Segment,
    _letterbox_plan,
    render_highlights,
)
from autoclipper.export.output_folder import OutputFolderError, validate_output_folder
from autoclipper.ffmpeg import CommandResult, FFmpegCommand, VideoStream

WIDTH, HEIGHT = 320, 180
CAM = (0.74, 0.0, 0.26, 0.45)
FACE = (0.83, 0.08, 0.08, 0.15)
BIG = (0.4, 0.25, 0.2, 0.36)
WARM = ((30, 60), (70, 110), (170, 230))
BLUE = ((170, 230), (100, 140), (20, 60))


def _px(region: tuple[float, float, float, float]) -> FaceBox:
    x, y, w, h = region
    return (round(x * WIDTH), round(y * HEIGHT), round(w * WIDTH), round(h * HEIGHT))


def _gameplay(rng: np.random.Generator) -> GrayFrame:
    blocks = rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
    return np.kron(blocks, np.ones((20, 20), dtype=np.uint8))


def _overlay_clip(
    rng: np.random.Generator, *, frames: int, overlay_frames: int
) -> tuple[list[GrayFrame], Callable[[GrayFrame], list[FaceBox]]]:
    """`frames` gray frames, the first `overlay_frames` showing a live face in the overlay."""
    images: list[GrayFrame] = []
    boxes: dict[int, list[FaceBox]] = {}
    x, y, w, h = _px(CAM)
    fx, fy, fw, fh = _px(FACE)
    for index in range(frames):
        frame = _gameplay(rng)
        if index < overlay_frames:
            frame[y : y + h, x : x + w] = 200
            frame[fy : fy + fh, fx : fx + fw] = rng.integers(
                140, 255, size=(fh, fw), dtype=np.uint8
            )
            boxes[id(frame)] = [(fx, fy, fw, fh)]
        else:
            boxes[id(frame)] = []
        images.append(frame)
    return images, lambda frame: list(boxes[id(frame)])


def _colour_frame(
    rng: np.random.Generator, faces: Sequence[tuple[tuple[float, float, float, float], Sequence]]
) -> tuple[GrayFrame, list[FaceBox]]:
    base = _gameplay(rng)
    frame = np.repeat(base[:, :, None], 3, axis=2)
    boxes: list[FaceBox] = []
    for face, colour in faces:
        x, y, w, h = _px(face)
        for channel, (low, high) in enumerate(colour):
            frame[y : y + h, x : x + w, channel] = rng.integers(
                low, high, size=(h, w), dtype=np.uint8
            )
        boxes.append((x, y, w, h))
    return frame, boxes


class _Reads:
    """Fake `read_frames` serving a fixed list of frames in order."""

    def __init__(self, frames: Sequence[GrayFrame]) -> None:
        self.frames = list(frames)
        self.calls = 0

    def __call__(
        self, source: Path, times: Sequence[float], *, runner: object = None
    ) -> list[tuple[float, GrayFrame]]:
        self.calls += 1
        return list(zip(times, self.frames, strict=True))


class _NeverRunner:
    """A runner that fails the test if export code probes or encodes instead of refusing."""

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        raise AssertionError(f"FFmpeg must not run: {command}")


def test_cached_detection_follows_a_changed_remembered_face_look(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    rng = np.random.default_rng(11)
    frames: list[GrayFrame] = []
    boxes: dict[int, list[FaceBox]] = {}
    for index in range(7):
        face = (FACE, WARM) if index < 2 else (BIG, WARM)
        frame, frame_boxes = _colour_frame(rng, [face])
        frames.append(frame)
        boxes[id(frame)] = frame_boxes
    detector = lambda frame: list(boxes[id(frame)])  # noqa: E731
    monkeypatch.setattr(facecam_module, "read_frames", _Reads(frames))

    warm_frame, _ = _colour_frame(np.random.default_rng(20), [(FACE, WARM)])
    blue_frame, _ = _colour_frame(np.random.default_rng(21), [(FACE, BLUE)])
    warm_look = tuple(float(v) for v in face_appearance(warm_frame, _px(FACE)))
    blue_look = tuple(float(v) for v in face_appearance(blue_frame, _px(FACE)))

    source = tmp_path / "clip.mp4"
    source.write_bytes(b"video")
    span = f"{source.name}@0.0-17.5"
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()

    def remember(look: tuple[float, ...]) -> None:
        memory.learn(
            "111",
            None,
            FacecamObservation(
                region=CAM,
                face=FACE,
                kind="found",
                weight=6.0,
                appearance=look,
                source=span,
                video_id="111",
            ),
        )

    remember(warm_look)
    first = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="111",
    )
    assert [sample.state for sample in first.samples] == ["facecam", "facecam"] + [
        "full_camera"
    ] * 5

    remember(blue_look)
    second = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="111",
    )
    fresh = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=FacecamCache(),
        face_detector=detector,
        memory=memory,
        video_id="111",
    )

    assert second == fresh


def test_remembered_facecam_fingerprint_changes_only_when_the_facecam_does() -> None:
    base = RememberedFacecam(
        region=CAM,
        face=FACE,
        kind="found",
        appearance=(0.25, 0.5, 0.25),
        weight=6.0,
        scope="vod",
        sightings=((CAM, 6.0),),
        sources=("111|clip.mp4@0.0-17.5",),
    )
    changed = [
        replace(base, region=BIG),
        replace(base, face=BIG),
        replace(base, face=None),
        replace(base, kind="found_padded"),
        replace(base, appearance=(0.5, 0.25, 0.25)),
        replace(base, scope="channel"),
    ]
    # Another clip saw the facecam in the same place: the other clips' detections still hold.
    same = [
        replace(base, weight=7.0),
        replace(
            base,
            sightings=((CAM, 6.0), (CAM, 3.0)),
            sources=("111|clip.mp4@0.0-17.5", "111|clip.mp4@60.0-77.5"),
        ),
    ]

    assert all(item.fingerprint != base.fingerprint for item in changed)
    assert all(item.fingerprint == base.fingerprint for item in same)


def test_a_cached_detection_still_learns_the_channel_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frames, detector = _overlay_clip(np.random.default_rng(4), frames=7, overlay_frames=7)
    monkeypatch.setattr(facecam_module, "read_frames", _Reads(frames))
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"video")
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()

    first = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="111",
    )
    assert first.status == "found"
    assert memory.recall("111", None) is not None

    second = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="111",
        channel="streamer",
    )
    assert second.status == "found"
    assert memory.recall("222", "streamer") is not None


def test_a_cached_detection_still_learns_a_new_vod_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frames, detector = _overlay_clip(np.random.default_rng(5), frames=7, overlay_frames=7)
    monkeypatch.setattr(facecam_module, "read_frames", _Reads(frames))
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"video")
    memory = FacecamMemory(tmp_path / "memory")
    cache = FacecamCache()

    first = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="111",
    )
    assert first.status == "found"
    assert memory.recall("111", None) is not None

    second = detect_facecam(
        source,
        Interval(0.0, 17.5),
        cache=cache,
        face_detector=detector,
        memory=memory,
        video_id="222",
    )
    assert second.status == "found"
    assert memory.recall("222", None) is not None


def test_facecam_context_does_not_collide_across_vod_channel_splits() -> None:
    def detector(frame: GrayFrame) -> list[FaceBox]:
        return []

    first = facecam_module._context(detector, None, "111|streamer", "x")
    second = facecam_module._context(detector, None, "111", "streamer|x")

    assert first != second


def test_letterbox_pads_an_exact_fit_axis_by_zero_pixels() -> None:
    plan = _letterbox_plan(VideoStream(index=0, codec_name="h264", width=320, height=240))

    assert (plan.scaled_width, plan.scaled_height) == (1440, 1080)
    assert (plan.pad_x, plan.pad_y) == (240, 0)
    assert plan.filters()[-2] == "pad=w=1920:h=1080:x=240:y=0:color=black"

    wide = _letterbox_plan(VideoStream(index=0, codec_name="h264", width=3840, height=1000))
    assert (wide.pad_x, wide.pad_y) == (0, 290)


def test_letterbox_keeps_the_aspect_of_even_rounded_odd_sources() -> None:
    for width, height in ((321, 181), (17, 16), (1921, 1080)):
        plan = _letterbox_plan(VideoStream(index=0, codec_name="h264", width=width, height=height))
        assert plan.scaled_width * plan.crop.height == plan.scaled_height * plan.crop.width, (
            width,
            height,
            plan,
        )


def test_failed_cache_write_removes_its_temporary_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_replace(source: Path, destination: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(facecam_module, "replace_with_retry", fail_replace)
    directory = tmp_path / "cache"
    cache = FacecamCache(directory)

    cache.put("abc123", FacecamDetection("not_found", None, None, 1, 0, "x"))

    assert list(directory.glob("*.tmp")) == []


def test_output_folder_with_a_null_character_is_a_folder_error(tmp_path: Path) -> None:
    with pytest.raises(OutputFolderError) as caught:
        validate_output_folder(f"{tmp_path / 'out'}\x00")

    assert caught.value.reason == "not_creatable"
    assert str(tmp_path) not in caught.value.message


def test_export_refuses_an_output_that_is_the_source_under_another_case(
    tmp_path: Path,
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "VOD.mp4"  # the same file on a case-insensitive volume
    if not output.exists():  # case-sensitive filesystem: link the variant to the same file
        os.link(source, output)

    with pytest.raises(UnsupportedSourceError):
        export_clip(
            ExportRequest(source, Interval(0.0, 10.0), output, overwrite=True),
            runner=_NeverRunner(),
        )

    assert source.read_bytes() == b"video"


def test_export_does_not_case_fold_distinct_missing_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # On POSIX `normcase` keeps case, so case variants name distinct files.
    monkeypatch.setattr(os.path, "normcase", lambda path: path)
    source = tmp_path / "missing.mp4"
    output = tmp_path / "MISSING.mp4"

    with pytest.raises(FileNotFoundError):
        export_clip(
            ExportRequest(source, Interval(0.0, 10.0), output, overwrite=True),
            runner=_NeverRunner(),
        )


def _refused_only_if_same_file(output: Path) -> pytest.RaisesExc[Exception]:
    """What rendering `groß.mp4` to `output` (`GROSS.mp4`) ends in, before anything is written.

    They're two files on NTFS and Linux, so rendering goes ahead. Macs' disks take both names for
    one file, so it must be refused.
    """
    if output.exists():
        return pytest.raises(UnsupportedSourceError)
    return pytest.raises(AssertionError, match="FFmpeg must not run")


def test_export_does_not_case_fold_sharp_s_into_double_s(tmp_path: Path) -> None:
    source = tmp_path / "groß.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "GROSS.mp4"

    with _refused_only_if_same_file(output):
        export_clip(
            ExportRequest(source, Interval(0.0, 10.0), output, overwrite=True),
            runner=_NeverRunner(),
        )

    assert source.read_bytes() == b"video"


def test_highlights_refuse_an_output_that_is_the_source_under_another_case(
    tmp_path: Path,
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "VOD.mp4"  # the same file on a case-insensitive volume
    if not output.exists():  # case-sensitive filesystem: link the variant to the same file
        os.link(source, output)

    with pytest.raises(UnsupportedSourceError):
        render_highlights(
            HighlightsRequest(
                source=source,
                segments=[Segment("c001", 0.0, 1.0)],
                output=output,
                overwrite=True,
            ),
            runner=_NeverRunner(),
        )

    assert source.read_bytes() == b"video"


def test_highlights_do_not_case_fold_sharp_s_into_double_s(tmp_path: Path) -> None:
    source = tmp_path / "groß.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "GROSS.mp4"

    with _refused_only_if_same_file(output):
        render_highlights(
            HighlightsRequest(
                source=source,
                segments=[Segment("c001", 0.0, 1.0)],
                output=output,
                overwrite=True,
            ),
            runner=_NeverRunner(),
        )

    assert source.read_bytes() == b"video"
