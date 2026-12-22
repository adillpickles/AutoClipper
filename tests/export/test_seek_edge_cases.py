"""Adversarial and edge tests for keyframe seeking and stream spans."""

import json
import math
from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest

from autoclipper.export.errors import ExportError
from autoclipper.export.seek import (
    KeyframeNotFoundError,
    StreamSpan,
    StreamTimes,
    covered_span,
    find_keyframe,
    probe_media_and_times,
    probe_stream_ends,
    probe_stream_times,
    seek_point,
)
from autoclipper.ffmpeg import (
    CommandResult,
    FFmpegCommand,
    FFmpegOutputError,
    Runner,
    ffmpeg_command,
    ffprobe_command,
)


class PacketRunner:
    """Answers packet reads with keyframes inside the requested interval."""

    def __init__(self, keyframes_s: Sequence[float], other_s: Sequence[float] = ()) -> None:
        self.keyframes_s = keyframes_s
        self.other_s = other_s
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        self.commands.append(command)
        low, _, high = self.interval(command).partition("%")
        low_s = float(low) if low else -math.inf
        packets = [{"pts_time": f"{t:.6f}", "flags": "K__"} for t in self.keyframes_s]
        packets += [{"pts_time": f"{t:.6f}", "flags": "___"} for t in self.other_s]
        inside = [p for p in packets if low_s <= float(p["pts_time"]) <= float(high)]
        return CommandResult(0, stdout=json.dumps({"packets": inside}).encode())

    @staticmethod
    def interval(command: FFmpegCommand) -> str:
        return command.args[command.args.index("-read_intervals") + 1]


def answer(stdout: Mapping[str, object] | bytes) -> Runner:
    data = stdout if isinstance(stdout, bytes) else json.dumps(stdout).encode()

    def run(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        return CommandResult(0, stdout=data)

    return run


@pytest.fixture
def source(tmp_path: Path) -> Path:
    path = tmp_path / "vod.ts"
    path.write_bytes(b"not read by the fake runner")
    return path


def spans(*streams: StreamSpan) -> StreamTimes:
    return StreamTimes(container_start_s=0.0, streams=streams)


def test_packets_without_pts_are_skipped_when_measuring_stream_ends(source: Path) -> None:
    payload = {
        "packets": [
            {"stream_index": 0},  # no pts_time at all
            {"stream_index": 0, "pts_time": "N/A", "duration_time": "0.02"},
            {"stream_index": 0, "pts_time": "5.0", "duration_time": "0.5"},
        ]
    }

    ends = probe_stream_ends(
        source, [0], container_start_s=0.0, duration_hint_s=10.0, runner=answer(payload)
    )

    assert ends == {0: pytest.approx(5.5)}


def test_non_positive_packet_durations_fall_back_to_span_or_next_packet(source: Path) -> None:
    payload = {
        "packets": [
            {"stream_index": 0, "pts_time": "4.0", "duration_time": "-0.1"},
            {"stream_index": 0, "pts_time": "5.0", "duration_time": "0.5"},
        ]
    }

    ends = probe_stream_ends(
        source, [0], container_start_s=0.0, duration_hint_s=10.0, runner=answer(payload)
    )

    assert ends == {0: pytest.approx(5.5)}


def test_a_lone_zero_duration_packet_leaves_the_stream_out(source: Path) -> None:
    payload = {"packets": [{"stream_index": 0, "pts_time": "4.0", "duration_time": "0.0"}]}

    ends = probe_stream_ends(
        source, [0], container_start_s=0.0, duration_hint_s=10.0, runner=answer(payload)
    )

    assert ends == {}


def test_covered_span_handles_negative_stream_starts_and_metadata_durations() -> None:
    # Audio priming starts 0.5 s before the container start; its end is still start + duration.
    with_duration = spans(StreamSpan(0, "video", -0.5, 10.0))
    assert covered_span(with_duration, [0], 20.0) == (0.0, pytest.approx(9.5))

    no_duration = spans(StreamSpan(0, "video", -0.5, None))
    assert covered_span(no_duration, [0], 20.0) == (0.0, 20.0)


def test_covered_span_can_return_an_end_before_a_later_stream_start() -> None:
    times = spans(
        StreamSpan(0, "video", 5.0, 1.0),
        StreamSpan(1, "audio", 0.0, 2.0),
    )

    start_s, end_s = covered_span(times, [0, 1], 20.0)

    assert (start_s, end_s) == (5.0, 2.0)
    assert end_s < start_s


def test_covered_span_for_no_used_streams_is_the_whole_container() -> None:
    assert covered_span(spans(), [], 12.5) == (0.0, 12.5)


def test_keyframe_exactly_one_second_after_the_start_is_accepted(source: Path) -> None:
    runner = PacketRunner(keyframes_s=[26.5])

    keyframe_s = find_keyframe(source, 0, 25.5, container_start_s=0.0, runner=runner)

    assert keyframe_s == pytest.approx(26.5)


def test_seek_point_never_goes_negative() -> None:
    assert seek_point(0.0) == 0.0
    assert seek_point(-5.0) == 0.0
    assert seek_point(0.999) == 0.0
    assert seek_point(10.0) == pytest.approx(9.0)


def test_keyframe_search_requires_a_packet_list(source: Path) -> None:
    with pytest.raises(FFmpegOutputError, match="no packet list"):
        find_keyframe(
            source,
            0,
            5.0,
            container_start_s=0.0,
            runner=answer({"packets": "not-a-list"}),
        )


@pytest.mark.parametrize(
    "stdout",
    [
        {"format": {"start_time": "nan"}, "streams": []},
        {"format": {"start_time": "not-a-number"}, "streams": []},
        {"format": {"start_time": "inf"}, "streams": []},
        {"format": {"start_time": "0"}, "streams": [{"index": "0", "codec_type": "video"}]},
        {"format": {"start_time": "0"}, "streams": [{"index": 0, "duration": "nan"}]},
    ],
)
def test_probe_stream_times_rejects_invalid_numbers(
    source: Path, stdout: dict[str, object]
) -> None:
    with pytest.raises(FFmpegOutputError):
        probe_stream_times(source, runner=answer(stdout))


def test_probe_stream_times_handles_missing_and_na_optional_fields(source: Path) -> None:
    stdout = {
        "format": {"start_time": "N/A"},
        "streams": [
            {"index": 0, "codec_type": "video", "start_time": "N/A", "duration": "N/A"},
            {"index": 1, "codec_type": "audio", "duration": "10.0"},
        ],
    }

    times = probe_stream_times(source, runner=answer(stdout))

    assert times.container_start_s == 0.0
    assert times.streams == (
        StreamSpan(0, "video", None, None),
        StreamSpan(1, "audio", None, 10.0),
    )


def test_probe_media_and_times_rejects_non_json_output(source: Path) -> None:
    with pytest.raises(FFmpegOutputError):
        probe_media_and_times(source, runner=answer(b"this is not json"))


def test_probe_media_and_times_rejects_missing_media_file(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="media file not found"):
        probe_media_and_times(tmp_path / "missing.mp4")


def test_find_keyframe_without_any_keyframe_in_the_read_window_raises(source: Path) -> None:
    runner = PacketRunner(keyframes_s=[50.0], other_s=[25.0])

    with pytest.raises(KeyframeNotFoundError, match=r"no keyframe at or before 30\.000 s"):
        find_keyframe(source, 0, 30.0, container_start_s=0.0, runner=runner)

    assert isinstance(KeyframeNotFoundError("x"), ExportError)


def test_probe_stream_ends_ignores_unwanted_streams_and_empty_requests(source: Path) -> None:
    payload = {
        "packets": [
            {"stream_index": 0, "pts_time": "9.9", "duration_time": "0.1"},
            {"stream_index": 1, "pts_time": "3.0", "duration_time": "0.2"},
        ]
    }
    runner = answer(payload)

    assert probe_stream_ends(
        source, [0], container_start_s=0.0, duration_hint_s=10.0, runner=runner
    ) == {0: pytest.approx(10.0)}
    assert (
        probe_stream_ends(source, [], container_start_s=0.0, duration_hint_s=10.0, runner=runner)
        == {}
    )


def test_covered_span_uses_measured_end_for_one_stream_and_metadata_for_another() -> None:
    times = spans(
        StreamSpan(0, "video", 0.0, 10.0),
        StreamSpan(1, "audio", 0.0, 9.8),
    )

    assert covered_span(times, [0, 1], 10.0, {0: 10.0}) == (0.0, pytest.approx(9.8))


def test_export_commands_are_plain_data_and_do_not_need_ffmpeg(tmp_path: Path) -> None:
    # Sanity check that this file never needs a real binary: commands are just argument lists.
    command = ffmpeg_command("-version", tmp_path / "clip.mp4")
    probe = ffprobe_command("-version")
    assert command.program == "ffmpeg"
    assert probe.program == "ffprobe"
    assert str(tmp_path / "clip.mp4") in command.args
