"""Tests for facecam detection (#191) and how the stacked export uses it.

Frames are generated in the test: gameplay is a dark, blocky pattern that changes every frame,
the webcam overlay is a bright, steady box, and the "face" is a patch inside it that changes a
little from frame to frame. A fake face detector reports the known face box, so the tests pin
down the overlay search, the consistency checks and the fallbacks, not the Haar cascade.
"""

from collections.abc import Callable, Sequence
from pathlib import Path

import numpy as np
import pytest
from typer.testing import CliRunner

from autoclipper.cli import ExitCode, app
from autoclipper.export import clip as clip_module
from autoclipper.export import facecam as facecam_module
from autoclipper.export.clip import (
    ClipSpec,
    LayoutWarning,
    NoFacecamConfiguredError,
    render_clip,
)
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.export.face_model import to_bgr
from autoclipper.export.facecam import (
    FaceBox,
    FacecamCache,
    FacecamDetection,
    FacecamSample,
    FacecamStatus,
    FaceDetector,
    GrayFrame,
    Region,
    _border_run,  # pyright: ignore[reportPrivateUsage]
    _center_in,  # pyright: ignore[reportPrivateUsage]
    _coverage,  # pyright: ignore[reportPrivateUsage]
    _is_live,  # pyright: ignore[reportPrivateUsage]
    _keep_pending,  # pyright: ignore[reportPrivateUsage]
    _padded_corner_box,  # pyright: ignore[reportPrivateUsage]
    _search_vod,  # pyright: ignore[reportPrivateUsage]
    _Side,  # pyright: ignore[reportPrivateUsage]
    _side,  # pyright: ignore[reportPrivateUsage]
    _vod_files,  # pyright: ignore[reportPrivateUsage]
    _within_borders,  # pyright: ignore[reportPrivateUsage]
    detect_facecam,
    haar_face_detector,
    keep_detections_on_disk,
    locate_facecam,
    read_frames,
    read_gray_frame,
    read_gray_frames,
    sample_times,
)
from autoclipper.export.facecam_memory import FacecamMemory, FacecamObservation
from autoclipper.export.reframe import CenterCrop, StackedLayout, stacked_layout_from_region
from autoclipper.ffmpeg import (
    CommandResult,
    FFmpegCommand,
    FFmpegError,
    FFmpegExitError,
    ffmpeg_command,
    run_command,
)

WIDTH, HEIGHT = 640, 360
BOTTOM_LEFT_CAM: Region = (0.0, 0.6, 0.3, 0.4)
BOTTOM_LEFT_FACE: Region = (0.09, 0.64, 0.12, 0.2)


def _px(region: Region) -> FaceBox:
    x, y, w, h = region
    return (round(x * WIDTH), round(y * HEIGHT), round(w * WIDTH), round(h * HEIGHT))


def make_frames(
    *,
    count: int = 7,
    cam: Region | None = BOTTOM_LEFT_CAM,
    faces: Sequence[Region | None] | None = None,
    live: bool = True,
    seed: int = 7,
) -> tuple[list[GrayFrame], list[FaceBox | None]]:
    """`count` frames with a steady webcam box at `cam` and a face patch per frame.

    `faces` gives each frame's face (None: no face); by default the face sits at
    `BOTTOM_LEFT_FACE` in every frame. With `cam` None the whole frame is a steady camera.
    """
    rng = np.random.default_rng(seed)
    per_frame = list(faces) if faces is not None else [BOTTOM_LEFT_FACE] * count
    frames: list[GrayFrame] = []
    boxes: list[FaceBox | None] = []
    still_face = rng.integers(140, 255, size=(HEIGHT, WIDTH), dtype=np.uint8)
    for face in per_frame:
        if cam is None:
            frame = np.full((HEIGHT, WIDTH), 200, dtype=np.uint8)
        else:
            blocks = rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
            frame = np.kron(blocks, np.ones((40, 40), dtype=np.uint8))
            cx, cy, cw, ch = _px(cam)
            frame[cy : cy + ch, cx : cx + cw] = 200
        if face is not None:
            fx, fy, fw, fh = _px(face)
            patch = (
                still_face[fy : fy + fh, fx : fx + fw]
                if not live
                else rng.integers(140, 255, size=(fh, fw), dtype=np.uint8)
            )
            frame[fy : fy + fh, fx : fx + fw] = patch
            boxes.append((fx, fy, fw, fh))
        else:
            boxes.append(None)
        frames.append(frame)
    return frames, boxes


def fake_detector(frames: Sequence[GrayFrame], boxes: Sequence[FaceBox | None]) -> FaceDetector:
    """A face detector that reports each generated frame's known face box."""
    by_id = {id(frame): box for frame, box in zip(frames, boxes, strict=True)}

    def detect(frame: GrayFrame) -> list[FaceBox]:
        box = by_id[id(frame)]
        return [] if box is None else [box]

    return detect


def assert_region(actual: Region | None, expected: Region, tolerance: float = 0.01) -> None:
    assert actual is not None
    assert actual == pytest.approx(expected, abs=tolerance)


# --- locate_facecam ----------------------------------------------------------------------------


def test_a_steady_face_in_a_corner_overlay_is_found_with_the_overlay_box() -> None:
    frames, boxes = make_frames()

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "found"
    assert_region(found.region, BOTTOM_LEFT_CAM)
    assert_region(found.face, BOTTOM_LEFT_FACE)
    assert (found.frames, found.face_frames) == (7, 7)


def test_an_overlay_away_from_the_frame_edges_is_bounded_by_its_borders() -> None:
    cam: Region = (0.55, 0.1, 0.3, 0.45)
    face: Region = (0.64, 0.18, 0.12, 0.2)
    frames, boxes = make_frames(cam=cam, faces=[face] * 7)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "found"
    assert_region(found.region, cam)


def test_a_face_missed_in_a_couple_of_frames_is_still_found() -> None:
    faces = [BOTTOM_LEFT_FACE, None, BOTTOM_LEFT_FACE, BOTTOM_LEFT_FACE, None] + [
        BOTTOM_LEFT_FACE
    ] * 2
    frames, boxes = make_frames(faces=faces)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "found"
    assert found.face_frames == 5
    assert_region(found.region, BOTTOM_LEFT_CAM)


def test_no_face_is_not_found() -> None:
    frames, _ = make_frames(faces=[None] * 7)

    found = locate_facecam(frames, face_detector=lambda _frame: [])

    assert found.status == "not_found"
    assert found.region is None


def test_no_frames_is_not_found() -> None:
    assert locate_facecam([]).status == "not_found"


def test_a_face_that_moves_between_frames_is_inconsistent() -> None:
    positions = [(0.05 + 0.12 * i, 0.1 + 0.08 * (i % 3), 0.1, 0.18) for i in range(7)]
    frames, boxes = make_frames(cam=None, faces=positions)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "inconsistent"
    assert found.region is None


def test_a_face_in_only_some_frames_is_not_found() -> None:
    faces: list[Region | None] = [BOTTOM_LEFT_FACE, BOTTOM_LEFT_FACE] + [None] * 5
    frames, boxes = make_frames(faces=faces)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "not_found"
    assert found.face_frames == 2


def test_a_large_face_is_a_full_screen_camera() -> None:
    big_face: Region = (0.35, 0.15, 0.3, 0.5)
    frames, boxes = make_frames(cam=None, faces=[big_face] * 7)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "full_camera"
    assert found.region is None
    assert_region(found.face, big_face)


def test_a_small_steady_face_in_a_corner_without_a_border_gets_a_padded_corner_box() -> None:
    face: Region = (0.82, 0.68, 0.12, 0.2)
    frames, boxes = make_frames(cam=None, faces=[face] * 7)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "found_padded"
    # 3 face widths wide at 4:3, flush with the bottom-right corner.
    assert_region(found.region, (0.64, 0.52, 0.36, 0.48))
    assert found.region is not None
    x, y, w, h = found.region
    assert x <= face[0]
    assert y <= face[1]
    assert x + w >= face[0] + face[2]
    assert y + h >= face[1] + face[3]


@pytest.mark.parametrize(
    "face",
    [
        pytest.param((0.18, 0.80, 0.06, 0.10), id="bottom-left-far-from-the-side"),
        pytest.param((0.15, 0.80, 0.06, 0.10), id="bottom-left"),
        pytest.param((0.10, 0.82, 0.06, 0.10), id="bottom-left-close"),
        pytest.param((0.80, 0.05, 0.06, 0.10), id="top-right"),
        pytest.param((0.82, 0.12, 0.06, 0.10), id="top-right-far-from-the-top"),
        pytest.param((0.14, 0.11, 0.06, 0.10), id="top-left"),
        pytest.param((0.78, 0.80, 0.06, 0.10), id="bottom-right"),
    ],
)
def test_a_padded_corner_box_always_holds_a_small_face_with_a_margin(face: Region) -> None:
    box = _padded_corner_box(face, WIDTH, HEIGHT)

    assert isinstance(box, tuple)
    x, y, w, h = box
    fx, fy, fw, fh = face
    assert x <= fx - 0.4 * fw or x == 0.0
    assert y <= fy - 0.4 * fh or y == 0.0
    assert x + w >= fx + fw + 0.4 * fw or x + w == pytest.approx(1.0)
    assert y + h >= fy + fh + 0.4 * fh or y + h == pytest.approx(1.0)
    assert x >= 0.0
    assert y >= 0.0
    assert x + w <= 1.0 + 1e-9
    assert y + h <= 1.0 + 1e-9


def test_a_padded_box_that_would_be_too_large_is_not_found() -> None:
    # A large face in the top-left corner needs a box over a quarter of the frame.
    assert _padded_corner_box((0.02, 0.15, 0.2, 0.35), WIDTH, HEIGHT) == "too_large"
    assert _padded_corner_box((0.42, 0.3, 0.12, 0.2), WIDTH, HEIGHT) == "not_in_corner"


def test_a_small_webcam_docked_halfway_down_a_side_gets_a_box_flush_with_that_side() -> None:
    # A green-screen cutout halfway down the left edge (#301): no corner, but a facecam.
    face: Region = (0.07, 0.32, 0.065, 0.15)

    box = _padded_corner_box(face, WIDTH, HEIGHT)

    assert isinstance(box, tuple)
    x, y, _, h = box
    assert x == 0.0
    assert 0.0 < y < face[1]
    assert y + h > face[1] + face[3]
    assert y + h < 1.0


def test_a_larger_face_at_a_side_away_from_the_corners_is_the_camera() -> None:
    assert _padded_corner_box((0.05, 0.3, 0.14, 0.25), WIDTH, HEIGHT) == "not_in_corner"


def test_a_steady_face_without_an_overlay_box_is_a_full_screen_camera() -> None:
    face: Region = (0.42, 0.3, 0.12, 0.2)
    frames, boxes = make_frames(cam=None, faces=[face] * 7)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "full_camera"


def test_a_face_that_never_changes_is_a_picture_not_a_camera() -> None:
    frames, boxes = make_frames(live=False)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "not_found"
    assert "picture" in found.message


def test_the_haar_detector_runs_and_finds_nothing_in_a_flat_frame() -> None:
    assert haar_face_detector(np.full((HEIGHT, WIDTH), 90, dtype=np.uint8)) == []


# --- Frames, caching and detect_facecam ---------------------------------------------------------


def test_sample_times_spread_across_the_interval() -> None:
    assert sample_times(Interval(10.0, 24.0), 7) == pytest.approx([11, 13, 15, 17, 19, 21, 23])
    with pytest.raises(ValueError, match="at least 1"):
        sample_times(Interval(0.0, 1.0), 0)


class FrameRunner:
    """A fake FFmpeg runner that serves generated frames as raw gray or BGR output.

    The frame served for ``-ss t`` is frame ``int(t)`` (wrapping around), in the pixel format
    the command's filter asks for.
    """

    def __init__(self, frames: Sequence[GrayFrame]) -> None:
        self.frames = list(frames)
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        self.commands.append(command)
        time_s = float(command.args[command.args.index("-ss") + 1])
        frame = self.frames[int(time_s) % len(self.frames)]
        if any("format=bgr24" in arg for arg in command.args):
            frame = to_bgr(frame)
        return CommandResult(0, stdout=frame.tobytes())


def test_read_gray_frame_seeks_to_a_keyframe_and_scales_down(tmp_path: Path) -> None:
    frames, _ = make_frames(count=1)
    fake = FrameRunner(frames)

    frame = read_gray_frame(tmp_path / "vod.mp4", 3.25, runner=fake)

    assert frame is not None
    assert frame.shape == (HEIGHT, WIDTH)
    args = fake.commands[0].args
    assert "-noaccurate_seek" in args  # the first frame decoded is the keyframe
    assert "-skip_frame" not in args
    assert args[args.index("-ss") + 1] == "3.250"
    assert "scale=640:-2:flags=area,format=gray" in args


@pytest.mark.ffmpeg
@pytest.mark.parametrize("colour", [False, True], ids=["gray", "colour"])
def test_a_frame_is_read_from_its_own_moment_when_keyframes_decode_out_of_order(
    tmp_path: Path, colour: bool
) -> None:
    """In H.264 with open GOPs, skipping to keyframes handed out one from seconds away."""
    video = tmp_path / "open-gop.mp4"
    # Each second is six gray levels brighter than the one before, with a keyframe every 2 s.
    picture = "nullsrc=s=640x360:r=10:d=30,geq=lum='20+6*floor(N/10)':cb=128:cr=128,format=yuv420p"
    command = ffmpeg_command(
        *("-f", "lavfi", "-i", picture),
        *("-c:v", "libx264", "-preset", "fast", "-g", "20", "-sc_threshold", "0"),
        *("-x264-params", "open-gop=1"),
        video,
    )
    run_command(command, timeout_s=60.0)
    times = [1.5, 5.5, 9.5, 13.5, 17.5, 21.5, 25.5]

    frames = (
        [frame[:, :, 0] for _, frame in read_frames(video, times)]
        if colour
        else read_gray_frames(video, times)
    )

    # Luma 20-200 is stretched to the full range on its way to gray or BGR.
    seconds = [(float(frame.mean()) * 219 / 255 + 16 - 20) / 6 for frame in frames]
    assert len(seconds) == len(times)
    for time_s, second in zip(times, seconds, strict=True):
        assert time_s - 2.6 <= second <= time_s


def test_read_gray_frame_past_the_end_is_none(tmp_path: Path) -> None:
    def empty(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        return CommandResult(0, stdout=b"")

    assert read_gray_frame(tmp_path / "vod.mp4", 99.0, runner=empty) is None


def test_detect_facecam_reads_frames_once_and_caches_on_disk(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    frames, boxes = make_frames()
    fake = FrameRunner(frames)
    face_for = {to_bgr(frame).tobytes(): box for frame, box in zip(frames, boxes, strict=True)}

    def detector(frame: GrayFrame) -> list[FaceBox]:
        box = face_for[frame.tobytes()]
        return [] if box is None else [box]

    interval = Interval(0.0, 7.0)
    cache_dir = tmp_path / "cache"
    first = detect_facecam(
        source, interval, cache=FacecamCache(cache_dir), face_detector=detector, runner=fake
    )
    assert first.status == "found"
    assert len(fake.commands) == 7

    again = detect_facecam(
        source, interval, cache=FacecamCache(cache_dir), face_detector=detector, runner=fake
    )
    assert again == first
    assert len(fake.commands) == 7  # served from the JSON on disk by a fresh cache

    detect_facecam(
        source,
        Interval(10.0, 17.0),
        cache=FacecamCache(cache_dir),
        face_detector=detector,
        runner=fake,
    )
    assert len(fake.commands) == 14  # another interval is detected again


def test_a_broken_cache_entry_is_a_miss(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    cache = FacecamCache(tmp_path / "cache")
    key = FacecamCache.key(source, Interval(0.0, 5.0), 7)
    (tmp_path / "cache").mkdir()
    (tmp_path / "cache" / f"{key}.json").write_text("{not json", encoding="utf-8")

    assert cache.get(key) is None


def test_detections_round_trip_through_json() -> None:
    detection = FacecamDetection("found", (0.0, 0.6, 0.3, 0.4), (0.1, 0.6, 0.1, 0.2), 7, 6, "ok")

    assert FacecamDetection.from_json(detection.to_json()) == detection


# --- The stacked export's precedence ------------------------------------------------------------


PRESET = stacked_layout_from_region((0.76, 0.04, 0.22, 0.28), facecam_fraction=0.38)


def _detection(status: FacecamStatus, region: Region | None = None) -> FacecamDetection:
    return FacecamDetection(status, region, None, 7, 7 if region else 0, f"{status} for the test")


@pytest.fixture
def rendered(monkeypatch: pytest.MonkeyPatch) -> list[ExportRequest]:
    """Capture the requests `render_clip` would encode, without running FFmpeg."""
    requests: list[ExportRequest] = []

    def fake_export(request: ExportRequest, **_: object) -> object:
        requests.append(request)
        return request

    monkeypatch.setattr(clip_module, "export_clip", fake_export)
    return requests


def _render(
    tmp_path: Path,
    rendered: list[ExportRequest],
    detector: Callable[[Path, Interval], FacecamDetection],
    *,
    warnings: list[str] | None = None,
    facecam_region: Region | None = None,
    stacked_layout: StackedLayout | None = None,
    stacked_fallback: StackedLayout | None = None,
    detect_facecam: bool = True,
) -> object:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(
        source,
        Interval(10.0, 40.0),
        tmp_path / "out.mp4",
        layout="stacked",
        stacked_layout=stacked_layout,
        stacked_fallback=stacked_fallback,
        detect_facecam=detect_facecam,
    )
    render_clip(
        spec,
        facecam_region=facecam_region,
        facecam_detector=detector,
        on_warning=None if warnings is None else (lambda w: warnings.append(w.message)),
    )
    return rendered[-1].layout


def _never(_source: Path, _interval: Interval) -> FacecamDetection:
    raise AssertionError("detection must not run")


def test_an_explicit_layout_or_region_skips_detection(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    assert _render(tmp_path, rendered, _never, stacked_layout=PRESET) == PRESET
    layout = _render(tmp_path, rendered, _never, facecam_region=(0.0, 0.0, 0.25, 0.3))
    assert isinstance(layout, StackedLayout)
    assert layout.facecam.width == pytest.approx(0.25)


def test_a_detected_facecam_beats_the_channel_preset(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    calls: list[Interval] = []

    def detector(_source: Path, interval: Interval) -> FacecamDetection:
        calls.append(interval)
        return _detection("found", BOTTOM_LEFT_CAM)

    layout = _render(tmp_path, rendered, detector, stacked_fallback=PRESET)

    assert calls == [Interval(10.0, 40.0)]
    assert isinstance(layout, StackedLayout)
    assert (layout.facecam.x, layout.facecam.y) == pytest.approx((0.0, 0.6))
    assert layout.facecam_fraction == pytest.approx(PRESET.facecam_fraction)


def test_a_detected_facecam_carries_its_face_to_the_layout(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    found = FacecamDetection("found", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE, 7, 7, "found")
    padded = _padded((0.82, 0.68, 0.12, 0.2))

    layout = _render(tmp_path, rendered, lambda *_: found, stacked_fallback=PRESET)
    estimated = _render(tmp_path, rendered, lambda *_: padded)

    assert isinstance(layout, StackedLayout)
    assert layout.face == BOTTOM_LEFT_FACE
    assert isinstance(estimated, StackedLayout)
    assert estimated.face == (0.82, 0.68, 0.12, 0.2)


def test_a_preset_or_explicit_region_has_no_face(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    explicit = _render(tmp_path, rendered, _never, facecam_region=(0.0, 0.0, 0.25, 0.3))
    preset = _render(
        tmp_path, rendered, lambda *_: _detection("not_found"), stacked_fallback=PRESET
    )

    assert isinstance(explicit, StackedLayout)
    assert explicit.face is None
    assert preset == PRESET
    assert PRESET.face is None


def test_without_a_face_the_channel_preset_is_used_with_a_warning(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    warnings: list[str] = []

    layout = _render(
        tmp_path,
        rendered,
        lambda *_: _detection("not_found"),
        warnings=warnings,
        stacked_fallback=PRESET,
    )

    assert layout == PRESET
    assert len(warnings) == 1
    assert "preset" in warnings[0]


@pytest.mark.parametrize("status", ["not_found", "inconsistent", "full_camera"])
def test_without_a_face_or_preset_the_clip_is_center_cropped_with_a_warning(
    tmp_path: Path, rendered: list[ExportRequest], status: FacecamStatus
) -> None:
    warnings: list[str] = []

    layout = _render(tmp_path, rendered, lambda *_: _detection(status), warnings=warnings)

    assert isinstance(layout, CenterCrop)
    assert len(warnings) == 1
    assert "center_crop" in warnings[0]


def test_a_full_screen_camera_ignores_the_preset(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _render(
        tmp_path, rendered, lambda *_: _detection("full_camera"), stacked_fallback=PRESET
    )

    assert isinstance(layout, CenterCrop)


def _padded(face: Region) -> FacecamDetection:
    return FacecamDetection("found_padded", (0.64, 0.52, 0.36, 0.48), face, 7, 7, "padded")


def test_a_padded_box_loses_to_a_preset_that_holds_the_face(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    # PRESET's facecam is the top-right corner (0.76, 0.04, 0.22, 0.28).
    in_preset = _padded((0.82, 0.08, 0.1, 0.18))

    layout = _render(tmp_path, rendered, lambda *_: in_preset, stacked_fallback=PRESET)

    assert isinstance(layout, StackedLayout)
    assert layout.facecam == PRESET.facecam
    assert layout.gameplay == PRESET.gameplay
    assert layout.facecam_fraction == PRESET.facecam_fraction
    # The detected face comes along, so the preset's pane is trimmed around it.
    assert layout.face == in_preset.face


def test_a_padded_box_beats_a_preset_elsewhere_with_a_warning(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    warnings: list[str] = []
    bottom_right = _padded((0.82, 0.68, 0.12, 0.2))

    layout = _render(
        tmp_path, rendered, lambda *_: bottom_right, warnings=warnings, stacked_fallback=PRESET
    )

    assert isinstance(layout, StackedLayout)
    assert (layout.facecam.x, layout.facecam.y) == pytest.approx((0.64, 0.52))
    assert "isn't in the channel's stacked_layout preset" in warnings[0]


def test_without_a_preset_the_padded_box_is_used_with_a_warning(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    warnings: list[str] = []
    padded = _detection("found_padded", (0.64, 0.52, 0.36, 0.48))

    layout = _render(tmp_path, rendered, lambda *_: padded, warnings=warnings)

    assert isinstance(layout, StackedLayout)
    assert (layout.facecam.x, layout.facecam.y) == pytest.approx((0.64, 0.52))
    assert len(warnings) == 1
    assert "estimate" in warnings[0]


def _raise(exc: BaseException) -> Callable[[Path, Interval], FacecamDetection]:
    def detector(_source: Path, _interval: Interval) -> FacecamDetection:
        raise exc

    return detector


@pytest.mark.parametrize(
    "error",
    [
        pytest.param(FFmpegExitError(FFmpegCommand(("ffmpeg",)), 1, b"bad frame"), id="ffmpeg"),
        pytest.param(RuntimeError("couldn't load the face cascade"), id="cascade"),
        pytest.param(ImportError("No module named 'cv2'"), id="no-opencv"),
        pytest.param(FileNotFoundError("vod.mp4"), id="file-gone"),
    ],
)
def test_a_failing_detector_never_fails_the_render(
    tmp_path: Path, rendered: list[ExportRequest], error: Exception
) -> None:
    warnings: list[str] = []
    layout = _render(tmp_path, rendered, _raise(error), warnings=warnings, stacked_fallback=PRESET)
    assert layout == PRESET
    assert "facecam detection failed" in warnings[0]

    assert isinstance(_render(tmp_path, rendered, _raise(error)), CenterCrop)


def test_only_a_detection_error_is_flagged_as_failed(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(source, Interval(0.0, 5.0), tmp_path / "out.mp4", layout="stacked")
    seen: list[LayoutWarning] = []

    render_clip(spec, facecam_detector=_raise(RuntimeError("boom")), on_warning=seen.append)
    render_clip(spec, facecam_detector=lambda *_: _detection("not_found"), on_warning=seen.append)

    assert [w.detection_failed for w in seen] == [True, False]


@pytest.mark.parametrize(
    ("detection", "preset", "effective", "note_part"),
    [
        pytest.param(_detection("not_found"), None, "center_crop", "center crop", id="none"),
        pytest.param(
            _detection("full_camera"), PRESET, "center_crop", "camera fills", id="full-camera"
        ),
        pytest.param(_detection("not_found"), PRESET, "stacked", "saved facecam", id="preset"),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT_CAM), None, "stacked", "estimated", id="guess"
        ),
    ],
)
def test_a_fallback_reports_the_layout_rendered_and_a_note_for_people(
    tmp_path: Path,
    rendered: list[ExportRequest],
    detection: FacecamDetection,
    preset: StackedLayout | None,
    effective: str,
    note_part: str,
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(
        source,
        Interval(0.0, 5.0),
        tmp_path / "out.mp4",
        layout="stacked",
        stacked_fallback=preset,
    )
    seen: list[LayoutWarning] = []

    render_clip(spec, facecam_detector=lambda *_: detection, on_warning=seen.append)

    # One short sentence for the clip editor (#218), not the detector's log detail.
    assert [w.effective_layout for w in seen] == [effective]
    assert note_part in seen[0].note
    assert "stacked_layout" not in seen[0].note


def test_a_detected_facecam_reports_no_fallback(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(source, Interval(0.0, 5.0), tmp_path / "out.mp4", layout="stacked")
    seen: list[LayoutWarning] = []

    render_clip(
        spec,
        facecam_detector=lambda *_: _detection("found", BOTTOM_LEFT_CAM),
        on_warning=seen.append,
    )

    assert seen == []


def test_with_detection_off_the_preset_is_used_or_the_layout_refused(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    assert (
        _render(tmp_path, rendered, _never, detect_facecam=False, stacked_fallback=PRESET) == PRESET
    )
    with pytest.raises(NoFacecamConfiguredError):
        _render(tmp_path, rendered, _never, detect_facecam=False)


def test_the_export_command_falls_back_to_center_crop_without_a_facecam(
    make_test_media: Callable[..., Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))
    from autoclipper.config import get_settings

    get_settings.cache_clear()
    try:
        video = make_test_media("vod.mp4", duration_s=4.0)
        result = CliRunner().invoke(
            app,
            ["export", str(video), "--start", "0.5", "--end", "3", "--layout", "stacked"],
        )
    finally:
        get_settings.cache_clear()

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "Warning: no facecam detected" in result.output
    assert "center_crop" in result.output
    assert list((tmp_path / "artifacts" / "cache" / "facecam").glob("*.json"))


# --- Coverage: malformed JSON, frame readers, internal helpers and cache -------------------------


@pytest.mark.parametrize(
    ("data", "error", "match"),
    [
        pytest.param(
            ["not", "an", "object"], TypeError, "sample must be an object", id="not-object"
        ),
        pytest.param(
            {"time_s": 1.0, "state": "elsewhere"}, ValueError, "bad sample state", id="bad-state"
        ),
        pytest.param(
            {"time_s": 1.0, "state": "no_face", "motion": "nope"},
            TypeError,
            "motion must be a list",
            id="motion-not-list",
        ),
        pytest.param(
            {"time_s": 1.0, "state": "facecam", "face": [0.1, 0.2]},
            ValueError,
            "bad region",
            id="bad-face-region",
        ),
    ],
)
def test_malformed_samples_are_rejected(data: object, error: type[Exception], match: str) -> None:
    with pytest.raises(error, match=match):
        FacecamSample.from_json(data)


def test_a_sample_without_a_face_or_motion_reads_back() -> None:
    sample = FacecamSample.from_json({"time_s": 1.5, "state": "no_face"})

    assert sample == FacecamSample(1.5, "no_face")


@pytest.mark.parametrize(
    ("data", "error", "match"),
    [
        pytest.param(
            {"status": "gone", "frames": 7, "face_frames": 0},
            ValueError,
            "bad status",
            id="bad-status",
        ),
        pytest.param(
            {"status": "not_found", "frames": "7", "face_frames": 0},
            ValueError,
            "bad frame counts",
            id="bad-frame-counts",
        ),
        pytest.param(
            {"status": "not_found", "frames": 7, "face_frames": 0, "samples": "bad"},
            TypeError,
            "samples must be a list",
            id="samples-not-list",
        ),
        pytest.param(
            {"status": "not_found", "frames": 7, "face_frames": 0, "origin": "elsewhere"},
            ValueError,
            "bad origin",
            id="bad-origin",
        ),
    ],
)
def test_malformed_detections_are_rejected(
    data: dict[str, object], error: type[Exception], match: str
) -> None:
    with pytest.raises(error, match=match):
        FacecamDetection.from_json(data)


def test_a_missing_haar_cascade_file_is_a_clear_error(monkeypatch: pytest.MonkeyPatch) -> None:
    import cv2

    class EmptyCascade:
        def empty(self) -> bool:
            return True

    monkeypatch.setattr(facecam_module, "_cascade", None)
    monkeypatch.setattr(cv2, "CascadeClassifier", lambda _path: EmptyCascade())

    with pytest.raises(RuntimeError, match="couldn't load the face cascade"):
        haar_face_detector(np.zeros((20, 20), dtype=np.uint8))


def test_the_haar_cascade_is_loaded_once_and_reused(monkeypatch: pytest.MonkeyPatch) -> None:
    import cv2

    class FakeCascade:
        def __init__(self) -> None:
            self.calls = 0

        def empty(self) -> bool:
            return False

        def detectMultiScale(self, frame: GrayFrame, **kwargs: object) -> np.ndarray:
            self.calls += 1
            return np.array([[1, 2, 3, 4]])

    cascade = FakeCascade()
    monkeypatch.setattr(facecam_module, "_cascade", cascade)
    monkeypatch.setattr(cv2, "CascadeClassifier", FakeCascade)
    frame = np.zeros((20, 20), dtype=np.uint8)

    assert haar_face_detector(frame) == [(1, 2, 3, 4)]
    assert haar_face_detector(frame) == [(1, 2, 3, 4)]
    assert cascade.calls == 2


def test_read_gray_frames_skips_missing_frames_and_rejects_mixed_sizes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frame = np.zeros((4, 6), dtype=np.uint8)
    calls: list[float] = []

    def fake(
        source: Path, time_s: float, *, width: int = 640, runner: object = None
    ) -> GrayFrame | None:
        calls.append(time_s)
        return None if time_s == 2.0 else frame

    monkeypatch.setattr(facecam_module, "read_gray_frame", fake)
    frames = read_gray_frames(tmp_path / "vod.mp4", [0.0, 1.0, 2.0])

    assert frames == [frame, frame]
    assert sorted(calls) == [0.0, 1.0, 2.0]

    def mixed(source: Path, time_s: float, *, width: int = 640, runner: object = None) -> GrayFrame:
        return frame if time_s == 0.0 else np.zeros((5, 6), dtype=np.uint8)

    monkeypatch.setattr(facecam_module, "read_gray_frame", mixed)
    with pytest.raises(FFmpegError, match="different sizes"):
        read_gray_frames(tmp_path / "vod.mp4", [0.0, 1.0])


def test_read_frames_rejects_frames_of_different_sizes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def mixed(
        source: Path, time_s: float, *, width: int = 640, runner: object = None
    ) -> np.ndarray:
        return np.zeros((4, 6, 3) if time_s == 0.0 else (5, 6, 3), dtype=np.uint8)

    monkeypatch.setattr(facecam_module, "read_frame", mixed)

    with pytest.raises(FFmpegError, match="different sizes"):
        read_frames(tmp_path / "vod.mp4", [0.0, 1.0])


def test_a_close_border_around_the_face_is_skipped_for_the_overlay_farther_out() -> None:
    rng = np.random.default_rng(11)
    cam: Region = (0.0, 0.45, 0.35, 0.55)
    face: Region = (0.1, 0.6, 0.08, 0.14)
    frames: list[GrayFrame] = []
    boxes: list[FaceBox | None] = []
    fx, fy, fw, fh = _px(face)
    for _ in range(7):
        blocks = rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
        frame: GrayFrame = np.kron(blocks, np.ones((40, 40), dtype=np.uint8))
        cx, cy, cw, ch = _px(cam)
        frame[cy : cy + ch, cx : cx + cw] = 200
        # Two dark bars hug the face's sides, so the first edges found around it are too
        # close together for a webcam box; the outer border is found farther out instead.
        frame[cy : cy + ch, fx - 6 : fx - 2] = 0
        frame[cy : cy + ch, fx + fw + 2 : fx + fw + 6] = 0
        frame[fy : fy + fh, fx : fx + fw] = rng.integers(140, 255, size=(fh, fw), dtype=np.uint8)
        frames.append(frame)
        boxes.append((fx, fy, fw, fh))

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "found"
    assert found.region is not None
    x, y, w, h = found.region
    assert x <= face[0]  # the box still holds the face
    assert y == pytest.approx(cam[1], abs=0.01)
    assert h == pytest.approx(cam[3], abs=0.01)
    assert x + w == pytest.approx(cam[0] + cam[2], abs=0.01)  # the outer webcam border


def test_an_overlay_border_around_a_box_larger_than_an_overlay_is_full_camera() -> None:
    cam: Region = (0.0, 0.0, 0.6, 0.6)
    face: Region = (0.25, 0.2, 0.12, 0.2)
    frames, boxes = make_frames(cam=cam, faces=[face] * 7)

    found = locate_facecam(frames, face_detector=fake_detector(frames, boxes))

    assert found.status == "full_camera"
    assert found.region is None
    assert "isn't an overlay" in found.message


def test_a_live_check_needs_two_frames_and_a_face_area() -> None:
    frame = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)

    assert not _is_live([frame], [(10, 10, 50, 50)])
    assert not _is_live([frame, frame], [(10, 10, 0, 0)])


def test_coverage_is_zero_outside_the_frame() -> None:
    edges = np.zeros((10, 10), dtype=np.float32)

    assert _coverage(edges, 5.0, (8, 8)) == 0.0
    assert _coverage(edges, 20.0, (0, 10)) == 0.0


def test_a_tiny_edge_search_falls_back_to_the_padded_side() -> None:
    edges = np.zeros((100, 100), dtype=np.float32)

    side = _side(
        edges,
        face_edge=50.0,
        face_size=1.0,
        face_span=(20, 40),
        limit=100,
        direction=-1,
        start=0.1,
    )

    assert side.kind == "pad"
    assert side.position == pytest.approx(49.0)


def test_a_border_run_outside_the_edges_or_missing_at_the_middle_is_none() -> None:
    edges = np.zeros((20, 10), dtype=np.float32)

    assert _border_run(edges, 50.0, (0, 20)) is None
    assert _border_run(edges, 5.0, (0, 20)) is None
    assert _border_run(edges, 5.0, (100, 110)) is None


def test_within_borders_ignores_sides_without_a_run() -> None:
    edges = np.zeros((50, 50), dtype=np.float32)
    side = _Side(25.0, "edge", (0.0, "frame"))
    near = _Side(10.0, "pad", (10.0, "pad"))
    far = _Side(40.0, "pad", (40.0, "pad"))

    assert _within_borders(edges, edges, (side, side), near, far, (10, 20), (10, 20), 50) == (
        near,
        far,
    )


def test_within_borders_moves_a_near_side_in_to_a_corner() -> None:
    side_edges = np.zeros((100, 100), dtype=np.float32)
    side_edges[10:100, 50] = 100.0
    cross_edges = np.zeros((100, 100), dtype=np.float32)
    cross_edges[20:80, 10] = 100.0
    side = _Side(50.0, "edge", (0.0, "frame"))
    near = _Side(5.0, "edge", (5.0, "pad"))
    far = _Side(90.0, "pad", (90.0, "pad"))

    moved_near, moved_far = _within_borders(
        side_edges, cross_edges, (side, side), near, far, (40, 60), (20, 80), 100
    )

    assert (moved_near.position, moved_near.kind) == (10.0, "edge")
    assert moved_far is far


def test_center_in_uses_a_small_slack() -> None:
    region = (0.2, 0.2, 0.3, 0.4)

    assert _center_in((0.3, 0.3, 0.1, 0.1), region)
    assert not _center_in((0.0, 0.0, 0.1, 0.1), region)


def test_vod_files_lists_only_segment_files_in_order(tmp_path: Path) -> None:
    folder = tmp_path / "video" / "123"
    folder.mkdir(parents=True)
    source = folder / "segment-100-200.mp4"
    source.write_bytes(b"x")
    other = folder / "segment-0-50.mp4"
    other.write_bytes(b"y")
    (folder / "notes.txt").write_text("x", encoding="utf-8")
    (folder / "segment-50-100.mp4").mkdir()

    assert _vod_files(source) == [(other, 50.0), (source, 100.0)]


def test_vod_files_of_a_missing_segment_folder_falls_back_to_the_source(tmp_path: Path) -> None:
    source = tmp_path / "missing" / "video" / "123" / "segment-0-10.mp4"

    assert _vod_files(source) == [(source, None)]


def test_a_vod_search_without_a_vod_or_memory_is_skipped(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"

    def detector(_frame: GrayFrame) -> list[FaceBox]:
        return []

    memory = FacecamMemory(tmp_path / "memory")
    assert _search_vod(None, "123", None, source, detector, None, None) is None
    assert _search_vod(memory, None, None, source, detector, None, None) is None
    assert _search_vod(memory, "", None, source, detector, None, None) is None


def test_the_in_memory_cache_keeps_only_the_most_recent_detections() -> None:
    cache = FacecamCache(max_entries=2)
    detections = {
        key: FacecamDetection("not_found", None, None, 7, 0, key) for key in ("a", "b", "c")
    }

    for key, detection in detections.items():
        cache.put(key, detection)

    assert cache.get("a") is None
    assert cache.get("b") == detections["b"]
    assert cache.get("c") == detections["c"]


def test_a_cache_write_failure_is_logged_and_keeps_the_entry_in_memory(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    blocked = tmp_path / "blocked"
    blocked.write_text("not a directory", encoding="utf-8")
    cache = FacecamCache(blocked)
    detection = FacecamDetection("not_found", None, None, 7, 0, "none")

    with caplog.at_level(logging.WARNING, logger="autoclipper.export.facecam"):
        cache.put("entry", detection)

    assert cache.get("entry") == detection
    assert any("couldn't write facecam cache entry" in r.getMessage() for r in caplog.records)


def test_the_process_cache_can_be_pointed_at_a_folder(tmp_path: Path) -> None:
    old = facecam_module._DEFAULT_CACHE.directory  # pyright: ignore[reportPrivateUsage]
    try:
        keep_detections_on_disk(tmp_path)
        assert facecam_module._DEFAULT_CACHE.directory == tmp_path  # pyright: ignore[reportPrivateUsage]
    finally:
        keep_detections_on_disk(old)


def test_pending_sightings_beyond_the_limit_drop_the_oldest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from collections import OrderedDict

    monkeypatch.setattr(facecam_module, "_PENDING", OrderedDict())
    monkeypatch.setattr(facecam_module, "_MAX_PENDING", 2)
    store = FacecamMemory(tmp_path / "memory")
    results = FacecamCache()
    observation = FacecamObservation(TOP_RIGHT, None, "found", 3.0)

    for key in ("k1", "k2", "k3"):
        _keep_pending(key, store, "v", None, observation, results)

    assert list(facecam_module._PENDING) == ["k2", "k3"]  # pyright: ignore[reportPrivateUsage]


TOP_RIGHT = (0.74, 0.0, 0.26, 0.45)
