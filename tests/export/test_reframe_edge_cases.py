"""Adversarial and edge tests for export layouts and pixel geometry."""

import math

import pytest

from autoclipper.export.reframe import (
    CROP_OVERRIDE_VERSION,
    FIT_BLUR_HEIGHT,
    FIT_BLUR_WIDTH,
    MIN_CROP_PX,
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    STACKED_PLAN_VERSION,
    WHOLE_FRAME_PLAN_VERSION,
    CenterCrop,
    FitLayout,
    FitReframePlan,
    FixedRegion,
    InvalidLayoutError,
    Layout,
    LayoutPart,
    PixelRect,
    ReframePlan,
    ScreenShareLayout,
    StackedLayout,
    StackedReframePlan,
    TimedLayout,
    TimedReframePlan,
    covers_min_crop,
    crop_override,
    layout_fingerprint,
    layout_from_settings,
    plan_reframe,
    stacked_layout_from_region,
)

FULL_REGION = FixedRegion(0.0, 0.0, 1.0, 1.0, fit="crop")
CAM = FixedRegion(0.75, 0.0, 0.25, 0.25, fit="crop")


def _rects_of(plan: object) -> list[PixelRect]:
    if isinstance(plan, ReframePlan):
        return [plan.crop]
    if isinstance(plan, FitReframePlan):
        return [plan.frame, plan.background]
    if isinstance(plan, StackedReframePlan):
        rects = [plan.top.crop, plan.bottom.crop]
        if plan.top_fill is not None:
            rects.append(plan.top_fill)
        return rects
    if isinstance(plan, TimedReframePlan):
        return [rect for _, _, part in plan.parts for rect in _rects_of(part)]
    raise AssertionError(type(plan))


@pytest.mark.parametrize(
    ("width", "height"),
    [(16, 16), (17, 17), (16, 17), (17, 16), (1000, 16), (29, 28)],
)
@pytest.mark.parametrize("focus", [None, 0.3])
def test_center_crop_rejects_a_source_whose_crop_is_below_the_minimum(
    width: int, height: int, focus: float | None
) -> None:
    with pytest.raises(InvalidLayoutError, match=f"at least {MIN_CROP_PX} px"):
        plan_reframe(CenterCrop(focus=focus), width, height)


def test_center_crop_accepts_the_smallest_source_that_still_crops_to_the_minimum() -> None:
    portrait = plan_reframe(CenterCrop(), 16, 30)
    assert portrait.crop == PixelRect(0, 0, 16, 28)

    landscape = plan_reframe(CenterCrop(), 100, 30)
    assert landscape.crop == PixelRect(42, 0, 16, 30)


@pytest.mark.parametrize(
    ("width", "height"),
    [(16, 16), (17, 17), (16, 17), (17, 16), (1000, 16), (29, 28)],
)
def test_fit_rejects_a_background_crop_below_the_minimum(width: int, height: int) -> None:
    with pytest.raises(InvalidLayoutError, match=f"at least {MIN_CROP_PX} px"):
        plan_reframe(FitLayout(), width, height)


def test_fit_keeps_normal_small_sources_with_a_full_minimum_background() -> None:
    for size in ((16, 30), (100, 30), (320, 180)):
        fit = plan_reframe(FitLayout(), *size)
        center = plan_reframe(CenterCrop(), *size)
        assert fit.background == center.crop
        assert fit.background.width >= MIN_CROP_PX
        assert fit.background.height >= MIN_CROP_PX


def test_tiny_sources_below_the_minimum_are_rejected_for_every_layout() -> None:
    layouts = [
        CenterCrop(),
        FULL_REGION,
        FitLayout(),
        StackedLayout(CAM),
        ScreenShareLayout(CAM),
    ]
    for layout in layouts:
        with pytest.raises(InvalidLayoutError, match="smaller than"):
            plan_reframe(layout, 2, 2)


@pytest.mark.parametrize(
    ("width", "height"),
    [(321, 181), (181, 321), (33, 31), (63, 35), (1081, 1921)],
)
@pytest.mark.parametrize(
    "layout",
    [CenterCrop(), FitLayout(), StackedLayout(FULL_REGION), ScreenShareLayout(FULL_REGION)],
)
def test_odd_sizes_produce_even_in_frame_rectangles(
    width: int, height: int, layout: Layout
) -> None:
    plan = plan_reframe(layout, width, height)

    for rect in _rects_of(plan):
        assert rect.x >= 0
        assert rect.y >= 0
        assert rect.x + rect.width <= width
        assert rect.y + rect.height <= height
        assert rect.x % 2 == 0
        assert rect.y % 2 == 0
        assert rect.width % 2 == 0
        assert rect.height % 2 == 0


def test_portrait_sources_are_handled_in_every_layout() -> None:
    centered = plan_reframe(CenterCrop(), 1080, 1920)
    assert centered.crop == PixelRect(0, 0, 1080, 1920)

    tall = plan_reframe(FitLayout(), 720, 1800)
    assert tall.scaled_height == OUTPUT_HEIGHT
    assert tall.scaled_width == round(1920 * 720 / 1800) // 2 * 2
    assert tall.x % 2 == 0
    assert tall.y == 0

    screenshare = plan_reframe(ScreenShareLayout(FixedRegion(0.8, 0.0, 0.2, 0.2)), 1080, 1920)
    assert screenshare.top.output_width == OUTPUT_WIDTH
    assert screenshare.top.output_height == 1248
    assert screenshare.bottom.output_height == OUTPUT_HEIGHT - 1248
    assert screenshare.top_fill is not None


def test_fit_plan_uses_a_non_default_blur_size_for_other_output_dimensions() -> None:
    frame = PixelRect(0, 0, 1920, 1080)
    plan = FitReframePlan(
        frame=frame,
        scaled_width=640,
        scaled_height=360,
        x=40,
        y=40,
        background=PixelRect(0, 0, 600, 600),
        output_width=720,
        output_height=720,
    )

    graph = plan.filter_complex("0:v", (), ("format=yuv420p",), "out")

    assert f"scale=w={max(2, (720 // 5) // 2 * 2)}:h={max(2, (720 // 5) // 2 * 2)}" in graph
    assert "gblur=sigma=12:steps=4" in graph
    assert "overlay=x=40:y=40" in graph
    assert graph.endswith("[out]")


def test_default_fit_blur_dimensions_are_used_for_the_default_output() -> None:
    plan = plan_reframe(FitLayout(), 1920, 1080)
    graph = plan.filter_complex("0:v", (), (), "out")

    assert f"scale=w={FIT_BLUR_WIDTH}:h={FIT_BLUR_HEIGHT}" in graph


@pytest.mark.parametrize(
    "rect",
    [
        (0.1, 0.2, 0.3),
        (0.1, 0.2, 0.3, 0.4, 0.5),
    ],
)
def test_crop_override_rejects_a_wrong_number_of_coordinates(rect: tuple[float, ...]) -> None:
    with pytest.raises(InvalidLayoutError, match="4 numbers"):
        crop_override(rect)  # pyright: ignore[reportArgumentType]


@pytest.mark.parametrize(
    "rect",
    [
        (0.1, 0.2, math.nan, 0.3),
        (0.1, 0.2, 0.3, math.inf),
        (0.0, 0.0, 0.019, 0.5),
        (0.0, 0.0, 0.5, 0.019),
        (0.0, 0.0, 1.01, 0.5),
        (0.0, 0.0, 0.5, 1.01),
        (1.0, 0.2, 0.1, 0.1),
        (0.2, 1.0, 0.1, 0.1),
        (-0.5, 0.2, 0.5, 0.2),
        (0.2, -0.5, 0.2, 0.5),
        (0.0, 0.0, 0.0, 0.5),
        (0.0, 0.0, 0.5, 0.0),
    ],
)
def test_crop_override_rejects_invalid_rectangles(rect: tuple[float, float, float, float]) -> None:
    with pytest.raises(InvalidLayoutError, match="crop"):
        crop_override(rect)


def test_crop_override_moves_a_rectangle_back_inside_keeping_its_size() -> None:
    right = crop_override((0.95, 0.2, 0.1, 0.2))
    assert (right.x, right.width) == (pytest.approx(0.9), pytest.approx(0.1))

    bottom = crop_override((0.2, 0.95, 0.2, 0.1))
    assert (bottom.y, bottom.height) == (pytest.approx(0.9), pytest.approx(0.1))

    left = crop_override((-0.1, 0.2, 0.3, 0.3))
    assert (left.x, left.width) == (0.0, pytest.approx(0.3))

    top = crop_override((0.2, -0.1, 0.3, 0.3))
    assert (top.y, top.height) == (0.0, pytest.approx(0.3))

    clamped = crop_override((0.5, 0.5, 1.0 + 1e-10, 1.0))
    assert clamped == FixedRegion(0.0, 0.0, 1.0, 1.0, fit="crop")


def test_crop_override_wins_over_focus_in_a_center_crop() -> None:
    override = crop_override((0.1, 0.2, 0.4, 0.4))
    layout = CenterCrop(crop=override, focus=0.9)

    plan = plan_reframe(layout, 1920, 1080)

    assert isinstance(plan, ReframePlan)
    # 768x432 region cropped to 9:16 => 243x432 (even 242x432).
    assert plan.crop.height == 432
    assert plan.crop.width == 242
    assert plan.crop.x >= 0
    assert plan.crop.x + plan.crop.width <= 1920


@pytest.mark.parametrize(
    "kwargs",
    [
        {"facecam_fraction": 0.149},
        {"facecam_fraction": 0.701},
        {"facecam_fraction": math.nan},
        {"facecam_fraction": math.inf},
        {"facecam_fraction": True},
        {"face": (0.1, 0.1, 0.0, 0.2)},
        {"face": (0.1, 0.1, 0.2, -0.1)},
        {"face": (0.1, 0.1, math.nan, 0.2)},
        {"face": (0.1, 0.1, 0.2)},
        {"gameplay_focus": -0.1},
        {"gameplay_focus": 1.1},
        {"gameplay_focus": math.nan},
    ],
)
def test_stacked_layout_rejects_invalid_attributes(kwargs: dict[str, object]) -> None:
    with pytest.raises(InvalidLayoutError):
        StackedLayout(CAM, **kwargs)  # pyright: ignore[reportArgumentType]


def test_fixed_region_rejects_non_finite_and_zero_values() -> None:
    for args in [
        (math.nan, 0.0, 0.5, 0.5),
        (0.0, math.inf, 0.5, 0.5),
        (0.0, 0.0, 0.0, 0.5),
        (0.0, 0.0, 0.5, 0.0),
        (-0.01, 0.0, 0.5, 0.5),
    ]:
        with pytest.raises(InvalidLayoutError):
            FixedRegion(*args)


def test_timed_layout_rejects_non_finite_part_times() -> None:
    for end_s in [math.nan, math.inf, -math.inf]:
        with pytest.raises(InvalidLayoutError, match="finite"):
            TimedLayout((LayoutPart(0.0, end_s, CenterCrop()),))


def test_timed_layout_requires_contiguous_parts_from_zero() -> None:
    with pytest.raises(InvalidLayoutError, match="at least one part"):
        TimedLayout(())
    with pytest.raises(InvalidLayoutError, match="follow each other"):
        TimedLayout((LayoutPart(0.5, 1.0, CenterCrop()),))
    with pytest.raises(InvalidLayoutError, match="follow each other"):
        TimedLayout(
            (
                LayoutPart(0.0, 1.0, CenterCrop()),
                LayoutPart(2.0, 3.0, CenterCrop()),
            )
        )


def test_timed_plan_with_a_single_stacked_range_delegates_to_the_stacked_plan() -> None:
    stacked = stacked_layout_from_region((0.7, 0.0, 0.3, 0.3))
    timed = TimedLayout((LayoutPart(0.0, 5.0, stacked),))

    plan = plan_reframe(timed, 1920, 1080)
    assert isinstance(plan, TimedReframePlan)

    graph = plan.filter_complex(
        "0:v:0", ("setpts=PTS-STARTPTS",), ("format=yuv420p",), "out", frame_rate=30
    )
    stacked_plan = plan_reframe(stacked, 1920, 1080)
    assert isinstance(stacked_plan, StackedReframePlan)
    assert graph == stacked_plan.filter_complex(
        "0:v:0", ("setpts=PTS-STARTPTS",), ("format=yuv420p",), "out"
    )


def test_timed_plan_shift_handles_padding_before_and_trimming_before_the_clip() -> None:
    first = plan_reframe(CenterCrop(), 1920, 1080)
    second = plan_reframe(CenterCrop(focus=0.25), 1920, 1080)
    plan = TimedReframePlan(parts=((0.0, 1.0, first), (1.0, 3.0, second)))

    assert plan.shifted(0.0) is plan

    padded = plan.shifted(2.5)
    assert padded.parts == ((0.0, 3.5, first), (3.5, 5.5, second))

    trimmed = plan.shifted(-1.5)
    assert trimmed.parts == ((0.0, 1.5, second),)


def test_frame_ranges_skips_empty_parts_and_merges_equal_plans() -> None:
    crop = plan_reframe(CenterCrop(), 1920, 1080)
    other = plan_reframe(CenterCrop(focus=0.4), 1920, 1080)
    plan = TimedReframePlan(
        parts=((0.0, 1.0, crop), (1.0, 1.01, other), (1.01, 2.0, crop), (2.0, 3.0, other))
    )

    ranges = plan.frame_ranges(30)

    assert ranges == [(0, 60, crop), (60, None, other)]


def test_covers_min_crop_uses_even_source_pixels() -> None:
    assert covers_min_crop((0.0, 0.0, 16 / 320, 16 / 180), 320, 180)
    assert not covers_min_crop((0.0, 0.0, 15 / 320, 16 / 180), 320, 180)
    assert covers_min_crop((0.0, 0.0, 0.05, 0.1), 320, 180)
    assert not covers_min_crop((0.0, 0.0, 0.04, 0.1), 320, 180)
    assert not covers_min_crop((1.2, 0.0, 0.1, 0.1), 320, 180)


def test_layout_constants_and_names_are_stable() -> None:
    assert (OUTPUT_WIDTH, OUTPUT_HEIGHT) == (1080, 1920)
    assert STACKED_PLAN_VERSION == 2
    assert WHOLE_FRAME_PLAN_VERSION == 1
    assert CROP_OVERRIDE_VERSION == 1
    assert CenterCrop.name == "center_crop"
    assert FixedRegion.name == "configured_region"
    assert StackedLayout.name == "stacked"
    assert FitLayout.name == "fit"
    assert ScreenShareLayout.name == "screenshare"
    assert TimedLayout.name == "timed"
    assert layout_fingerprint(CenterCrop()) == layout_fingerprint(CenterCrop())
    assert layout_from_settings(None) == CenterCrop()
