"""Tests for per-clip crop overrides and the fit and screenshare layouts (#260).

The geometry tests check `plan_reframe`'s pixel numbers; the `ffmpeg` tests render generated
clips (colored boxes and stripes, never stream footage) and read pixels back from the output.
"""

import math
import statistics
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path

import pytest
from typer.testing import CliRunner

from autoclipper.cli import ExitCode, app
from autoclipper.config import get_settings
from autoclipper.export import clip as clip_module
from autoclipper.export.clip import (
    LAYOUT_NAMES,
    ClipSpec,
    LayoutWarning,
    NoFacecamConfiguredError,
    choose_facecam,
    layout_named,
    render_clip,
)
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest, build_export_command
from autoclipper.export.facecam import FacecamDetection, FacecamStatus
from autoclipper.export.reframe import (
    DEFAULT_FACECAM_FRACTION,
    MIN_OVERRIDE_FRACTION,
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    CenterCrop,
    FitLayout,
    FitReframePlan,
    FixedRegion,
    InvalidLayoutError,
    PixelRect,
    Rect,
    ScreenShareLayout,
    StackedLayout,
    StackedReframePlan,
    crop_override,
    plan_reframe,
    stacked_layout_from_region,
)
from autoclipper.ffmpeg import AudioStream, VideoStream, ffmpeg_command, probe, run_command

BOTTOM_LEFT_CAM: Rect = (0.0, 0.6, 0.3, 0.4)
BOTTOM_LEFT_FACE: Rect = (0.09, 0.64, 0.12, 0.2)
# A channel preset with a non-default split, as some pilot channels have.
PRESET = stacked_layout_from_region((0.76, 0.04, 0.22, 0.28), facecam_fraction=0.38)


def _center(rect: PixelRect) -> tuple[float, float]:
    return (rect.x + rect.width / 2, rect.y + rect.height / 2)


def _assert_even_inside(crop: PixelRect, width: int, height: int) -> None:
    assert all(v % 2 == 0 for v in (crop.x, crop.y, crop.width, crop.height))
    assert crop.x >= 0
    assert crop.y >= 0
    assert crop.x + crop.width <= width
    assert crop.y + crop.height <= height


# --- Crop overrides: validation and clamping --------------------------------------------------


def test_a_crop_inside_the_frame_is_kept_as_a_crop_region() -> None:
    assert crop_override((0.1, 0.2, 0.3, 0.4)) == FixedRegion(0.1, 0.2, 0.3, 0.4, fit="crop")


@pytest.mark.parametrize(
    ("rect", "clamped"),
    [
        pytest.param((0.9, 0.0, 0.3, 0.5), (0.7, 0.0, 0.3, 0.5), id="past-the-right-edge"),
        pytest.param((-0.1, 0.0, 0.3, 0.5), (0.0, 0.0, 0.3, 0.5), id="past-the-left-edge"),
        pytest.param((0.2, -0.2, 0.3, 0.5), (0.2, 0.0, 0.3, 0.5), id="past-the-top"),
        pytest.param((0.2, 0.8, 0.3, 0.5), (0.2, 0.5, 0.3, 0.5), id="past-the-bottom"),
        pytest.param((0.0, 0.0, 1.0 + 1e-12, 1.0), (0.0, 0.0, 1.0, 1.0), id="rounding-noise"),
    ],
)
def test_a_crop_reaching_past_the_frame_is_moved_inside_keeping_its_size(
    rect: Rect, clamped: Rect
) -> None:
    region = crop_override(rect)

    assert (region.x, region.y, region.width, region.height) == pytest.approx(clamped)
    assert region.fit == "crop"


@pytest.mark.parametrize(
    ("rect", "match"),
    [
        pytest.param((0.0, 0.0, math.nan, 0.5), "finite", id="nan"),
        pytest.param((0.0, 0.0, 0.5, math.inf), "finite", id="inf"),
        pytest.param((0.0, 0.0, 0.0, 0.5), "width", id="zero-width"),
        pytest.param((0.0, 0.0, 0.5, -0.5), "height", id="negative-height"),
        pytest.param((0.0, 0.0, 0.01, 0.5), "width", id="tiny"),
        pytest.param((0.0, 0.0, 640.0, 360.0), "fractions", id="pixels"),
        pytest.param((1.2, 0.0, 0.3, 0.3), "outside the frame", id="right-of-the-frame"),
        pytest.param((-0.5, 0.0, 0.3, 0.3), "outside the frame", id="left-of-the-frame"),
        pytest.param((0.0, 1.0, 0.3, 0.3), "outside the frame", id="below-the-frame"),
    ],
)
def test_a_bad_crop_is_rejected_with_a_clear_error(rect: Rect, match: str) -> None:
    with pytest.raises(InvalidLayoutError, match=match):
        crop_override(rect, what="crop")


def test_the_smallest_crop_is_allowed() -> None:
    size = MIN_OVERRIDE_FRACTION
    assert crop_override((0.5, 0.5, size, size)).width == pytest.approx(size)


def test_a_crop_that_leaves_a_sliver_of_its_pane_is_rejected() -> None:
    # A 1920x22 strip cut to 9:16 keeps 12x22 px: too small to scale to 1080x1920.
    layout = CenterCrop(crop=crop_override((0.0, 0.49, 1.0, 0.02)))

    with pytest.raises(InvalidLayoutError, match="keeps only"):
        plan_reframe(layout, 1920, 1080)


# --- Crop overrides: geometry -------------------------------------------------------------------


def test_a_full_frame_crop_fills_like_the_default_center_crop() -> None:
    for size in ((1920, 1080), (1280, 720), (321, 181)):
        assert plan_reframe(CenterCrop(crop=crop_override((0, 0, 1, 1))), *size) == plan_reframe(
            CenterCrop(), *size
        )


@pytest.mark.parametrize(
    "rect",
    [
        pytest.param((0.72, 0.0, 0.28, 0.5), id="box-score-top-right"),
        pytest.param((0.5, 0.0, 0.5, 1.0), id="too-wide"),
        pytest.param((0.1, 0.1, 0.1, 0.8), id="too-tall"),
        pytest.param((0.3, 0.2, 0.1778, 0.5625), id="already-9-16"),
    ],
)
def test_a_fill_crop_shows_the_9_16_area_at_its_center(rect: Rect) -> None:
    width, height = 1920, 1080
    plan = plan_reframe(CenterCrop(crop=crop_override(rect)), width, height)
    crop = plan.crop
    cx, cy = (rect[0] + rect[2] / 2) * width, (rect[1] + rect[3] / 2) * height

    _assert_even_inside(crop, width, height)
    assert crop.width / crop.height == pytest.approx(9 / 16, abs=0.01)
    assert _center(crop) == pytest.approx((cx, cy), abs=2)
    # It's the largest such area inside the rectangle: one side spans it.
    assert crop.width == pytest.approx(rect[2] * width, abs=2) or crop.height == pytest.approx(
        rect[3] * height, abs=2
    )
    assert (plan.scaled_width, plan.scaled_height) == (OUTPUT_WIDTH, OUTPUT_HEIGHT)


def test_a_gameplay_crop_is_shown_where_it_was_put_even_over_the_facecam() -> None:
    cam_px = PixelRect(0, 648, 576, 432)  # BOTTOM_LEFT_CAM on 1920x1080
    gameplay = (0.0, 0.3, 0.6, 0.7)
    default = plan_reframe(stacked_layout_from_region(BOTTOM_LEFT_CAM), 1920, 1080).bottom.crop
    layout = StackedLayout(
        facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"),
        gameplay=crop_override(gameplay),
        avoid_facecam=False,
    )

    crop = plan_reframe(layout, 1920, 1080).bottom.crop

    # Without an override the pane moves right of the webcam (#229); with one it stays put.
    assert default.x >= cam_px.x + cam_px.width
    assert crop.x < cam_px.x + cam_px.width
    assert _center(crop) == pytest.approx((0.3 * 1920, 0.65 * 1080), abs=2)
    assert crop.width / crop.height == pytest.approx(1080 / 1248, abs=0.01)


# --- fit -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("size", "scaled", "position"),
    [
        pytest.param((1920, 1080), (1080, 608), (0, 656), id="16-9"),
        pytest.param((1280, 720), (1080, 608), (0, 656), id="720p"),
        pytest.param((1440, 1080), (1080, 810), (0, 554), id="4-3"),
        pytest.param((720, 1280), (1080, 1920), (0, 0), id="already-9-16"),
        pytest.param((600, 1280), (900, 1920), (90, 0), id="narrower-than-9-16"),
    ],
)
def test_fit_scales_the_whole_frame_to_the_width_and_centers_it(
    size: tuple[int, int], scaled: tuple[int, int], position: tuple[int, int]
) -> None:
    plan = plan_reframe(FitLayout(), *size)

    assert isinstance(plan, FitReframePlan)
    assert plan.frame == PixelRect(0, 0, size[0], size[1])
    assert (plan.scaled_width, plan.scaled_height) == scaled
    assert (plan.x, plan.y) == position
    # The blurred fill is the frame's center, cut to 9:16, like the default center crop.
    assert plan.background == plan_reframe(CenterCrop(), *size).crop


def test_fit_on_an_odd_source_is_even() -> None:
    plan = plan_reframe(FitLayout(), 321, 181)

    assert plan.frame == PixelRect(0, 0, 320, 180)
    assert all(v % 2 == 0 for v in (plan.scaled_width, plan.scaled_height, plan.x, plan.y))


def test_fit_builds_a_blurred_fill_with_the_frame_overlaid(tmp_path: Path) -> None:
    plan = plan_reframe(FitLayout(), 1920, 1080)
    command = build_export_command(
        tmp_path / "vod.mp4",
        Interval(10.0, 20.0),
        VideoStream(index=0, codec_name="h264", width=1920, height=1080),
        AudioStream(index=1, codec_name="aac", sample_rate_hz=48_000, channels=2),
        plan,
        tmp_path / "out.mp4",
        seek_s=8.0,
        video_filters=("subtitles='subs.ass'",),
    )
    args = list(command.args)
    graph = args[args.index("-filter_complex") + 1]

    assert "-filter:v" not in args
    assert "split=2" in graph
    assert "crop=w=606:h=1080:x=656:y=0,scale=w=216:h=384,gblur=sigma=12:steps=4" in graph
    assert "scale=w=1080:h=608:flags=lanczos" in graph
    # Captions and the pixel format go on the finished frame, after the overlay.
    assert graph.index("overlay=x=0:y=656") < graph.index("subtitles='subs.ass'")
    assert graph.endswith("format=yuv420p[ac_vout]")


# --- screenshare ---------------------------------------------------------------------------------


def test_screenshare_puts_the_whole_frame_over_the_enlarged_facecam() -> None:
    layout = ScreenShareLayout(facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"))

    plan = plan_reframe(layout, 1920, 1080)

    assert isinstance(plan, StackedReframePlan)
    assert plan.top.crop == PixelRect(0, 0, 1920, 1080)
    assert (plan.top.output_width, plan.top.output_height) == (1080, 608)
    assert (plan.top.scaled_width, plan.top.scaled_height) == (1080, 608)
    assert (plan.bottom.output_width, plan.bottom.output_height) == (1080, 1312)
    assert plan.top.output_height + plan.bottom.output_height == OUTPUT_HEIGHT
    # The facecam fills its pane: its shape, inside the webcam box, centered on it.
    bottom = plan.bottom.crop
    _assert_even_inside(bottom, 1920, 1080)
    assert bottom.x + bottom.width <= 576
    assert bottom.y >= 648
    assert bottom.width / bottom.height == pytest.approx(1080 / 1312, abs=0.01)
    assert _center(bottom) == pytest.approx((288, 864), abs=2)


def test_screenshare_trims_the_facecam_around_a_known_face() -> None:
    face = (0.02, 0.62, 0.08, 0.15)  # near the left edge of the webcam box
    layout = ScreenShareLayout(facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"), face=face)

    crop = plan_reframe(layout, 1920, 1080).bottom.crop

    assert crop.x == 0  # pulled toward the face as far as the box allows
    assert crop.x + crop.width >= (face[0] + face[2]) * 1920


def test_screenshare_on_a_tall_source_keeps_room_for_the_facecam() -> None:
    layout = ScreenShareLayout(facecam=FixedRegion(0.0, 0.8, 0.4, 0.2, fit="crop"))

    plan = plan_reframe(layout, 1080, 1920)

    assert plan.bottom.output_height == round(OUTPUT_HEIGHT * DEFAULT_FACECAM_FRACTION)
    assert plan.top.output_height == OUTPUT_HEIGHT - plan.bottom.output_height == 1248
    # The frame is fit into the top pane at its sides' expense, and a blurred copy of the
    # frame's middle fills them as `fit` does, not black bars.
    assert plan.top.scaled_height == plan.top.output_height
    assert (plan.top.scaled_width, plan.top.pad_x, plan.top.pad_y) == (702, 188, 0)
    assert plan.top_fill == PixelRect(0, 336, 1080, 1248)


def test_screenshare_on_a_tall_source_blurs_the_top_panes_sides(tmp_path: Path) -> None:
    layout = ScreenShareLayout(facecam=FixedRegion(0.0, 0.8, 0.4, 0.2, fit="crop"))
    plan = plan_reframe(layout, 1080, 1920)
    command = build_export_command(
        tmp_path / "vod.mp4",
        Interval(10.0, 20.0),
        VideoStream(index=0, codec_name="h264", width=1080, height=1920),
        None,
        plan,
        tmp_path / "out.mp4",
        seek_s=8.0,
    )
    args = list(command.args)
    graph = args[args.index("-filter_complex") + 1]

    # The top pane is a blurred fill (a fifth of the pane's size) with the frame over it,
    # stacked over the facecam pane.
    assert "crop=w=1080:h=1248:x=0:y=336,scale=w=216:h=248,gblur=sigma=12:steps=4" in graph
    assert "scale=w=702:h=1248:flags=lanczos" in graph
    assert "overlay=x=188:y=0[ac_top]" in graph
    assert "[ac_top][ac_bot]vstack=inputs=2" in graph


def test_a_wide_or_cropped_screenshare_top_pane_needs_no_fill() -> None:
    cam = FixedRegion(*BOTTOM_LEFT_CAM, fit="crop")
    for size in ((1920, 1080), (1440, 1080), (321, 181)):
        plan = plan_reframe(ScreenShareLayout(facecam=cam), *size)
        assert plan.top_fill is None
        assert (plan.top.pad_x, plan.top.pad_y) == (0, 0)
    cropped = ScreenShareLayout(facecam=cam, crop=FixedRegion(0.0, 0.0, 1.0, 0.5, fit="crop"))
    assert plan_reframe(cropped, 1080, 1920).top_fill is None
    # `stacked` never has one.
    assert plan_reframe(StackedLayout(facecam=cam), 1080, 1920).top_fill is None


def test_a_screenshare_crop_zooms_the_top_pane_keeping_its_shape() -> None:
    crop = FixedRegion(0.5, 0.5, 0.5, 0.5, fit="crop")  # the bottom-right quarter
    layout = ScreenShareLayout(facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"), crop=crop)

    plan = plan_reframe(layout, 1920, 1080)

    assert isinstance(plan, StackedReframePlan)
    # The pane is still the frame's shape at the full width; only its source changes.
    assert (plan.top.output_width, plan.top.output_height) == (1080, 608)
    assert (plan.top.scaled_width, plan.top.scaled_height) == (1080, 608)
    top = plan.top.crop
    _assert_even_inside(top, 1920, 1080)
    assert top.x >= 960
    assert top.y >= 540
    assert _center(top) == pytest.approx((1440, 810), abs=2)
    assert top.width / top.height == pytest.approx(1080 / 608, abs=0.01)
    # The facecam pane below is unchanged by the crop.
    whole = plan_reframe(replace(layout, crop=None), 1920, 1080)
    assert plan.bottom == whole.bottom


def test_screenshare_and_its_face_are_validated() -> None:
    with pytest.raises(InvalidLayoutError, match="face"):
        ScreenShareLayout(facecam=FixedRegion(0, 0, 0.3, 0.3), face=(0.0, 0.0, 0.0, 0.1))


# --- render_clip: how layouts and overrides are resolved -----------------------------------------


@pytest.fixture
def rendered(monkeypatch: pytest.MonkeyPatch) -> list[ExportRequest]:
    """Capture the requests `render_clip` would encode, without running FFmpeg."""
    requests: list[ExportRequest] = []

    def fake_export(request: ExportRequest, **_: object) -> object:
        requests.append(request)
        return request

    monkeypatch.setattr(clip_module, "export_clip", fake_export)
    return requests


def _detection(
    status: FacecamStatus, region: Rect | None = None, face: Rect | None = None
) -> FacecamDetection:
    return FacecamDetection(status, region, face, 7, 7 if region else 0, f"{status} for the test")


def _never(_source: Path, _interval: Interval) -> FacecamDetection:
    raise AssertionError("detection must not run")


def _resolve(
    tmp_path: Path,
    rendered: list[ExportRequest],
    layout: str,
    *,
    detector: Callable[[Path, Interval], FacecamDetection] = _never,
    warnings: list[LayoutWarning] | None = None,
    **spec_fields: object,
) -> object:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(
        source,
        Interval(10.0, 40.0),
        tmp_path / "out.mp4",
        layout=layout,  # pyright: ignore[reportArgumentType]
        **spec_fields,  # pyright: ignore[reportArgumentType]
    )
    render_clip(
        spec,
        facecam_detector=detector,
        on_warning=None if warnings is None else warnings.append,
    )
    return rendered[-1].layout


def test_the_new_layouts_have_contract_names() -> None:
    assert FitLayout.name == "fit"
    assert ScreenShareLayout.name == "screenshare"
    assert {"fit", "screenshare"} <= set(LAYOUT_NAMES)
    assert layout_named("fit", None) == FitLayout()
    with pytest.raises(NoFacecamConfiguredError, match="screenshare"):
        layout_named("screenshare", None)


def test_a_fill_crop_reaches_the_center_crop_layout(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _resolve(tmp_path, rendered, "center_crop", crop=(0.72, 0.0, 0.28, 0.5))

    assert layout == CenterCrop(crop=FixedRegion(0.72, 0.0, 0.28, 0.5, fit="crop"))


def test_a_facecam_crop_skips_detection_and_the_preset_split(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _resolve(
        tmp_path,
        rendered,
        "stacked",
        facecam_crop=(0.4, 0.05, 0.2, 0.25),
        stacked_fallback=PRESET,
    )

    assert isinstance(layout, StackedLayout)
    assert layout.facecam == FixedRegion(0.4, 0.05, 0.2, 0.25, fit="crop")
    assert layout.face is None
    # Overrides use the default split, which is what the clip editor previews.
    assert layout.facecam_fraction == DEFAULT_FACECAM_FRACTION
    assert layout.avoid_facecam


def test_a_gameplay_crop_goes_with_the_detected_facecam(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    detection = _detection("found", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE)

    layout = _resolve(
        tmp_path,
        rendered,
        "stacked",
        detector=lambda *_: detection,
        crop=(0.3, 0.0, 0.6, 0.9),
        stacked_fallback=PRESET,
    )

    assert isinstance(layout, StackedLayout)
    assert layout.facecam == FixedRegion(*BOTTOM_LEFT_CAM, fit="crop")
    assert layout.face == BOTTOM_LEFT_FACE
    assert layout.gameplay == FixedRegion(0.3, 0.0, 0.6, 0.9, fit="crop")
    assert not layout.avoid_facecam
    assert layout.facecam_fraction == DEFAULT_FACECAM_FRACTION


def test_without_overrides_stacked_is_unchanged(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _resolve(
        tmp_path,
        rendered,
        "stacked",
        detector=lambda *_: _detection("not_found"),
        stacked_fallback=PRESET,
    )

    assert layout == PRESET


def test_a_stacked_fallback_to_center_crop_keeps_the_fill_crop(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _resolve(
        tmp_path,
        rendered,
        "stacked",
        detector=lambda *_: _detection("not_found"),
        crop=(0.3, 0.0, 0.6, 0.9),
    )

    assert layout == CenterCrop(crop=FixedRegion(0.3, 0.0, 0.6, 0.9, fit="crop"))


@pytest.mark.parametrize("layout", ["fit", "configured_region", "screenshare"])
def test_fit_ignores_crops_and_the_others_use_the_ones_they_have_panes_for(
    tmp_path: Path, rendered: list[ExportRequest], layout: str
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(
        source,
        Interval(10.0, 40.0),
        tmp_path / "out.mp4",
        layout=layout,  # pyright: ignore[reportArgumentType]
        crop=(0.3, 0.0, 0.6, 0.9),
        facecam_crop=BOTTOM_LEFT_CAM,
    )

    render_clip(spec, region=(0.25, 0.0, 0.5, 1.0), facecam_detector=_never)

    resolved = rendered[-1].layout
    crop = FixedRegion(0.3, 0.0, 0.6, 0.9, fit="crop")
    expected = {
        "fit": FitLayout(),
        # The crop replaces the configured region, as for center_crop.
        "configured_region": CenterCrop(crop=crop),
        "screenshare": ScreenShareLayout(
            facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"), crop=crop
        ),
    }
    assert resolved == expected[layout]


def test_configured_region_without_a_crop_keeps_the_region(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(source, Interval(10.0, 40.0), tmp_path / "out.mp4", layout="configured_region")

    render_clip(spec, region=(0.25, 0.0, 0.5, 1.0), facecam_detector=_never)

    assert rendered[-1].layout == FixedRegion(0.25, 0.0, 0.5, 1.0, fit="crop")


def test_a_screenshare_that_falls_back_to_fit_drops_its_crop(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    layout = _resolve(
        tmp_path,
        rendered,
        "screenshare",
        detector=lambda *_: _detection("not_found"),
        crop=(0.5, 0.0, 0.5, 0.5),
    )

    assert layout == FitLayout()


@pytest.mark.parametrize("layout", ["center_crop", "fit", "stacked"])
def test_an_invalid_crop_fails_whatever_the_layout(
    tmp_path: Path, rendered: list[ExportRequest], layout: str
) -> None:
    with pytest.raises(InvalidLayoutError, match="facecam_crop"):
        _resolve(tmp_path, rendered, layout, facecam_crop=(2.0, 0.0, 0.3, 0.3))
    assert rendered == []


def test_screenshare_uses_the_detected_facecam_and_face(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    warnings: list[LayoutWarning] = []
    detection = _detection("found", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE)

    layout = _resolve(
        tmp_path, rendered, "screenshare", detector=lambda *_: detection, warnings=warnings
    )

    assert layout == ScreenShareLayout(
        facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"), face=BOTTOM_LEFT_FACE
    )
    assert warnings == []


def test_screenshare_uses_an_explicit_region(tmp_path: Path, rendered: list[ExportRequest]) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(source, Interval(10.0, 40.0), tmp_path / "out.mp4", layout="screenshare")

    render_clip(spec, facecam_region=BOTTOM_LEFT_CAM, facecam_detector=_never)

    assert rendered[-1].layout == ScreenShareLayout(
        facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop")
    )


@pytest.mark.parametrize(
    ("detection", "preset", "expected", "effective", "note_part"),
    [
        pytest.param(_detection("not_found"), None, FitLayout(), "fit", "whole frame", id="none"),
        pytest.param(
            _detection("full_camera"), PRESET, FitLayout(), "fit", "camera fills", id="full-camera"
        ),
        pytest.param(
            _detection("not_found"),
            PRESET,
            ScreenShareLayout(facecam=PRESET.facecam),
            "screenshare",
            "saved facecam",
            id="preset",
        ),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT_CAM),
            None,
            ScreenShareLayout(facecam=FixedRegion(*BOTTOM_LEFT_CAM, fit="crop")),
            "screenshare",
            "estimated",
            id="estimate",
        ),
    ],
)
def test_screenshare_without_a_detected_facecam_falls_back_and_says_so(
    tmp_path: Path,
    rendered: list[ExportRequest],
    detection: FacecamDetection,
    preset: StackedLayout | None,
    expected: object,
    effective: str,
    note_part: str,
) -> None:
    warnings: list[LayoutWarning] = []

    layout = _resolve(
        tmp_path,
        rendered,
        "screenshare",
        detector=lambda *_: detection,
        warnings=warnings,
        stacked_fallback=preset,
    )

    assert layout == expected
    assert [w.effective_layout for w in warnings] == [effective]
    assert note_part in warnings[0].note
    if effective == "fit":
        assert "rendering fit instead of screenshare" in warnings[0].message


def test_a_failed_detection_renders_screenshare_as_fit(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    warnings: list[LayoutWarning] = []

    def broken(_source: Path, _interval: Interval) -> FacecamDetection:
        raise RuntimeError("couldn't load the face cascade")

    layout = _resolve(tmp_path, rendered, "screenshare", detector=broken, warnings=warnings)

    assert layout == FitLayout()
    assert warnings[0].detection_failed
    assert warnings[0].effective_layout == "fit"
    assert "whole frame" in warnings[0].note


# Mostly past the right edge: 0.005 of the width (about 10 px of 1920) is inside the frame.
SLIVER = _detection("found", (0.995, 0.5, 0.2, 0.3), (0.996, 0.55, 0.003, 0.05))


def test_a_detected_sliver_of_the_frame_counts_as_no_detection() -> None:
    asked: list[int] = []

    def frame_size() -> tuple[int, int]:
        asked.append(1)
        return (1920, 1080)

    assert choose_facecam(SLIVER, None, frame_size=frame_size) == (None, None)
    assert choose_facecam(SLIVER, PRESET, frame_size=frame_size) == (PRESET, "preset")
    assert len(asked) == 2
    # On a frame where the part inside is wide enough, or without the frame's size, it's kept.
    kept, source = choose_facecam(SLIVER, None, frame_size=lambda: (7680, 4320))
    assert source == "detected"
    assert kept is not None
    assert kept.facecam.width == pytest.approx(0.005)
    assert choose_facecam(SLIVER, None)[1] == "detected"
    # A box inside the frame never needs the frame's size.
    inside = _detection("found", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE)
    assert choose_facecam(inside, None, frame_size=lambda: pytest.fail("not asked"))[1] == (
        "detected"
    )


@pytest.mark.ffmpeg
def test_a_render_falls_back_instead_of_failing_on_a_sliver(
    make_test_media: Callable[..., Path], tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    warnings: list[LayoutWarning] = []
    spec = ClipSpec(source, Interval(0.5, 1.5), tmp_path / "out.mp4", layout="stacked")

    render_clip(spec, facecam_detector=lambda *_: SLIVER, on_warning=warnings.append)

    # 0.005 of 320 px is under 2 px: no pane could show it, so the clip is a center crop.
    assert rendered[-1].layout == CenterCrop()
    assert [w.effective_layout for w in warnings] == ["center_crop"]


def test_screenshare_with_detection_off_needs_a_facecam(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    with pytest.raises(NoFacecamConfiguredError, match="screenshare"):
        _resolve(tmp_path, rendered, "screenshare", detect_facecam=False)
    layout = _resolve(
        tmp_path, rendered, "screenshare", detect_facecam=False, stacked_fallback=PRESET
    )
    assert layout == ScreenShareLayout(facecam=PRESET.facecam)


@pytest.mark.parametrize(
    ("detection", "preset", "facecam", "source"),
    [
        pytest.param(None, None, None, None, id="failed-without-a-preset"),
        pytest.param(None, PRESET, PRESET.facecam, "preset", id="failed-with-a-preset"),
        pytest.param(
            _detection("found", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE),
            PRESET,
            FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"),
            "detected",
            id="found",
        ),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT_CAM, BOTTOM_LEFT_FACE),
            PRESET,
            FixedRegion(*BOTTOM_LEFT_CAM, fit="crop"),
            "estimated",
            id="estimate-outside-the-preset",
        ),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT_CAM, (0.8, 0.1, 0.05, 0.08)),
            PRESET,
            PRESET.facecam,
            "preset",
            id="estimate-inside-the-preset",
        ),
        pytest.param(_detection("not_found"), PRESET, PRESET.facecam, "preset", id="preset"),
        pytest.param(_detection("inconsistent"), None, None, None, id="none"),
        pytest.param(_detection("full_camera"), PRESET, None, None, id="full-camera"),
        pytest.param(
            _detection("found", (0.8, 0.75, 0.3, 0.3)),
            None,
            FixedRegion(0.8, 0.75, 0.2, 0.25, fit="crop"),
            "detected",
            id="clamped-to-the-frame",
        ),
        pytest.param(
            _detection("found", (1.2, 0.0, 0.2, 0.2)), PRESET, PRESET.facecam, "preset", id="off"
        ),
    ],
)
def test_choose_facecam_follows_the_render_order(
    detection: FacecamDetection | None,
    preset: StackedLayout | None,
    facecam: FixedRegion | None,
    source: str | None,
) -> None:
    layout, chosen = choose_facecam(detection, preset)

    assert chosen == source
    if facecam is None:
        assert layout is None
    else:
        assert layout is not None
        assert _numbers(layout.facecam) == pytest.approx(_numbers(facecam))
        # A detection keeps the preset's split; the estimate drops the preset altogether.
        expected_fraction = PRESET.facecam_fraction if source in ("detected", "preset") else 0.35
        if preset is not None:
            assert layout.facecam_fraction == expected_fraction


def test_a_detected_box_past_the_frame_still_renders(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    detection = _detection("found", (0.8, 0.75, 0.3, 0.3), (0.85, 0.8, 0.1, 0.1))

    layout = _resolve(tmp_path, rendered, "stacked", detector=lambda *_: detection)

    assert isinstance(layout, StackedLayout)
    assert _numbers(layout.facecam) == pytest.approx((0.8, 0.75, 0.2, 0.25))


def _numbers(region: FixedRegion) -> tuple[float, float, float, float]:
    return (region.x, region.y, region.width, region.height)


# --- CLI flags -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("args", "message"),
    [
        pytest.param(["--crop", "0.1,0.2,0.3"], "invalid --crop: expected four numbers", id="3"),
        pytest.param(["--crop", "0,0,640,360"], "invalid --crop", id="pixels"),
        pytest.param(["--facecam-crop", "1.5,0,0.2,0.2"], "invalid --facecam-crop", id="outside"),
        pytest.param(
            ["--facecam-crop", "0,0,0.2,0.2", "--facecam-region", "0,0,0.2,0.2"],
            "not both",
            id="both-facecam-flags",
        ),
    ],
)
def test_the_export_command_rejects_bad_crop_flags(
    tmp_path: Path, args: list[str], message: str
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")

    result = CliRunner().invoke(
        app, ["export", str(video), "--start", "0", "--end", "5", "--layout", "stacked", *args]
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert message in result.output


# --- Rendered pixels (generated media) ---------------------------------------------------------

SOURCE_W, SOURCE_H = 640, 360


def _make_source(path: Path, video_filter: str, base: str = "blue") -> Path:
    """A 2 s 640x360 clip with a tone: a `base` color frame with `video_filter` drawn on it."""
    run_command(
        ffmpeg_command(
            "-y",
            *("-f", "lavfi", "-i", f"color=c={base}:s={SOURCE_W}x{SOURCE_H}:r=10:d=2"),
            *("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2"),
            *("-vf", video_filter),
            *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"),
            *("-c:a", "aac", "-shortest", path),
        ),
        timeout_s=60,
    )
    return path


def _box(rect: Rect, color: str) -> str:
    x, y, w, h = rect
    return (
        f"drawbox=x={round(x * SOURCE_W)}:y={round(y * SOURCE_H)}:w={round(w * SOURCE_W)}:"
        f"h={round(h * SOURCE_H)}:color={color}:t=fill"
    )


def _row(video: Path, y: int, x: int = 0, width: int = OUTPUT_WIDTH) -> list[tuple[int, int, int]]:
    """RGB pixels of one row of frame 5 (0.5 s in) of `video`."""
    out = run_command(
        ffmpeg_command(
            *("-i", video),
            *("-vf", f"select=eq(n\\,5),format=rgb24,crop={width}:1:{x}:{y}"),
            *("-frames:v", "1", "-f", "rawvideo", "-"),
        ),
        timeout_s=30,
    ).stdout
    assert len(out) == 3 * width
    return [(out[i], out[i + 1], out[i + 2]) for i in range(0, len(out), 3)]


def _pixel(video: Path, x: int, y: int) -> tuple[int, int, int]:
    return _row(video, y, x, 1)[0]


def _is(color: str, rgb: tuple[int, int, int]) -> bool:
    r, g, b = rgb
    return {
        "red": r > 180 and g < 80 and b < 80,
        "green": g > 100 and r < 80 and b < 80,
        "blue": b > 180 and r < 80 and g < 80,
    }[color]


def _export(*args: str) -> None:
    result = CliRunner().invoke(app, ["export", *args, "--start", "0.2", "--end", "1.6"])
    assert result.exit_code == ExitCode.SUCCESS, result.output


@pytest.fixture
def artifacts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))
    get_settings.cache_clear()
    yield tmp_path
    get_settings.cache_clear()


@pytest.mark.ffmpeg
def test_a_fill_crop_renders_the_chosen_side_of_the_frame(artifacts: Path) -> None:
    # Red left half, blue right half: each crop shows only its own half.
    source = _make_source(artifacts / "halves.mp4", _box((0.0, 0.0, 0.5, 1.0), "red"))
    left, right = artifacts / "left.mp4", artifacts / "right.mp4"

    _export(str(source), "--crop", "0.05,0,0.3,1", "--output", str(left))
    _export(str(source), "--crop", "0.6,0,0.3,1", "--output", str(right))

    for x, y in ((20, 20), (540, 960), (1060, 1900)):
        assert _is("red", _pixel(left, x, y))
        assert _is("blue", _pixel(right, x, y))


@pytest.mark.ffmpeg
def test_stacked_crops_put_the_chosen_areas_in_their_panes(artifacts: Path) -> None:
    # A green "webcam" at the top center, where detection wouldn't look for one, and a red
    # game area at the right of a blue frame.
    cam: Rect = (0.4, 0.05, 0.2, 0.25)
    game: Rect = (0.72, 0.05, 0.25, 0.9)
    source = _make_source(
        artifacts / "stream.mp4", f"{_box(cam, 'green')},{_box((0.7, 0.0, 0.3, 1.0), 'red')}"
    )
    out = artifacts / "stacked.mp4"

    _export(
        str(source),
        "--layout",
        "stacked",
        "--facecam-crop",
        ",".join(map(str, cam)),
        "--crop",
        ",".join(map(str, game)),
        "--output",
        str(out),
    )

    info = probe(out)
    assert (info.video_streams[0].width, info.video_streams[0].height) == (1080, 1920)
    top_h = round(OUTPUT_HEIGHT * DEFAULT_FACECAM_FRACTION)
    for x, y in ((20, 20), (540, top_h // 2), (1060, top_h - 10)):
        assert _is("green", _pixel(out, x, y))
    for x, y in ((20, top_h + 10), (540, 1300), (1060, 1900)):
        assert _is("red", _pixel(out, x, y))


@pytest.mark.ffmpeg
def test_fit_shows_the_sharp_frame_over_a_blurred_fill(artifacts: Path) -> None:
    # Red left third, black and white stripes (8 px) in the middle third, blue right third.
    stripes = "drawgrid=w=16:h=4000:t=8:color=white"
    source = _make_source(
        artifacts / "thirds.mp4",
        f"{_box((0.0, 0.0, 1 / 3, 1.0), 'red')},{_box((2 / 3, 0.0, 1 / 3, 1.0), 'blue')},"
        f"split[a][b];[b]crop=214:360:213:0,format=gray,{stripes}[s];[a][s]overlay=213:0",
        base="black",
    )
    out = artifacts / "fit.mp4"

    _export(str(source), "--layout", "fit", "--output", str(out))

    # The whole frame, 1080x608 at y 656: its thirds are where they should be.
    assert _is("red", _pixel(out, 60, 960))
    assert _is("blue", _pixel(out, 1020, 960))
    sharp = [sum(p) / 3 for p in _row(out, 960, 400, 280)]
    # Above it, the blurred 9:16 middle of the frame: the stripes average out to gray.
    blurred = [sum(p) / 3 for p in _row(out, 300, 400, 280)]
    assert statistics.pstdev(sharp) > 60
    assert statistics.pstdev(blurred) < 12
    assert 60 < statistics.mean(blurred) < 200


@pytest.mark.ffmpeg
def test_screenshare_shows_the_whole_frame_over_the_facecam(artifacts: Path) -> None:
    cam: Rect = (0.0, 0.6, 0.3, 0.4)
    source = _make_source(
        artifacts / "screen.mp4",
        f"{_box(cam, 'green')},{_box((0.8, 0.0, 0.2, 0.2), 'red')}",
    )
    out = artifacts / "screenshare.mp4"

    _export(
        str(source),
        "--layout",
        "screenshare",
        "--facecam-crop",
        ",".join(map(str, cam)),
        "--output",
        str(out),
    )

    # Top 1080x608: the whole frame, its red corner top right and green webcam bottom left.
    assert _is("red", _pixel(out, 972, 60))
    assert _is("blue", _pixel(out, 540, 300))
    assert _is("green", _pixel(out, 60, 560))
    # Below, 1080x1312: the webcam enlarged to fill the pane.
    for x, y in ((20, 620), (540, 1264), (1060, 1900)):
        assert _is("green", _pixel(out, x, y))


@pytest.mark.ffmpeg
def test_a_screenshare_crop_fills_the_top_pane_with_that_area(artifacts: Path) -> None:
    cam: Rect = (0.0, 0.6, 0.3, 0.4)
    corner: Rect = (0.8, 0.0, 0.2, 0.2)  # the frame's shape, so it fills the pane exactly
    source = _make_source(artifacts / "screen.mp4", f"{_box(cam, 'green')},{_box(corner, 'red')}")
    out = artifacts / "zoomed.mp4"

    _export(
        str(source),
        *("--layout", "screenshare"),
        *("--facecam-crop", ",".join(map(str, cam))),
        *("--crop", ",".join(map(str, corner))),
        *("--output", str(out)),
    )

    # Top 1080x608: only the red corner, enlarged; below, the webcam as before.
    for x, y in ((20, 20), (540, 300), (1060, 590)):
        assert _is("red", _pixel(out, x, y))
    for x, y in ((20, 620), (540, 1264), (1060, 1900)):
        assert _is("green", _pixel(out, x, y))


@pytest.mark.ffmpeg
def test_screenshare_without_a_facecam_renders_fit_and_warns(
    artifacts: Path, make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4", duration_s=3.0)
    out = artifacts / "fallback.mp4"

    result = CliRunner().invoke(
        app,
        [
            *("export", str(video), "--start", "0.5", "--end", "2"),
            *("--layout", "screenshare", "--output", str(out)),
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "rendering fit instead of screenshare" in result.output
    assert (probe(out).video_streams[0].width, probe(out).video_streams[0].height) == (
        1080,
        1920,
    )
