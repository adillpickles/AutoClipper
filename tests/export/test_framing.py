"""Tests for per-part framing and the action focus (#301)."""

from collections.abc import Sequence
from itertools import pairwise

import numpy as np
import pytest

from autoclipper.export.cut import Interval
from autoclipper.export.facecam import (
    MOTION_COLUMNS,
    MOTION_ROWS,
    FacecamDetection,
    FacecamSample,
    FacecamStatus,
    Region,
    SampleState,
)
from autoclipper.export.framing import (
    MAX_CAMERA_PARTS,
    MAX_PARTS,
    ClipFraming,
    FramedPart,
    action_focus,
    part_crops,
    plan_parts,
)
from autoclipper.export.reframe import (
    CenterCrop,
    LayoutPart,
    ReframePlan,
    StackedLayout,
    StackedReframePlan,
    TimedLayout,
    plan_reframe,
    stacked_layout_from_region,
)

CAM: Region = (0.74, 0.0, 0.26, 0.45)
FACE: Region = (0.83, 0.08, 0.05, 0.09)
FACECAM = stacked_layout_from_region(CAM, face=FACE)
SPACING_S = 2.5
LETTERS: dict[str, SampleState] = {"F": "facecam", "C": "full_camera", "-": "no_face"}


def _motion(columns: Sequence[float] | None = None) -> tuple[float, ...]:
    """A motion grid with the same change in every row: one value per column (default 0)."""
    row = list(columns) if columns is not None else [0.0] * MOTION_COLUMNS
    assert len(row) == MOTION_COLUMNS
    return tuple(float(v) for v in np.tile(row, MOTION_ROWS))


def detection(
    states: str,
    *,
    status: FacecamStatus = "found",
    start_s: float = 0.0,
    faces: dict[str, Region] | None = None,
    motion: tuple[float, ...] | None = None,
) -> tuple[FacecamDetection, Interval]:
    """A detection whose samples have `states` (F, C, -), 2.5 s apart from `start_s`."""
    face_for = {"F": FACE, "C": (0.4, 0.3, 0.15, 0.3), **(faces or {})}
    samples = tuple(
        FacecamSample(
            start_s + SPACING_S * (i + 0.5),
            LETTERS[letter],
            face_for.get(letter),
            _motion() if motion is None else motion,
        )
        for i, letter in enumerate(states)
    )
    region = CAM if status in ("found", "found_padded") else None
    found = FacecamDetection(status, region, FACE, len(states), len(states), "test", samples)
    return found, Interval(start_s, start_s + SPACING_S * len(states))


def kinds(parts: Sequence[FramedPart]) -> list[str]:
    return [part.kind for part in parts]


# --- Parts -------------------------------------------------------------------------------------


def test_a_facecam_on_screen_all_through_is_one_stacked_part() -> None:
    found, interval = detection("FFFFFFF")

    parts = plan_parts(found, interval, FACECAM)

    assert kinds(parts) == ["facecam"]
    assert isinstance(parts[0].layout, StackedLayout)
    assert parts[0].layout.facecam == FACECAM.facecam
    assert (parts[0].start_s, parts[0].end_s) == (interval.start_s, interval.end_s)


def test_a_full_screened_webcam_gets_its_own_part_centered_on_the_streamer() -> None:
    found, interval = detection("FFFFCCCCCC", start_s=100.0)

    parts = plan_parts(found, interval, FACECAM)

    assert kinds(parts) == ["facecam", "full_camera"]
    # The change sits halfway between the last facecam sample and the first full-camera one.
    assert parts[0].end_s == parts[1].start_s == pytest.approx(100.0 + 2.5 * 4)
    assert parts[1].end_s == interval.end_s
    assert isinstance(parts[1].layout, CenterCrop)
    assert parts[1].layout.focus == parts[1].focus == pytest.approx(0.475)


def test_a_lone_missed_sample_doesnt_change_the_framing() -> None:
    found, interval = detection("FFF-FFF")

    assert kinds(plan_parts(found, interval, FACECAM)) == ["facecam"]


def test_a_short_gap_between_two_parts_framed_alike_is_bridged() -> None:
    # Two samples (5 s) without a face between facecam parts: not long enough to switch.
    found, interval = detection("FFFF--FFFF")
    camera, camera_interval = detection("CCCC--CCCC", status="full_camera")

    assert kinds(plan_parts(found, interval, FACECAM)) == ["facecam"]
    assert kinds(plan_parts(camera, camera_interval, None)) == ["full_camera"]


def test_a_long_gap_falls_back_for_that_part_only() -> None:
    found, interval = detection("FFFF----FFFF")

    parts = plan_parts(found, interval, FACECAM)

    assert kinds(parts) == ["facecam", "gameplay", "facecam"]
    assert isinstance(parts[1].layout, CenterCrop)
    assert parts[1].end_s - parts[1].start_s == pytest.approx(10.0)


def test_a_short_part_at_the_end_joins_its_neighbour() -> None:
    found, interval = detection("FFFFFFF-")

    assert kinds(plan_parts(found, interval, FACECAM)) == ["facecam"]


def test_parts_flipping_back_and_forth_are_merged_down_to_the_limit() -> None:
    found, interval = detection("FFFF----" * 6)

    parts = plan_parts(found, interval, FACECAM)

    assert len(parts) <= MAX_PARTS
    assert parts[0].start_s == interval.start_s
    assert parts[-1].end_s == interval.end_s
    assert all(a.end_s == b.start_s for a, b in pairwise(parts))


def test_without_a_facecam_no_part_shows_one() -> None:
    found, interval = detection("FFFFCCCC", status="not_found")

    parts = plan_parts(found, interval, None)

    assert kinds(parts) == ["gameplay", "full_camera"]


def test_a_hand_held_camera_is_one_gameplay_part() -> None:
    found, interval = detection("-------", status="not_found")

    parts = plan_parts(found, interval, None)

    assert kinds(parts) == ["gameplay"]
    assert parts[0].layout == CenterCrop()


def test_without_splitting_the_clip_is_one_part() -> None:
    found, interval = detection("FFFFCCCCCC")
    camera, _ = detection("CCCCCCC", status="full_camera")

    assert kinds(plan_parts(found, interval, FACECAM, split=False)) == ["facecam"]
    assert kinds(plan_parts(camera, interval, None, split=False)) == ["full_camera"]
    assert kinds(plan_parts(None, interval, FACECAM)) == ["facecam"]
    assert kinds(plan_parts(None, interval, None)) == ["gameplay"]


def test_each_facecam_part_trims_around_its_own_face() -> None:
    lean: Region = (0.8, 0.1, 0.05, 0.09)
    found, interval = detection("FFFFFFF", faces={"F": lean})

    parts = plan_parts(found, interval, FACECAM)

    layout = parts[0].layout
    assert isinstance(layout, StackedLayout)
    assert layout.face == pytest.approx(lean)


def test_a_detection_without_samples_frames_the_whole_clip() -> None:
    found = FacecamDetection("found", CAM, FACE, 7, 7, "from a fake detector")

    parts = plan_parts(found, Interval(0.0, 10.0), FACECAM)

    assert kinds(parts) == ["facecam"]
    assert parts[0].layout == FACECAM  # no motion known: the pane stays centered


# --- Focus -------------------------------------------------------------------------------------


def _left_action() -> tuple[float, ...]:
    return _motion([40.0] * 5 + [2.0] * 11)


def test_the_crop_follows_the_action_when_it_isnt_in_the_center() -> None:
    samples = [FacecamSample(1.0, "no_face", None, _left_action())] * 3

    focus = action_focus(samples, 0.32)

    assert focus is not None
    assert focus < 0.35


def test_action_spread_evenly_keeps_the_crop_centered() -> None:
    samples = [FacecamSample(1.0, "no_face", None, _motion([20.0] * MOTION_COLUMNS))] * 3

    assert action_focus(samples, 0.32) is None


def test_a_still_picture_keeps_the_crop_centered() -> None:
    samples = [FacecamSample(1.0, "no_face", None, _motion([0.5] * MOTION_COLUMNS))] * 3

    assert action_focus(samples, 0.32) is None
    assert action_focus([FacecamSample(1.0, "no_face")], 0.32) is None
    assert action_focus(samples, 1.0) is None


def test_the_facecams_own_motion_isnt_action() -> None:
    # Only the facecam's columns change, in its rows: that's the streamer, not the action.
    grid = np.zeros((MOTION_ROWS, MOTION_COLUMNS))
    grid[:4, 12:] = 60.0
    samples = [FacecamSample(1.0, "facecam", FACE, tuple(grid.flatten()))] * 3

    assert action_focus(samples, 0.32) is not None
    assert action_focus(samples, 0.32, exclude=CAM) is None


def test_the_focus_moves_the_stacked_gameplay_pane() -> None:
    found, interval = detection("FFFFFFF", motion=_left_action())

    parts = plan_parts(found, interval, FACECAM)

    layout = parts[0].layout
    assert isinstance(layout, StackedLayout)
    assert layout.gameplay_focus is not None
    assert layout.gameplay_focus < 0.4


# --- The framing as a whole --------------------------------------------------------------------


def _framing(parts: Sequence[FramedPart], **kwargs: object) -> ClipFraming:
    return ClipFraming(tuple(parts), **kwargs)  # pyright: ignore[reportArgumentType]


def test_parts_become_a_timed_layout_in_clip_time() -> None:
    found, interval = detection("FFFFCCCCCC", start_s=100.0)
    framing = _framing(plan_parts(found, interval, FACECAM))

    layout = framing.layout(interval)

    assert isinstance(layout, TimedLayout)
    assert [(p.start_s, p.end_s) for p in layout.parts] == pytest.approx(
        [(0.0, 10.0), (10.0, 25.0)]
    )
    assert isinstance(layout.parts[0], LayoutPart)
    assert framing.per_part


def test_one_part_is_its_own_layout() -> None:
    found, interval = detection("FFFFFFF")
    framing = _framing(plan_parts(found, interval, FACECAM))

    assert framing.layout(interval) == framing.parts[0].layout
    assert not framing.per_part
    assert framing.notice is None


@pytest.mark.parametrize(
    ("states", "facecam", "status", "words"),
    [
        pytest.param("FFFFCCCCCC", True, "found", "while it's on screen", id="parts"),
        pytest.param("CCCCCCC", False, "full_camera", "camera fills the screen", id="camera"),
        pytest.param("-------", False, "not_found", "No facecam found", id="none"),
        pytest.param("CCCC----", False, "not_found", "camera and the gameplay", id="mixed"),
    ],
)
def test_the_notice_says_why_in_plain_words(
    states: str, facecam: bool, status: FacecamStatus, words: str
) -> None:
    found, interval = detection(states, status=status)
    layout: StackedLayout | None = FACECAM if facecam else None
    framing = _framing(plan_parts(found, interval, layout), detection=found)

    assert framing.notice is not None
    assert words in framing.notice


def test_a_facecam_on_screen_only_for_moments_says_so() -> None:
    found, interval = detection("-F--F--F--", status="found")
    framing = _framing(plan_parts(found, interval, FACECAM), detection=found)

    assert framing.kinds == ("gameplay",)
    assert framing.notice is not None
    assert "only for moments" in framing.notice


# --- The whole face in the facecam pane --------------------------------------------------------


def _pixels(region: Region, width: int = 1920, height: int = 1080) -> tuple[int, int, int, int]:
    x, y, w, h = region
    return (round(x * width), round(y * height), round((x + w) * width), round((y + h) * height))


def test_a_face_at_the_edge_of_a_narrow_box_is_whole_in_the_facecam_pane() -> None:
    from autoclipper.export.reframe import plan_reframe

    # The box stops at a door frame behind the streamer, left of which the face sits.
    narrow = stacked_layout_from_region((0.83, 0.04, 0.17, 0.25), face=(0.86, 0.1, 0.05, 0.09))
    leaning: Region = (0.79, 0.09, 0.05, 0.09)
    found, interval = detection("FFFFFFF", faces={"F": leaning})

    parts = plan_parts(found, interval, narrow)

    layout = parts[0].layout
    assert isinstance(layout, StackedLayout)
    top = plan_reframe(layout, 1920, 1080).top.crop
    left, upper, right, lower = _pixels(leaning)
    assert top.x <= left
    assert top.y <= upper
    assert top.x + top.width >= right
    assert top.y + top.height >= lower


def test_the_box_grows_by_half_a_face_around_the_faces_and_stays_in_the_frame() -> None:
    from autoclipper.export.framing import holding_faces
    from autoclipper.export.reframe import FixedRegion

    box = FixedRegion(0.83, 0.0, 0.17, 0.25, fit="crop")
    faces: list[Region] = [(0.79, 0.0, 0.05, 0.09), (0.8, 0.02, 0.05, 0.09)]

    grown = holding_faces(box, faces)

    assert grown.x == pytest.approx(0.79 - 0.025)
    assert grown.y == 0.0  # clamped to the frame
    assert grown.x + grown.width == pytest.approx(1.0)
    assert holding_faces(box, []) == box


def test_faces_too_far_apart_keep_the_box_around_the_middle_one() -> None:
    from autoclipper.export.framing import holding_faces
    from autoclipper.export.reframe import FixedRegion

    box = FixedRegion(0.83, 0.0, 0.17, 0.25, fit="crop")
    apart: list[Region] = [
        (0.05, 0.8, 0.05, 0.09),
        (0.86, 0.1, 0.05, 0.09),
        (0.87, 0.1, 0.05, 0.09),
    ]

    grown = holding_faces(box, apart)

    assert grown.width * grown.height <= 0.25
    assert grown.x >= 0.8


def test_a_preset_isnt_grown() -> None:
    found, interval = detection("FFFFFFF", faces={"F": (0.7, 0.1, 0.05, 0.09)})

    parts = plan_parts(found, interval, FACECAM, grow=False)

    layout = parts[0].layout
    assert isinstance(layout, StackedLayout)
    assert layout.facecam == FACECAM.facecam


def test_a_box_holding_every_face_isnt_grown() -> None:
    from autoclipper.export.framing import holding_faces
    from autoclipper.export.reframe import FixedRegion

    webcam = FixedRegion(0.733, 0.0, 0.267, 0.29, fit="crop")
    # The streamer leans toward the webcam's bottom edge, but stays inside it.
    faces: list[Region] = [(0.83, 0.1, 0.05, 0.12), (0.84, 0.16, 0.05, 0.12)]

    assert holding_faces(webcam, faces) == webcam


# --- A streamer who moves ----------------------------------------------------------------------


def _moving_camera(
    centers: Sequence[float], width: float = 0.1
) -> tuple[FacecamDetection, Interval]:
    """A full-camera clip whose face is centered at `centers` (one per sample, 2.5 s apart)."""
    samples = tuple(
        FacecamSample(SPACING_S * (i + 0.5), "full_camera", (c - width / 2, 0.3, width, 0.2))
        for i, c in enumerate(centers)
    )
    found = FacecamDetection(
        "full_camera", None, samples[0].face, len(samples), len(samples), "test", samples
    )
    return found, Interval(0.0, SPACING_S * len(samples))


def _holds(part: FramedPart, face: Region, aspect: float = 16 / 9) -> bool:
    """Whether the part's 9:16 crop shows the whole face (centered on the focus, in the frame)."""
    window = (9 / 16) / aspect
    center = 0.5 if part.focus is None else part.focus
    left = min(max(center - window / 2, 0.0), 1.0 - window)
    return left <= face[0] and face[0] + face[2] <= left + window


def test_a_streamer_who_walks_across_the_room_is_followed_part_by_part() -> None:
    """The issue: one focus for a long camera part left a moving streamer half out of frame.
    Walking from the left third to the right third splits the part, and every face is whole."""
    centers = [0.25] * 5 + [0.5] * 4 + [0.75] * 5
    found, interval = _moving_camera(centers)

    parts = plan_parts(found, interval, None)

    assert kinds(parts) == ["full_camera"] * 3
    assert [part.focus for part in parts] == pytest.approx([0.25, 0.5, 0.75])
    assert (parts[0].start_s, parts[-1].end_s) == (interval.start_s, interval.end_s)
    assert all(a.end_s == b.start_s for a, b in pairwise(parts))
    for sample in found.samples:
        (part,) = [p for p in parts if p.start_s <= sample.time_s < p.end_s]
        assert sample.face is not None
        assert _holds(part, sample.face)
    assert ClipFraming(parts, found).full_camera  # still a camera clip, framed in places


def test_a_streamer_who_moves_within_the_crop_keeps_one_part() -> None:
    found, interval = _moving_camera([0.45, 0.5, 0.55, 0.5, 0.48, 0.52, 0.5])

    parts = plan_parts(found, interval, None)

    assert kinds(parts) == ["full_camera"]
    assert parts[0].focus == pytest.approx(0.5)


def test_a_brief_step_aside_doesnt_cut_a_piece_shorter_than_a_part() -> None:
    # One sample (2.5 s) far to the side is shorter than MIN_PART_S: it joins its neighbour.
    found, interval = _moving_camera([0.3] * 4 + [0.8] + [0.3] * 4)

    parts = plan_parts(found, interval, None)

    assert kinds(parts) == ["full_camera"]
    assert parts[0].focus == pytest.approx(0.3)


def test_a_streamer_pacing_back_and_forth_stays_within_the_part_limit() -> None:
    centers = [c for _ in range(8) for c in (0.2, 0.2, 0.8, 0.8)]
    found, interval = _moving_camera(centers)

    parts = plan_parts(found, interval, None)

    assert len(parts) <= MAX_PARTS
    assert set(kinds(parts)) == {"full_camera"}


def test_a_camera_that_cuts_often_keeps_every_face_whole() -> None:
    """A talk's cameras: seven places in one clip were once framed on the middle of them all."""
    places = [0.46, 0.33, 0.69, 0.3, 0.62, 0.25, 0.75, 0.4]
    assert MAX_PARTS < len(places) <= MAX_CAMERA_PARTS
    found, interval = _moving_camera([c for c in places for _ in range(2)], width=0.17)

    parts = plan_parts(found, interval, None)

    assert len(parts) == len(places)
    for sample in found.samples:
        (part,) = [p for p in parts if p.start_s <= sample.time_s < p.end_s]
        assert sample.face is not None
        assert _holds(part, sample.face)


def test_a_part_that_cant_be_split_holds_the_faces_it_can() -> None:
    # Too short a step aside to be a part, but a third of the faces: one crop can hold them all.
    found, interval = _moving_camera([0.463, 0.463, 0.33], width=0.17)

    (part,) = plan_parts(found, interval, None)

    assert all(_holds(part, sample.face) for sample in found.samples if sample.face is not None)


def test_a_part_with_faces_too_far_apart_shows_the_most_of_them_whole() -> None:
    # Their median (0.62) cut the ones at 0.46 in half and left the edge on the ones at 0.69.
    found, _ = _moving_camera([0.463, 0.463, 0.33, 0.688, 0.688, 0.688, 0.62, 0.62], width=0.17)

    (part,) = plan_parts(found, Interval(0.0, 20.0), None, split=False)

    held = [_holds(part, sample.face) for sample in found.samples if sample.face is not None]
    assert held == [False, False, False, True, True, True, True, True]


# --- What each part shows ------------------------------------------------------------------------


def test_the_crops_of_the_parts_are_the_ones_the_render_cuts() -> None:
    found, interval = detection("FFFFCCCC----", faces={"C": (0.55, 0.3, 0.15, 0.3)})
    framing = ClipFraming(plan_parts(found, interval, FACECAM), found, facecam=FACECAM)
    width, height = 1920, 1080
    assert kinds(framing.parts) == ["facecam", "full_camera", "gameplay"]

    layout = framing.layout(interval)
    assert isinstance(layout, TimedLayout)
    rendered = plan_reframe(layout, width, height).parts

    def cut(plan: ReframePlan) -> Region:
        c = plan.crop
        return (c.x / width, c.y / height, c.width / width, c.height / height)

    for part, (_, _, plan) in zip(framing.parts, rendered, strict=True):
        crops = part_crops(part, (width, height))
        assert crops is not None
        if isinstance(plan, StackedReframePlan):
            assert (crops.main, crops.facecam) == (cut(plan.bottom), cut(plan.top))
            assert crops.facecam_fraction == plan.top.output_height / 1920
        else:
            assert (crops.main, crops.facecam) == (cut(plan), None)
            assert crops.facecam_fraction is None


def test_a_part_the_render_cant_cut_has_no_crops() -> None:
    whole = FramedPart(0.0, 5.0, "gameplay", CenterCrop())
    assert part_crops(whole, (4, 4)) is None
