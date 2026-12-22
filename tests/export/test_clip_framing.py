"""Tests for how `render_clip` frames a ``stacked`` clip part by part (#301).

`detect_facecam` is replaced by a fake that returns a detection with per-frame samples, and
`export_clip` by one that records the request, so these tests pin down the layout and the
warnings, not FFmpeg.
"""

from pathlib import Path

import pytest
from typer.testing import CliRunner

from autoclipper.cli import ExitCode, app
from autoclipper.export import clip as clip_module
from autoclipper.export.clip import (
    ClipSpec,
    LayoutWarning,
    NoFacecamConfiguredError,
    frame_clip,
    render_clip,
)
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.export.facecam import (
    FacecamDetection,
    FacecamSample,
    FacecamStatus,
    Region,
    SampleState,
)
from autoclipper.export.framing import ClipFraming
from autoclipper.export.reframe import (
    CenterCrop,
    FitLayout,
    FixedRegion,
    ScreenShareLayout,
    StackedLayout,
    TimedLayout,
    stacked_layout_from_region,
)

CAM: Region = (0.74, 0.0, 0.26, 0.45)
FACE: Region = (0.83, 0.08, 0.05, 0.09)
BIG: Region = (0.4, 0.3, 0.15, 0.3)
PRESET = stacked_layout_from_region((0.0, 0.6, 0.3, 0.4), facecam_fraction=0.4)
LETTERS: dict[str, SampleState] = {"F": "facecam", "C": "full_camera", "-": "no_face"}


def detection(
    states: str, status: FacecamStatus = "found", *, origin: str = "clip", start_s: float = 10.0
) -> FacecamDetection:
    samples = tuple(
        FacecamSample(
            start_s + 2.5 * (i + 0.5),
            LETTERS[c],
            {"F": FACE, "C": BIG}.get(c),
        )
        for i, c in enumerate(states)
    )
    region = CAM if status in ("found", "found_padded") else None
    face = BIG if status == "full_camera" else FACE
    assert origin in ("clip", "vod", "channel")
    return FacecamDetection(
        status,
        region,
        face,
        len(states),
        len(states),
        f"{status} for the test",
        samples,
        origin,  # pyright: ignore[reportArgumentType]
    )


class Detector:
    """Plays `detect_facecam`: records each call's keywords and answers `answer` (or raises)."""

    def __init__(self, answer: FacecamDetection | Exception) -> None:
        self.answer = answer
        self.calls: list[dict[str, object]] = []

    def __call__(self, source: Path, interval: Interval, **kwargs: object) -> FacecamDetection:
        self.calls.append({"source": source, "interval": interval, **kwargs})
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


@pytest.fixture
def rendered(monkeypatch: pytest.MonkeyPatch) -> list[ExportRequest]:
    requests: list[ExportRequest] = []

    def fake_export(request: ExportRequest, **_: object) -> ExportRequest:
        requests.append(request)
        return request

    monkeypatch.setattr(clip_module, "export_clip", fake_export)
    return requests


def _render(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    answer: FacecamDetection | Exception,
    *,
    layout: str = "stacked",
    **spec: object,
) -> tuple[object, list[LayoutWarning], list[ClipFraming], Detector]:
    detector = Detector(answer)
    monkeypatch.setattr(clip_module, "detect_facecam", detector)
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    clip = ClipSpec(
        source,
        Interval(10.0, 10.0 + 2.5 * 10),
        tmp_path / "out.mp4",
        layout=layout,  # pyright: ignore[reportArgumentType]
        **spec,  # pyright: ignore[reportArgumentType]
    )
    warnings: list[LayoutWarning] = []
    framings: list[ClipFraming] = []
    result = render_clip(clip, on_warning=warnings.append, on_framing=framings.append)
    assert isinstance(result, ExportRequest)
    return result.layout, warnings, framings, detector


def test_a_facecam_then_a_full_screen_camera_render_as_two_parts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, framings, _ = _render(tmp_path, monkeypatch, detection("FFFFCCCCCC"))

    assert isinstance(layout, TimedLayout)
    assert [type(p.layout) for p in layout.parts] == [StackedLayout, CenterCrop]
    assert layout.parts[0].start_s == 0.0
    assert layout.parts[1].start_s == pytest.approx(10.0)  # clip time
    assert warnings == []  # the facecam is used wherever it's on screen: nothing to warn about
    assert [f.kinds for f in framings] == [("facecam", "full_camera")]
    assert framings[0].notice is not None


def test_a_facecam_on_screen_all_through_renders_stacked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, framings, _ = _render(tmp_path, monkeypatch, detection("FFFFFFFFFF"))

    assert isinstance(layout, StackedLayout)
    assert (layout.facecam.x, layout.facecam.y) == pytest.approx(CAM[:2])
    assert warnings == []
    assert framings[0].notice is None


def test_a_remembered_facecam_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    _, warnings, framings, _ = _render(tmp_path, monkeypatch, detection("FFFFFFFFFF", origin="vod"))

    assert warnings == []
    assert framings[0].remembered == "vod"
    assert framings[0].facecam_source == "detected"


def test_an_estimated_box_warns_until_the_memory_confirms_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    first = detection("FFFFFFFFFF", "found_padded")
    remembered = detection("FFFFFFFFFF", "found_padded", origin="vod")

    _, guessed, _, _ = _render(tmp_path, monkeypatch, first)
    _, confirmed, framings, _ = _render(tmp_path, monkeypatch, remembered)

    assert [w.note for w in guessed] == [clip_module._NOTE_ESTIMATED]  # pyright: ignore[reportPrivateUsage]
    assert confirmed == []
    assert framings[0].facecam_source == "estimated"
    assert framings[0].remembered == "vod"


def test_a_webcam_only_clip_is_full_camera_not_no_facecam(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, _, _ = _render(
        tmp_path, monkeypatch, detection("CCCCCCCCCC", "full_camera"), stacked_fallback=PRESET
    )

    assert isinstance(layout, CenterCrop)
    assert layout.focus == pytest.approx(BIG[0] + BIG[2] / 2)
    assert [(w.kind, w.effective_layout) for w in warnings] == [("full_camera", "center_crop")]
    assert "framed on them" in warnings[0].note
    assert "No facecam" not in warnings[0].note


def test_no_facecam_anywhere_falls_back_with_a_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, _, _ = _render(tmp_path, monkeypatch, detection("----------", "not_found"))

    assert isinstance(layout, CenterCrop)
    assert [(w.kind, w.effective_layout) for w in warnings] == [("fallback", "center_crop")]
    assert "no facecam detected" in warnings[0].message
    assert not warnings[0].detection_failed


def test_a_facecam_seen_too_briefly_to_keep_a_part_still_warns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    # Found (three isolated samples), but each is smoothed away: the clip is a plain crop.
    flicker = detection("-F--F--F--")

    layout, warnings, framings, _ = _render(tmp_path, monkeypatch, flicker)

    assert framings[0].kinds == ("gameplay",)
    assert isinstance(layout, CenterCrop)
    assert [(w.kind, w.effective_layout) for w in warnings] == [("fallback", "center_crop")]
    assert warnings[0].note == framings[0].notice


def test_a_found_facecam_whose_clip_is_all_camera_warns_as_full_camera(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, _, _ = _render(tmp_path, monkeypatch, detection("FCCCCCCCCC"))

    assert isinstance(layout, CenterCrop)
    assert [(w.kind, w.effective_layout) for w in warnings] == [("full_camera", "center_crop")]


def test_without_a_facecam_the_preset_frames_the_whole_clip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, _, _ = _render(
        tmp_path, monkeypatch, detection("------FFFF", "not_found"), stacked_fallback=PRESET
    )

    assert isinstance(layout, StackedLayout)
    assert layout.facecam == PRESET.facecam
    assert layout.facecam_fraction == PRESET.facecam_fraction
    assert "preset" in warnings[0].message


def test_a_failing_detection_never_fails_the_render(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, warnings, framings, _ = _render(tmp_path, monkeypatch, RuntimeError("boom"))

    assert isinstance(layout, CenterCrop)
    assert [w.detection_failed for w in warnings] == [True]
    assert framings == []


def test_a_gameplay_crop_override_frames_the_clip_as_one_part(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, _, _, _ = _render(
        tmp_path, monkeypatch, detection("FFFFCCCCCC"), crop=(0.1, 0.0, 0.3, 1.0)
    )

    assert isinstance(layout, StackedLayout)
    assert layout.gameplay.x == pytest.approx(0.1)
    assert not layout.avoid_facecam
    assert layout.gameplay_focus is None


def test_the_vod_and_channel_reach_detection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    _, _, _, stacked = _render(
        tmp_path, monkeypatch, detection("FFFFFFFFFF"), video_id="123", channel="streamer"
    )
    layout, _, _, shared = _render(
        tmp_path,
        monkeypatch,
        detection("FFFFFFFFFF"),
        layout="screenshare",
        video_id="123",
        channel="streamer",
    )

    for calls in (stacked.calls, shared.calls):
        assert (calls[0]["video_id"], calls[0]["channel"]) == ("123", "streamer")
    assert isinstance(layout, ScreenShareLayout)  # screenshare keeps one framing per clip


def test_an_explicit_detector_keeps_the_whole_clip_behaviour(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    spec = ClipSpec(source, Interval(10.0, 35.0), tmp_path / "out.mp4", layout="stacked")
    framings: list[ClipFraming] = []

    result = render_clip(
        spec, facecam_detector=lambda *_: detection("FFFFCCCCCC"), on_framing=framings.append
    )

    assert isinstance(result, ExportRequest)
    assert isinstance(result.layout, StackedLayout)
    assert framings == []


def test_frame_clip_is_what_a_render_does(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"

    framing = frame_clip(
        source,
        Interval(10.0, 35.0),
        detector=lambda *_: detection("FFFFCCCCCC"),
        frame_size=lambda: (1920, 1080),
    )

    # A detector passed in gives samples here, so the clip is split too.
    assert framing.kinds == ("facecam", "full_camera")
    assert framing.facecam_source == "detected"


# --- The export command ------------------------------------------------------------------------


def test_the_export_command_passes_the_vod_and_prints_the_framing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    detector = Detector(detection("FFFFCCCCCC"))
    monkeypatch.setattr(clip_module, "detect_facecam", detector)
    monkeypatch.setattr(
        clip_module,
        "export_clip",
        lambda request, **_: _Result(request),
    )
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")

    result = CliRunner().invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "10",
            "--end",
            "35",
            "--layout",
            "stacked",
            "--video-id",
            "123",
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert detector.calls[0]["video_id"] == "123"
    assert "Framing: facecam 10.0-20.0, full_camera 20.0-35.0" in result.output
    assert "Facecam region: 0.74,0,0.26,0.45" in result.output


class _Result:
    """Enough of an `ExportResult` for the export command's last lines."""

    def __init__(self, request: ExportRequest) -> None:
        self.output = request.output
        self.layout = request.layout
        self.duration_s = request.interval.duration_s
        self.width, self.height = 1080, 1920


def test_the_export_command_prints_no_facecam_region_without_a_facecam_part(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    monkeypatch.setattr(clip_module, "detect_facecam", Detector(detection("CCCCCCCCCC")))
    monkeypatch.setattr(clip_module, "export_clip", lambda request, **_: _Result(request))
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")

    result = CliRunner().invoke(
        app, ["export", str(video), "--start", "10", "--end", "35", "--layout", "stacked"]
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "Facecam region" not in result.output
    assert "Framing: full_camera 10.0-35.0" in result.output


# --- Framing fallbacks and callback branches ---------------------------------------------------


def _source(tmp_path: Path) -> Path:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    return source


def _never_detector(_source: Path, _interval: Interval) -> FacecamDetection:
    raise AssertionError("detection must not run")


def test_frame_clip_asks_frame_size_once_when_the_box_crosses_the_edge(tmp_path: Path) -> None:
    asked: list[int] = []

    def frame_size() -> tuple[int, int]:
        asked.append(1)
        return (1920, 1080)

    past_edge = FacecamDetection(
        "found", (0.8, 0.75, 0.3, 0.3), (0.85, 0.8, 0.1, 0.1), 7, 7, "past the edge"
    )
    framing = frame_clip(
        tmp_path / "vod.mp4",
        Interval(10.0, 35.0),
        detector=lambda *_: past_edge,
        frame_size=frame_size,
    )

    assert framing.facecam_source == "detected"
    assert framing.facecam is not None
    assert framing.facecam.facecam.width == pytest.approx(0.2)
    assert len(asked) == 1


def test_stacked_warning_without_callbacks_and_full_camera_with_crop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    monkeypatch.setattr(
        clip_module, "detect_facecam", Detector(detection("------FFFF", "not_found"))
    )
    spec = ClipSpec(_source(tmp_path), Interval(10.0, 35.0), tmp_path / "out.mp4", layout="stacked")
    render_clip(spec)
    assert isinstance(rendered[-1].layout, CenterCrop)

    layout, warnings, _, _ = _render(
        tmp_path,
        monkeypatch,
        detection("CCCCCCCCCC", "full_camera"),
        crop=(0.1, 0.0, 0.3, 1.0),
    )
    assert isinstance(layout, CenterCrop)
    assert layout.crop == FixedRegion(0.1, 0.0, 0.3, 1.0, fit="crop")
    assert warnings[0].kind == "full_camera"


def test_detection_off_uses_preset_or_raises_and_failed_detection_with_preset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    layout, _, _, _ = _render(
        tmp_path,
        monkeypatch,
        detection("FFFFFFFFFF"),
        detect_facecam=False,
        stacked_fallback=PRESET,
    )
    assert isinstance(layout, StackedLayout)
    assert layout == PRESET

    layout, warnings, _, _ = _render(
        tmp_path,
        monkeypatch,
        RuntimeError("boom"),
        stacked_fallback=PRESET,
    )
    assert isinstance(layout, StackedLayout)
    assert layout == PRESET
    assert [w.detection_failed for w in warnings] == [True]
    assert "using the channel's stacked_layout preset" in warnings[0].message
    assert "saved facecam position" in warnings[0].note

    spec = ClipSpec(
        _source(tmp_path),
        Interval(10.0, 35.0),
        tmp_path / "out.mp4",
        layout="stacked",
        detect_facecam=False,
    )
    monkeypatch.setattr(clip_module, "detect_facecam", Detector(detection("FFFFFFFFFF")))
    with pytest.raises(NoFacecamConfiguredError, match="stacked"):
        render_clip(spec)


def test_screenshare_fallback_without_callbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rendered: list[ExportRequest]
) -> None:
    monkeypatch.setattr(clip_module, "detect_facecam", Detector(detection("------", "not_found")))
    spec = ClipSpec(
        _source(tmp_path), Interval(10.0, 35.0), tmp_path / "out.mp4", layout="screenshare"
    )
    render_clip(spec)
    assert rendered[-1].layout == FitLayout()


def test_screenshare_detection_off_uses_preset_or_needs_it(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    source = _source(tmp_path)
    spec = ClipSpec(
        source,
        Interval(10.0, 35.0),
        tmp_path / "out.mp4",
        layout="screenshare",
        detect_facecam=False,
        stacked_fallback=PRESET,
    )
    render_clip(spec, facecam_detector=_never_detector)
    assert rendered[-1].layout == ScreenShareLayout(facecam=PRESET.facecam)

    spec = ClipSpec(
        source,
        Interval(10.0, 35.0),
        tmp_path / "out2.mp4",
        layout="screenshare",
        detect_facecam=False,
    )
    with pytest.raises(NoFacecamConfiguredError, match="screenshare"):
        render_clip(spec, facecam_detector=_never_detector)


def test_screenshare_failed_detection_with_and_without_preset(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    def broken(_source: Path, _interval: Interval) -> FacecamDetection:
        raise RuntimeError("couldn't load the face cascade")

    source = _source(tmp_path)
    warnings: list[LayoutWarning] = []
    spec = ClipSpec(
        source,
        Interval(10.0, 35.0),
        tmp_path / "out.mp4",
        layout="screenshare",
        stacked_fallback=PRESET,
    )
    render_clip(spec, facecam_detector=broken, on_warning=warnings.append)
    assert rendered[-1].layout == ScreenShareLayout(facecam=PRESET.facecam)
    assert warnings[0].detection_failed is True
    assert warnings[0].effective_layout == "screenshare"
    assert "using the channel's stacked_layout preset" in warnings[0].message

    warnings = []
    spec = ClipSpec(source, Interval(10.0, 35.0), tmp_path / "out2.mp4", layout="screenshare")
    render_clip(spec, facecam_detector=broken, on_warning=warnings.append)
    assert rendered[-1].layout == FitLayout()
    assert warnings[0].detection_failed is True
    assert warnings[0].effective_layout == "fit"
    assert "whole frame" in warnings[0].note


def test_screenshare_estimated_box_warns_with_and_without_preset(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    answer = detection("FFFFFFFFFF", "found_padded")
    source = _source(tmp_path)
    warnings: list[LayoutWarning] = []
    spec = ClipSpec(
        source,
        Interval(10.0, 35.0),
        tmp_path / "out.mp4",
        layout="screenshare",
        stacked_fallback=PRESET,
    )
    render_clip(spec, facecam_detector=lambda *_: answer, on_warning=warnings.append)
    layout = rendered[-1].layout
    assert isinstance(layout, ScreenShareLayout)
    assert layout.face == FACE
    assert "the face isn't in the channel's stacked_layout preset" in warnings[0].message
    assert "estimated from the streamer's face" in warnings[0].note

    warnings = []
    spec = ClipSpec(source, Interval(10.0, 35.0), tmp_path / "out2.mp4", layout="screenshare")
    render_clip(spec, facecam_detector=lambda *_: answer, on_warning=warnings.append)
    assert isinstance(rendered[-1].layout, ScreenShareLayout)
    assert "the face isn't in the channel's" not in warnings[0].message
    assert "using that estimate" in warnings[0].message


def test_screenshare_estimated_box_inside_preset_uses_it_silently(
    tmp_path: Path, rendered: list[ExportRequest]
) -> None:
    face_inside = (0.05, 0.65, 0.05, 0.1)
    answer = FacecamDetection("found_padded", CAM, face_inside, 7, 7, "found padded")
    warnings: list[LayoutWarning] = []
    spec = ClipSpec(
        _source(tmp_path),
        Interval(10.0, 35.0),
        tmp_path / "out.mp4",
        layout="screenshare",
        stacked_fallback=PRESET,
    )
    render_clip(spec, facecam_detector=lambda *_: answer, on_warning=warnings.append)
    assert rendered[-1].layout == ScreenShareLayout(facecam=PRESET.facecam, face=face_inside)
    assert warnings == []
