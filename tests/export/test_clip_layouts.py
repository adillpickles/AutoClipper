"""Tests for the layout tolerance and the frame-size cache of `autoclipper.export.clip` (#313)."""

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest

from autoclipper.export import clip as clip_module
from autoclipper.export.clip import (
    FACECAM_BOX_TOLERANCE,
    LAYOUT_REGION_TOLERANCE,
    ClipSpec,
    layout_signature,
    layouts_close,
    resolve_layout,
)
from autoclipper.export.cut import Interval
from autoclipper.export.facecam import FacecamDetection
from autoclipper.export.reframe import (
    CenterCrop,
    LayoutPart,
    TimedLayout,
    stacked_layout_from_region,
)

CAM = (0.74, 0.04, 0.24, 0.3)
FACE = (0.8, 0.08, 0.1, 0.16)


def _stacked(region: tuple[float, float, float, float], focus: float | None = None) -> object:
    layout = stacked_layout_from_region(region, face=FACE)
    return layout_signature(replace(layout, gameplay_focus=focus))


def _timed(boundary: float, region: tuple[float, float, float, float] = CAM) -> object:
    return layout_signature(
        TimedLayout(
            (
                LayoutPart(0.0, boundary, stacked_layout_from_region(region, face=FACE)),
                LayoutPart(boundary, 30.0, CenterCrop(focus=0.5)),
            )
        )
    )


def test_a_box_that_moved_less_than_a_hundredth_of_the_frame_is_the_same_framing() -> None:
    shifted = (CAM[0] - 0.006, CAM[1] + 0.004, CAM[2] + 0.006, CAM[3])
    moved = (CAM[0] - 0.03, CAM[1], CAM[2] + 0.03, CAM[3])

    assert layouts_close(_stacked(CAM), _stacked(shifted))
    assert not layouts_close(_stacked(CAM), _stacked(moved))
    assert LAYOUT_REGION_TOLERANCE == 0.01


def test_a_facecam_box_is_measured_against_its_own_size() -> None:
    """The facecam box fills the facecam pane, so its edges count against the box's size
    (`FACECAM_BOX_TOLERANCE`): the 1-2 % of the frame a remembered box settles by on most clips
    doesn't render a clip again; a box that grows to show the whole webcam does."""
    settled = (CAM[0] - 0.015, CAM[1] + 0.01, CAM[2] + 0.015, CAM[3] - 0.01)  # 1-1.5 %
    whole_webcam = (CAM[0] - 0.06, CAM[1] - 0.03, CAM[2] + 0.06, CAM[3] + 0.06)
    tight_guess = (0.79, 0.06, 0.14, 0.2)  # a box estimated around the face

    assert FACECAM_BOX_TOLERANCE == 0.08
    assert layouts_close(_stacked(CAM), _stacked(settled))
    assert not layouts_close(_stacked(CAM), _stacked(whole_webcam))
    assert not layouts_close(_stacked(tight_guess), _stacked(CAM))
    # The rest of the layout keeps the frame's hundredth: a focus is no box.
    assert not layouts_close(_stacked(CAM, focus=0.5), _stacked(settled, focus=0.53))


def test_part_boundaries_count_within_half_a_second() -> None:
    assert layouts_close(_timed(12.0), _timed(12.4))
    assert not layouts_close(_timed(12.0), _timed(14.5))
    # Another kind of framing, or another number of parts, is never the same.
    assert not layouts_close(_timed(12.0), _stacked(CAM))
    one_part = layout_signature(TimedLayout((LayoutPart(0.0, 30.0, CenterCrop()),)))
    assert not layouts_close(_timed(12.0), one_part)


def test_a_centred_focus_is_the_same_as_none() -> None:
    assert layouts_close(_stacked(CAM), _stacked(CAM, focus=0.505))
    assert not layouts_close(_stacked(CAM), _stacked(CAM, focus=0.62))


@pytest.mark.ffmpeg
def test_the_frame_size_is_probed_once_per_file(
    make_test_media: Callable[..., Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    video = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    probes: list[Path] = []
    real_probe = clip_module.probe

    def counting_probe(path: Path, **kwargs: object) -> object:
        probes.append(path)
        return real_probe(path, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(clip_module, "probe", counting_probe)
    monkeypatch.setattr(clip_module, "_FRAME_SIZES", type(clip_module._FRAME_SIZES)())  # pyright: ignore[reportPrivateUsage]
    found = FacecamDetection("found", (0.9, 0.0, 0.2, 0.3), FACE, 7, 7, "found past the edge")
    spec = ClipSpec(source=video, interval=Interval(0.5, 1.5), output=video, layout="stacked")

    for _ in range(3):
        resolve_layout(spec, facecam_detector=lambda *_: found)

    assert probes == [video]
