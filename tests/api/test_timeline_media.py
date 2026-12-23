"""Tests for the clip editor's timeline data (#269): waveform, chat rate and filmstrip."""

import json
import math
import os
import wave
from collections.abc import Callable
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.api import timeline_media
from autoclipper.api.timeline_media import (
    MAX_FRAMES,
    MAX_SPAN_S,
    MAX_STEPS,
    MAX_TILE_HEIGHT,
    MIN_TILE_HEIGHT,
    FilmstripCache,
    TimelineFilmstrips,
    chat_rate,
    checked_span,
    filmstrip,
    lanes,
    step_count,
    waveform,
)
from autoclipper.ffmpeg import (
    CommandResult,
    FFmpegCommand,
    FFmpegError,
    FFmpegOutputError,
    Runner,
    ffmpeg_command,
    run_command,
    run_subprocess,
)
from autoclipper.schemas import served_timeline_span, timeline_points
from autoclipper.synthetic import generate_dataset

RATE = 16_000


def write_wav(path: Path, samples: np.ndarray, *, channels: int = 1) -> Path:
    """Write float samples in [-1, 1] as 16-bit PCM at 16 kHz."""
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes(np.round(np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return path


def tone(seconds: float, amplitude: float, hz: float = 220.0) -> np.ndarray:
    t = np.arange(round(seconds * RATE)) / RATE
    return amplitude * np.sin(2 * np.pi * hz * t)


def noise(seconds: float, level: float, seed: int = 1) -> np.ndarray:
    return np.random.default_rng(seed).normal(0.0, level, round(seconds * RATE))


def write_chat(path: Path, offsets_s: list[float]) -> Path:
    pl.DataFrame({"video_id": ["1"] * len(offsets_s), "offset_s": offsets_s}).write_parquet(path)
    return path


# --- Spans -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("start_s", "end_s"), [(-1.0, 5.0), (5.0, 5.0), (6.0, 5.0), (0.0, math.inf), (math.nan, 1.0)]
)
def test_invalid_spans_are_rejected(start_s: float, end_s: float) -> None:
    with pytest.raises(ValueError, match=r"start_s|end_s|finite"):
        checked_span(start_s, end_s)


def test_long_spans_are_cut_and_steps_capped() -> None:
    assert checked_span(10.0, 10.0 + 2 * MAX_SPAN_S) == (10.0, 10.0 + MAX_SPAN_S)
    assert step_count(0.0, 90.0, 0.15) == 600
    assert step_count(0.0, 90.0, 0.01) == MAX_STEPS
    assert step_count(0.0, 10.0, 3.0) == 4  # the last step is shorter
    assert step_count(0.0, 1.0, 1.0 / 3.0) == 3  # float error doesn't add a step
    with pytest.raises(ValueError, match="step_s"):
        step_count(0.0, 1.0, 0.0)


def test_the_served_span_is_cut_to_the_bounds_then_to_180_s_around_the_clip() -> None:
    clip = {"clip_start_s": 118.0, "clip_end_s": 148.0}
    assert served_timeline_span(88.0, 178.0, bounds=None, **clip) == (88.0, 178.0)
    assert served_timeline_span(0.0, 360.0, bounds=None, **clip) == (43.0, 223.0)
    assert served_timeline_span(0.0, 360.0, bounds=(88.0, 178.0), **clip) == (88.0, 178.0)
    assert served_timeline_span(100.0, 400.0, bounds=(0.0, 360.0), **clip) == (100.0, 280.0)
    # A clip near the end keeps the last 180 s of the span.
    late = {"clip_start_s": 330.0, "clip_end_s": 350.0}
    assert served_timeline_span(0.0, 360.0, bounds=None, **late) == (180.0, 360.0)
    assert served_timeline_span(0.0, 80.0, bounds=(88.0, 178.0), **clip) is None
    assert served_timeline_span(0.0, 88.0, bounds=(88.0, 178.0), **clip) is None


# --- Waveform ----------------------------------------------------------------------------------


def test_waveform_has_one_peak_per_step_scaled_to_the_span(tmp_path: Path) -> None:
    samples = np.concatenate([noise(2.0, 0.001), tone(6.0, 0.4), noise(2.0, 0.001)])
    wav = write_wav(tmp_path / "a.wav", samples)

    peaks = waveform(wav, 0.0, 10.0, 0.1)

    assert len(peaks) == 100
    assert all(0.0 <= p <= 1.0 for p in peaks)
    assert max(peaks[:20]) < 0.05  # near-silence before the tone
    assert min(peaks[21:79]) > 0.95  # the tone at full height
    assert max(peaks[81:]) < 0.05


def test_a_quiet_clip_is_scaled_up_but_near_silence_stays_low(tmp_path: Path) -> None:
    # A clip whose loudest sound is -24 dBFS: scaled against itself, not full scale.
    quiet = write_wav(tmp_path / "quiet.wav", np.concatenate([tone(5.0, 0.06), noise(5.0, 0.002)]))
    peaks = waveform(quiet, 0.0, 10.0, 0.2)
    assert min(peaks[:24]) > 0.95
    assert max(peaks[26:]) < 0.3

    # Room tone only (about -48 dBFS peaks): the reference floor keeps it near 0.
    silent = write_wav(tmp_path / "silent.wav", noise(10.0, 0.001))
    assert max(waveform(silent, 0.0, 10.0, 0.2)) < 0.15


def test_one_transient_does_not_flatten_the_waveform(tmp_path: Path) -> None:
    samples = tone(10.0, 0.2)
    samples[RATE * 5 : RATE * 5 + 400] = 0.99  # a 25 ms clap
    peaks = waveform(write_wav(tmp_path / "clap.wav", samples), 0.0, 10.0, 10.0 / 300)
    assert peaks[150] == 1.0
    assert min(peaks[:150] + peaks[151:]) > 0.95  # the tone isn't squashed by the clap


def test_waveform_past_the_end_of_the_wav_is_zero(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "short.wav", tone(4.0, 0.5))
    peaks = waveform(wav, 2.0, 6.0, 0.1)
    assert len(peaks) == 40
    assert min(peaks[:19]) > 0.95
    assert set(peaks[20:]) == {0.0}
    assert waveform(wav, 10.0, 12.0, 0.4) == (0.0,) * 5  # entirely past the end


def test_waveform_bounds_steps_and_span(tmp_path: Path) -> None:
    wav = write_wav(tmp_path / "a.wav", tone(2.0, 0.5))
    assert len(waveform(wav, 0.0, 2.0, 0.0001)) == MAX_STEPS
    assert len(waveform(wav, 0.0, 2.0, 5.0)) == 1
    with pytest.raises(ValueError, match="end_s must be after start_s"):
        waveform(wav, 2.0, 1.0, 0.1)
    with pytest.raises(ValueError, match="step_s"):
        waveform(wav, 0.0, 2.0, 0.0)


def test_waveform_points_match_the_contract(tmp_path: Path) -> None:
    # Point i covers [start + i * step, start + (i + 1) * step); the last one is cut at the end.
    wav = write_wav(tmp_path / "a.wav", np.concatenate([np.zeros(RATE), tone(1.05, 0.5)]))
    peaks = waveform(wav, 0.0, 2.05, 0.25)
    assert len(peaks) == timeline_points(2.05, 0.25) == 9
    assert peaks[:4] == (0.0,) * 4
    assert min(peaks[4:]) > 0.95  # the short last point [2.0, 2.05) still holds the tone


def test_waveform_reads_every_channel(tmp_path: Path) -> None:
    # Silent left channel, loud right channel for the second half.
    right = np.concatenate([np.zeros(RATE), tone(1.0, 0.5)])
    interleaved = np.column_stack([np.zeros(2 * RATE), right]).reshape(-1)
    wav = write_wav(tmp_path / "stereo.wav", interleaved, channels=2)
    peaks = waveform(wav, 0.0, 2.0, 0.5)
    assert peaks[:2] == (0.0, 0.0)
    assert peaks[2:] == (1.0, 1.0)


def test_waveform_rejects_non_16_bit_audio(tmp_path: Path) -> None:
    path = tmp_path / "8bit.wav"
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(1)
        wav.setframerate(RATE)
        wav.writeframes(bytes(RATE))
    with pytest.raises(wave.Error):
        waveform(path, 0.0, 1.0, 0.1)


# --- Chat --------------------------------------------------------------------------------------


def test_chat_rate_counts_messages_per_second_around_each_step(tmp_path: Path) -> None:
    table = write_chat(tmp_path / "chat.parquet", [10.0, 10.5, 11.0, 11.5, 25.0])

    rates = chat_rate(table, 0.0, 30.0, 1.0, window_s=2.0)

    assert len(rates) == 30
    # Step 10's centre is 10.5: the window [9.5, 11.5) holds three messages.
    assert rates[10] == 1.5
    assert rates[11] == 1.5  # [10.5, 12.5): 10.5, 11.0 and 11.5
    assert rates[12] == 0.5  # [11.5, 13.5): 11.5
    assert rates[0] == 0.0  # the window is cut at VOD time 0, quiet is 0, not None
    assert all(rate == 0.0 for rate in rates[13:24])
    assert rates[24] == 0.5  # [23.5, 25.5) holds 25.0


def test_chat_rate_uses_the_step_when_it_is_longer_than_the_window(tmp_path: Path) -> None:
    table = write_chat(tmp_path / "chat.parquet", [1.0, 2.0, 3.0, 4.0, 5.0, 6.0])
    # Steps [0, 5) and [5, 10): four messages, then two, over five seconds each.
    assert chat_rate(table, 0.0, 10.0, 5.0, window_s=1.0) == (0.8, 0.4)


def test_missing_chat_is_null_not_zero(tmp_path: Path) -> None:
    rates = chat_rate(tmp_path / "absent.parquet", 0.0, 9.0, 1.5)
    assert rates == (None,) * 6


def test_chat_inside_a_suspect_gap_is_null(tmp_path: Path) -> None:
    # Busy chat for five minutes, nothing for 20 minutes, busy again: the download lost messages.
    busy = [float(t) for t in range(300)] + [float(t) for t in range(1500, 1800)]
    table = write_chat(tmp_path / "chat.parquet", busy)

    rates = chat_rate(table, 290.0, 310.0, 1.0, duration_s=1800.0)

    assert all(rate is not None and rate > 0 for rate in rates[:9])
    assert all(rate is None for rate in rates[10:])
    # Without the VOD's length the gap can't be judged; it reads as quiet chat.
    assert set(chat_rate(table, 300.0, 310.0, 1.0)[1:]) == {0.0}


def test_chat_rate_rereads_a_replaced_table(tmp_path: Path) -> None:
    table = write_chat(tmp_path / "chat.parquet", [1.0])
    # Windows [0, 1.5) (cut at VOD time 0) and [0.5, 2.5) each hold the one message.
    assert chat_rate(table, 0.0, 2.0, 1.0) == (0.667, 0.5)
    write_chat(table, [1.0, 1.2, 1.4, 1.6])
    os.utime(table, ns=(table.stat().st_atime_ns, table.stat().st_mtime_ns + 1_000_000))
    assert chat_rate(table, 0.0, 2.0, 1.0) == (2.0, 2.0)


def test_lanes_read_the_vods_wav_and_chat_table(tmp_path: Path) -> None:
    audio = tmp_path / "interim" / "audio"
    chat = tmp_path / "interim" / "chat"
    audio.mkdir(parents=True)
    chat.mkdir(parents=True)
    write_wav(audio / "123.wav", np.concatenate([noise(5.0, 0.001), tone(5.0, 0.5)]))
    write_chat(chat / "123.parquet", [6.0, 6.5, 7.0])

    peaks, rates = lanes(tmp_path, "123", 0.0, 10.0, 1.0, duration_s=10.0)

    assert peaks is not None
    assert rates is not None
    assert (len(peaks), len(rates)) == (10, 10)
    assert max(peaks[:5]) < 0.05
    assert min(peaks[5:]) > 0.95
    assert rates[6] == 1.5  # [5.5, 7.5) holds all three


def test_lanes_without_their_files_are_null(tmp_path: Path) -> None:
    assert lanes(tmp_path, "123", 0.0, 10.0, 1.0, duration_s=10.0) == (None, None)
    audio = tmp_path / "interim" / "audio"
    audio.mkdir(parents=True)
    (audio / "123.wav").write_bytes(b"not a wav")  # unreadable: left out, not an error
    assert lanes(tmp_path, "123", 0.0, 10.0, 1.0, duration_s=10.0) == (None, None)


# --- Synthetic dataset -------------------------------------------------------------------------


@pytest.fixture(scope="module")
def synthetic(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, dict]]:
    root = generate_dataset(tmp_path_factory.mktemp("synthetic") / "seed-1", seed=1).out_dir
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    return root, {vod["video_id"]: vod for vod in manifest["vods"]}


def test_synthetic_waveform_shows_bursts_and_muted_audio(
    synthetic: tuple[Path, dict[str, dict]],
) -> None:
    root, vods = synthetic
    for video_id, vod in vods.items():
        wav = root / "interim" / "audio" / f"{video_id}.wav"
        for event in vod["planted_events"]:
            burst_start, burst_end = event["audio_burst_s"]
            start_s = max(0.0, burst_start - 30.0)
            peaks = waveform(wav, start_s, start_s + 60.0, 0.1)
            assert len(peaks) == 600
            first, last = round((burst_start - start_s) * 10), round((burst_end - start_s) * 10)
            assert max(peaks[first:last]) == 1.0, (video_id, event["case"])
            # Talking around the burst is drawn well below it.
            assert np.median(peaks[: first - 10] + peaks[last + 10 :]) < 0.5
        if vod["muted_s"]:
            offset_s, duration_s = vod["muted_s"]
            muted = waveform(wav, offset_s + 0.5, offset_s + duration_s - 0.5, 0.1)
            assert set(muted) == {0.0}


def test_synthetic_chat_shows_bursts_and_quiet_stretches(
    synthetic: tuple[Path, dict[str, dict]],
) -> None:
    root, vods = synthetic
    for video_id, vod in vods.items():
        table = root / "interim" / "chat" / f"{video_id}.parquet"
        duration_s = vod["duration_s"]
        quiet_start, quiet_end = vod["quiet_chat_s"]
        quiet = chat_rate(table, quiet_start + 1.0, quiet_end - 1.0, 0.5, duration_s=duration_s)
        assert len(quiet) == step_count(quiet_start + 1.0, quiet_end - 1.0, 0.5)
        assert set(quiet) == {0.0}, video_id
        for event in vod["planted_events"]:
            burst_start, burst_end = event["chat_burst_s"]
            rates = chat_rate(table, burst_start, burst_end, 0.25, duration_s=duration_s)
            measured = [rate for rate in rates if rate is not None]
            assert len(measured) == len(rates)
            assert max(measured) >= 4.0, (video_id, event["case"])  # background is ~0.5/s


# --- Filmstrip ---------------------------------------------------------------------------------

# A test video whose frames are black (luma 16) or white (235) by the parity of the nearest whole
# second, so a tile's brightness says which second it shows.
_BLINK = "geq=lum='if(mod(floor(T+0.5),2),235,16)':cb=128:cr=128"


def make_blink_video(path: Path, *, duration_s: float = 20.0, gop: int = 25) -> Path:
    """A 64x36, 25 fps H.264 video with a keyframe every `gop` frames (and only then)."""
    command = ffmpeg_command(
        "-n",
        *("-f", "lavfi", "-i", f"color=c=gray:s=64x36:r=25:d={duration_s},format=yuv420p,{_BLINK}"),
        *("-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p"),
        *("-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0"),
        path,
    )
    run_command(command, timeout_s=60.0)
    return path


def sprite_luma(path: Path) -> np.ndarray:
    """The sprite's luma plane, decoded with FFmpeg."""
    probe = run_command(
        FFmpegCommand(
            (
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
                os.fspath(path),
            )
        ),
        timeout_s=30.0,
    )
    width, height = (int(v) for v in probe.stdout.decode().strip().split(","))
    raw = run_command(
        ffmpeg_command("-i", path, "-f", "rawvideo", "-pix_fmt", "gray", "-"), timeout_s=30.0
    ).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(height, width)


def assert_tiles_match_times(path: Path, times_s: tuple[float, ...], tile_width: int) -> None:
    luma = sprite_luma(path)
    for k, time_s in enumerate(times_s):
        tile = luma[4:-4, k * tile_width + 4 : (k + 1) * tile_width - 4]
        white = math.floor(time_s + 0.5) % 2 == 1
        assert (tile.mean() > 128) == white, (k, time_s, tile.mean())


@pytest.mark.ffmpeg
def test_filmstrip_samples_keyframes_when_every_slot_has_one(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "gop1s.mp4", gop=25)

    strip = filmstrip(video, 2.2, 18.2, 16, 36, cache_dir=tmp_path / "cache")

    assert strip.sampling == "keyframes"
    assert strip.frame_count == 16
    # Slot k is [2.2 + k, 3.2 + k): its only keyframe is at 3 + k.
    assert strip.frame_times_s == tuple(float(3 + k) for k in range(16))
    assert (strip.tile_width, strip.tile_height) == (64, 36)
    assert sprite_luma(strip.path).shape == (36, 16 * 64)
    assert_tiles_match_times(strip.path, strip.frame_times_s, strip.tile_width)


@pytest.mark.ffmpeg
def test_filmstrip_decodes_every_frame_when_keyframes_are_sparse(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "gop10s.mp4", gop=250)

    strip = filmstrip(video, 2.2, 18.2, 16, 36, cache_dir=tmp_path / "cache")

    assert strip.sampling == "decoded"
    # The first 25 fps frame at or after each slot's centre (2.7 + k).
    assert strip.frame_times_s == pytest.approx([2.72 + k for k in range(16)])
    assert sprite_luma(strip.path).shape == (36, 16 * 64)
    assert_tiles_match_times(strip.path, strip.frame_times_s, strip.tile_width)


# A test video whose frames show their frame number as 10 bars, most significant first, each
# white for a 1 bit, so a tile says exactly which frame it holds.
_COUNTER_BITS = 10
_COUNTER = (
    f"nullsrc=s={_COUNTER_BITS}x1:r=10:d={{duration_s}},format=gray,"
    f"geq=lum='if(bitand(N\\,pow(2\\,{_COUNTER_BITS - 1}-X))\\,255\\,0)',"
    "scale=160:90:flags=neighbor,setsar=1{hole},format=yuv420p"
)


def make_counter_video(
    path: Path,
    *,
    duration_s: float,
    hole: tuple[int, float] | None = None,
    encoding: tuple[str, ...] = ("-g", "1000"),
) -> Path:
    """A 160x90, 10 fps H.264 video, by default with one keyframe (filmstrips decode it all).

    `hole` is ``(frame, seconds)``: from that frame on, frames come that many seconds later,
    leaving a gap in the timestamps like a stream that reconnected.
    """
    shift = "" if hole is None else f",setpts='if(gte(N\\,{hole[0]})\\,PTS+{hole[1]}/TB\\,PTS)'"
    command = ffmpeg_command(
        "-n",
        *("-f", "lavfi", "-i", _COUNTER.format(duration_s=duration_s, hole=shift)),
        *("-c:v", "libx264", "-preset", "fast", *encoding, "-sc_threshold", "0"),
        *("-fps_mode", "passthrough"),
        path,
    )
    run_command(command, timeout_s=60.0)
    return path


def tile_frames(strip: timeline_media.Filmstrip) -> list[int]:
    """The frame number each tile of a counter video's sprite shows."""
    row = sprite_luma(strip.path)[strip.tile_height // 2]
    bar = strip.tile_width / _COUNTER_BITS
    frames = []
    for k in range(strip.frame_count):
        left = k * strip.tile_width
        bits = [int(row[int(left + (b + 0.5) * bar)] > 128) for b in range(_COUNTER_BITS)]
        frames.append(int("".join(map(str, bits)), 2))
    return frames


@pytest.mark.ffmpeg
def test_decoded_frame_times_are_the_frames_after_a_gap_in_the_video(tmp_path: Path) -> None:
    # Frames from 150 (15 s) on are 6 s late: nothing in 15.0-21.0 s, then 21.0 s, 21.1 s, ...
    video = make_counter_video(tmp_path / "hole.mp4", duration_s=40.0, hole=(150, 6.0))

    strip = filmstrip(video, 10.05, 30.05, 10, 90, cache_dir=tmp_path / "cache")

    assert strip.sampling == "decoded"
    # Slot centres 11.05, 13.05, ...; the three in the gap take the frames just after it.
    expected = (11.1, 13.1, 21.0, 21.1, 21.2, 21.3, 23.1, 25.1, 27.1, 29.1)
    assert strip.frame_times_s == pytest.approx(expected)
    assert tile_frames(strip) == [111, 131, 150, 151, 152, 153, 171, 191, 211, 231]


@pytest.mark.ffmpeg
def test_decoded_frame_times_past_the_end_of_the_video_repeat_the_last_tile(
    tmp_path: Path,
) -> None:
    video = make_counter_video(tmp_path / "short.mp4", duration_s=12.0)

    strip = filmstrip(video, 6.05, 18.05, 6, 90, cache_dir=tmp_path / "cache")

    assert strip.sampling == "decoded"
    # Slot centres 7.05, 9.05, 11.05, then 13.05 onwards, past the last frame (11.9 s).
    assert strip.frame_times_s == pytest.approx((7.1, 9.1, 11.1, 11.1, 11.1, 11.1))
    assert tile_frames(strip) == [71, 91, 111, 111, 111, 111]


# Open GOPs: the decoder, given only the keyframes, hands them out in the wrong order. With a
# closed GOP now and then it goes on with other frames' times; without one it stops early.
@pytest.mark.ffmpeg
@pytest.mark.parametrize("forced", [(), ("-forced-idr", "1", "-force_key_frames", "9,15,23.5,31")])
def test_a_video_whose_keyframes_decode_out_of_order_shows_every_picture(
    tmp_path: Path, forced: tuple[str, ...]
) -> None:
    video = make_counter_video(
        tmp_path / "open-gop.mp4",
        duration_s=40.0,
        encoding=("-g", "20", "-x264-params", "open-gop=1", *forced),
    )

    strip = filmstrip(video, 3.05, 33.05, 10, 90, cache_dir=tmp_path / "cache")

    # Every slot has a keyframe, but their pictures can't be told apart by time.
    assert strip.sampling == "decoded"
    assert strip.frame_times_s == pytest.approx([4.6 + 3 * k for k in range(10)])
    assert tile_frames(strip) == [46 + 30 * k for k in range(10)]


def test_decoded_frames_follow_the_select_and_tpad_filters() -> None:
    frames = [k / 10 for k in range(100)]  # 0.0-9.9 s at 10 fps
    decoded = timeline_media._decoded_frames

    assert decoded(frames, 0.0, 0.45, 1.0, 5, 5.0) == [0.5, 1.5, 2.5, 3.5, 4.5]
    assert decoded(frames, 7.0, 0.45, 1.0, 5, 5.0) == [7.5, 8.5, 9.5, 9.5, 9.5]  # the end
    holey = [t for t in frames if not 2.0 <= t < 6.0]
    assert decoded(holey, 0.0, 0.45, 1.0, 5, 10.0) == [0.5, 1.5, 6.0, 6.1, 6.2]  # the gap
    assert decoded(holey, 0.0, 0.45, 1.0, 5, 5.0) == [0.5, 1.5, 1.5, 1.5, 1.5]
    # Frames are taken in time order (packets come in decoding order), and only from the
    # span the run reads.
    assert decoded(frames[::-1], 0.0, 0.45, 1.0, 2, 2.0) == [0.5, 1.5]
    assert decoded(frames, 0.0, 0.45, 1.0, 3, 1.0) == [0.5, 0.5, 0.5]
    assert decoded([], 0.0, 0.45, 1.0, 3, 3.0) == []


@pytest.mark.ffmpeg
def test_filmstrip_times_are_vod_time_for_a_segment(tmp_path: Path) -> None:
    # A downloaded segment whose time 0 is VOD time 100.
    video = make_blink_video(tmp_path / "segment.mp4", gop=25)

    strip = filmstrip(video, 102.2, 110.2, 8, 36, cache_dir=tmp_path / "cache", origin_s=100.0)

    assert strip.frame_times_s == tuple(float(103 + k) for k in range(8))
    assert_tiles_match_times(
        strip.path, tuple(t - 100.0 for t in strip.frame_times_s), strip.tile_width
    )
    with pytest.raises(ValueError, match="origin_s"):
        filmstrip(video, 99.0, 110.0, 8, 36, cache_dir=tmp_path / "cache", origin_s=100.0)


@pytest.mark.ffmpeg
def test_filmstrip_fills_every_tile_past_the_end_of_the_video(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "short.mp4", duration_s=10.0, gop=25)

    strip = filmstrip(video, 6.0, 14.0, 8, 36, cache_dir=tmp_path / "cache")

    assert strip.frame_count == 8
    assert sprite_luma(strip.path).shape == (36, 8 * 64)
    # No keyframes past 10 s, so every frame is decoded; the last four tiles repeat the fourth.
    assert strip.sampling == "decoded"
    assert strip.frame_times_s == pytest.approx([6.52, 7.52, 8.52, 9.52, 9.52, 9.52, 9.52, 9.52])
    assert_tiles_match_times(strip.path, strip.frame_times_s, strip.tile_width)


@pytest.mark.ffmpeg
def test_filmstrip_bounds_frames_and_tile_size(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media(duration_s=4.0, video_size=(320, 180))
    cache = FilmstripCache(tmp_path / "cache")

    many = cache.request(video, 0.0, 4.0, 1000, 10_000)
    assert many.frames == 4 / timeline_media.MIN_FRAME_SPACING_S  # 16: spacing bound
    assert many.tile_height == MAX_TILE_HEIGHT
    assert cache.request(video, 0.0, 4.0, 0, 3).tile_height == MIN_TILE_HEIGHT
    assert cache.request(video, 0.0, 4.0, 5, 37).tile_height == 36
    assert cache.request(video, 0.0, 120.0, 1000, 36).frames == MAX_FRAMES

    strip = cache.build(cache.request(video, 0.5, 3.5, 6, 45))
    assert (strip.tile_width, strip.tile_height) == (78, 44)  # 44 * 16 / 9, made even
    assert sprite_luma(strip.path).shape == (44, 6 * 78)


@pytest.mark.ffmpeg
def test_filmstrip_is_cached_by_media_span_frames_and_size(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "v.mp4", gop=25)
    calls: list[FFmpegCommand] = []

    def counting(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        calls.append(command)
        return run_subprocess(command, timeout_s=timeout_s)

    cache_dir = tmp_path / "cache"
    first = filmstrip(video, 2.0, 10.0, 8, 36, cache_dir=cache_dir, runner=counting)
    built_calls = len(calls)
    assert built_calls == 3  # probe, packets, one FFmpeg run

    again = filmstrip(video, 2.0, 10.0, 8, 36, cache_dir=cache_dir, runner=counting)
    assert again == first
    assert len(calls) == built_calls  # served from disk

    other = filmstrip(video, 2.0, 10.0, 4, 36, cache_dir=cache_dir, runner=counting)
    assert other.path != first.path

    # Replacing the video changes its identity, so its sprite is built again.
    os.utime(video, ns=(video.stat().st_atime_ns, video.stat().st_mtime_ns + 1_000_000_000))
    replaced = filmstrip(video, 2.0, 10.0, 8, 36, cache_dir=cache_dir)
    assert replaced.path != first.path
    assert sorted(p.name for p in cache_dir.iterdir() if ".part" in p.name) == []


@pytest.mark.ffmpeg
def test_filmstrip_cache_keeps_the_newest_sprites(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "v.mp4", gop=25)
    cache = FilmstripCache(tmp_path / "cache", max_files=2)
    strips = [cache.build(cache.request(video, 2.0, 10.0, n, 36)) for n in (2, 3, 4)]
    remaining = sorted(p.name for p in (tmp_path / "cache").glob("fs_*.jpg"))
    assert remaining == sorted(s.path.name for s in strips[1:])
    assert cache.lookup(cache.request(video, 2.0, 10.0, 2, 36)) is None


@pytest.mark.ffmpeg
def test_a_failed_filmstrip_leaves_nothing_behind(tmp_path: Path) -> None:
    not_video = tmp_path / "chat.mp4"
    not_video.write_bytes(b"not a video")
    with pytest.raises(FFmpegError):
        filmstrip(not_video, 0.0, 4.0, 4, 36, cache_dir=tmp_path / "cache")
    leftovers = list((tmp_path / "cache").iterdir()) if (tmp_path / "cache").exists() else []
    assert leftovers == []


def test_a_missing_video_raises_before_running_anything(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        filmstrip(tmp_path / "gone.mp4", 0.0, 4.0, 4, 36, cache_dir=tmp_path / "cache")


# --- Building sprites for the API --------------------------------------------------------------


class _Registry:
    """Stands in for the media route: hands out a media ID per registered file."""

    def __init__(self) -> None:
        self.files: dict[str, Path] = {}

    def __call__(self, path: Path) -> str:
        media_id = f"med_{len(self.files):016x}"
        self.files[media_id] = path
        return media_id


@pytest.mark.ffmpeg
def test_sprites_are_preparing_until_built_then_ready(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "v.mp4", gop=25)
    registry = _Registry()
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)

    state, key = sprites.get(video, 2.2, 18.2, 4, 36)

    assert key is not None
    assert (state.status, state.media_id) == ("preparing", None)
    assert state.frame_times_s == (4.2, 8.2, 12.2, 16.2)  # the slot middles
    assert (state.tile_width, state.tile_height) == (64, 36)  # 16:9 until it's built
    assert sprites.get(video, 2.2, 18.2, 4, 36) == (state, None)  # queued once

    sprites.build(key)
    ready, again = sprites.get(video, 2.2, 18.2, 4, 36)

    assert again is None
    assert ready.status == "ready"
    assert ready.media_id is not None
    assert registry.files[ready.media_id] == ready.path
    assert ready.frame_times_s == (4.0, 8.0, 12.0, 16.0)  # the keyframes the tiles show
    assert sprites.get(video, 2.2, 18.2, 4, 36) == (ready, None)

    # A new tracker (a restart) finds the sprite on disk without building it again.
    restarted = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)
    found, none = restarted.get(video, 2.2, 18.2, 4, 36)
    assert (found.status, found.path, none) == ("ready", ready.path, None)

    # A sprite the cache pruned is built again.
    assert ready.path is not None
    ready.path.unlink()
    ready.path.with_suffix(".json").unlink()
    rebuilt, key = sprites.get(video, 2.2, 18.2, 4, 36)
    assert (rebuilt.status, key is not None) == ("preparing", True)


@pytest.mark.ffmpeg
def test_a_failed_sprite_is_reported_once_then_tried_again(tmp_path: Path) -> None:
    not_video = tmp_path / "v.mp4"
    not_video.write_bytes(b"not a video")
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), _Registry())

    _, key = sprites.get(not_video, 0.0, 8.0, 2, 36)
    assert key is not None
    sprites.build(key)

    failed, none = sprites.get(not_video, 0.0, 8.0, 2, 36)
    assert (failed.status, none) == ("failed", None)
    retry, key = sprites.get(not_video, 0.0, 8.0, 2, 36)
    assert (retry.status, key is not None) == ("preparing", True)


@pytest.mark.ffmpeg
def test_a_sprite_whose_video_was_replaced_is_queued_again(tmp_path: Path) -> None:
    video = make_blink_video(tmp_path / "v.mp4", gop=25)
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), _Registry())
    _, key = sprites.get(video, 2.0, 10.0, 2, 36)
    assert key is not None
    assert (sprites.source(key), sprites.source("unknown")) == (video, None)

    # A new file at the same path (a segment downloaded again): not built under the old key.
    os.utime(video, ns=(video.stat().st_atime_ns, video.stat().st_mtime_ns + 1_000_000_000))
    sprites.build(key)

    assert sprites.source(key) is None
    assert not (tmp_path / "cache").exists()
    again, new_key = sprites.get(video, 2.0, 10.0, 2, 36)
    assert (again.status, new_key not in (None, key)) == ("preparing", True)
    assert new_key is not None

    # A file moved away before its build is forgotten the same way.
    video.rename(tmp_path / "moved.mp4")
    sprites.build(new_key)
    assert sprites.source(new_key) is None
    with pytest.raises(FileNotFoundError):
        sprites.get(video, 2.0, 10.0, 2, 36)


@pytest.mark.ffmpeg
def test_a_very_wide_video_gets_tiles_a_jpeg_can_hold(tmp_path: Path) -> None:
    # 64x36 pixels 16 times as wide as they're high: 1024x36 on screen.
    video = tmp_path / "wide.mp4"
    run_command(
        ffmpeg_command(
            "-n",
            *("-f", "lavfi", "-i", "testsrc2=s=64x36:r=5:d=4,setsar=16,format=yuv420p"),
            *("-c:v", "libx264", "-preset", "ultrafast"),
            video,
        ),
        timeout_s=60.0,
    )

    strip = filmstrip(video, 0.0, 4.0, 2, 36, cache_dir=tmp_path / "cache")

    assert (strip.tile_width, strip.tile_height) == (4 * 36, 36)
    assert sprite_luma(strip.path).shape == (36, 2 * 4 * 36)
    assert strip.path not in timeline_media._BUILD_LOCKS  # no lock kept once it's built


def test_a_sprite_of_a_missing_video_raises(tmp_path: Path) -> None:
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), _Registry())
    with pytest.raises(FileNotFoundError):
        sprites.get(tmp_path / "gone.mp4", 0.0, 8.0, 2, 36)


# --- Coverage: saved files, fake filmstrips and ffprobe parsing --------------------------------


@pytest.mark.parametrize("window_s", [0.0, -1.0, math.nan])
def test_chat_rate_rejects_an_invalid_window(tmp_path: Path, window_s: float) -> None:
    with pytest.raises(ValueError, match="window_s"):
        chat_rate(tmp_path / "chat.parquet", 0.0, 10.0, 1.0, window_s=window_s)


@pytest.mark.parametrize("duration_s", [0.0, -5.0, math.inf])
def test_chat_rate_rejects_an_invalid_duration(tmp_path: Path, duration_s: float) -> None:
    with pytest.raises(ValueError, match="duration_s"):
        chat_rate(tmp_path / "chat.parquet", 0.0, 10.0, 1.0, duration_s=duration_s)


def test_lanes_leaves_out_an_unreadable_chat_table(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    chat = tmp_path / "interim" / "chat"
    chat.mkdir(parents=True)
    (chat / "123.parquet").write_bytes(b"not a parquet file")

    peaks, rates = lanes(tmp_path, "123", 0.0, 10.0, 1.0, duration_s=10.0)

    assert (peaks, rates) == (None, None)
    assert any("timeline chat failed" in record.getMessage() for record in caplog.records)


def test_build_lock_is_shared_while_held(tmp_path: Path) -> None:
    path = tmp_path / "fs_x.jpg"
    first = timeline_media._build_lock(path)
    second = timeline_media._build_lock(path)
    assert first is second


def test_lookup_needs_the_sprite_image_too(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"media")
    cache = FilmstripCache(tmp_path / "cache")
    request = cache.request(video, 0.0, 4.0, 2, 36)
    sprite = cache.sprite_path(request)
    cache.directory.mkdir()
    sprite.with_suffix(".json").write_text(
        json.dumps(
            {
                "frame_times_s": [1.0, 3.0],
                "tile_width": 64,
                "tile_height": 36,
                "sampling": "decoded",
            }
        ),
        encoding="utf-8",
    )

    assert cache.lookup(request) is None

    sprite.write_bytes(b"image")
    found = cache.lookup(request)
    assert found is not None
    assert found.frame_times_s == (1.0, 3.0)


@pytest.mark.parametrize(
    "content",
    [
        "{}",
        "[]",
        json.dumps(
            {
                "frame_times_s": ["not a number"],
                "tile_width": 64,
                "tile_height": 36,
                "sampling": "decoded",
            }
        ),
    ],
)
def test_lookup_rejects_malformed_sidecars(tmp_path: Path, content: str) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"media")
    cache = FilmstripCache(tmp_path / "cache")
    request = cache.request(video, 0.0, 4.0, 2, 36)
    cache.directory.mkdir()
    sprite = cache.sprite_path(request)
    sprite.write_bytes(b"image")
    sprite.with_suffix(".json").write_text(content, encoding="utf-8")

    assert cache.lookup(request) is None


def test_a_failed_sidecar_write_removes_the_part_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"media")
    cache = FilmstripCache(tmp_path / "cache")
    request = cache.request(video, 0.0, 4.0, 2, 36)

    def fake_render(
        request: timeline_media.FilmstripRequest, sprite: Path, *, runner: object
    ) -> timeline_media.Filmstrip:
        del request, runner
        sprite.write_bytes(b"image")
        return timeline_media.Filmstrip(
            path=sprite,
            frame_times_s=(1.0, 3.0),
            tile_width=64,
            tile_height=36,
            sampling="decoded",
        )

    def fail_replace(source: Path, target: Path) -> None:
        del source, target
        raise OSError("disk full")

    monkeypatch.setattr(timeline_media, "_render_filmstrip", fake_render)
    monkeypatch.setattr(timeline_media, "replace_with_retry", fail_replace)

    with pytest.raises(OSError, match="disk full"):
        cache.build(request)
    assert sorted(p.name for p in cache.directory.iterdir()) == [cache.sprite_path(request).name]


def test_prune_ignores_a_cache_directory_it_cannot_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = FilmstripCache(tmp_path / "cache")

    class BrokenDirectory:
        def glob(self, pattern: str) -> list[Path]:
            del pattern
            raise OSError("no access")

    monkeypatch.setattr(cache, "directory", BrokenDirectory())
    assert cache._prune(keep=tmp_path / "keep.jpg") is None


def test_prune_never_removes_the_sprite_it_keeps(tmp_path: Path) -> None:
    cache = FilmstripCache(tmp_path / "cache", max_files=1)
    cache.directory.mkdir()
    old = cache.directory / "fs_old.jpg"
    new = cache.directory / "fs_new.jpg"
    old.write_bytes(b"old")
    new.write_bytes(b"new")
    os.utime(old, ns=(0, 1_000_000_000))
    os.utime(new, ns=(0, 2_000_000_000))

    cache._prune(keep=old)

    assert old.is_file()


def test_building_or_failing_an_unknown_sprite_is_a_no_op(tmp_path: Path) -> None:
    cache = FilmstripCache(tmp_path / "cache")
    sprites = TimelineFilmstrips(cache, _Registry())

    sprites.build("missing")
    sprites.fail("missing")

    assert sprites.source("missing") is None
    assert not cache.directory.exists()


def test_tracked_filmstrips_drop_the_oldest_states(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    cache = FilmstripCache(tmp_path / "cache")
    sprites = TimelineFilmstrips(cache, _Registry())
    monkeypatch.setattr(timeline_media, "MAX_TRACKED_FILMSTRIPS", 2)
    built = timeline_media.Filmstrip(
        path=video,
        frame_times_s=(1.0,),
        tile_width=16,
        tile_height=16,
        sampling="decoded",
    )

    def lookup(request: timeline_media.FilmstripRequest) -> timeline_media.Filmstrip | None:
        return None if request.frames == 2 else built

    monkeypatch.setattr(cache, "lookup", lookup)
    preparing, preparing_key = sprites.get(video, 0.0, 4.0, 2, 36)
    first_ready, first_no_key = sprites.get(video, 0.0, 4.0, 3, 36)
    second_ready, second_no_key = sprites.get(video, 0.0, 4.0, 4, 36)

    assert preparing.status == "preparing"
    assert preparing_key is not None
    assert first_ready.status == "ready"
    assert first_no_key is None
    assert second_ready.status == "ready"
    assert second_no_key is None
    first_key = cache.request(video, 0.0, 4.0, 3, 36).key
    second_key = cache.request(video, 0.0, 4.0, 4, 36).key
    assert set(sprites._states) == {first_key, second_key}
    assert sprites.source(preparing_key) is None  # its queued build is skipped


def test_a_rebuild_after_the_video_changes_does_not_drop_a_newer_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    cache = FilmstripCache(tmp_path / "cache")
    sprites = TimelineFilmstrips(cache, _Registry())
    _, key = sprites.get(video, 0.0, 4.0, 2, 36)
    assert key is not None
    queued = key
    identity = timeline_media._file_identity(video)

    def racing_identity(path: Path) -> tuple[str, int, int]:
        del path
        sprites.fail(queued)
        return (identity[0], identity[1], identity[2] + 1)

    monkeypatch.setattr(timeline_media, "_file_identity", racing_identity)

    sprites.build(queued)

    assert sprites.source(queued) is None
    assert sprites._states[queued].status == "failed"


def test_a_finished_build_leaves_a_state_replaced_while_it_ran(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    cache = FilmstripCache(tmp_path / "cache")
    sprites = TimelineFilmstrips(cache, _Registry())
    _, key = sprites.get(video, 0.0, 4.0, 2, 36)
    assert key is not None
    queued = key
    built = timeline_media.Filmstrip(
        path=video,
        frame_times_s=(1.0, 3.0),
        tile_width=64,
        tile_height=36,
        sampling="decoded",
    )

    def racing_build(request: timeline_media.FilmstripRequest) -> timeline_media.Filmstrip:
        del request
        sprites.fail(queued)
        return built

    monkeypatch.setattr(cache, "build", racing_build)

    sprites.build(queued)

    assert sprites.source(queued) is None
    assert sprites._states[queued].status == "failed"


def valid_video_probe(
    *,
    width: object = 64,
    height: object = 36,
    aspect: object = "1:1",
    start_time: object = "0.0",
) -> bytes:
    payload: dict[str, object] = {
        "format": {"start_time": start_time},
        "streams": [{"width": width, "height": height, "sample_aspect_ratio": aspect}],
    }
    return json.dumps(payload).encode("utf-8")


class FakeFilmstripRunner:
    """Plays ffprobe and FFmpeg for filmstrip tests without either binary."""

    def __init__(
        self,
        *,
        probe_stdout: bytes,
        packet_stdout: bytes = b"",
        sprite: bytes | None = b"\xff\xd8\xff\xd9",
    ) -> None:
        self.probe_stdout = probe_stdout
        self.packet_stdout = packet_stdout
        self.sprite = sprite
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del timeout_s
        self.commands.append(command)
        if command.program == "ffmpeg":
            if self.sprite is not None:
                Path(command.args[-1]).write_bytes(self.sprite)
            return CommandResult(0)
        entries = command.args[command.args.index("-show_entries") + 1]
        if entries.startswith("format=start_time"):
            return CommandResult(0, stdout=self.probe_stdout)
        assert entries == "packet=pts_time,flags"
        return CommandResult(0, stdout=self.packet_stdout)


def probe_runner(stdout: bytes, commands: list[FFmpegCommand] | None = None) -> Runner:
    def run(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del timeout_s
        assert command.program == "ffprobe"
        if commands is not None:
            commands.append(command)
        return CommandResult(0, stdout=stdout)

    return run


def test_decoded_filmstrip_without_timed_packets_reports_slot_centres(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    runner = FakeFilmstripRunner(
        probe_stdout=valid_video_probe(),
        packet_stdout=b"N/A,K__\n",
    )

    strip = filmstrip(video, 0.0, 4.0, 2, 36, cache_dir=tmp_path / "cache", runner=runner)

    assert (strip.sampling, strip.frame_times_s) == ("decoded", (1.0, 3.0))
    assert (strip.tile_width, strip.tile_height) == (64, 36)
    assert strip.path.read_bytes() == b"\xff\xd8\xff\xd9"


@pytest.mark.parametrize("sprite", [None, b""])
def test_a_filmstrip_run_without_an_image_fails_and_leaves_no_partial(
    tmp_path: Path, sprite: bytes | None
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    runner = FakeFilmstripRunner(probe_stdout=valid_video_probe(), sprite=sprite)
    cache_dir = tmp_path / "cache"

    with pytest.raises(FFmpegOutputError, match="FFmpeg wrote no filmstrip image"):
        filmstrip(video, 0.0, 4.0, 2, 36, cache_dir=cache_dir, runner=runner)

    assert list(cache_dir.iterdir()) == []


def test_probe_video_requires_an_existing_file(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="video file not found"):
        timeline_media._probe_video(tmp_path / "gone.mp4", runner=None)


@pytest.mark.parametrize("stdout", [b"not json", b"[]"])
def test_probe_video_rejects_unusable_ffprobe_json(tmp_path: Path, stdout: bytes) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    with pytest.raises(FFmpegOutputError, match="unexpected ffprobe output"):
        timeline_media._probe_video(video, runner=probe_runner(stdout))


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"streams": []},
        {"streams": "bad"},
        {"streams": [1]},
    ],
)
def test_probe_video_rejects_output_without_a_video_stream(
    tmp_path: Path, payload: dict[str, object]
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    stdout = json.dumps(payload).encode("utf-8")
    with pytest.raises(FFmpegOutputError, match="has no video stream"):
        timeline_media._probe_video(video, runner=probe_runner(stdout))


@pytest.mark.parametrize(
    "stream",
    [
        {"width": "64", "height": 36},
        {"width": 64, "height": "36"},
        {"width": 0, "height": 36},
        {"width": 64, "height": -1},
        {"height": 36},
    ],
)
def test_probe_video_rejects_output_without_a_video_size(
    tmp_path: Path, stream: dict[str, object]
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    stdout = json.dumps({"streams": [stream]}).encode("utf-8")
    with pytest.raises(FFmpegOutputError, match="no video size"):
        timeline_media._probe_video(video, runner=probe_runner(stdout))


@pytest.mark.parametrize(
    ("format_info", "expected_start"),
    [
        ({"start_time": "1.5"}, 1.5),
        ({"start_time": "N/A"}, 0.0),
        (None, 0.0),
    ],
)
def test_probe_video_reads_start_time_width_height_and_aspect(
    tmp_path: Path, format_info: dict[str, object] | None, expected_start: float
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    payload: dict[str, object] = {
        "streams": [{"width": 320, "height": 180, "sample_aspect_ratio": "4:3"}]
    }
    if format_info is not None:
        payload["format"] = format_info
    stdout = json.dumps(payload).encode("utf-8")

    info = timeline_media._probe_video(video, runner=probe_runner(stdout))

    assert info.container_start_s == expected_start
    assert (info.width, info.height) == (320, 180)
    assert info.sample_aspect == pytest.approx(4 / 3)


def test_packet_times_skips_undated_and_discarded_packets(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"video")
    commands: list[FFmpegCommand] = []
    stdout = b"2.000000,K__\n3.000000,__\nN/A,K__\n4.000000,_D_\n5.000000,D__\n"

    frames, keyframes = timeline_media._packet_times(
        video,
        1.0,
        0.5,
        4.0,
        runner=probe_runner(stdout, commands),
    )

    assert frames == [1.0, 2.0, 4.0]
    assert keyframes == [1.0]
    interval = commands[0].args[commands[0].args.index("-read_intervals") + 1]
    assert interval == "1.500000%6.000000"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, None),
        ("N/A", None),
        ([], None),
        ("abc", None),
        ("", None),
        ("12.5", 12.5),
        (3, 3.0),
        ("inf", None),
        ("nan", None),
    ],
)
def test_seconds_reads_ffprobe_times(value: object, expected: float | None) -> None:
    assert timeline_media._seconds(value) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, 1.0),
        (4.0, 1.0),
        ("4:3", 4 / 3),
        ("1:1", 1.0),
        ("0:1", 1.0),
        ("-1:1", 1.0),
        ("N/A", 1.0),
        ("abc:def", 1.0),
        ("4", 1.0),
        ("1:0", 1.0),
        ("inf:1", 1.0),
        ("nan:1", 1.0),
    ],
)
def test_aspect_ratio_falls_back_to_one_when_unusable(value: object, expected: float) -> None:
    assert timeline_media._aspect(value) == pytest.approx(expected)
