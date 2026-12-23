"""Integration tests: real exports of generated test media with the installed FFmpeg."""

import json
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from autoclipper.export import encode
from autoclipper.export.cut import ContextPadding, Interval, IntervalTooShortError
from autoclipper.export.encode import EncodeSettings, ExportRequest, export_clip
from autoclipper.export.reframe import CenterCrop, FixedRegion, Layout
from autoclipper.export.seek import probe_stream_times
from autoclipper.ffmpeg import (
    FFmpegOutputError,
    ffmpeg_command,
    ffprobe_command,
    probe,
    run_command,
)

pytestmark = pytest.mark.ffmpeg

TIMEOUT_S = 120.0
TOLERANCE_S = EncodeSettings().duration_tolerance_s

# Luma ramp: the brightness (Y, 16-235) of every frame encodes its source time: 16 + 10 * t.
LUMA_AT_0 = 16
LUMA_PER_S = 10
RAMP_DURATION_S = 20.0

# Lossless output (crf 0), so frames read back with the source's exact luma.
LOSSLESS = EncodeSettings(crf=0, preset="ultrafast")


def make_ramp_video(
    path: Path, *, keyframe_interval: int = 1000, ts_offset_s: float = 0.0, frame_rate: int = 25
) -> Path:
    """A silent 320x180, 20 s video whose brightness rises with time (25 fps by default).

    Lossless (``-qp 0``), so a frame's luma reads back exactly. A keyframe every
    `keyframe_interval` frames (by default only one, at 0). `ts_offset_s` shifts the container's
    timestamps, like a VOD whose MPEG-TS timestamps don't start at 0.
    """
    ramp = (
        f"nullsrc=size=320x180:rate={frame_rate}:duration={RAMP_DURATION_S},"
        f"geq=lum='{LUMA_AT_0}+{LUMA_PER_S}*T':cb=128:cr=128"
    )
    command = ffmpeg_command(
        "-n",
        "-f",
        "lavfi",
        "-i",
        ramp,
        "-c:v",
        "libx264",
        "-qp",
        "0",
        "-g",
        str(keyframe_interval),
        "-sc_threshold",
        "0",  # keyframes only where -g puts them
        "-output_ts_offset",
        str(ts_offset_s),
        path,
    )
    run_command(command, timeout_s=TIMEOUT_S)
    return path


def frame_luma(video: Path, index: int) -> float:
    """The luma (Y, 16-235) of frame `index` (0 = first), averaged over a 16x16 block.

    A block of the flat frame, not a downscale of all of it: scaling 1080x1920 to a few pixels
    shifts the values by a step or two.
    """
    pixels = video.with_name(f"{video.stem}-{index}.yuv")
    command = ffmpeg_command(
        "-n",
        "-i",
        video,
        "-vf",
        f"select=eq(n\\,{index}),crop=16:16",
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "yuv420p",  # raw Y values; a gray output would stretch them to 0-255
        pixels,
    )
    run_command(command, timeout_s=TIMEOUT_S)
    return sum(pixels.read_bytes()[:256]) / 256


def assert_vertical_h264_aac(output: Path, duration_s: float) -> None:
    info = probe(output)
    (video,) = info.video_streams
    (audio,) = info.audio_streams
    assert (video.codec_name, video.width, video.height) == ("h264", 1080, 1920)
    assert audio.codec_name == "aac"
    assert info.duration_s == pytest.approx(duration_s, abs=TOLERANCE_S)


@pytest.mark.parametrize(
    "layout",
    [
        CenterCrop(),
        FixedRegion(0.5, 0.0, 0.5, 1.0),  # right half, padded
        FixedRegion(0.0, 0.5, 0.5, 0.5, fit="crop"),  # bottom-left quarter, cropped
    ],
    ids=["center_crop", "fixed_region_pad", "fixed_region_crop"],
)
def test_export_of_a_5_second_video_is_a_vertical_h264_aac_clip(
    make_test_media: Callable[..., Path], tmp_path: Path, layout: Layout
) -> None:
    source = make_test_media("vod.mp4", duration_s=5.0, video_size=(640, 360))

    result = export_clip(ExportRequest(source, Interval(1.0, 3.5), tmp_path / "clip.mp4", layout))

    assert_vertical_h264_aac(result.output, 2.5)
    assert (result.width, result.height) == (1080, 1920)
    assert (result.video_codec, result.audio_codec) == ("h264", "aac")
    assert result.duration_s == pytest.approx(2.5, abs=TOLERANCE_S)
    assert not result.silent_audio
    assert sorted(p.name for p in tmp_path.iterdir()) == ["clip.mp4", "vod.mp4"]


@pytest.mark.parametrize(
    ("name", "keyframe_interval", "ts_offset_s", "start_s"),
    [
        # Indexed container, one keyframe at 0; 7.37 is between the 25 fps frames at 7.36 and 7.40.
        ("ramp.mp4", 1000, 0.0, 7.37),
        # MPEG-TS (no index) with timestamps from 10 s and a keyframe every 2 s.
        ("ramp.ts", 50, 10.0, 7.37),
        # MPEG-TS with a keyframe every 10 s, longer than any fixed preroll: before and after
        # the second keyframe.
        ("long_gop.ts", 250, 10.0, 5.5),
        ("long_gop.ts", 250, 10.0, 13.37),
    ],
    ids=["mp4_single_keyframe", "mpegts_offset", "mpegts_long_gop", "mpegts_long_gop_late"],
)
def test_export_starts_at_a_start_between_keyframes(
    tmp_path: Path, name: str, keyframe_interval: int, ts_offset_s: float, start_s: float
) -> None:
    source = make_ramp_video(
        tmp_path / name, keyframe_interval=keyframe_interval, ts_offset_s=ts_offset_s
    )

    result = export_clip(
        ExportRequest(source, Interval(start_s, start_s + 1.0), tmp_path / "clip.mp4"),
        settings=LOSSLESS,
    )

    # Within one luma step (0.1 s): one source frame (0.04 s) plus rounding. A clip that began
    # on another keyframe, or froze on one, would be at least 0.63 s (6 steps) off.
    assert frame_luma(result.output, 0) == pytest.approx(LUMA_AT_0 + LUMA_PER_S * start_s, abs=1)
    # Output frame 15 of 30 fps shows the source half a second later.
    assert frame_luma(result.output, 15) == pytest.approx(
        LUMA_AT_0 + LUMA_PER_S * (start_s + 0.5), abs=1
    )
    assert_vertical_h264_aac(result.output, 1.0)


@pytest.mark.parametrize(
    ("source_fps", "output_fps"),
    [(10, 30), (5, 30), (25, 120)],
    ids=["10fps_to_30", "5fps_to_30", "25fps_to_120"],
)
def test_export_of_a_source_with_fewer_frames_than_the_output_starts_on_the_frame_shown(
    tmp_path: Path, source_fps: int, output_fps: int
) -> None:
    source = make_ramp_video(tmp_path / "slow.mp4", frame_rate=source_fps)
    settings = EncodeSettings(frame_rate=output_fps, crf=0, preset="ultrafast")

    # 1.001 s is just after the source frame at 1.0 s, which is still on screen.
    result = export_clip(
        ExportRequest(source, Interval(1.001, 2.001), tmp_path / "clip.mp4"), settings=settings
    )

    assert frame_luma(result.output, 0) == pytest.approx(LUMA_AT_0 + LUMA_PER_S * 1.0, abs=0.5)
    assert_vertical_h264_aac(result.output, 1.0)


def test_export_starting_just_before_a_source_frame_shows_the_frame_on_screen(
    tmp_path: Path,
) -> None:
    # 30 fps, brightness up by 2 luma per frame: 134 at 1.9667 s, 136 at 2.0 s.
    source = tmp_path / "steep.mp4"
    ramp = "nullsrc=size=320x180:rate=30:duration=4,geq=lum='16+60*T':cb=128:cr=128"
    run_command(
        ffmpeg_command("-f", "lavfi", "-i", ramp, "-c:v", "libx264", "-qp", "0", source),
        timeout_s=TIMEOUT_S,
    )

    # At 1.99 s the frame from 1.9667 s is on screen; the one at 2.0 s comes 10 ms later.
    result = export_clip(
        ExportRequest(source, Interval(1.99, 2.99), tmp_path / "clip.mp4"), settings=LOSSLESS
    )

    assert frame_luma(result.output, 0) == pytest.approx(134, abs=0.5)
    assert frame_luma(result.output, 1) == pytest.approx(136, abs=0.5)  # 2.0 s at 1/30 s in


def test_export_that_cannot_decode_from_the_start_fails_instead_of_freezing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Force a seek past the only keyframe before the start (0 s; the next is at 10 s), as a
    # broken keyframe search would: decoding can then only begin at 10 s.
    monkeypatch.setattr(encode, "seek_point", lambda keyframe_s: 5.0)
    source = make_ramp_video(tmp_path / "long_gop.ts", keyframe_interval=250, ts_offset_s=10.0)

    with pytest.raises(FFmpegOutputError, match="video covers 4"):
        export_clip(ExportRequest(source, Interval(5.5, 12.5), tmp_path / "clip.mp4"))

    assert sorted(p.name for p in tmp_path.iterdir()) == ["long_gop.ts"]


def test_export_of_a_silent_source_adds_a_silent_aac_track(tmp_path: Path) -> None:
    source = make_ramp_video(tmp_path / "silent.mp4")
    assert probe(source).audio_streams == ()

    result = export_clip(ExportRequest(source, Interval(0.0, 2.0), tmp_path / "clip.mp4"))

    assert result.silent_audio
    assert_vertical_h264_aac(result.output, 2.0)


def test_export_with_padding_clamped_at_the_media_end(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    source = make_test_media("vod.mp4", duration_s=5.0)

    result = export_clip(
        ExportRequest(
            source,
            Interval(3.0, 4.5),
            tmp_path / "clip.mp4",
            padding=ContextPadding(before_s=1.0, after_s=2.0),
        )
    )

    assert (result.start_s, result.end_s) == (2.0, pytest.approx(5.0))
    assert result.cut.clamped_end
    assert_vertical_h264_aac(result.output, 3.0)


@pytest.mark.parametrize(
    "layout",
    [CenterCrop(), FixedRegion(0.1, 0.1, 0.8, 0.3)],
    ids=["center_crop", "fixed_region_pad"],
)
def test_export_of_an_odd_sized_portrait_source(tmp_path: Path, layout: Layout) -> None:
    # 301x541 is narrower than 9:16 and odd in both directions. testsrc keeps odd sizes (testsrc2
    # rounds them to even), and yuv444p lets x264 store them (yuv420p can't).
    source = tmp_path / "portrait.mkv"
    run_command(
        ffmpeg_command(
            "-n",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=301x541:rate=25:duration=3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=3",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv444p",
            source,
        ),
        timeout_s=TIMEOUT_S,
    )
    (video,) = probe(source).video_streams
    assert (video.width, video.height) == (301, 541)

    result = export_clip(ExportRequest(source, Interval(0.5, 2.5), tmp_path / "clip.mp4", layout))

    assert_vertical_h264_aac(result.output, 2.0)


def make_uneven_media(
    path: Path, *, video_s: float, audio_s: float, ts_offset_s: float = 0.0
) -> Path:
    """A video with AAC audio whose streams have different lengths; the extension picks the
    container. `ts_offset_s` shifts the container's timestamps."""
    run_command(
        ffmpeg_command(
            "-n",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size=320x180:rate=30:duration={video_s}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={audio_s}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-c:a",
            "aac",
            "-output_ts_offset",
            str(ts_offset_s),
            path,
        ),
        timeout_s=TIMEOUT_S,
    )
    return path


def content_end_s(path: Path) -> float:
    """Where the earlier of the first video and audio streams' last packets ends.

    Measured from the file's start time, the origin of VOD positions. Where the AAC encoder delay
    and the last AAC frame end up depends on the muxer, which differs between FFmpeg builds (an
    MKV's audio can start 21 ms before its video), so tests compare with the packets the
    generated file actually holds instead of a fixed number.
    """
    command = ffprobe_command(
        *("-print_format", "json", "-show_entries", "format=start_time:stream=index,codec_type"),
        *("-show_entries", "packet=stream_index,pts_time,duration_time", path),
    )
    listing = json.loads(run_command(command, timeout_s=TIMEOUT_S).stdout)
    ends: list[float] = []
    for kind in ("video", "audio"):
        index = next(s["index"] for s in listing["streams"] if s["codec_type"] == kind)
        ends.append(
            max(
                float(packet["pts_time"]) + float(packet["duration_time"])
                for packet in listing["packets"]
                if packet["stream_index"] == index
            )
        )
    return min(ends) - float(listing["format"]["start_time"])


# The audio of the 9.8 s tone ends at about 9.8 s. MPEG-TS keeps the AAC encoder delay and whole
# AAC frames, so its last packet ends at about 9.835 s, while ffprobe's metadata estimates
# 9.579 s. MKV reports no stream durations at all.
@pytest.mark.parametrize(
    "name",
    ["vod.mp4", "vod.mkv", "vod.ts"],
    ids=["mp4", "mkv_without_stream_durations", "mpegts_with_estimated_durations"],
)
def test_export_at_the_end_of_a_vod_whose_audio_stops_first_ends_with_the_audio(
    tmp_path: Path, name: str
) -> None:
    source = make_uneven_media(tmp_path / name, video_s=10.0, audio_s=9.8)
    audio_end_s = content_end_s(source)
    assert audio_end_s == pytest.approx(9.8, abs=0.05)  # the audio, not the 10 s video

    result = export_clip(ExportRequest(source, Interval(5.0, 10.0), tmp_path / "clip.mp4"))

    assert result.end_s == pytest.approx(audio_end_s, abs=0.01)
    assert result.cut.clamped_end
    assert_vertical_h264_aac(result.output, result.end_s - 5.0)


def test_export_of_the_last_half_second_of_an_mpegts_uses_the_real_audio_end(
    tmp_path: Path,
) -> None:
    # The metadata's 9.579 s audio end would leave only 0.28 s of 9.3-10 s: too short.
    source = make_uneven_media(tmp_path / "vod.ts", video_s=10.0, audio_s=9.8)

    result = export_clip(ExportRequest(source, Interval(9.3, 10.0), tmp_path / "clip.mp4"))

    assert result.end_s == pytest.approx(content_end_s(source), abs=0.01)
    assert result.end_s > 9.7
    assert_vertical_h264_aac(result.output, result.end_s - 9.3)


# Matroska DefaultDuration element: ID 0x23E383, then a one-byte size (high bit set).
_DEFAULT_DURATION_ID = bytes.fromhex("23e383")

# Matroska element IDs (https://www.matroska.org/technical/elements.html).
_SEGMENT_ID = 0x18538067
_INFO_ID = 0x1549A966
_TRACKS_ID = 0x1654AE6B
_TAGS_ID = 0x1254C367
_CLUSTER_ID = 0x1F43B675
_CLUSTER_TIMESTAMP_ID = 0xE7
_SIMPLE_BLOCK_ID = 0xA3
_BLOCK_GROUP_ID = 0xA0
_BLOCK_ID = 0xA1
_BLOCK_DURATION_ID = 0x9B


def void_default_duration(data: bytearray) -> None:
    """Overwrite the first DefaultDuration element with an EBML Void element of the same size."""
    position = data.index(_DEFAULT_DURATION_ID)
    size_byte = data[position + len(_DEFAULT_DURATION_ID)]
    assert size_byte & 0x80, "expected a one-byte element size"
    element_size = len(_DEFAULT_DURATION_ID) + 1 + (size_byte & 0x7F)
    # EBML Void: ID 0xEC, a one-byte size, then zeros, filling the same bytes.
    data[position : position + element_size] = bytes([0xEC, 0x80 | (element_size - 2)]) + bytes(
        element_size - 2
    )


def ebml_elements(data: bytes) -> Iterator[tuple[int, bytes, bytes]]:
    """Each EBML element in `data`, in order: its ID, its payload and the whole element."""
    position = 0
    while position < len(data):
        start = position
        id_length = 9 - data[position].bit_length()
        element_id = int.from_bytes(data[position : position + id_length])
        position += id_length
        size_length = 9 - data[position].bit_length()
        unknown_size = (1 << (7 * size_length)) - 1
        size = int.from_bytes(data[position : position + size_length]) & unknown_size
        position += size_length
        if size == unknown_size:  # runs to the end of its parent
            size = len(data) - position
        yield element_id, data[position : position + size], data[start : position + size]
        position += size


def ebml_element(element_id: int, payload: bytes) -> bytes:
    size_length = next(n for n in range(1, 9) if len(payload) < (1 << (7 * n)) - 1)
    size = (len(payload) | (1 << (7 * size_length))).to_bytes(size_length)
    return element_id.to_bytes((element_id.bit_length() + 7) // 8) + size + payload


def make_mkv_where_only_the_last_frame_has_a_duration(path: Path) -> Path:
    """An MJPEG MKV with frames at 0, 1, 2, 2.8 and 2.9 s; only the last one states a duration.

    Its DefaultDuration is voided as in `make_mkv_without_frame_durations`, and the last frame is
    rewritten from a SimpleBlock into a BlockGroup with a 100 ms BlockDuration, so the file ends at
    3.0 s. That changes sizes, so the segment and clusters are rebuilt, and the seek head and cues,
    whose byte offsets would be stale, are left out. The caller checks the result with ffprobe.
    """
    original = path.with_name(f"{path.stem}-original.mkv")
    run_command(
        ffmpeg_command(
            "-n",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x90:rate=10:duration=3",
            "-vf",
            "settb=1/1000,setpts=if(lt(N\\,3)\\,N*1000\\,2800+(N-3)*100)",
            "-fps_mode",
            "vfr",
            "-enc_time_base",
            "1/1000",
            "-frames:v",
            "5",
            "-c:v",
            "mjpeg",
            "-write_crc32",
            "0",  # no EBML CRC-32 elements to invalidate
            original,
        ),
        timeout_s=TIMEOUT_S,
    )
    rebuilt: list[bytes] = []
    for element_id, payload, whole in ebml_elements(original.read_bytes()):
        if element_id != _SEGMENT_ID:
            rebuilt.append(whole)
            continue
        children: list[bytes] = []
        for child_id, child_payload, child in ebml_elements(payload):
            if child_id in (_INFO_ID, _TAGS_ID):
                children.append(child)
            elif child_id == _TRACKS_ID:
                tracks = bytearray(child_payload)
                void_default_duration(tracks)
                children.append(ebml_element(child_id, bytes(tracks)))
            elif child_id == _CLUSTER_ID:
                children.append(ebml_element(child_id, _with_last_frame_duration(child_payload)))
        rebuilt.append(ebml_element(element_id, b"".join(children)))
    path.write_bytes(b"".join(rebuilt))
    original.unlink()
    return path


def _with_last_frame_duration(cluster: bytes) -> bytes:
    """The cluster, with the frame at 2.9 s given an explicit 100 ms duration."""
    cluster_ms = 0
    blocks: list[bytes] = []
    for element_id, payload, whole in ebml_elements(cluster):
        if element_id == _CLUSTER_TIMESTAMP_ID:
            cluster_ms = int.from_bytes(payload)
        if element_id == _SIMPLE_BLOCK_ID:
            track_length = 9 - payload[0].bit_length()
            relative_ms = int.from_bytes(payload[track_length : track_length + 2], signed=True)
            if cluster_ms + relative_ms == 2900:
                block = bytearray(payload)
                block[track_length + 2] = 0  # a Block has no keyframe flag
                group = ebml_element(_BLOCK_ID, bytes(block)) + ebml_element(
                    _BLOCK_DURATION_ID, (100).to_bytes(1)
                )
                blocks.append(ebml_element(_BLOCK_GROUP_ID, group))
                continue
        blocks.append(whole)
    return b"".join(blocks)


def make_mkv_without_frame_durations(path: Path) -> Path:
    """A 3 s, 5 fps MKV whose packets carry no durations.

    FFmpeg writes a DefaultDuration (the frame duration) into the track header. Here that element
    is overwritten with an EBML Void element of the same size, so nothing else in the file moves.
    MJPEG has no timing in its frames either, so the demuxer can't recover the durations. The
    caller checks the result with ffprobe, so a patch that misses fails the test instead of
    passing it.
    """
    original = path.with_name(f"{path.stem}-with-durations.mkv")
    run_command(
        ffmpeg_command(
            "-n",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x90:rate=5:duration=3",
            "-c:v",
            "mjpeg",
            "-write_crc32",
            "0",  # no EBML CRC-32 elements to invalidate
            original,
        ),
        timeout_s=TIMEOUT_S,
    )
    data = bytearray(original.read_bytes())
    void_default_duration(data)
    path.write_bytes(data)
    original.unlink()
    return path


def packet_list(path: Path) -> list[dict[str, str]]:
    command = ffprobe_command(
        "-print_format", "json", "-show_entries", "packet=pts_time,duration_time", path
    )
    return json.loads(run_command(command, timeout_s=TIMEOUT_S).stdout)["packets"]


def last_packet(path: Path) -> dict[str, str]:
    return packet_list(path)[-1]


@pytest.mark.parametrize(
    ("start_s", "end_s"), [(2.0, 3.0), (2.4, 2.9)], ids=["to_the_end", "last_half_second"]
)
def test_export_of_an_mkv_without_frame_durations_keeps_its_last_frame(
    tmp_path: Path, start_s: float, end_s: float
) -> None:
    source = make_mkv_without_frame_durations(tmp_path / "vod.mkv")
    # The patch took effect: the last frame starts at 2.8 s and states no duration.
    assert last_packet(source).get("duration_time", "N/A") == "N/A"
    assert probe(source).duration_s == pytest.approx(3.0)

    result = export_clip(ExportRequest(source, Interval(start_s, end_s), tmp_path / "clip.mp4"))

    # The last frame lasts until 3.0 s, so nothing is clamped away.
    assert (result.start_s, result.end_s) == (start_s, pytest.approx(end_s))
    assert_vertical_h264_aac(result.output, end_s - start_s)


@pytest.mark.parametrize(
    ("end_s", "padding_after_s"),
    [(4.0, 0.0), (3.0, 1.0)],
    ids=["past_the_end", "padding_past_the_end"],
)
def test_export_of_an_mkv_with_only_a_last_frame_duration_is_clamped_to_its_end(
    tmp_path: Path, end_s: float, padding_after_s: float
) -> None:
    source = make_mkv_where_only_the_last_frame_has_a_duration(tmp_path / "vod.mkv")
    # The rewrite took effect: the inner frames state no duration, the last one 0.1 s.
    packets = packet_list(source)
    assert [float(packet["pts_time"]) for packet in packets] == [0.0, 1.0, 2.0, 2.8, 2.9]
    assert all("duration_time" not in packet for packet in packets[1:-1])
    assert float(packets[-1]["duration_time"]) == pytest.approx(0.1)
    assert probe(source).duration_s == pytest.approx(3.0)

    result = export_clip(
        ExportRequest(
            source,
            Interval(2.0, end_s),
            tmp_path / "clip.mp4",
            padding=ContextPadding(after_s=padding_after_s),
        )
    )

    # The frame at 2.8 s lasts until the next frame, not the median gap (0.9 s) past it.
    assert (result.start_s, result.end_s) == (2.0, pytest.approx(3.0))
    assert result.cut.clamped_end
    assert_vertical_h264_aac(result.output, 1.0)


def test_export_of_an_mkv_whose_timestamps_start_at_10_s_ends_with_its_content(
    tmp_path: Path,
) -> None:
    # 8 s of content from 10 s on. MKV reports its duration as 18 s, counted from 0.
    source = make_uneven_media(tmp_path / "vod.mkv", video_s=8.0, audio_s=8.0, ts_offset_s=10.0)

    end_s = content_end_s(source)
    assert end_s == pytest.approx(8.0, abs=0.05)  # not 18 s

    result = export_clip(ExportRequest(source, Interval(5.0, 20.0), tmp_path / "clip.mp4"))

    assert (result.start_s, result.end_s) == (5.0, pytest.approx(end_s, abs=0.01))
    assert result.cut.clamped_end
    assert_vertical_h264_aac(result.output, result.end_s - 5.0)


@pytest.mark.parametrize(
    ("video_s", "audio_s"),
    [(2.0, 5.0), (5.0, 2.0)],
    ids=["video_ends_early", "audio_ends_early"],
)
def test_export_is_clamped_to_where_both_source_streams_have_content(
    tmp_path: Path, video_s: float, audio_s: float
) -> None:
    # The container lasts 5 s, but one stream stops at 2 s: the clip ends there.
    source = make_uneven_media(tmp_path / "uneven.mp4", video_s=video_s, audio_s=audio_s)

    result = export_clip(ExportRequest(source, Interval(1.0, 4.0), tmp_path / "clip.mp4"))

    assert (result.start_s, result.end_s) == (1.0, pytest.approx(2.0, abs=0.03))
    assert result.cut.clamped_end
    assert_vertical_h264_aac(result.output, 1.0)


def test_export_entirely_after_the_shorter_stream_ends_is_too_short(tmp_path: Path) -> None:
    source = make_uneven_media(tmp_path / "uneven.mp4", video_s=5.0, audio_s=2.0)

    with pytest.raises(IntervalTooShortError):
        export_clip(ExportRequest(source, Interval(3.0, 4.0), tmp_path / "clip.mp4"))

    assert sorted(p.name for p in tmp_path.iterdir()) == ["uneven.mp4"]


def test_export_from_the_very_start_of_an_mpegts_whose_audio_starts_first(
    make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    source = make_test_media("vod.ts", duration_s=3.0)
    times = probe_stream_times(source)
    (video,) = (s for s in times.streams if s.codec_type == "video")
    assert video.start_s is not None
    assert video.start_s > 0  # no video frame at the container start

    result = export_clip(ExportRequest(source, Interval(0.0, 2.0), tmp_path / "clip.mp4"))

    # The clip starts with the video, the later of the two streams.
    assert result.start_s == pytest.approx(video.start_s)
    assert result.cut.clamped_start
    assert_vertical_h264_aac(result.output, 2.0 - video.start_s)


def test_ffmpeg_says_how_far_it_is(
    tmp_path: Path, make_test_media: Callable[..., Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(encode, "ENCODE_REPORT_EVERY_S", 0.01)
    source = make_test_media("vod.mp4", duration_s=12.0, video_size=(1280, 720))
    seen: list[float] = []
    # Slow enough to report more than once, which FFmpeg does twice a second.
    export_clip(
        ExportRequest(source, Interval(1.0, 11.0), tmp_path / "clip.mp4", CenterCrop()),
        settings=EncodeSettings(preset="slow"),
        on_fraction=seen.append,
    )
    assert seen == sorted(seen)
    assert 0 < seen[0] < 1
    assert seen[-1] == 1.0
