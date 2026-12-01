"""Tests for clips framed in parts (`TimedLayout`) and for the focus fields (#301)."""

from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest

from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest, build_export_command, export_clip
from autoclipper.export.reframe import (
    CenterCrop,
    InvalidLayoutError,
    LayoutPart,
    PixelRect,
    ReframePlan,
    StackedLayout,
    StackedReframePlan,
    TimedLayout,
    TimedReframePlan,
    plan_reframe,
    stacked_layout_from_region,
)
from autoclipper.ffmpeg import AudioStream, VideoStream, probe

CAM = (0.74, 0.0, 0.26, 0.45)
STACKED = stacked_layout_from_region(CAM)


def _timed(*parts: tuple[float, float, CenterCrop | StackedLayout]) -> TimedLayout:
    return TimedLayout(tuple(LayoutPart(s, e, layout) for s, e, layout in parts))


# --- Focus -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("focus", "x"),
    [
        pytest.param(None, 656, id="centered"),
        pytest.param(0.25, 176, id="left"),
        pytest.param(0.05, 0, id="clamped-left"),
        pytest.param(0.95, 1314, id="clamped-right"),
    ],
)
def test_a_center_crop_focus_moves_the_9_16_area(focus: float | None, x: int) -> None:
    plan = plan_reframe(CenterCrop(focus=focus), 1920, 1080)

    assert plan.crop == PixelRect(x, 0, 606, 1080)


def test_a_crop_override_wins_over_the_focus() -> None:
    from autoclipper.export.reframe import crop_override

    override = crop_override((0.0, 0.0, 0.3, 1.0))

    plan = plan_reframe(CenterCrop(crop=override, focus=0.9), 1920, 1080)

    assert plan.crop.x < 100


def test_the_gameplay_focus_moves_the_stacked_gameplay_pane() -> None:
    centered = plan_reframe(STACKED, 1920, 1080).bottom.crop
    left = plan_reframe(
        StackedLayout(facecam=STACKED.facecam, gameplay_focus=0.25), 1920, 1080
    ).bottom.crop

    assert left.x < centered.x
    assert left.x == 12  # 934 px centered on 480 px starts at 13, kept even
    assert (left.width, left.height) == (centered.width, centered.height)


def test_a_focused_gameplay_pane_still_moves_off_the_facecam() -> None:
    right = plan_reframe(
        StackedLayout(facecam=STACKED.facecam, gameplay_focus=0.95), 1920, 1080
    ).bottom.crop

    assert right.x + right.width <= round(CAM[0] * 1920)


@pytest.mark.parametrize("focus", [-0.1, 1.5, float("nan")])
def test_a_focus_outside_the_frame_is_refused(focus: float) -> None:
    with pytest.raises(InvalidLayoutError, match="focus"):
        CenterCrop(focus=focus)
    with pytest.raises(InvalidLayoutError, match="gameplay_focus"):
        StackedLayout(facecam=STACKED.facecam, gameplay_focus=focus)


# --- TimedLayout -------------------------------------------------------------------------------


def test_parts_must_follow_each_other_from_zero() -> None:
    with pytest.raises(InvalidLayoutError, match="at least one"):
        TimedLayout(())
    with pytest.raises(InvalidLayoutError, match="follow each other"):
        _timed((1.0, 2.0, CenterCrop()))
    with pytest.raises(InvalidLayoutError, match="follow each other"):
        _timed((0.0, 2.0, CenterCrop()), (3.0, 4.0, CenterCrop()))
    with pytest.raises(InvalidLayoutError, match="follow each other"):
        _timed((0.0, 0.0, CenterCrop()))


def test_each_part_gets_its_own_plan() -> None:
    plan = plan_reframe(_timed((0.0, 2.0, STACKED), (2.0, 5.0, CenterCrop(focus=0.2))), 1920, 1080)

    assert isinstance(plan, TimedReframePlan)
    assert isinstance(plan.parts[0][2], StackedReframePlan)
    assert isinstance(plan.parts[1][2], ReframePlan)
    assert plan.parts[1][:2] == (2.0, 5.0)


def test_parts_become_frame_ranges() -> None:
    plan = plan_reframe(
        _timed((0.0, 1.5, CenterCrop()), (1.5, 1.51, STACKED), (1.51, 4.0, CenterCrop(focus=0.1))),
        1920,
        1080,
    )

    ranges = plan.frame_ranges(30)

    # The 10 ms part has no frame of its own and goes.
    assert [(first, end) for first, end, _ in ranges] == [(0, 45), (45, None)]


def test_neighbouring_parts_framed_alike_are_one_range() -> None:
    plan = plan_reframe(
        _timed((0.0, 1.0, CenterCrop()), (1.0, 2.0, CenterCrop()), (2.0, 3.0, STACKED)), 1920, 1080
    )

    assert [(first, end) for first, end, _ in plan.frame_ranges(30)] == [(0, 60), (60, None)]


def test_a_padded_cut_moves_the_parts_later() -> None:
    plan = plan_reframe(_timed((0.0, 2.0, CenterCrop()), (2.0, 4.0, STACKED)), 1920, 1080)

    padded = plan.shifted(1.0)  # the cut starts 1 s before the clip
    clamped = plan.shifted(-2.5)  # the cut starts 2.5 s after it: the first part is gone

    assert [(s, e) for s, e, _ in padded.parts] == [(0.0, 3.0), (3.0, 5.0)]
    assert [(s, e) for s, e, _ in clamped.parts] == [(0.0, 1.5)]
    assert isinstance(clamped.parts[0][2], StackedReframePlan)
    assert plan.shifted(0.0) is plan


def test_the_graph_splits_trims_frames_each_part_and_joins_them() -> None:
    plan = plan_reframe(_timed((0.0, 1.5, STACKED), (1.5, 4.0, CenterCrop())), 1920, 1080)

    graph = plan.filter_complex("0:0", ("fps=fps=30",), ("format=yuv420p",), frame_rate=30)

    assert graph.startswith("[0:0]fps=fps=30,split=2[ac_p0_in][ac_p1_in];")
    assert "[ac_p0_in]trim=start_frame=0:end_frame=45,setpts=PTS-STARTPTS,split=2" in graph
    assert "[ac_p0_top_in]" in graph  # the stacked part's own labels don't clash
    assert "[ac_p1_in]trim=start_frame=45,setpts=PTS-STARTPTS,crop=" in graph
    assert graph.endswith("[ac_p0][ac_p1]concat=n=2:v=1:a=0,format=yuv420p[ac_vout]")


def test_one_part_left_needs_no_split() -> None:
    plan = plan_reframe(_timed((0.0, 4.0, CenterCrop())), 1920, 1080)

    graph = plan.filter_complex("0:0", ("fps=fps=30",), ("format=yuv420p",), frame_rate=30)

    assert graph == (
        "[0:0]fps=fps=30,crop=w=606:h=1080:x=656:y=0,scale=w=1080:h=1920:flags=lanczos,"
        "setsar=1,format=yuv420p[ac_vout]"
    )


def test_the_export_command_uses_the_timed_graph(tmp_path: Path) -> None:
    plan = plan_reframe(_timed((0.0, 1.0, CenterCrop()), (1.0, 3.0, STACKED)), 1920, 1080)
    video = VideoStream(index=0, codec_name="h264", width=1920, height=1080)
    audio = AudioStream(index=1, codec_name="aac", sample_rate_hz=48000, channels=2)

    command = build_export_command(
        tmp_path / "in.mp4",
        Interval(10.0, 13.0),
        video,
        audio,
        plan,
        tmp_path / "out.mp4",
        seek_s=9.0,
    )

    graph = command.args[command.args.index("-filter_complex") + 1]
    assert "concat=n=2" in graph
    assert "trim=start_frame=30" in graph  # 1 s at the default 30 fps


def test_a_timed_layout_renders_each_part_with_its_framing(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    source = make_test_media("vod.mp4", duration_s=4.0, video_size=(320, 180))
    layout = _timed(
        (0.0, 1.0, CenterCrop(focus=0.1)),
        (1.0, 2.0, stacked_layout_from_region((0.6, 0.0, 0.4, 0.5))),
        (2.0, 3.0, CenterCrop(focus=0.9)),
    )

    result = export_clip(ExportRequest(source, Interval(0.5, 3.5), tmp_path / "out.mp4", layout))

    assert result.duration_s == pytest.approx(3.0, abs=0.05)
    assert (result.width, result.height) == (1080, 1920)
    assert isinstance(result.reframe, TimedReframePlan)
    info = probe(result.output)
    assert info.video_streams[0].width == 1080


def test_captions_burn_in_over_the_joined_parts(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    from autoclipper.export.captions import (
        CaptionLine,
        Word,
        ass_subtitles,
        ffmpeg_supports_subtitles,
        subtitles_filter,
    )

    if not ffmpeg_supports_subtitles():
        pytest.skip("this FFmpeg has no subtitles filter")
    source = make_test_media("vod.mp4", duration_s=4.0, video_size=(320, 180))
    words = [Word("across", 0.2, 0.6), Word("the", 0.7, 0.9), Word("parts", 1.0, 2.6)]
    ass = tmp_path / "captions.ass"
    line = CaptionLine("across the parts", 0.2, 2.6, tuple(words))
    ass.write_text(ass_subtitles([line]), encoding="utf-8")
    layout = _timed((0.0, 1.5, STACKED), (1.5, 3.0, CenterCrop(focus=0.3)))

    result = export_clip(
        ExportRequest(source, Interval(0.5, 3.5), tmp_path / "out.mp4", layout),
        video_filters=[subtitles_filter(ass)],
    )

    assert result.duration_s == pytest.approx(3.0, abs=0.05)


def _gradient_video(path: Path) -> Path:
    """A still 4 s video getting brighter from left to right, with silent audio."""
    from autoclipper.ffmpeg import ffmpeg_command, run_command

    run_command(
        ffmpeg_command(
            "-y",
            *(
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=320x180:r=25:d=4,geq=lum='X*255/W':cb=128:cr=128",
            ),
            *("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"),
            *("-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path),
        ),
        timeout_s=60,
    )
    return path


def _gray_at(path: Path, time_s: float) -> np.ndarray:
    from autoclipper.ffmpeg import ffmpeg_command, run_command

    data = run_command(
        ffmpeg_command(
            *("-ss", f"{time_s:.3f}", "-i", path, "-frames:v", "1"),
            *("-vf", "scale=54:96,format=gray", "-f", "rawvideo", "-"),
        ),
        timeout_s=60,
    ).stdout
    return np.frombuffer(data, dtype=np.uint8).reshape(96, 54)


@pytest.mark.ffmpeg
def test_each_part_of_a_timed_render_is_framed_its_own_way(tmp_path: Path) -> None:
    source = _gradient_video(tmp_path / "gradient.mp4")
    layout = _timed(
        (0.0, 1.0, CenterCrop(focus=0.0)),  # the dark left edge
        (1.0, 2.0, CenterCrop(focus=1.0)),  # the bright right edge
        (2.0, 3.0, stacked_layout_from_region((0.0, 0.0, 0.3, 0.5))),  # dark top, middle below
    )

    result = export_clip(ExportRequest(source, Interval(0.5, 3.5), tmp_path / "out.mp4", layout))

    left, right, stacked = (_gray_at(result.output, t) for t in (0.5, 1.5, 2.5))
    assert left.mean() < 60
    assert right.mean() > 190
    assert stacked[:30].mean() < 60  # the facecam pane, cut from the dark top-left
    assert 90 < stacked[40:].mean() < 170  # the gameplay pane, the middle of the gradient


def test_a_layout_fingerprint_is_stable_and_tells_layouts_apart() -> None:
    from autoclipper.export.reframe import layout_fingerprint

    one = _timed((0.0, 1.0, CenterCrop(focus=0.25)), (1.0, 3.0, STACKED))
    same = _timed((0.0, 1.0, CenterCrop(focus=0.25)), (1.0, 3.0, stacked_layout_from_region(CAM)))
    moved = _timed((0.0, 1.5, CenterCrop(focus=0.25)), (1.5, 3.0, STACKED))

    assert layout_fingerprint(one) == layout_fingerprint(same)
    assert layout_fingerprint(one) != layout_fingerprint(moved)
    assert layout_fingerprint(CenterCrop()) != layout_fingerprint(CenterCrop(focus=0.5))
    assert len(layout_fingerprint(one)) == 16
