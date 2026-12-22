"""Adversarial and edge tests for export encoding and output publishing."""

import errno
import json
import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import autoclipper.export.encode as encode
from autoclipper.export.cut import ContextPadding, Interval
from autoclipper.export.encode import (
    EncodeSettings,
    ExportRequest,
    build_export_command,
    encode_timeout_s,
    export_clip,
    publish_output,
)
from autoclipper.export.errors import ExportError
from autoclipper.export.reframe import (
    CenterCrop,
    FitLayout,
    InvalidLayoutError,
    Layout,
    StackedLayout,
    plan_reframe,
    stacked_layout_from_region,
)
from autoclipper.ffmpeg import (
    AudioStream,
    CommandResult,
    FFmpegCommand,
    FFmpegOutputError,
    VideoStream,
)

VIDEO: dict[str, Any] = {
    "index": 0,
    "codec_type": "video",
    "codec_name": "h264",
    "width": 1920,
    "height": 1080,
}
AUDIO: dict[str, Any] = {
    "index": 1,
    "codec_type": "audio",
    "codec_name": "aac",
    "sample_rate": "48000",
    "channels": 2,
}
OUTPUT_VIDEO: dict[str, Any] = {**VIDEO, "width": 1080, "height": 1920}


def media_json(duration_s: float, *streams: dict[str, Any], start_s: float = 0.0) -> bytes:
    times = {"start_time": f"{start_s:.6f}", "duration": f"{duration_s:.6f}"}
    container = {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", **times}
    return json.dumps(
        {"format": container, "streams": [{**times, **stream} for stream in streams]}
    ).encode()


class FakeRunner:
    def __init__(
        self,
        source: bytes | None = None,
        output: bytes | None = None,
        ffmpeg: CommandResult | None = None,
        keyframes_s: Sequence[float] = (),
        packet_ends_s: Mapping[int, float] | None = None,
    ) -> None:
        self.source = source if source is not None else media_json(600.0, VIDEO, AUDIO)
        self.output = output
        self.ffmpeg = ffmpeg if ffmpeg is not None else CommandResult(0)
        self.keyframes_s = (
            tuple(keyframes_s) if keyframes_s else tuple(float(t) for t in range(0, 600, 2))
        )
        self.packet_ends_s = {0: 600.0, 1: 600.0} if packet_ends_s is None else packet_ends_s
        self.commands: list[FFmpegCommand] = []
        self.timeouts: list[float] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        self.commands.append(command)
        self.timeouts.append(timeout_s)
        args = command.args
        if command.program == "ffmpeg":
            return self.ffmpeg
        if "packet=stream_index,pts_time,duration_time" in args:
            packets = [
                {
                    "stream_index": index,
                    "pts_time": f"{end - 0.02:.6f}",
                    "duration_time": "0.02",
                }
                for index, end in self.packet_ends_s.items()
            ]
            return CommandResult(0, stdout=json.dumps({"packets": packets}).encode())
        if "-read_intervals" in args:
            interval = value_after(command, "-read_intervals")
            low, _, high = interval.partition("%")
            low_s = float(low) if low else -math.inf
            high_s = float(high)
            packets = [
                {"pts_time": f"{t:.6f}", "flags": "K__"}
                for t in self.keyframes_s
                if low_s <= t <= high_s
            ]
            return CommandResult(0, stdout=json.dumps({"packets": packets}).encode())
        if args[-1].endswith(".partial"):
            assert self.output is not None, "unexpected output probe"
            return CommandResult(0, stdout=self.output)
        return CommandResult(0, stdout=self.source)

    @property
    def ffmpeg_commands(self) -> list[FFmpegCommand]:
        return [c for c in self.commands if c.program == "ffmpeg"]


def value_after(command: FFmpegCommand, option: str) -> str:
    return command.args[command.args.index(option) + 1]


@pytest.fixture
def source(tmp_path: Path) -> Path:
    path = tmp_path / "vod.mp4"
    path.write_bytes(b"not read by the fake runner")
    return path


def output_json(duration_s: float) -> bytes:
    return media_json(duration_s, OUTPUT_VIDEO, AUDIO)


def request(
    source: Path,
    start_s: float,
    end_s: float,
    *,
    layout: Layout | None = None,
    padding: ContextPadding | None = None,
    overwrite: bool = False,
) -> ExportRequest:
    return ExportRequest(
        source,
        Interval(start_s, end_s),
        source.parent / "out.mp4",
        layout=CenterCrop() if layout is None else layout,
        padding=ContextPadding() if padding is None else padding,
        overwrite=overwrite,
    )


def test_an_odd_sized_source_is_cropped_to_even_pixels_before_scaling(source: Path) -> None:
    odd = {**VIDEO, "width": 321, "height": 181}
    runner = FakeRunner(source=media_json(600.0, odd, AUDIO), output=output_json(1.0))

    result = export_clip(request(source, 0.0, 1.0), runner=runner)

    command = runner.ffmpeg_commands[0]
    filters = value_after(command, "-filter:v")
    assert "crop=w=100:h=180:x=110:y=0" in filters
    assert "scale=w=1080:h=1920:flags=lanczos" in filters
    assert (result.width, result.height) == (1080, 1920)


def test_a_portrait_source_is_center_cropped_without_rotation(source: Path) -> None:
    portrait = {**VIDEO, "width": 1080, "height": 1920}
    runner = FakeRunner(source=media_json(600.0, portrait, AUDIO), output=output_json(1.0))

    result = export_clip(request(source, 0.0, 1.0), runner=runner)

    assert "crop=w=1080:h=1920:x=0:y=0" in value_after(runner.ffmpeg_commands[0], "-filter:v")
    assert result.width == 1080
    assert result.height == 1920
    assert "--noautorotate" not in runner.ffmpeg_commands[0].args
    assert "-noautorotate" in runner.ffmpeg_commands[0].args


def test_a_fit_layout_renders_through_a_filter_complex_graph(source: Path) -> None:
    runner = FakeRunner(output=output_json(1.5))

    result = export_clip(request(source, 0.0, 1.5, layout=FitLayout()), runner=runner)

    command = runner.ffmpeg_commands[0]
    graph = value_after(command, "-filter_complex")
    assert "gblur=sigma=12:steps=4" in graph
    assert "overlay=" in graph
    assert value_after(command, "-map") == "[ac_vout]"
    assert result.layout == FitLayout()


def test_a_tiny_source_is_rejected_before_running_ffmpeg(source: Path) -> None:
    tiny = {**VIDEO, "width": 2, "height": 2}
    runner = FakeRunner(source=media_json(600.0, tiny, AUDIO), output=output_json(1.0))

    with pytest.raises(InvalidLayoutError, match="smaller than"):
        export_clip(request(source, 0.0, 1.0), runner=runner)

    assert runner.ffmpeg_commands == []
    assert not (source.parent / "out.mp4").exists()


def test_an_output_without_a_video_stream_is_rejected(source: Path) -> None:
    only_audio = media_json(5.0, AUDIO)
    runner = FakeRunner(output=only_audio)

    with pytest.raises(
        FFmpegOutputError,
        match=r"expected 1 video and 1 audio stream, got 0 video, 1 audio and 0 other",
    ):
        export_clip(request(source, 0.0, 5.0), runner=runner)


@pytest.mark.parametrize("missing", ["start_time", "duration"])
def test_an_output_stream_without_times_is_rejected(source: Path, missing: str) -> None:
    payload = json.loads(media_json(5.0, OUTPUT_VIDEO, AUDIO))
    del payload["streams"][1][missing]
    runner = FakeRunner(output=json.dumps(payload).encode())

    with pytest.raises(FFmpegOutputError, match="audio stream 1 has no start or duration"):
        export_clip(request(source, 0.0, 5.0), runner=runner)


def test_an_output_stream_that_ends_before_the_clip_is_rejected(source: Path) -> None:
    short_audio = {**AUDIO, "duration": "0.100000"}
    payload = json.loads(media_json(5.0, OUTPUT_VIDEO, AUDIO))
    payload["streams"] = [
        payload["streams"][0],
        {**payload["streams"][1], **short_audio},
    ]
    runner = FakeRunner(output=json.dumps(payload).encode())

    with pytest.raises(FFmpegOutputError, match=r"audio covers 0\.000-0\.100 s"):
        export_clip(request(source, 0.0, 5.0), runner=runner)


def test_an_output_with_a_wrong_audio_codec_is_rejected(source: Path) -> None:
    wrong_audio = {**AUDIO, "codec_name": "mp3"}
    runner = FakeRunner(output=media_json(5.0, OUTPUT_VIDEO, wrong_audio))

    with pytest.raises(FFmpegOutputError, match="audio is mp3"):
        export_clip(request(source, 0.0, 5.0), runner=runner)


def test_an_output_with_an_extra_stream_is_rejected(source: Path) -> None:
    subtitle = {
        "index": 2,
        "codec_type": "subtitle",
        "codec_name": "mov_text",
    }
    runner = FakeRunner(output=media_json(5.0, OUTPUT_VIDEO, AUDIO, subtitle))

    with pytest.raises(FFmpegOutputError, match="expected 1 video and 1 audio stream"):
        export_clip(request(source, 0.0, 5.0), runner=runner)


def test_an_output_with_a_matching_shape_is_accepted(source: Path) -> None:
    runner = FakeRunner(output=output_json(5.0))
    result = export_clip(request(source, 0.0, 5.0), runner=runner)
    assert result.audio_codec == "aac"
    assert result.duration_s == pytest.approx(5.0)


def test_publish_without_hard_links_on_posix_raises_export_error_and_keeps_the_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    temp = tmp_path / "temp.mp4"
    temp.write_bytes(b"finished")
    output = tmp_path / "out.mp4"

    def no_links(src: object, dst: object, *args: object, **kwargs: object) -> None:
        raise OSError(errno.EPERM, "Operation not permitted")

    monkeypatch.setattr(encode, "os", SimpleNamespace(name="posix", link=no_links))
    with pytest.raises(ExportError, match="no hard links"):
        publish_output(temp, output, overwrite=False)

    assert not output.exists()
    assert temp.exists()


def test_a_temp_file_that_cannot_be_removed_only_logs_a_warning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    temp = tmp_path / "temp.mp4"
    temp.write_bytes(b"finished")
    output = tmp_path / "out.mp4"
    original_unlink = Path.unlink

    def fail_temp(self: Path, missing_ok: bool = False) -> None:
        if self == temp:
            raise OSError(errno.EIO, "busy")
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_temp)
    with caplog.at_level("WARNING", logger="autoclipper.export.encode"):
        publish_output(temp, output, overwrite=False)

    assert output.read_bytes() == b"finished"
    assert any("could not remove temporary file" in r.message for r in caplog.records)


def test_publish_without_overwrite_never_replaces_an_existing_file(tmp_path: Path) -> None:
    temp = tmp_path / "temp.mp4"
    temp.write_bytes(b"new")
    output = tmp_path / "out.mp4"
    output.write_bytes(b"old")

    with pytest.raises(FileExistsError, match="appeared during the export"):
        publish_output(temp, output, overwrite=False)

    assert output.read_bytes() == b"old"
    assert temp.read_bytes() == b"new"


def test_publish_with_overwrite_replaces_the_existing_file(tmp_path: Path) -> None:
    temp = tmp_path / "temp.mp4"
    temp.write_bytes(b"new")
    output = tmp_path / "out.mp4"
    output.write_bytes(b"old")

    publish_output(temp, output, overwrite=True)

    assert output.read_bytes() == b"new"
    assert not temp.exists()


def test_encode_timeout_grows_with_duration_and_has_the_documented_base() -> None:
    assert encode_timeout_s(10.0) > encode_timeout_s(1.0)
    assert encode_timeout_s(0.0) == 120.0


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"frame_rate": 0}, "frame_rate"),
        ({"frame_rate": 121}, "frame_rate"),
        ({"preset": "fastest"}, "preset"),
        ({"crf": -1}, "crf"),
        ({"crf": 52}, "crf"),
        ({"audio_bitrate_kbps": 0}, "positive"),
        ({"audio_sample_rate_hz": 0}, "positive"),
    ],
)
def test_encode_settings_reject_out_of_range_values(kwargs: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        EncodeSettings(**kwargs)


def test_export_rejects_a_non_finite_seek_point(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    video = VideoStream(0, "h264", 1920, 1080)
    audio = AudioStream(1, "aac", 48_000, 2)
    command_args = {"interval": Interval(0.0, 1.0), "video": video, "audio": audio}
    with pytest.raises(ValueError, match="seek_s"):
        build_export_command(
            source,
            output=tmp_path / "out.mp4",
            reframe=plan_reframe(CenterCrop(), 1920, 1080),
            seek_s=math.nan,
            **command_args,
        )


def test_stacked_and_timed_commands_map_the_complex_output(tmp_path: Path) -> None:
    source = tmp_path / "vod.mp4"
    video = VideoStream(0, "h264", 1920, 1080)
    audio = AudioStream(1, "aac", 48_000, 2)
    stacked = stacked_layout_from_region((0.72, 0.0, 0.28, 0.3))
    reframe = plan_reframe(stacked, 1920, 1080)

    command = build_export_command(
        source, Interval(2.0, 4.0), video, audio, reframe, tmp_path / "out.mp4", seek_s=0.0
    )

    assert "-filter_complex" in command.args
    args = command.args
    maps = [args[i + 1] for i in range(len(args) - 1) if args[i] == "-map"]
    assert maps == ["[ac_vout]", "0:1"]
    assert "vstack=inputs=2" in args[args.index("-filter_complex") + 1]
    assert isinstance(stacked, StackedLayout)


def test_a_source_without_any_video_stream_is_rejected(source: Path) -> None:
    # The real pipeline picks usable video streams; an audio-only error stays actionable.
    audio_only = media_json(600.0, AUDIO)
    runner = FakeRunner(source=audio_only, output=output_json(1.0))

    with pytest.raises(ExportError, match="no video stream"):
        export_clip(request(source, 0.0, 1.0), runner=runner)


def test_export_clip_uses_the_injected_runner_and_reports_silent_audio(source: Path) -> None:
    video_only = media_json(600.0, VIDEO)
    runner = FakeRunner(
        source=video_only,
        output=output_json(1.0),
        packet_ends_s={0: 600.0},
    )

    result = export_clip(request(source, 0.0, 1.0), runner=runner)

    assert result.silent_audio is True
    command = runner.ffmpeg_commands[0]
    assert "anullsrc=channel_layout=stereo:sample_rate=48000" in command.args
    assert value_after(command, "-map") == "0:0"
    assert "1:a:0" in command.args
