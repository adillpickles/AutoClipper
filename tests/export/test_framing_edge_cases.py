"""Adversarial and edge tests for per-part framing and focus."""

import math

import pytest

from autoclipper.export.cut import Interval
from autoclipper.export.facecam import (
    MOTION_COLUMNS,
    MOTION_ROWS,
    FacecamDetection,
    FacecamSample,
    Region,
)
from autoclipper.export.framing import (
    ClipFraming,
    FramedPart,
    action_focus,
    describe,
    holding_faces,
    plan_parts,
)
from autoclipper.export.reframe import (
    CenterCrop,
    FixedRegion,
    LayoutPart,
    StackedLayout,
    TimedLayout,
    stacked_layout_from_region,
)

CAM: Region = (0.74, 0.0, 0.26, 0.45)
FACE: Region = (0.83, 0.08, 0.05, 0.09)
FACECAM = stacked_layout_from_region(CAM, face=FACE)
SPACING_S = 2.5
LETTERS = {"F": "facecam", "C": "full_camera", "-": "no_face"}


def _motion(columns: list[float] | None = None) -> tuple[float, ...]:
    row = columns if columns is not None else [0.0] * MOTION_COLUMNS
    return tuple(float(v) for _ in range(MOTION_ROWS) for v in row)


def _samples(
    states: str,
    *,
    faces: dict[int, Region | None] | None = None,
    motion: tuple[float, ...] | None = None,
    start_s: float = 0.0,
) -> tuple[FacecamSample, ...]:
    face_for = {"F": FACE, "C": (0.4, 0.3, 0.15, 0.3)}
    samples = []
    for index, state in enumerate(states):
        face = faces[index] if faces is not None and index in faces else face_for.get(state)
        samples.append(
            FacecamSample(
                start_s + SPACING_S * (index + 0.5),
                LETTERS[state],  # pyright: ignore[reportArgumentType]
                face,
                motion if motion is not None else _motion(),
            )
        )
    return tuple(samples)


def _detection(
    states: str,
    *,
    status: str = "found",
    faces: dict[int, Region | None] | None = None,
    detection_face: Region | None = FACE,
    motion: tuple[float, ...] | None = None,
    start_s: float = 0.0,
) -> FacecamDetection:
    samples = _samples(states, faces=faces, motion=motion, start_s=start_s)
    region = CAM if status in ("found", "found_padded") else None
    return FacecamDetection(
        status,  # pyright: ignore[reportArgumentType]
        region,
        detection_face if status in ("found", "found_padded", "full_camera") else None,
        len(states),
        len(states),
        "test",
        samples,
    )


def test_no_samples_falls_back_to_a_whole_clip_part_for_each_source() -> None:
    empty = FacecamDetection("not_found", None, None, 0, 0, "test", ())
    interval = Interval(0.0, 10.0)

    gameplay = plan_parts(empty, interval, None)
    assert [(p.kind, p.start_s, p.end_s) for p in gameplay] == [("gameplay", 0.0, 10.0)]
    assert isinstance(gameplay[0].layout, CenterCrop)
    assert gameplay[0].focus is None

    facecam = plan_parts(None, interval, FACECAM)
    assert [p.kind for p in facecam] == ["facecam"]
    assert isinstance(facecam[0].layout, StackedLayout)

    failed = plan_parts(None, interval, None)
    assert [p.kind for p in failed] == ["gameplay"]


def test_a_single_sample_in_a_short_interval_still_covers_the_interval() -> None:
    detection = FacecamDetection(
        "found",
        CAM,
        FACE,
        1,
        1,
        "test",
        (FacecamSample(1.0, "facecam", FACE, _motion()),),
    )
    interval = Interval(0.0, 1.5)

    parts = plan_parts(detection, interval, FACECAM)

    assert len(parts) == 1
    assert (parts[0].kind, parts[0].start_s, parts[0].end_s) == ("facecam", 0.0, 1.5)


def test_malformed_motion_grids_are_ignored_for_focus() -> None:
    detection = FacecamDetection(
        "found",
        CAM,
        FACE,
        4,
        4,
        "test",
        tuple(
            FacecamSample(SPACING_S * (i + 0.5), "facecam", FACE, (1.0, 2.0, 3.0)) for i in range(4)
        ),
    )
    interval = Interval(0.0, SPACING_S * 4)

    parts = plan_parts(detection, interval, FACECAM)

    assert len(parts) == 1
    assert parts[0].focus is None
    layout = parts[0].layout
    assert isinstance(layout, StackedLayout)
    assert layout.gameplay_focus is None


def test_samples_outside_the_interval_are_ignored() -> None:
    detection = _detection("FFFF", start_s=100.0)
    interval = Interval(0.0, 5.0)

    parts = plan_parts(detection, interval, None)

    assert len(parts) == 1
    assert (parts[0].kind, parts[0].start_s, parts[0].end_s) == ("gameplay", 0.0, 5.0)


def test_full_camera_without_any_sample_face_uses_the_detection_face_or_none() -> None:
    interval = Interval(0.0, 2 * SPACING_S)
    no_faces = _detection(
        "CC",
        status="full_camera",
        faces={0: None, 1: None},
        detection_face=None,
    )
    parts = plan_parts(no_faces, interval, None)
    assert len(parts) == 1
    assert parts[0].kind == "full_camera"
    assert parts[0].focus is None

    with_face = _detection(
        "CC",
        status="full_camera",
        faces={0: None, 1: None},
        detection_face=FACE,
    )
    parts = plan_parts(with_face, interval, None)
    assert len(parts) == 1
    assert parts[0].kind == "full_camera"
    assert parts[0].focus == pytest.approx(round(FACE[0] + FACE[2] / 2, 3))


def test_a_full_camera_run_whose_pieces_are_all_too_short_stays_whole() -> None:
    left: Region = (0.25, 0.3, 0.1, 0.2)
    right: Region = (0.85, 0.3, 0.1, 0.2)
    detection = _detection(
        "CC",
        status="full_camera",
        faces={0: left, 1: right},
        motion=_motion(),
    )
    interval = Interval(0.0, 2 * SPACING_S)

    parts = plan_parts(detection, interval, None)

    assert len(parts) == 1
    assert parts[0].kind == "full_camera"
    assert parts[0].focus == pytest.approx(0.3)  # one of them whole; halfway shows neither


def test_action_focus_returns_none_for_empty_low_motion_full_width_or_fully_excluded() -> None:
    still = _samples("FFFF")
    assert action_focus([], 0.316) is None
    assert action_focus(still, 0.98) is None
    assert action_focus(still, 1.0) is None
    assert action_focus(still, -0.1) is None

    low = _samples("F", motion=_motion([1.0] + [0.0] * (MOTION_COLUMNS - 1)))
    assert action_focus(low, 0.316) is None

    left_action = _samples(
        "FF",
        motion=_motion([30.0, 30.0, 0.0, 0.0] + [0.0] * (MOTION_COLUMNS - 4)),
    )
    assert action_focus(left_action, 0.316) is not None
    assert action_focus(left_action, 0.316, exclude=(0.0, 0.0, 1.0, 1.0)) is None
    assert action_focus(left_action, 0.316, exclude=None) == action_focus(left_action, 0.316)


def test_holding_faces_grows_top_and_right_edges_and_clamps_to_the_frame() -> None:
    box = FixedRegion(0.35, 0.25, 0.25, 0.3, fit="crop")  # area 0.075, within MAX_OVERLAY_AREA
    faces: list[Region] = [
        (0.4, 0.05, 0.06, 0.06),  # pokes past the top
        (0.62, 0.3, 0.06, 0.06),  # pokes past the right
    ]

    grown = holding_faces(box, faces)

    assert grown.x == 0.35
    assert grown.y == pytest.approx(0.02)
    assert grown.x + grown.width == pytest.approx(0.71)
    assert grown.y + grown.height == pytest.approx(0.55)
    assert holding_faces(box, []) == box

    edge = holding_faces(
        FixedRegion(0.05, 0.1, 0.2, 0.2, fit="crop"),
        [(0.0, 0.05, 0.05, 0.05)],
    )
    assert edge.x == 0.0
    assert edge.y >= 0.0


def test_notice_and_layout_properties_across_framings() -> None:
    facecam_part = FramedPart(0.0, 2.0, "facecam", FACECAM, focus=0.25)
    gameplay_part = FramedPart(2.0, 4.0, "gameplay", CenterCrop(), focus=None)
    full_part = FramedPart(0.0, 2.0, "full_camera", CenterCrop(focus=0.5), focus=0.5)

    facecam_only = ClipFraming((facecam_part,))
    assert facecam_only.notice is None
    assert not facecam_only.per_part
    assert not facecam_only.full_camera
    assert facecam_only.kinds == ("facecam",)
    assert facecam_only.layout(Interval(0.0, 2.0)) is FACECAM

    mixed = ClipFraming((facecam_part, gameplay_part))
    assert mixed.per_part
    assert mixed.notice is not None
    assert "facecam is shown while it's on screen" in mixed.notice
    mixed_layout = mixed.layout(Interval(0.0, 4.0))
    assert isinstance(mixed_layout, TimedLayout)
    assert mixed_layout.parts == (
        LayoutPart(0.0, 2.0, FACECAM),
        LayoutPart(2.0, 4.0, gameplay_part.layout),
    )

    full_only = ClipFraming((full_part,))
    assert full_only.full_camera
    assert full_only.notice is not None
    assert "camera fills the screen" in full_only.notice

    full_and_gameplay = ClipFraming((full_part, gameplay_part))
    assert not full_and_gameplay.full_camera
    assert full_and_gameplay.notice is not None
    assert "facecam isn't on screen" in full_and_gameplay.notice

    declared_found = FacecamDetection("found_padded", CAM, FACE, 2, 2, "test", ())
    briefly = ClipFraming((gameplay_part,), detection=declared_found)
    assert briefly.notice is not None
    assert "only for moments" in briefly.notice

    none_found = ClipFraming(
        (gameplay_part,),
        detection=FacecamDetection("not_found", None, None, 0, 0, "test", ()),
    )
    assert none_found.notice is not None
    assert "No facecam found" in none_found.notice

    no_detection = ClipFraming((gameplay_part,), detection=None)
    assert no_detection.notice is not None
    assert "No facecam found" in no_detection.notice


def test_describe_lists_parts_with_and_without_focus() -> None:
    framing = ClipFraming(
        (
            FramedPart(0.0, 1.234, "facecam", FACECAM, focus=0.25),
            FramedPart(1.234, 4.0, "gameplay", CenterCrop(), focus=None),
        )
    )

    assert describe(framing) == "facecam 0.0-1.2 focus=0.25, gameplay 1.2-4.0"


def test_split_false_prefers_a_facecam_over_a_full_camera_detection() -> None:
    detection = _detection("CC", status="full_camera")
    interval = Interval(0.0, 5.0)

    parts = plan_parts(detection, interval, FACECAM, split=False)

    assert len(parts) == 1
    assert parts[0].kind == "facecam"
    assert (parts[0].start_s, parts[0].end_s) == (0.0, 5.0)


def test_plan_parts_with_a_portrait_aspect_gives_a_full_width_pane() -> None:
    samples = _samples(
        "FFFF",
        motion=_motion([30.0, 30.0] + [0.0] * (MOTION_COLUMNS - 2)),
    )
    detection = FacecamDetection("found", CAM, FACE, 4, 4, "test", samples)
    interval = Interval(0.0, SPACING_S * 4)

    # A portrait source's 9:16 crop is the whole frame: there is no horizontal motion to chase.
    parts = plan_parts(detection, interval, None, aspect=9 / 16)

    assert len(parts) == 1
    assert parts[0].focus is None
    assert all(not math.isnan(v) for v in (parts[0].start_s, parts[0].end_s))
