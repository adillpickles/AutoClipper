"""Tests for `render_clip` (the export pipeline of the CLI and the API) and `autoclipper export`."""

import shutil
import types
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from autoclipper.cli import ExitCode, app
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.export import clip as clip_module
from autoclipper.export.captions import CaptioningError, Stage, Word
from autoclipper.export.clip import (
    ClipSpec,
    ClipTooLongError,
    IntervalOutsideMediaError,
    NoFacecamConfiguredError,
    NoRegionConfiguredError,
    SourceMissingError,
    available_layouts,
    choose_facecam,
    layout_named,
    layout_signature,
    layouts_close,
    render_clip,
    resolve_layout,
)
from autoclipper.export.cut import Interval
from autoclipper.export.facecam import FacecamDetection
from autoclipper.export.reframe import (
    DEFAULT_FACECAM_FRACTION,
    CenterCrop,
    FitLayout,
    FixedRegion,
    ScreenShareLayout,
    StackedLayout,
    stacked_layout_from_region,
)
from autoclipper.ffmpeg import probe

runner = CliRunner()


def test_layouts_offer_configured_region_only_with_a_region() -> None:
    assert available_layouts(None) == ("center_crop", "fit")
    assert available_layouts((0.25, 0.0, 0.5, 1.0)) == ("center_crop", "configured_region", "fit")
    assert isinstance(layout_named("center_crop", None), CenterCrop)
    assert isinstance(layout_named("configured_region", (0.25, 0.0, 0.5, 1.0)), FixedRegion)
    with pytest.raises(NoRegionConfiguredError, match="AUTOCLIPPER_EXPORT_REGION"):
        layout_named("configured_region", None)


def test_checks_run_before_anything_is_rendered(tmp_path: Path) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not decoded")

    with pytest.raises(ClipTooLongError, match="at most 90 s"):
        render_clip(ClipSpec(video, Interval(0.0, 90.5), tmp_path / "a.mp4"))
    with pytest.raises(SourceMissingError):
        render_clip(ClipSpec(tmp_path / "missing.mp4", Interval(0.0, 5.0), tmp_path / "b.mp4"))
    with pytest.raises(NoRegionConfiguredError):
        render_clip(
            ClipSpec(video, Interval(0.0, 5.0), tmp_path / "c.mp4", layout="configured_region")
        )
    assert not list(tmp_path.glob("*.mp4.*"))


def test_render_clip_stops_before_rendering_without_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not decoded")

    def disk_usage(_path: object) -> SimpleNamespace:
        free = 100 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    out = tmp_path / "clip.mp4"

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        render_clip(ClipSpec(video, Interval(0.0, 30.0), out))

    assert caught.value.message == (
        "Not enough disk space to render this clip. It needs about 0.3 GB and 0.1 GB is free. "
        "Free some space and try again."
    )
    assert not out.exists()


@pytest.mark.ffmpeg
def test_a_plain_render_is_exact_and_reports_rendering(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    video = make_test_media("vod.mp4", duration_s=6.0)
    stages: list[Stage] = []

    result = render_clip(
        ClipSpec(video, Interval(1.5, 4.0), tmp_path / "out" / "clip.mp4"),
        on_stage=stages.append,
    )

    assert stages == ["rendering"]
    assert (result.width, result.height) == (1080, 1920)
    assert probe(result.output).duration_s == pytest.approx(2.5, abs=0.05)
    assert result.cut.actual == Interval(1.5, 4.0)


@pytest.mark.ffmpeg
def test_a_captioned_render_reports_transcribing_then_rendering(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    video = make_test_media("vod.mp4", duration_s=4.0)
    stages: list[Stage] = []
    heard: list[Path] = []

    def transcriber(wav: Path, /) -> list[Word]:
        heard.append(wav)
        assert stages == ["transcribing"]
        return [Word("HI", 0.1, 0.5)]

    result = render_clip(
        ClipSpec(video, Interval(0.5, 2.5), tmp_path / "clip.mp4", captions=True),
        transcriber=transcriber,
        on_stage=stages.append,
    )

    assert stages == ["transcribing", "rendering"]
    assert len(heard) == 1
    assert result.output.is_file()


@pytest.mark.ffmpeg
def test_an_interval_past_the_end_of_the_video_is_refused(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    video = make_test_media("vod.mp4", duration_s=3.0)
    called: list[Path] = []

    def transcriber(wav: Path, /) -> list[Word]:
        called.append(wav)
        return []

    for captions in (False, True):
        with pytest.raises(IntervalOutsideMediaError, match="covers only"):
            render_clip(
                ClipSpec(video, Interval(1.0, 5.0), tmp_path / "clip.mp4", captions=captions),
                transcriber=transcriber,
            )

    assert called == []  # refused before transcribing
    assert not (tmp_path / "clip.mp4").exists()


@pytest.mark.ffmpeg
def test_failed_captions_write_nothing(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    video = make_test_media("vod.mp4", duration_s=3.0)

    def broken(wav: Path, /) -> list[Word]:
        raise CaptioningError("transcription failed: boom")

    with pytest.raises(CaptioningError):
        render_clip(
            ClipSpec(video, Interval(0.0, 2.0), tmp_path / "clip.mp4", captions=True),
            transcriber=broken,
        )

    assert not (tmp_path / "clip.mp4").exists()


# --- autoclipper export ------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_the_export_command_writes_to_the_artifacts_dir(
    make_test_media: Callable[..., Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = make_test_media("my vod.mp4", duration_s=5.0)
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))

    result = runner.invoke(app, ["export", str(video), "--start", "1", "--end", "3.5"])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    output = tmp_path / "artifacts" / "exports" / "my_vod_1.0-3.5.mp4"
    assert f"Wrote {output}" in result.output
    info = probe(output)
    assert (info.video_streams[0].width, info.video_streams[0].height) == (1080, 1920)
    assert info.duration_s == pytest.approx(2.5, abs=0.05)
    again = runner.invoke(app, ["export", str(video), "--start", "1", "--end", "3.5"])
    assert again.exit_code == ExitCode.USER_ERROR
    assert again.exception is None or isinstance(again.exception, SystemExit)
    assert "pass --overwrite to replace it" in again.output
    replaced = runner.invoke(
        app, ["export", str(video), "--start", "1", "--end", "3.5", "--overwrite"]
    )
    assert replaced.exit_code == ExitCode.SUCCESS, replaced.output


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--start", "5", "--end", "5"], "--end must be after --start"),
        (["--start", "0", "--end", "91"], "at most 90 s"),
        (["--start", "0", "--end", "5", "--layout", "configured_region"], "EXPORT_REGION"),
    ],
    ids=["empty", "too_long", "no_region"],
)
def test_bad_export_requests_are_user_errors(tmp_path: Path, args: list[str], message: str) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"x")

    result = runner.invoke(app, ["export", str(video), *args])

    assert result.exit_code == ExitCode.USER_ERROR
    assert message in result.output


def test_default_export_names_keep_the_exact_times() -> None:
    from autoclipper.cli import _export_name  # pyright: ignore[reportPrivateUsage]

    assert _export_name(Path("v.mp4"), 14400.25, 14430.0) == "v_14400.25-14430.0.mp4"
    assert _export_name(Path("v.mp4"), 14400.2, 14430.0) == "v_14400.2-14430.0.mp4"
    assert _export_name(Path("a b/../c?.mkv"), 123456.5, 123480.0) == "c_123456.5-123480.0.mp4"


def test_a_missing_video_is_a_user_error(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["export", str(tmp_path / "nope.mp4"), "--start", "0", "--end", "2"]
    )

    assert result.exit_code == ExitCode.USER_ERROR
    assert "video file not found" in result.output


def test_failed_captions_are_an_external_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"x")

    def broken(spec: ClipSpec, **_: object) -> object:
        raise CaptioningError("captions need faster-whisper; install it with `uv sync`")

    monkeypatch.setattr("autoclipper.export.clip.render_clip", broken)

    result = runner.invoke(app, ["export", str(video), "--start", "0", "--end", "2", "--captions"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "faster-whisper" in result.output


# --- Layout resolution and facecam selection edges ---------------------------------------------


CAM_REGION = (0.74, 0.0, 0.26, 0.45)
FACE = (0.83, 0.08, 0.05, 0.09)
PRESET = stacked_layout_from_region((0.0, 0.6, 0.3, 0.4), facecam_fraction=0.4)


def _detection(
    status: str = "found",
    region: tuple[float, float, float, float] | None = CAM_REGION,
    face: tuple[float, float, float, float] | None = FACE,
) -> FacecamDetection:
    return FacecamDetection(
        status,  # pyright: ignore[reportArgumentType]
        region,
        face,
        7,
        7,
        f"{status} for the test",
    )


def test_layout_named_handles_fit_and_facecam_layouts() -> None:
    assert layout_named("fit", None) == FitLayout()
    region = (0.0, 0.6, 0.3, 0.4)
    stacked = layout_named("stacked", None, facecam_region=region)
    assert isinstance(stacked, StackedLayout)
    assert stacked.facecam == FixedRegion(*region, fit="crop")
    screenshare = layout_named("screenshare", None, facecam_region=region)
    assert isinstance(screenshare, ScreenShareLayout)
    assert screenshare.facecam == stacked.facecam
    assert layout_named("stacked", None, stacked_layout=PRESET) is PRESET
    assert layout_named("screenshare", None, stacked_layout=PRESET) == ScreenShareLayout(
        facecam=PRESET.facecam, face=PRESET.face
    )
    with pytest.raises(NoFacecamConfiguredError, match="stacked"):
        layout_named("stacked", None)
    with pytest.raises(NoFacecamConfiguredError, match="screenshare"):
        layout_named("screenshare", None)


def test_choose_facecam_handles_missing_bad_and_sliver_detections() -> None:
    assert choose_facecam(None, None) == (None, None)
    assert choose_facecam(None, PRESET) == (PRESET, "preset")

    inside_preset_face = (0.05, 0.65, 0.05, 0.1)
    kept, source = choose_facecam(
        _detection("found_padded", CAM_REGION, inside_preset_face), PRESET
    )
    assert source == "preset"
    assert kept is not None
    assert kept.face == inside_preset_face
    assert kept.facecam == PRESET.facecam

    estimated, source = choose_facecam(_detection("found_padded", CAM_REGION, None), PRESET)
    assert source == "estimated"
    assert estimated is not None
    assert estimated.face is None

    assert choose_facecam(_detection("found", (float("nan"), 0.0, 0.2, 0.2)), None) == (
        None,
        None,
    )
    assert choose_facecam(_detection("found", (1.2, 0.2, 0.2, 0.2)), None) == (None, None)
    sliver = _detection("found", (0.995, 0.5, 0.2, 0.3))
    assert choose_facecam(sliver, None, frame_size=lambda: (1920, 1080)) == (None, None)
    kept, source = choose_facecam(sliver, None, frame_size=lambda: None)
    assert source == "detected"
    assert kept is not None
    assert kept.facecam.width == pytest.approx(0.005)


def test_resolve_layout_applies_facecam_and_gameplay_crops(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")

    facecam_crop = (0.4, 0.05, 0.2, 0.25)
    spec = ClipSpec(
        source,
        Interval(10.0, 40.0),
        tmp_path / "out.mp4",
        layout="stacked",
        facecam_crop=facecam_crop,
        stacked_fallback=PRESET,
    )
    layout = resolve_layout(spec)
    assert isinstance(layout, StackedLayout)
    assert layout.facecam == FixedRegion(*facecam_crop, fit="crop")
    assert layout.facecam_fraction == DEFAULT_FACECAM_FRACTION

    gameplay_crop = (0.3, 0.0, 0.6, 0.9)
    spec = ClipSpec(
        source,
        Interval(10.0, 40.0),
        tmp_path / "out.mp4",
        layout="stacked",
        crop=gameplay_crop,
        stacked_fallback=PRESET,
    )
    layout = resolve_layout(spec, facecam_detector=lambda *_: _detection())
    assert isinstance(layout, StackedLayout)
    assert layout.gameplay == FixedRegion(*gameplay_crop, fit="crop")
    assert not layout.avoid_facecam
    assert layout.facecam_fraction == DEFAULT_FACECAM_FRACTION


def test_resolve_layout_tolerates_a_missing_source_stat_and_evicts_frame_sizes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    past_edge = _detection("found", (0.9, 0.0, 0.2, 0.3), None)
    missing = tmp_path / "missing.mp4"
    spec = ClipSpec(missing, Interval(0.0, 5.0), tmp_path / "out.mp4", layout="stacked")
    layout = resolve_layout(spec, facecam_detector=lambda *_: past_edge)
    assert isinstance(layout, StackedLayout)
    assert layout.facecam.x == pytest.approx(0.9)
    assert layout.facecam.width == pytest.approx(0.1)

    first = tmp_path / "one.mp4"
    second = tmp_path / "two.mp4"
    first.write_bytes(b"one")
    second.write_bytes(b"two")
    probes: list[Path] = []

    def fake_probe(path: Path, **_: object) -> object:
        probes.append(path)
        return types.SimpleNamespace(video_streams=[types.SimpleNamespace(width=1920, height=1080)])

    monkeypatch.setattr(clip_module, "probe", fake_probe)
    monkeypatch.setattr(
        clip_module,
        "_FRAME_SIZES",
        type(clip_module._FRAME_SIZES)(),  # pyright: ignore[reportPrivateUsage]
    )
    monkeypatch.setattr(clip_module, "_MAX_FRAME_SIZES", 1)  # pyright: ignore[reportPrivateUsage]
    for path in (first, second):
        resolve_layout(
            ClipSpec(path, Interval(0.0, 5.0), tmp_path / "out.mp4", layout="stacked"),
            facecam_detector=lambda *_: past_edge,
        )
    assert probes == [first, second]
    assert len(clip_module._FRAME_SIZES) == 1  # pyright: ignore[reportPrivateUsage]


def test_layouts_close_rejects_boxes_with_a_different_region_field() -> None:
    cropped = stacked_layout_from_region(CAM_REGION)
    padded = StackedLayout(facecam=FixedRegion(*CAM_REGION, fit="pad"))
    assert not layouts_close(layout_signature(cropped), layout_signature(padded))
