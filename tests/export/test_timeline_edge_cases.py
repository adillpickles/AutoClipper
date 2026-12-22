"""Adversarial and edge tests for corrected export timelines, using a scripted fake runner."""

from collections.abc import Callable
from pathlib import Path

import pytest

from autoclipper.export.cut import Interval
from autoclipper.export.timeline import (
    ResetTimeline,
    TimelineError,
    Window,
    _first_video_time,
    corrected_duration_s,
    read_reset_timeline,
    timeline_window,
)
from autoclipper.ffmpeg import (
    TIMELINE_OPTIONS,
    CommandResult,
    FFmpegCommand,
    FFmpegOutputError,
)

MP4_JSON = (
    b'{"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":"10.0"},'
    b'"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":320,'
    b'"height":180,"pix_fmt":"yuv420p"},{"index":1,"codec_type":"audio",'
    b'"codec_name":"aac","sample_rate":"48000","channels":2}]}'
)
MPEGTS_JSON = (
    b'{"format":{"format_name":"mpegts","duration":"10.0"},'
    b'"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":320,'
    b'"height":180,"pix_fmt":"yuv420p"},{"index":1,"codec_type":"audio",'
    b'"codec_name":"aac","sample_rate":"48000","channels":2}]}'
)

VIDEO_CSV = b"\nN/A,0.0,0,K__\n0.0,0.0,0,K__\n1.0,1.0,120,___\n2.0,2.0,240,K__\n0.5,0.5,300,K__\n"
AUDIO_CSV = b"0.0,0.0,10,___\n1.0,1.0,20,___\n0.5,0.5,30,___\n"
RESET_STDERR = b"[mpegts @ 0] timestamp discontinuity for stream #0:0: x, new offset= 2500000\n"


class ScriptedRunner:
    """Answers ffprobe/ffmpeg commands from simple callables and records them."""

    def __init__(self, handler: Callable[[FFmpegCommand], CommandResult]) -> None:
        self.handler = handler
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        self.commands.append(command)
        return self.handler(command)


def reset_handler(
    *,
    video_csv: bytes = VIDEO_CSV,
    audio_csv: bytes = AUDIO_CSV,
    stderr: bytes = RESET_STDERR,
    container_start: bytes = b"N/A\n",
    on_ffmpeg: Callable[[], None] | None = None,
    probe: bytes = MPEGTS_JSON,
) -> Callable[[FFmpegCommand], CommandResult]:
    def handle(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if command.program == "ffmpeg":
            if on_ffmpeg is not None:
                on_ffmpeg()
            return CommandResult(0, stdout=b"", stderr=stderr)
        if "format=start_time" in args:
            return CommandResult(0, stdout=container_start)
        if "-select_streams" in args:
            stream = args[args.index("-select_streams") + 1]
            return CommandResult(0, stdout=video_csv if stream == "v:0" else audio_csv)
        if any("format=format_name" in arg for arg in args):
            return CommandResult(0, stdout=probe)
        raise AssertionError(f"unexpected ffprobe command: {args!r}")

    return handle


def _source(tmp_path: Path, name: str = "vod.ts") -> Path:
    path = tmp_path / name
    path.write_bytes(b"dummy media bytes")
    return path


def test_reset_timeline_places_keyframes_with_offsets_and_skips_bad_packet_lines(
    tmp_path: Path,
) -> None:
    source = _source(tmp_path)
    runner = ScriptedRunner(reset_handler())

    timeline = read_reset_timeline(source, runner=runner)

    assert timeline == ResetTimeline(
        keyframes=((0.0, 0), (2.0, 240), (3.0, 300)),
        n_resets=1,
    )
    packet_cmds = [c for c in runner.commands if "-select_streams" in c.args]
    assert len(packet_cmds) == 2
    # The container's start time was "N/A", read as 0.
    assert timeline is not None
    # A second read of the same file comes from the process cache (no new command).
    calls = len(runner.commands)
    assert read_reset_timeline(source, runner=runner) == timeline
    assert len(runner.commands) == calls


def test_reset_timeline_rejects_malformed_packet_values(tmp_path: Path) -> None:
    source = _source(tmp_path, "bad.ts")
    runner = ScriptedRunner(reset_handler(video_csv=b"oops,0.0,0,K__\n"))

    with pytest.raises(FFmpegOutputError, match="unexpected ffprobe packet line"):
        read_reset_timeline(source, runner=runner)


def test_reset_timeline_does_not_cache_a_file_replaced_during_the_read(tmp_path: Path) -> None:
    source = _source(tmp_path, "changing.ts")

    def mutate() -> None:
        source.write_bytes(source.read_bytes() + b"!")

    first = read_reset_timeline(source, runner=ScriptedRunner(reset_handler(on_ffmpeg=mutate)))
    assert first is not None

    second_runner = ScriptedRunner(reset_handler())
    second = read_reset_timeline(source, runner=second_runner)
    assert second is not None
    assert second_runner.commands  # it wasn't cached under the old key

    third_runner = ScriptedRunner(reset_handler())
    assert read_reset_timeline(source, runner=third_runner) == second
    assert third_runner.commands == []  # now the unchanged file is cached


def test_reset_timeline_reports_mismatched_ffmpeg_offsets(tmp_path: Path) -> None:
    source = _source(tmp_path, "mismatch.ts")
    runner = ScriptedRunner(reset_handler(stderr=b""))

    with pytest.raises(TimelineError, match="FFmpeg reports 0 correction"):
        read_reset_timeline(source, runner=runner)


def test_reset_timeline_reports_too_many_ffmpeg_offsets(tmp_path: Path) -> None:
    source = _source(tmp_path, "mismatch2.ts")
    two = RESET_STDERR + b"timestamp discontinuity again new offset= 1\n"
    runner = ScriptedRunner(reset_handler(stderr=two))

    with pytest.raises(TimelineError, match="FFmpeg reports 2 correction"):
        read_reset_timeline(source, runner=runner)


def test_reset_timeline_rejects_a_reset_without_any_video_keyframe(tmp_path: Path) -> None:
    source = _source(tmp_path, "nokey.ts")
    no_keys = b"0.0,0.0,0,___\n1.0,1.0,100,___\n0.5,0.5,200,___\n"
    runner = ScriptedRunner(reset_handler(video_csv=no_keys, audio_csv=no_keys))

    with pytest.raises(TimelineError, match="no video keyframe"):
        read_reset_timeline(source, runner=runner)


def test_a_non_discontinuous_format_returns_none_without_packet_reads(tmp_path: Path) -> None:
    source = _source(tmp_path, "plain.mp4")

    def handler(command: FFmpegCommand) -> CommandResult:
        assert command.program == "ffprobe"
        return CommandResult(0, stdout=MP4_JSON)

    runner = ScriptedRunner(handler)
    assert read_reset_timeline(source, runner=runner) is None
    assert len(runner.commands) == 1


def test_a_discontinuous_source_without_resets_returns_none(tmp_path: Path) -> None:
    source = _source(tmp_path, "steady.ts")
    steady = b"0.0,0.0,0,K__\n1.0,1.0,10,___\n2.0,2.0,20,K__\n"
    runner = ScriptedRunner(
        reset_handler(video_csv=steady, audio_csv=b"0.0,0.0,0,___\n1.0,1.0,10,___\n")
    )

    assert read_reset_timeline(source, runner=runner) is None


def test_corrected_duration_uses_the_audio_reference_and_last_out_time(tmp_path: Path) -> None:
    source = _source(tmp_path, "duration.ts")

    def handler(command: FFmpegCommand) -> CommandResult:
        if command.program == "ffmpeg":
            return CommandResult(
                0,
                stdout=(
                    b"progress=begin\n"
                    b"out_time_us=1000000\n"
                    b"progress=continue\n"
                    b"out_time_us=2500000\n"
                    b"progress=end\n"
                ),
            )
        return CommandResult(0, stdout=MP4_JSON)

    runner = ScriptedRunner(handler)
    assert corrected_duration_s(source, runner=runner) == pytest.approx(2.5)

    ffmpeg_cmd = next(c for c in runner.commands if c.program == "ffmpeg")
    assert "-progress" in ffmpeg_cmd.args
    assert "0:a:0" in ffmpeg_cmd.args
    assert ffmpeg_cmd.args[ffmpeg_cmd.args.index("-map") + 1] == "0:a:0"


def test_corrected_duration_uses_video_when_there_is_no_audio(tmp_path: Path) -> None:
    source = _source(tmp_path, "video-only.ts")
    video_only = (
        b'{"format":{"format_name":"mpegts","duration":"10.0"},'
        b'"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":320,'
        b'"height":180,"pix_fmt":"yuv420p"}]}'
    )

    def handler(command: FFmpegCommand) -> CommandResult:
        if command.program == "ffmpeg":
            return CommandResult(0, stdout=b"out_time_us=1500000\n")
        return CommandResult(0, stdout=video_only)

    runner = ScriptedRunner(handler)
    assert corrected_duration_s(source, runner=runner) == pytest.approx(1.5)
    ffmpeg_cmd = next(c for c in runner.commands if c.program == "ffmpeg")
    assert ffmpeg_cmd.args[ffmpeg_cmd.args.index("-map") + 1] == "0:v:0"


def test_corrected_duration_requires_progress_output(tmp_path: Path) -> None:
    source = _source(tmp_path, "silent-progress.ts")

    def handler(command: FFmpegCommand) -> CommandResult:
        if command.program == "ffmpeg":
            return CommandResult(0, stdout=b"progress=end\n")
        return CommandResult(0, stdout=MP4_JSON)

    with pytest.raises(FFmpegOutputError, match="no out_time_us"):
        corrected_duration_s(source, runner=ScriptedRunner(handler))


def test_timeline_window_copies_only_the_part_around_the_interval(tmp_path: Path) -> None:
    source = _source(tmp_path, "window.ts")
    seed = read_reset_timeline(source, runner=ScriptedRunner(reset_handler()))
    assert seed is not None

    def handler(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if command.program == "ffmpeg":
            return CommandResult(0)
        if "format=start_time" in args:
            return CommandResult(0, stdout=b"0.0\n")
        if "-read_intervals" in args and any("packet=pts_time" in a for a in args):
            # An empty line and N/A are skipped before the first real video packet.
            return CommandResult(0, stdout=b"\nN/A\n0.0\n")
        raise AssertionError(args)

    runner = ScriptedRunner(handler)
    with timeline_window(source, Interval(3.0, 5.0), runner=runner) as window:
        assert isinstance(window, Window)
        assert window.offset_s == pytest.approx(2.0)
        assert window.path != source
        assert window.path.name == "window.mkv"

        copy_cmd = next(c for c in runner.commands if c.program == "ffmpeg")
        assert copy_cmd.args[copy_cmd.args.index("-skip_initial_bytes") + 1] == "240"
        assert copy_cmd.args[copy_cmd.args.index("-t") + 1] == "5.000000"
        assert "-copyinkf" in copy_cmd.args
        assert TIMELINE_OPTIONS[0] in copy_cmd.args

    assert not window.path.exists()


def test_timeline_window_rejects_a_copy_without_any_video_packet(tmp_path: Path) -> None:
    source = _source(tmp_path, "nowindow.ts")
    seed = read_reset_timeline(source, runner=ScriptedRunner(reset_handler()))
    assert seed is not None

    def handler(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if command.program == "ffmpeg":
            return CommandResult(0)
        if "format=start_time" in args:
            return CommandResult(0, stdout=b"0.0\n")
        if "-read_intervals" in args and any("packet=pts_time" in a for a in args):
            return CommandResult(0, stdout=b"\nN/A\n")
        raise AssertionError(args)

    with (
        pytest.raises(TimelineError, match="has no video"),
        timeline_window(source, Interval(0.0, 1.0), runner=ScriptedRunner(handler)),
    ):
        pass


def test_timeline_window_can_start_before_the_first_keyframe(tmp_path: Path) -> None:
    source = _source(tmp_path, "early.ts")
    seed = read_reset_timeline(source, runner=ScriptedRunner(reset_handler()))
    assert seed is not None

    def handler(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if command.program == "ffmpeg":
            return CommandResult(0)
        if "format=start_time" in args:
            return CommandResult(0, stdout=b"0.0\n")
        if "-read_intervals" in args and any("packet=pts_time" in a for a in args):
            return CommandResult(0, stdout=b"0.0\n")
        raise AssertionError(args)

    runner = ScriptedRunner(handler)
    with timeline_window(source, Interval(0.0, 1.0), runner=runner) as window:
        assert window.offset_s == pytest.approx(0.0)
        copy_cmd = next(c for c in runner.commands if c.program == "ffmpeg")
        assert copy_cmd.args[copy_cmd.args.index("-skip_initial_bytes") + 1] == "0"
        assert copy_cmd.args[copy_cmd.args.index("-t") + 1] == "3.000000"


def test_first_video_time_skips_blank_and_na_lines_and_raises_when_empty(tmp_path: Path) -> None:
    path = tmp_path / "window.mkv"

    def handler(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if "format=start_time" in args:
            return CommandResult(0, stdout=b"1.0\n")
        if "-read_intervals" in args and any("packet=pts_time" in a for a in args):
            return CommandResult(0, stdout=b"\nN/A\n2.5\n")
        raise AssertionError(args)

    assert _first_video_time(path, ScriptedRunner(handler)) == pytest.approx(1.5)

    def empty_handler(command: FFmpegCommand) -> CommandResult:
        args = command.args
        if "format=start_time" in args:
            return CommandResult(0, stdout=b"0.0\n")
        return CommandResult(0, stdout=b"\nN/A\n")

    with pytest.raises(TimelineError, match="has no video"):
        _first_video_time(path, ScriptedRunner(empty_handler))


def test_window_local_and_corrected_interval_mapping() -> None:
    window = Window(Path("window.mkv"), 3.0)

    assert window.corrected(Interval(1.0, 2.0)) == Interval(4.0, 5.0)
    assert window.local(Interval(4.0, 5.0)) == Interval(1.0, 2.0)
    assert window.local(Interval(2.0, 6.0)) == Interval(0.0, 3.0)
    # A request entirely before the window's own start becomes a tiny interval that plan_cut
    # then rejects, rather than an invalid interval.
    assert window.local(Interval(1.0, 2.0)) == Interval(0.0, 1e-6)


def test_read_reset_timeline_with_supplied_info_avoids_a_redundant_probe(tmp_path: Path) -> None:
    source = _source(tmp_path, "info.ts")
    calls: list[str] = []
    base = reset_handler()

    def handler(command: FFmpegCommand) -> CommandResult:
        calls.append(command.program)
        if command.program == "ffprobe" and any("format=format_name" in a for a in command.args):
            raise AssertionError("should not probe when info is supplied")
        return base(command)

    from autoclipper.export.timeline import file_key
    from autoclipper.ffmpeg import parse_probe_output

    info = parse_probe_output(MPEGTS_JSON, source)
    key = file_key(source)
    timeline = read_reset_timeline(source, runner=ScriptedRunner(handler), info=info, info_key=key)
    assert timeline is not None
    assert "ffprobe" in calls  # packet reads still use ffprobe
    assert not any("should not probe" in c for c in calls)
