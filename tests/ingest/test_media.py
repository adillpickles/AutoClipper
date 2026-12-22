"""Tests for `autoclipper.ingest.media`: audio download (yt-dlp) and normalization (FFmpeg).

No test reaches the internet. Most replace yt-dlp with fake downloaders or run yt-dlp's real error
handling with a fake Twitch extractor. The HLS tests run the real yt-dlp against generated HLS
served by `hls_server` on 127.0.0.1 only (an ephemeral port, short timeouts). Tests that use
`make_test_media` or are marked `ffmpeg` run the real FFmpeg (tests/conftest.py).
"""

import gc
import io
import json
import logging
import os
import random
import shutil
import socket
import subprocess
import sys
import threading
import time
import wave
from array import array
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from threading import Thread
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import pytest
from yt_dlp import YoutubeDL
from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.networking import Response
from yt_dlp.networking.exceptions import HTTPError, TransportError
from yt_dlp.utils import DownloadError, ExtractorError

from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.ffmpeg import (
    AudioStream,
    CommandResult,
    FFmpegCommand,
    FFmpegExitError,
    FFmpegNotFoundError,
    FFmpegOutputError,
    FFmpegTimeoutError,
    MediaInfo,
    VideoStream,
    ffmpeg_command,
    ffprobe_command,
    probe,
    run_command,
    run_subprocess,
)
from autoclipper.ingest import media as media_module
from autoclipper.ingest.media import (
    AUDIO_FORMAT_SELECTOR,
    MAX_RETRY_SLEEP_S,
    TWITCH_CONCURRENT_FRAGMENTS,
    AudioDownloadError,
    ByteDamage,
    DownloadedMedia,
    DownloadIntegrityError,
    DownloadNetworkError,
    DownloadRequest,
    DownloadToolError,
    InvalidVideoIdError,
    MissingDownloadToolError,
    NoAudioOnlyFormatError,
    ProgressThrottle,
    VodAccessRestrictedError,
    VodNotFoundByToolError,
    VodUnavailableError,
    YtDlpDownloader,
    build_videodownload_command,
    classify_video_download_error,
    download_audio,
    download_fraction,
    download_video_segment,
    normalize_audio,
    normalized_audio_path,
    prepare_vod_audio,
    raw_audio_dir,
    raw_video_dir,
    scan_adts,
    scan_mpegts,
    validate_video_id,
    vod_url,
    youtube_ytdlp_options,
    ytdlp_options,
)

if TYPE_CHECKING:
    from yt_dlp.extractor.common import _InfoDict

VIDEO_ID = "9000000001"
STEM = f"{VIDEO_ID}.download"
GENERATE_TIMEOUT_S = 60.0


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    return tmp_path / "data"


def fake_disk_usage(monkeypatch: pytest.MonkeyPatch, free: int) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)


# --- Video IDs and paths -----------------------------------------------------------------------


def test_valid_video_id_is_returned_unchanged() -> None:
    assert validate_video_id(VIDEO_ID) == VIDEO_ID


@pytest.mark.parametrize(
    "video_id",
    [
        "",
        "v9000000001",
        "12a",
        "../1",
        "1/2",
        "1\\2",
        "1.2",
        " 1",
        "1\n",
        "\uff11\uff12",
        "1" * 21,
        123,
    ],
)
def test_invalid_video_id_is_rejected(video_id: str) -> None:
    with pytest.raises(InvalidVideoIdError, match="invalid video ID"):
        validate_video_id(video_id)


def test_vod_url_and_paths_are_built_from_the_id(data_dir: Path) -> None:
    assert vod_url(VIDEO_ID) == f"https://www.twitch.tv/videos/{VIDEO_ID}"
    assert raw_audio_dir(data_dir) == data_dir / "raw" / "audio"
    assert normalized_audio_path(data_dir, VIDEO_ID) == data_dir / "interim/audio/9000000001.wav"


# --- Fake FFmpeg -------------------------------------------------------------------------------

# Stand-in content for media files that fake FFmpeg probes: MPEG-TS null packets, so the check for
# damaged bytes, which reads MPEG-TS files itself, finds intact packets (and no audio to check).
NULL_TS = (bytes([0x47, 0x1F, 0xFF, 0x10]) + b"\xff" * 184) * 4


def probe_output(
    *,
    format_name: str = "wav",
    codec_name: str = "pcm_s16le",
    sample_rate_hz: int = 16_000,
    channels: int = 1,
    duration_s: float = 3.0,
    start_s: float = 0.0,
    audio: bool = True,
) -> bytes:
    stream = {
        "index": 0,
        "codec_type": "audio",
        "codec_name": codec_name,
        "sample_rate": str(sample_rate_hz),
        "channels": channels,
    }
    return json.dumps(
        {
            "format": {
                "format_name": format_name,
                "duration": str(duration_s),
                "start_time": str(start_s),
            },
            "streams": [stream] if audio else [],
        }
    ).encode()


class FakeFFmpeg:
    """A fake `Runner`.

    ffprobe returns `output_probe` for WAVs (``.wav`` or ``.wav.part``) and `source_probe` for
    anything else. ffmpeg with ``-progress`` (measuring how long a file plays) reports
    `played_s`, by default the source's probed duration; any other ffmpeg command writes its
    output file and exits with `ffmpeg_returncode`. ffprobe counting frames reports
    `undecoded_fraction` of 1000 packets as not decoded.
    """

    def __init__(
        self,
        output_probe: bytes = probe_output(),
        source_probe: bytes | None = None,
        ffmpeg_returncode: int = 0,
        played_s: float | None = None,
        undecoded_fraction: float = 0.0,
    ) -> None:
        self.output_probe = output_probe
        self.undecoded_fraction = undecoded_fraction
        self.source_probe = output_probe if source_probe is None else source_probe
        self.ffmpeg_returncode = ffmpeg_returncode
        self.played_s = played_s
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        self.commands.append(command)
        if command.program == "ffprobe" and "-count_frames" in command.args:
            packets = 1000
            frames = packets - round(self.undecoded_fraction * packets)
            counts = {"nb_read_frames": str(frames), "nb_read_packets": str(packets)}
            return CommandResult(0, stdout=json.dumps({"streams": [counts]}).encode())
        if command.program == "ffprobe":
            is_wav = command.args[-1].endswith((".wav", ".wav.part"))
            return CommandResult(0, stdout=self.output_probe if is_wav else self.source_probe)
        if "-progress" in command.args:
            played_s = self.played_s
            if played_s is None:
                played_s = float(json.loads(self.source_probe)["format"]["duration"])
            progress = f"out_time_us={round(played_s * 1e6)}\nprogress=end\n"
            return CommandResult(0, stdout=progress.encode())
        Path(command.args[-1]).write_bytes(b"wav")
        return CommandResult(self.ffmpeg_returncode, stderr=b"error")


def downloaded_probe(
    duration_s: float = 4.0, format_name: str = "mpegts", played_s: float | None = None
) -> FakeFFmpeg:
    """A fake FFmpeg for downloads: AAC audio of `duration_s` seconds in `format_name`, which
    plays for `played_s` seconds (default `duration_s`)."""
    return FakeFFmpeg(
        source_probe=probe_output(
            format_name=format_name, codec_name="aac", sample_rate_hz=48_000, duration_s=duration_s
        ),
        played_s=duration_s if played_s is None else played_s,
    )


# --- Downloading -------------------------------------------------------------------------------


class FakeDownloader:
    """Writes ``<output_dir>/<stem>.<ext>`` like yt-dlp and records each request."""

    def __init__(
        self, extension: str = "mp4", source: Path | None = None, duration_s: float | None = 4.0
    ) -> None:
        self.extension = extension
        self.source = source
        self.duration_s = duration_s
        self.requests: list[DownloadRequest] = []

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        self.requests.append(request)
        path = request.output_dir / f"{request.stem}.{self.extension}"
        if self.source is None:
            path.write_bytes(NULL_TS)
        else:
            shutil.copyfile(self.source, path)
        return DownloadedMedia(path, self.duration_s)


def test_download_requests_the_vod_url_into_the_raw_audio_dir(data_dir: Path) -> None:
    downloader = FakeDownloader()

    path = download_audio(
        VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=downloaded_probe()
    )

    assert downloader.requests == [
        DownloadRequest(vod_url(VIDEO_ID), raw_audio_dir(data_dir), STEM)
    ]
    # MPEG-TS is named .ts, whatever extension yt-dlp gave it.
    assert path == raw_audio_dir(data_dir) / f"{VIDEO_ID}.ts"
    assert path.read_bytes() == NULL_TS
    assert sorted(p.name for p in path.parent.iterdir()) == [f"{VIDEO_ID}.ts"]


def test_mp4_download_keeps_the_extension_ytdlp_reports(data_dir: Path) -> None:
    runner = downloaded_probe(format_name="mov,mp4,m4a,3gp,3g2,mj2")

    path = download_audio(
        VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader("m4a"), runner=runner
    )

    assert path.name == f"{VIDEO_ID}.m4a"


def test_complete_download_is_not_downloaded_again(data_dir: Path) -> None:
    downloader = FakeDownloader()
    first = download_audio(
        VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=downloaded_probe()
    )

    second = download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert second == first
    assert len(downloader.requests) == 1


def test_partial_download_is_handed_back_to_the_downloader_to_resume(data_dir: Path) -> None:
    audio_dir = raw_audio_dir(data_dir)
    audio_dir.mkdir(parents=True)
    for leftover in (f"{STEM}.mp4.part", f"{STEM}.mp4.ytdl", f"{STEM}.mp4.part-Frag3"):
        (audio_dir / leftover).write_bytes(b"partial")
    downloader = FakeDownloader()

    download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=downloaded_probe())

    # The same stem, so yt-dlp finds and continues its .part/.ytdl files.
    assert [request.stem for request in downloader.requests] == [STEM]


def test_downloads_of_other_vods_are_not_mistaken_for_this_one(data_dir: Path) -> None:
    audio_dir = raw_audio_dir(data_dir)
    audio_dir.mkdir(parents=True)
    (audio_dir / f"{VIDEO_ID}0.mp4").write_bytes(b"other")
    downloader = FakeDownloader()

    download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=downloaded_probe())

    assert len(downloader.requests) == 1


def test_several_complete_downloads_are_an_error(data_dir: Path) -> None:
    audio_dir = raw_audio_dir(data_dir)
    audio_dir.mkdir(parents=True)
    for name in (f"{VIDEO_ID}.mp4", f"{VIDEO_ID}.m4a"):
        (audio_dir / name).write_bytes(b"audio")

    with pytest.raises(AudioDownloadError, match="several downloads"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader())


def test_invalid_video_id_fails_before_anything_is_created(data_dir: Path) -> None:
    downloader = FakeDownloader()

    with pytest.raises(InvalidVideoIdError):
        download_audio("../9000000001", data_dir=data_dir, downloader=downloader)

    assert downloader.requests == []
    assert not data_dir.exists()


def test_download_audio_stops_before_downloading_without_room(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_disk_usage(monkeypatch, 10 * 1024 * 1024)
    downloader = FakeDownloader()

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader, duration_s=3600.0)

    assert caught.value.message == (
        "Not enough disk space to download this video's audio. It needs about 0.5 GB and "
        "0.0 GB is free. Free some space and try again."
    )
    assert downloader.requests == []
    assert not data_dir.exists()


def test_download_audio_proceeds_with_room_for_its_length(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_disk_usage(monkeypatch, 10 * 1024**3)
    downloader = FakeDownloader()

    path = download_audio(
        VIDEO_ID,
        data_dir=data_dir,
        downloader=downloader,
        runner=downloaded_probe(),
        duration_s=3600.0,
    )

    assert len(downloader.requests) == 1
    assert path.is_file()


def test_download_video_segment_stops_before_downloading_without_room(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_disk_usage(monkeypatch, 10 * 1024 * 1024)
    output_dir = tmp_path / "segments"

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        download_video_segment(
            VIDEO_ID, begin_s=0.0, end_s=120.0, output_dir=output_dir, runner=FakeFFmpeg()
        )

    assert caught.value.message == (
        "Not enough disk space to download this part of the video. It needs about 0.4 GB and "
        "0.0 GB is free. Free some space and try again."
    )
    assert not output_dir.exists()


@pytest.mark.parametrize(
    "returned",
    [
        "missing",  # the file doesn't exist
        "outside",  # a file in another directory
        "wrong-stem",  # not <stem>.<ext>
        "odd-extension",  # extension with a dot
    ],
)
def test_unexpected_downloader_result_is_a_tool_error(data_dir: Path, returned: str) -> None:
    def downloader(request: DownloadRequest, /) -> DownloadedMedia:
        paths = {
            "missing": request.output_dir / f"{request.stem}.mp4",
            "outside": data_dir / f"{request.stem}.mp4",
            "wrong-stem": request.output_dir / "other.mp4",
            "odd-extension": request.output_dir / f"{request.stem}.f1.mp4",
        }
        path = paths[returned]
        if returned != "missing":
            path.write_bytes(b"audio")
        return DownloadedMedia(path, None)

    with pytest.raises(DownloadToolError, match="the downloader returned"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert not (raw_audio_dir(data_dir) / f"{VIDEO_ID}.mp4").exists()


def test_unexpected_exception_from_the_downloader_is_a_tool_error(data_dir: Path) -> None:
    def downloader(request: DownloadRequest, /) -> DownloadedMedia:
        raise KeyError("value")

    with pytest.raises(DownloadToolError) as caught:
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert isinstance(caught.value.__cause__, KeyError)
    assert caught.value.video_id == VIDEO_ID


@pytest.mark.parametrize(
    ("reported_s", "played_s"),
    [(4.0, 6.037), (4.0, 1.0), (7200.0, 7180.0)],
    ids=["repeated-segments", "truncated", "long-vod-20s-short"],
)
def test_download_that_plays_for_the_wrong_duration_is_deleted(
    data_dir: Path, reported_s: float, played_s: float
) -> None:
    audio_dir = raw_audio_dir(data_dir)
    audio_dir.mkdir(parents=True)
    (audio_dir / f"{STEM}.mp4.part-Frag3.part").write_bytes(b"leftover")
    # The container duration matches: MPEG-TS takes it from the first and last timestamps.
    runner = downloaded_probe(reported_s, played_s=played_s)

    with pytest.raises(DownloadIntegrityError, match="has been deleted") as caught:
        download_audio(
            VIDEO_ID,
            data_dir=data_dir,
            downloader=FakeDownloader(duration_s=reported_s),
            runner=runner,
        )

    assert f"plays for {played_s:.3f} s, but the source reports {reported_s:.3f} s" in str(
        caught.value
    )
    assert list(audio_dir.iterdir()) == []


@pytest.mark.parametrize(
    ("reported_s", "played_s"),
    [(4.0, 4.032), (4.0, 5.9), (None, 99.0), (7200.0, 7186.0)],
    ids=["aac-priming", "within-2s", "duration-unknown", "within-0.2-percent"],
)
def test_download_within_the_duration_tolerance_is_kept(
    data_dir: Path, reported_s: float | None, played_s: float
) -> None:
    runner = downloaded_probe(4.0, played_s=played_s)

    path = download_audio(
        VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader(duration_s=reported_s), runner=runner
    )

    assert path.is_file()


def test_damaged_mpegts_download_is_deleted(tmp_path: Path, data_dir: Path) -> None:
    damaged = tmp_path / "damaged.ts"
    damaged.write_bytes(NULL_TS + bytes(188) + NULL_TS)  # one packet's bytes zeroed

    with pytest.raises(DownloadIntegrityError, match="not intact MPEG-TS packets"):
        download_audio(
            VIDEO_ID,
            data_dir=data_dir,
            downloader=FakeDownloader(source=damaged),
            runner=downloaded_probe(),
        )

    assert list(raw_audio_dir(data_dir).iterdir()) == []


@pytest.mark.parametrize(
    "runner",
    [
        FakeFFmpeg(source_probe=probe_output(format_name="mpegts", audio=False)),
        FakeFFmpeg(source_probe=b"not json"),
    ],
    ids=["no-audio-stream", "unreadable"],
)
def test_download_without_readable_audio_is_deleted(data_dir: Path, runner: FakeFFmpeg) -> None:
    with pytest.raises(DownloadIntegrityError):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader(), runner=runner)

    assert list(raw_audio_dir(data_dir).iterdir()) == []


@pytest.mark.parametrize(
    "result",
    [
        CommandResult(-9),
        CommandResult(0xC0000005),
        CommandResult(255, stderr=b"Exiting normally, received signal 2."),
        CommandResult(1, stderr=b"9000000001.download.mp4: Permission denied"),
    ],
    ids=["killed", "crashed", "stopped", "locked"],
)
def test_a_check_that_ended_early_keeps_the_download_for_the_next_run(
    data_dir: Path, result: CommandResult
) -> None:
    downloader = FakeDownloader()

    def ended_early(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return result

    with pytest.raises(FFmpegExitError):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=ended_early)

    # yt-dlp finds the finished file under this name and hands it back without downloading.
    assert [path.name for path in raw_audio_dir(data_dir).iterdir()] == [f"{STEM}.mp4"]


def test_download_whose_frames_fail_to_decode_is_deleted(data_dir: Path) -> None:
    # Kept, it would never be fetched again, and normalizing it would fail on every run.
    runner = downloaded_probe()
    runner.undecoded_fraction = 0.5
    downloader = FakeDownloader()

    with pytest.raises(DownloadIntegrityError, match="fail to decode"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader, runner=runner)

    assert list(raw_audio_dir(data_dir).iterdir()) == []


@pytest.mark.ffmpeg
def test_download_with_undecodable_aac_frames_is_deleted(tmp_path: Path, data_dir: Path) -> None:
    # Intact MPEG-TS packets and ADTS frames whose AAC payloads are random bytes: the byte
    # checks pass, only decoding finds the damage.
    tone = generate(
        tmp_path / "tone.mp4", "-f", "lavfi", "-i", "sine=frequency=440:d=10", "-c:a", "aac"
    )
    entries = ("-select_streams", "a:0", "-show_entries", "packet=pts_time,pos,size")
    listing = run_command(ffprobe_command(*entries, "-of", "json", tone), timeout_s=60).stdout
    content = bytearray(tone.read_bytes())
    noise = random.Random(19)
    for packet in json.loads(listing)["packets"]:
        if 2 <= float(packet["pts_time"]) < 8:
            start, size = int(packet["pos"]), int(packet["size"])
            content[start : start + size] = noise.randbytes(size)
    (tmp_path / "damaged.mp4").write_bytes(content)
    damaged = generate(tmp_path / "damaged.ts", "-i", tmp_path / "damaged.mp4", "-c:a", "copy")
    assert scan_mpegts(damaged) == ByteDamage(0.0, 0.0)

    with pytest.raises(DownloadIntegrityError, match="fail to decode"):
        download_audio(
            VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader(source=damaged, duration_s=10.0)
        )

    assert list(raw_audio_dir(data_dir).iterdir()) == []


def test_ytdlp_options_resume_retry_and_never_skip_fragments(tmp_path: Path) -> None:
    options = ytdlp_options(DownloadRequest("https://example.invalid/v", tmp_path, STEM))

    assert options["paths"] == {"home": str(tmp_path)}
    assert options["outtmpl"] == {"default": f"{STEM}.%(ext)s"}
    assert options["continuedl"] is True
    assert options["nopart"] is False
    assert options["skip_unavailable_fragments"] is False
    assert options["color"] == "never"
    assert options["retries"] == options["fragment_retries"] == 10
    sleep_functions = options["retry_sleep_functions"]
    assert isinstance(sleep_functions, dict)
    assert [sleep_functions["fragment"](n) for n in (0, 1, 3, 20)] == [1, 2, 8, MAX_RETRY_SLEEP_S]


def test_only_twitch_downloads_fetch_several_fragments_at_once(tmp_path: Path) -> None:
    def at_once(url: str) -> object:
        return ytdlp_options(DownloadRequest(url, tmp_path, STEM))["concurrent_fragment_downloads"]

    assert at_once(vod_url(VIDEO_ID)) == TWITCH_CONCURRENT_FRAGMENTS
    assert at_once(vod_url("yt-dQw4w9WgXcQ")) == 1


def test_ytdlp_options_download_audio_only_without_ffmpeg(tmp_path: Path) -> None:
    options = ytdlp_options(DownloadRequest("https://example.invalid/v", tmp_path, STEM))

    assert options["format"] == AUDIO_FORMAT_SELECTOR == "bestaudio"
    assert options["external_downloader"] == {"default": "native"}
    assert options["fixup"] == "never"
    location = options["ffmpeg_location"]
    assert isinstance(location, str)
    assert not Path(location).exists()


# --- yt-dlp format selection and error mapping, without network ----------------------------------

# How Twitch's formats look after yt-dlp's extractor (shape from yt_dlp/extractor/twitch.py and
# its m3u8 parser); the URLs are never fetched.
_AUDIO_ONLY = {"format_id": "Audio_Only", "vcodec": "none", "acodec": "mp4a.40.2", "tbr": 160.0}
_VIDEO_160P = {"format_id": "160p30", "vcodec": "avc1.4D401F", "acodec": "mp4a.40.2", "height": 160}
_VIDEO_1080P = {
    "format_id": "1080p60",
    "vcodec": "avc1.64002A",
    "acodec": "mp4a.40.2",
    "height": 1080,
}
_STORYBOARD = {"format_id": "sb0", "vcodec": "none", "acodec": "none", "ext": "mhtml"}


class FakeTwitchVodIE(InfoExtractor):
    """Stands in for yt-dlp's Twitch VOD extractor; `scenario` returns info or raises."""

    _VALID_URL = r"https://www\.twitch\.tv/videos/(?P<id>\d+)"

    def __init__(self, scenario: Callable[["FakeTwitchVodIE", str], "_InfoDict"]) -> None:
        super().__init__()
        self.scenario = scenario

    def _real_extract(self, url: str) -> "_InfoDict":
        return self.scenario(self, self._match_id(url))


def formats_info(*formats: Mapping[str, object]) -> Callable[[InfoExtractor, str], "_InfoDict"]:
    def scenario(_ie: InfoExtractor, video_id: str) -> "_InfoDict":
        full = [
            {"url": f"https://example.invalid/{f['format_id']}", "ext": "mp4", **f} for f in formats
        ]
        return {"id": f"v{video_id}", "title": "title", "formats": full}

    return scenario


def run_ytdlp(scenario: Callable[..., "_InfoDict"], *, download: bool) -> object:
    """Run yt-dlp's real YoutubeDL with our options and only the fake extractor."""
    request = DownloadRequest(vod_url(VIDEO_ID), Path("unused"), STEM)
    ydl = YoutubeDL(ytdlp_options(request), auto_init=False)  # pyright: ignore[reportArgumentType]
    ydl.add_info_extractor(FakeTwitchVodIE(scenario))
    return ydl.extract_info(request.url, download=download)


def test_format_selector_picks_the_audio_only_format() -> None:
    scenario = formats_info(_VIDEO_160P, _AUDIO_ONLY, _VIDEO_1080P, _STORYBOARD)

    info = run_ytdlp(scenario, download=False)

    assert isinstance(info, dict)
    assert info["format_id"] == "Audio_Only"


@pytest.mark.parametrize(
    "formats",
    [(_VIDEO_1080P, _VIDEO_160P, _STORYBOARD), (_STORYBOARD,)],
    ids=["video-only", "storyboard-only"],
)
def test_vod_without_an_audio_only_format_is_a_typed_error_not_a_video_download(
    data_dir: Path, formats: tuple[Mapping[str, object], ...]
) -> None:
    def downloader(_request: DownloadRequest, /) -> DownloadedMedia:
        run_ytdlp(formats_info(*formats), download=False)  # selection only: nothing to fetch
        raise AssertionError("the selection should fail")

    with pytest.raises(NoAudioOnlyFormatError, match="offers no audio-only format"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert list(raw_audio_dir(data_dir).iterdir()) == []


def http_error(status: int, reason: str) -> HTTPError:
    return HTTPError(Response(BytesIO(b"{}"), "https://example.invalid", {}, status, reason))


def raises_from(inner: Exception, message: str) -> Callable[[InfoExtractor, str], "_InfoDict"]:
    # Like InfoExtractor._download_webpage: a request error re-raised as an ExtractorError.
    def scenario(_ie: InfoExtractor, _video_id: str) -> "_InfoDict":
        try:
            raise inner
        except Exception as exc:
            raise ExtractorError(f"{message}: {exc}", cause=exc) from exc

    return scenario


def subscriber_only(ie: InfoExtractor, _video_id: str) -> "_InfoDict":
    # yt_dlp/extractor/twitch.py, _extract_twitch_m3u8_formats, for an anonymous request.
    try:
        raises_from(http_error(403, "Forbidden"), "Unable to download m3u8 information")(ie, "")
    except ExtractorError:
        ie.raise_login_required(
            "You must be logged into an account that has access to this subscriber-only content"
        )
    raise AssertionError("unreachable")


def raises(message: str, *, expected: bool = False) -> Callable[[InfoExtractor, str], "_InfoDict"]:
    def scenario(_ie: InfoExtractor, _video_id: str) -> "_InfoDict":
        raise ExtractorError(message, expected=expected)

    return scenario


def geo_restricted(ie: InfoExtractor, _video_id: str) -> "_InfoDict":
    ie.raise_geo_restricted()
    raise AssertionError("unreachable")


@pytest.mark.parametrize(
    ("scenario", "expected"),
    [
        pytest.param(
            raises(f"Video {VIDEO_ID} does not exist", expected=True),
            VodUnavailableError,
            id="deleted",
        ),
        pytest.param(geo_restricted, VodUnavailableError, id="geo-restricted"),
        pytest.param(
            raises_from(http_error(404, "Not Found"), "Unable to download m3u8 information"),
            VodUnavailableError,
            id="http-404",
        ),
        pytest.param(subscriber_only, VodAccessRestrictedError, id="subscriber-only-anonymous"),
        pytest.param(
            raises("Your account does not have access to this subscriber-only content"),
            VodAccessRestrictedError,
            id="subscriber-only-logged-in",
        ),
        pytest.param(
            raises_from(TransportError("timed out"), "Unable to download JSON metadata"),
            DownloadNetworkError,
            id="timeout",
        ),
        pytest.param(
            raises_from(http_error(503, "Service Unavailable"), "Unable to download webpage"),
            DownloadNetworkError,
            id="http-503",
        ),
        pytest.param(raises("Unable to extract access token"), DownloadToolError, id="extractor"),
    ],
)
def test_ytdlp_failures_become_typed_errors(
    data_dir: Path, scenario: Callable[..., "_InfoDict"], expected: type[AudioDownloadError]
) -> None:
    def downloader(_request: DownloadRequest, /) -> DownloadedMedia:
        run_ytdlp(scenario, download=True)
        raise AssertionError("the scenario should fail")

    with pytest.raises(AudioDownloadError) as caught:
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert type(caught.value) is expected
    assert caught.value.video_id == VIDEO_ID
    assert VIDEO_ID in str(caught.value)


@pytest.mark.parametrize(
    "message",
    [
        # yt_dlp/downloader/fragment.py and downloader/common.py report these without the
        # HTTP error attached.
        "ERROR: fragment 12 not found, unable to continue",
        "ERROR: \r[download] Got error: HTTP Error 503: Service Unavailable. "
        "Giving up after 10 retries",
    ],
    ids=["fragment-not-found", "retries-exhausted"],
)
def test_message_only_download_failures_are_network_errors(data_dir: Path, message: str) -> None:
    def downloader(_request: DownloadRequest, /) -> DownloadedMedia:
        raise DownloadError(message)

    with pytest.raises(DownloadNetworkError, match="run again to resume"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)


def test_error_message_is_one_bounded_line(data_dir: Path) -> None:
    def downloader(_request: DownloadRequest, /) -> DownloadedMedia:
        raise ExtractorError("Unable to extract\n" + "x" * 5000)

    with pytest.raises(DownloadToolError) as caught:
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    message = str(caught.value)
    assert "\n" not in message
    assert len(message) < 1200
    assert message.endswith("...")


def test_ytdlp_downloader_fetches_a_local_file_once(
    make_test_media: Callable[..., Path], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A file:// URL exercises the real downloader end to end without network.
    source = make_test_media("source.m4a", video_size=None)
    request = DownloadRequest(source.as_uri(), tmp_path / "out", STEM)
    request.output_dir.mkdir()
    downloader = YtDlpDownloader({"enable_file_urls": True})

    media = downloader(request)
    modified = media.path.stat().st_mtime_ns
    again = downloader(request)

    assert media.path == request.output_dir / f"{STEM}.m4a"
    assert media.path.read_bytes() == source.read_bytes()
    assert again == media
    assert media.path.stat().st_mtime_ns == modified  # complete files are not fetched again
    assert capsys.readouterr().out == ""  # yt-dlp's output goes to logging


def test_ytdlp_downloader_rejects_a_directory_that_yt_dlp_would_expand(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_TEST_ELSEWHERE", "elsewhere")
    output_dir = tmp_path / "$AUTOCLIPPER_TEST_ELSEWHERE"

    with pytest.raises(ValueError, match="expand environment variables"):
        YtDlpDownloader()(DownloadRequest("https://example.invalid/v", output_dir, STEM))


# --- Real yt-dlp against local HLS -------------------------------------------------------------

HLS_DURATION_S = 4.0


@dataclass
class HlsServer:
    """Generated HLS audio (a master playlist with CODECS, like Twitch's) on 127.0.0.1.

    Attributes:
        url: The master playlist.
        segments: The content of each MPEG-TS segment, in playlist order. A correct download is
            their concatenation (yt-dlp's HLS downloader appends them unchanged).
        failing: Request paths answered with HTTP 503, e.g. ``"/seg1.ts"``.
        requests: Every request path, in order.
    """

    url: str
    segments: list[bytes]
    failing: set[str] = field(default_factory=set)
    requests: list[str] = field(default_factory=list)


@pytest.fixture
def hls_server(tmp_path: Path) -> Iterator[HlsServer]:
    web = tmp_path / "web"
    web.mkdir()
    tone = f"sine=frequency=440:sample_rate=48000:duration={HLS_DURATION_S}"
    command = ffmpeg_command(
        *("-f", "lavfi", "-i", tone, "-ac", "2", "-c:a", "aac"),
        *("-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod"),
        *("-master_pl_name", "master.m3u8", "-hls_segment_filename", web / "seg%d.ts"),
        web / "audio.m3u8",
    )
    run_command(command, timeout_s=GENERATE_TIMEOUT_S)
    segments = sorted(web.glob("seg*.ts"), key=lambda path: int(path.stem.removeprefix("seg")))
    failing: set[str] = set()
    requests: list[str] = []

    class Handler(SimpleHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(self.path)
            if self.path in failing:
                self.send_error(503, "Synthetic failure")
                return
            super().do_GET()

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(web)))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f"http://127.0.0.1:{server.server_port}/master.m3u8"
        yield HlsServer(url, [path.read_bytes() for path in segments], failing, requests)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def hls_downloader(hls: HlsServer) -> Callable[[DownloadRequest], DownloadedMedia]:
    """The real YtDlpDownloader, fetching `hls` instead of Twitch, with fast retries."""
    real = YtDlpDownloader(
        {
            "retries": 1,
            "fragment_retries": 1,
            "socket_timeout": 5,
            "retry_sleep_functions": {"http": lambda n: 0, "fragment": lambda n: 0},
        }
    )

    def download(request: DownloadRequest, /) -> DownloadedMedia:
        return real(replace(request, url=hls.url))

    return download


def open_files_in(directory: Path) -> list[str]:
    # Outside Windows yt-dlp opens the .part file with os.fdopen, so a stream's name can be a
    # file descriptor; those are matched to the directory's files by device and inode.
    files = (
        {
            (info.st_dev, info.st_ino): path.name
            for path in directory.iterdir()
            for info in [path.stat()]
        }
        if directory.is_dir()
        else {}
    )
    names: list[str] = []
    for obj in gc.get_objects():
        if isinstance(obj, io.IOBase) and not obj.closed:
            name = getattr(obj, "name", None)
            if isinstance(name, str) and Path(name).parent == directory:
                names.append(name)
            elif isinstance(name, int):
                info = os.fstat(name)
                if (info.st_dev, info.st_ino) in files:
                    names.append(files[info.st_dev, info.st_ino])
    return names


@pytest.mark.ffmpeg
def test_hls_download_resumes_after_a_failed_fragment(
    hls_server: HlsServer, data_dir: Path
) -> None:
    download = hls_downloader(hls_server)
    hls_server.failing.add("/seg2.ts")
    with pytest.raises(DownloadNetworkError):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)
    hls_server.failing.clear()
    hls_server.requests.clear()

    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)

    assert "/seg0.ts" not in hls_server.requests  # resumed, not restarted
    assert path.read_bytes() == b"".join(hls_server.segments)


@pytest.mark.ffmpeg
@pytest.mark.parametrize("checkpoint", ["corrupt", "missing"])
def test_partial_hls_download_without_a_usable_checkpoint_restarts_instead_of_appending(
    hls_server: HlsServer, data_dir: Path, checkpoint: str
) -> None:
    download = hls_downloader(hls_server)
    hls_server.failing.add("/seg2.ts")
    with pytest.raises(DownloadNetworkError):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)
    ytdl = raw_audio_dir(data_dir) / f"{STEM}.mp4.ytdl"
    if checkpoint == "corrupt":
        ytdl.write_text("{", encoding="utf-8")  # interrupted while yt-dlp rewrote it
    else:
        ytdl.unlink()  # e.g. yt-dlp finished, deleted it, then failed to rename the .part file
    hls_server.failing.clear()

    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)

    # yt-dlp alone appends the restarted download to the old .part file: segments 0 and 1
    # twice, 6.04 s of audio (the container duration still says 4.03 s).
    assert path.read_bytes() == b"".join(hls_server.segments)


@pytest.mark.ffmpeg
def test_failed_hls_download_leaves_no_open_files_while_its_error_is_kept(
    hls_server: HlsServer, data_dir: Path
) -> None:
    download = hls_downloader(hls_server)
    hls_server.failing.add("/seg1.ts")
    with pytest.raises(DownloadNetworkError) as kept:
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)

    assert open_files_in(raw_audio_dir(data_dir)) == []
    hls_server.failing.clear()
    # On Windows the retry failed to rename the .part file while the error was kept.
    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)
    assert path.read_bytes() == b"".join(hls_server.segments)
    assert kept.value.video_id == VIDEO_ID


def test_cleaning_up_a_failed_download_leaves_network_connections_alone(
    data_dir: Path, caplog: pytest.LogCaptureFixture
) -> None:
    directory = raw_audio_dir(data_dir)
    directory.mkdir(parents=True)
    ours, theirs = socket.socketpair()
    with ours, theirs, ours.makefile("rb") as reading, ours.makefile("rb", buffering=0) as raw:
        assert isinstance(raw.name, int)  # a number for a name, as an open .part file may have

        media_module._close_files_left_open(directory, STEM)  # pyright: ignore[reportPrivateUsage]

        assert not reading.closed
        assert not raw.closed
    assert caplog.messages == []


@pytest.mark.ffmpeg
def test_exhausted_hls_fragment_retries_are_a_network_error(
    hls_server: HlsServer, data_dir: Path
) -> None:
    hls_server.failing.add("/seg1.ts")

    with pytest.raises(DownloadNetworkError, match="HTTP Error 503"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=hls_downloader(hls_server))


@pytest.mark.ffmpeg
def test_finished_but_unrenamed_download_is_checked_and_kept_without_downloading_again(
    hls_server: HlsServer, data_dir: Path
) -> None:
    download = hls_downloader(hls_server)
    first = download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)
    first.rename(first.with_name(f"{STEM}.mp4"))  # as if the rename had failed
    hls_server.requests.clear()

    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=download)

    assert path == first
    assert not any(request.endswith(".ts") for request in hls_server.requests)


@pytest.mark.ffmpeg
def test_download_with_repeated_segments_is_deleted(hls_server: HlsServer, data_dir: Path) -> None:
    # What a broken resume leaves: segments 0 and 1, then all of them again.
    repeated = data_dir / "repeated.ts"
    repeated.parent.mkdir(parents=True)
    repeated.write_bytes(b"".join(hls_server.segments[:2] + hls_server.segments))
    assert probe(repeated).duration_s == pytest.approx(HLS_DURATION_S, abs=0.1)  # looks fine
    downloader = FakeDownloader("mp4", source=repeated, duration_s=HLS_DURATION_S)

    with pytest.raises(DownloadIntegrityError, match=r"plays for 6\.0\d\d s"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert list(raw_audio_dir(data_dir).iterdir()) == []


@pytest.mark.ffmpeg
def test_hls_download_starts_no_ffmpeg_and_keeps_mpegts_for_normalization(
    hls_server: HlsServer, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor

    # yt-dlp caches the FFmpeg version per process; start empty so its check would run here.
    monkeypatch.setattr(FFmpegPostProcessor, "_version_cache", {None: None})
    started: list[str] = []
    real_init = subprocess.Popen.__init__

    # Any: the arguments are forwarded to Popen unchanged.
    def recording_init(self: subprocess.Popen[bytes], *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        command = args[0] if args else kwargs["args"]
        program = command if isinstance(command, str | bytes | os.PathLike) else next(iter(command))
        started.append(Path(os.fsdecode(program)).stem)
        real_init(self, *args, **kwargs)

    output_dir = raw_audio_dir(data_dir)
    output_dir.mkdir(parents=True)
    with monkeypatch.context() as patched:
        patched.setattr(subprocess.Popen, "__init__", recording_init)
        media = hls_downloader(hls_server)(DownloadRequest("unused", output_dir, STEM))

    assert [name for name in started if name in {"ffmpeg", "ffprobe"}] == []
    assert probe(media.path).format_name == "mpegts"  # not remuxed by yt-dlp
    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=hls_downloader(hls_server))
    assert path.name == f"{VIDEO_ID}.ts"
    audio = normalize_audio(path, VIDEO_ID, data_dir=data_dir)
    assert audio.duration_s == pytest.approx(HLS_DURATION_S, abs=0.1)


# --- Normalizing -------------------------------------------------------------------------------


@pytest.fixture
def source(tmp_path: Path) -> Path:
    path = tmp_path / "source.mp4"
    path.write_bytes(NULL_TS)
    return path


def test_normalize_audio_stops_before_writing_without_room(
    source: Path, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 4 s of 16 kHz mono PCM is 128,000 bytes; 10 MB free is far less than the 256 MB margin.
    fake_disk_usage(monkeypatch, 10 * 1024 * 1024)
    runner = FakeFFmpeg()

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert caught.value.message.startswith("Not enough disk space to convert this video's audio.")
    assert "GB" in caught.value.message
    assert [
        command
        for command in runner.commands
        if command.program == "ffmpeg" and "-progress" not in command.args
    ] == []
    assert normalized_files(data_dir) == []


def test_normalize_converts_to_16_khz_mono_pcm_via_a_partial_file(
    source: Path, data_dir: Path
) -> None:
    runner = FakeFFmpeg()

    audio = normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    output = normalized_audio_path(data_dir, VIDEO_ID)
    partial = output.with_name(f"{output.name}.part")
    check_source, *reads, convert, check_output = runner.commands
    # The two reads run at the same time, so either can be first.
    count_frames, measure_source = sorted(reads, key=lambda command: command.program == "ffmpeg")
    assert check_source.args[-1] == os.fspath(source.absolute())
    measure = " ".join(measure_source.args)
    assert f"-dts_delta_threshold 86400 -progress pipe:1 -i {source.absolute()}" in measure
    assert "-count_frames" in count_frames.args
    assert count_frames.args[-1] == os.fspath(source.absolute())
    assert convert.args[-1] == os.fspath(partial.absolute())
    args = " ".join(convert.args[:-1])
    assert f"-dts_delta_threshold 86400 -max_error_rate 0.01 -i {source.absolute()}" in args
    assert "-af aresample=async=1:first_pts=0 -ac 1 -ar 16000 -c:a pcm_s16le -f wav" in args
    assert check_output.args[-1] == os.fspath(partial.absolute())
    assert audio.path == output
    assert audio.duration_s == pytest.approx(3.0)
    assert output.read_bytes() == b"wav"
    assert not partial.exists()


@pytest.mark.parametrize(
    "output_probe",
    [probe_output(sample_rate_hz=44_100), probe_output(channels=2)],
    ids=["sample-rate", "channels"],
)
def test_wrong_output_format_is_an_error_and_leaves_no_file(
    source: Path, data_dir: Path, output_probe: bytes
) -> None:
    runner = FakeFFmpeg(output_probe, source_probe=probe_output())
    with pytest.raises(FFmpegOutputError, match="16000 Hz mono pcm_s16le"):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert list(normalized_audio_path(data_dir, VIDEO_ID).parent.iterdir()) == []


@pytest.mark.parametrize(
    ("format_name", "played_s", "message"),
    [
        ("mov,mp4,m4a,3gp,3g2,mj2", 10.0, "plays for 10.000 s"),
        # A truncated MP4 plays as long as its WAV, but its index says how long it should be.
        ("mov,mp4,m4a,3gp,3g2,mj2", 4.9, "says it lasts 10.000 s"),
        ("mpegts", 10.0, "plays for 10.000 s"),
    ],
    ids=["mp4-shorter-than-played", "mp4-shorter-than-index", "mpegts-shorter-than-played"],
)
def test_output_shorter_than_the_source_is_an_error_and_leaves_no_file(
    source: Path, data_dir: Path, format_name: str, played_s: float, message: str
) -> None:
    source_probe = probe_output(format_name=format_name, duration_s=10.0)
    runner = FakeFFmpeg(probe_output(duration_s=4.9), source_probe, played_s=played_s)

    with pytest.raises(FFmpegOutputError, match=message):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert list(normalized_audio_path(data_dir, VIDEO_ID).parent.iterdir()) == []


@pytest.mark.parametrize("wav_s", [16_820.032, 16_700.0], ids=["whole", "cut-short"])
def test_an_mp4_whose_clock_starts_late_is_as_long_as_its_audio(
    source: Path, data_dir: Path, wav_s: float
) -> None:
    # What ffprobe says about a real 16,820 s Twitch VOD made of fragments.
    source_probe = probe_output(
        format_name="mov,mp4,m4a,3gp,3g2,mj2", duration_s=16_882.049, start_s=62.017
    )
    runner = FakeFFmpeg(probe_output(duration_s=wav_s), source_probe, played_s=wav_s)

    if wav_s > 16_800:
        assert normalize_audio(
            source, VIDEO_ID, data_dir=data_dir, runner=runner
        ).duration_s == pytest.approx(wav_s)
    else:
        with pytest.raises(FFmpegOutputError, match=r"says it lasts 16820\.032 s"):
            normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)


def test_mpegts_is_checked_against_how_long_it_plays_not_its_timestamp_span(
    source: Path, data_dir: Path
) -> None:
    # After a timestamp reset, an MPEG-TS's first-to-last span (4.032 s) means nothing.
    source_probe = probe_output(format_name="mpegts", duration_s=4.032)
    runner = FakeFFmpeg(probe_output(duration_s=8.064), source_probe, played_s=8.064)

    audio = normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert audio.duration_s == pytest.approx(8.064)


def test_too_many_undecodable_frames_is_an_error_and_leaves_no_file(
    source: Path, data_dir: Path
) -> None:
    runner = FakeFFmpeg(ffmpeg_returncode=69)  # FFmpeg's exit code for -max_error_rate

    with pytest.raises(
        FFmpegOutputError, match=r"more than 1% of the audio .* could not be decoded"
    ):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert list(normalized_audio_path(data_dir, VIDEO_ID).parent.iterdir()) == []


@pytest.mark.parametrize("undecoded_fraction", [0.02, 0.5])
def test_frames_that_fail_to_decode_are_an_error_even_if_ffmpeg_exits_with_0(
    source: Path, data_dir: Path, undecoded_fraction: float
) -> None:
    # FFmpeg 6.1 exits with 0 despite -max_error_rate; the frame count still catches it.
    runner = FakeFFmpeg(undecoded_fraction=undecoded_fraction)

    with pytest.raises(FFmpegOutputError, match=r"of its audio frames fail to decode"):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert normalized_files(data_dir) == []


def test_a_few_undecoded_frames_are_tolerated(source: Path, data_dir: Path) -> None:
    runner = FakeFFmpeg(undecoded_fraction=0.01)  # 10 of 1000 packets: at the limit, allowed

    audio = normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert audio.path == normalized_audio_path(data_dir, VIDEO_ID)


def normalized_files(data_dir: Path) -> list[str]:
    directory = normalized_audio_path(data_dir, VIDEO_ID).parent
    return sorted(path.name for path in directory.iterdir()) if directory.exists() else []


_AAC_IN_MPEGTS = probe_output(
    format_name="mpegts", codec_name="aac", sample_rate_hz=48_000, channels=2
)


def test_damaged_mpegts_bytes_fail_before_converting(source: Path, data_dir: Path) -> None:
    source.write_bytes(NULL_TS + bytes(188) + NULL_TS)
    runner = FakeFFmpeg(source_probe=_AAC_IN_MPEGTS)

    with pytest.raises(FFmpegOutputError, match=r"11\.1% of its bytes are not intact MPEG-TS"):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert [
        c.args for c in runner.commands if c.program == "ffmpeg" and "-progress" not in c.args
    ] == []
    assert normalized_files(data_dir) == []


def test_existing_wav_is_not_returned_for_a_source_with_damaged_bytes(
    source: Path, data_dir: Path
) -> None:
    normalize_audio(
        source, VIDEO_ID, data_dir=data_dir, runner=FakeFFmpeg(source_probe=_AAC_IN_MPEGTS)
    )
    source.write_bytes(NULL_TS + bytes(188) + NULL_TS)

    with pytest.raises(FFmpegOutputError, match="not intact MPEG-TS packets"):
        normalize_audio(
            source, VIDEO_ID, data_dir=data_dir, runner=FakeFFmpeg(source_probe=_AAC_IN_MPEGTS)
        )


def test_containers_with_a_frame_index_are_not_scanned_for_damaged_bytes(
    source: Path, data_dir: Path
) -> None:
    # MP4 indexes every frame, so FFmpeg counts damage there as failed frames.
    source.write_bytes(b"not MPEG-TS")
    runner = FakeFFmpeg(source_probe=probe_output(format_name="mov,mp4,m4a,3gp,3g2,mj2"))

    assert normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner).path.is_file()


def test_source_without_audio_is_an_error_before_converting(source: Path, data_dir: Path) -> None:
    runner = FakeFFmpeg(source_probe=probe_output(format_name="mpegts", audio=False))

    with pytest.raises(FFmpegOutputError, match="has no audio stream"):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert [command.program for command in runner.commands] == ["ffprobe"]


def test_ffmpeg_failure_leaves_no_partial_file(source: Path, data_dir: Path) -> None:
    with pytest.raises(FFmpegExitError):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=FakeFFmpeg(ffmpeg_returncode=1))

    assert list(normalized_audio_path(data_dir, VIDEO_ID).parent.iterdir()) == []


def test_existing_output_is_checked_and_reused_unless_forced(source: Path, data_dir: Path) -> None:
    normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=FakeFFmpeg())
    runner = FakeFFmpeg()

    reused = normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)
    programs = [command.program for command in runner.commands]
    assert (sorted(programs[:3]), programs[3:]) == (["ffmpeg", "ffprobe", "ffprobe"], ["ffprobe"])

    runner.commands.clear()
    normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner, force=True)
    programs = [command.program for command in runner.commands]
    assert sorted(programs[:3]) == ["ffmpeg", "ffprobe", "ffprobe"]
    assert programs[3:] == ["ffmpeg", "ffprobe"]
    assert reused.duration_s == pytest.approx(3.0)


def test_existing_output_that_fails_the_checks_is_converted_again(
    source: Path, data_dir: Path
) -> None:
    output = normalized_audio_path(data_dir, VIDEO_ID)
    output.parent.mkdir(parents=True)
    output.write_bytes(b"old")
    runner = FakeFFmpeg(probe_output(duration_s=1.0), source_probe=probe_output(duration_s=3.0))
    with pytest.raises(FFmpegOutputError):
        normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    programs = [command.program for command in runner.commands]
    assert sorted(programs[:3]) == ["ffmpeg", "ffprobe", "ffprobe"]
    assert programs[3:] == ["ffprobe", "ffmpeg", "ffprobe"]


def test_missing_source_is_an_error(data_dir: Path, tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        normalize_audio(tmp_path / "missing.mp4", VIDEO_ID, data_dir=data_dir, runner=FakeFFmpeg())


# --- Damaged bytes -----------------------------------------------------------------------------

AUDIO_PID = 0x100
PMT_PID = 0x1000


def adts_frame(payload_bytes: int = 40, *, blocks: int = 1, crc: bool = False) -> bytes:
    """An ADTS frame (stereo AAC LC, 48 kHz) of `blocks` raw data blocks, with filler as audio."""
    header_bytes = 9 if crc else 7
    length = header_bytes + payload_bytes
    header = [
        0xFF,
        0xF0 if crc else 0xF1,  # MPEG-4, layer 0, protection_absent unless there is a CRC
        0x4C,  # AAC LC, 48 kHz
        0x80 | length >> 11,  # 2 channels
        length >> 3 & 0xFF,
        (length & 0x07) << 5 | 0x1F,
        0xFC | (blocks - 1),
    ]
    return bytes(header) + bytes(header_bytes - 7) + b"\x21" * payload_bytes


def ts_packet(pid: int, payload: bytes, *, unit_start: bool = False) -> bytes:
    """A 188-byte MPEG-TS packet; a short payload is padded with an adaptation field."""
    stuffing = 184 - len(payload)
    if stuffing == 0:
        flags, adaptation = 0x10, b""
    else:
        flags, adaptation = 0x30, bytes([stuffing - 1]) + b"\x00\xff\xff"[: stuffing - 1]
        adaptation += b"\xff" * (stuffing - len(adaptation))
    first = (0x40 if unit_start else 0) | pid >> 8
    return bytes([0x47, first, pid & 0xFF, flags]) + adaptation + payload


def psi(table_id: int, body: bytes) -> bytes:
    """A TS payload holding a PSI section: pointer field, header, `body` and a (zero) CRC."""
    length = 5 + len(body) + 4  # the bytes after the length field
    return (
        bytes([0, table_id, 0xB0 | length >> 8, length & 0xFF, 0, 1, 0xC1, 0, 0]) + body + bytes(4)
    )


def mpegts(*pes_payloads: bytes) -> bytes:
    """MPEG-TS with a PAT, a PMT listing an ADTS AAC stream, then one PES packet per payload."""
    pat = psi(0x00, bytes([0, 1, 0xE0 | PMT_PID >> 8, PMT_PID & 0xFF]))
    pid = bytes([0xE0 | AUDIO_PID >> 8, AUDIO_PID & 0xFF])
    pmt = psi(0x02, pid + b"\xf0\x00" + b"\x0f" + pid + b"\xf0\x00")
    packets = [ts_packet(0, pat, unit_start=True), ts_packet(PMT_PID, pmt, unit_start=True)]
    for payload in pes_payloads:
        # PES header: start code, audio stream ID, length, flags and a 5-byte PTS.
        pes = b"\0\0\1\xc0" + (8 + len(payload)).to_bytes(2) + b"\x80\x80\x05\x21\0\1\0\1"
        pes += payload
        for offset in range(0, len(pes), 184):
            chunk = pes[offset : offset + 184]
            packets.append(ts_packet(AUDIO_PID, chunk, unit_start=offset == 0))
    return b"".join(packets)


def written(tmp_path: Path, name: str, content: bytes) -> Path:
    path = tmp_path / name
    path.write_bytes(content)
    return path


FRAME = adts_frame(40)  # 47 bytes


def test_intact_adts_frames_are_not_damaged(tmp_path: Path) -> None:
    # Frames holding one to four raw data blocks, with and without a CRC; the length field
    # covers all of them.
    frames = FRAME + adts_frame(900, blocks=4) + adts_frame(300, blocks=2, crc=True) + FRAME
    path = written(tmp_path, "intact.aac", frames * 100)  # more than one scan batch

    assert scan_adts(path) == ByteDamage(0.0, 0.0)


def test_bytes_between_adts_frames_are_damaged_with_the_frame_before_them(
    tmp_path: Path,
) -> None:
    garbage = bytes(500)
    path = written(tmp_path, "damaged.aac", FRAME * 50 + garbage + FRAME * 50)

    damage = scan_adts(path)

    # The frame before the garbage isn't followed by a frame header, so it counts too.
    assert damage.frames == pytest.approx((len(FRAME) + 500) / (100 * len(FRAME) + 500))
    assert damage.transport == 0.0


def test_a_sync_word_in_damaged_bytes_is_not_trusted(tmp_path: Path) -> None:
    # A valid-looking header whose length (128 bytes) doesn't lead to another frame.
    fake = b"\xff\xf1\x4c\x80\x10\x1f\xfc" + bytes(200)
    path = written(tmp_path, "fake-sync.aac", FRAME * 10 + fake + FRAME * 10)

    assert scan_adts(path).frames == pytest.approx(len(fake) / (20 * len(FRAME) + len(fake)))


def test_a_cut_off_last_adts_frame_is_damaged(tmp_path: Path) -> None:
    path = written(tmp_path, "truncated.aac", FRAME * 10 + FRAME[:20])

    assert scan_adts(path).frames == pytest.approx(20 / (10 * len(FRAME) + 20))


def test_intact_mpegts_is_not_damaged(tmp_path: Path) -> None:
    path = written(tmp_path, "intact.ts", mpegts(FRAME * 8, FRAME * 8, FRAME * 8))

    assert scan_mpegts(path) == ByteDamage(0.0, 0.0)


def test_mpegts_with_timestamps_before_its_packets_is_not_damaged(tmp_path: Path) -> None:
    # M2TS: a 4-byte timestamp before each 188-byte packet.
    plain = mpegts(FRAME * 8, FRAME * 8)
    m2ts = b"".join(b"\0\0\0\0" + plain[i : i + 188] for i in range(0, len(plain), 188))

    assert scan_mpegts(written(tmp_path, "intact.m2ts", m2ts)) == ByteDamage(0.0, 0.0)


def test_mpegts_bytes_without_packets_are_damaged(tmp_path: Path) -> None:
    content = bytearray(mpegts(*[FRAME * 8] * 6))
    content[188 * 4 : 188 * 6] = bytes(188 * 2)  # two audio packets, headers and all

    damage = scan_mpegts(written(tmp_path, "damaged.ts", bytes(content)))

    assert damage.transport == pytest.approx(2 * 188 / len(content))
    assert damage.frames > 0  # their audio is missing from the stream, which breaks a frame


def test_mpegts_packets_flagged_with_a_transport_error_are_damaged(tmp_path: Path) -> None:
    content = bytearray(mpegts(*[FRAME * 8] * 4))
    content[188 * 3 + 1] |= 0x80  # transport_error_indicator

    damage = scan_mpegts(written(tmp_path, "flagged.ts", bytes(content)))

    assert damage == ByteDamage(188 / len(content), 0.0)  # FFmpeg still uses its payload


def test_mpegts_pes_packet_with_a_damaged_header_is_lost_whole(tmp_path: Path) -> None:
    payloads = [FRAME * 8] * 3
    content = bytearray(mpegts(*payloads))
    second_pes = content.index(b"\0\0\1\xc0", 188 * 3)
    content[second_pes : second_pes + 3] = b"\xff\xff\xff"  # no start code

    damage = scan_mpegts(written(tmp_path, "pes.ts", bytes(content)))

    # The PES (header and frames) is lost; the frames around it still follow each other.
    pes_bytes = 14 + len(payloads[1])
    total = 2 * len(payloads[0]) + pes_bytes
    assert damage.transport == 0.0
    assert damage.frames == pytest.approx(pes_bytes / total)


def test_mpegts_frames_are_not_checked_when_asked_not_to(tmp_path: Path) -> None:
    content = mpegts(FRAME * 8 + bytes(100) + FRAME * 8)

    path = written(tmp_path, "aac-garbage.ts", content)

    assert scan_mpegts(path, check_frames=False) == ByteDamage(0.0, 0.0)
    assert scan_mpegts(path).frames > 0


@pytest.mark.parametrize(
    ("name", "video_size", "sample_rate_hz"),
    [("tone.m4a", None, 44_100), ("tone.m4a", None, 48_000), ("tone.mp4", (64, 36), 48_000)],
    ids=["m4a-44.1kHz", "m4a-48kHz", "mp4-with-video-48kHz"],
)
def test_normalize_real_tone_to_16_khz_mono_keeping_its_duration(
    make_test_media: Callable[..., Path],
    data_dir: Path,
    name: str,
    video_size: tuple[int, int] | None,
    sample_rate_hz: int,
) -> None:
    tone = make_test_media(
        name, duration_s=3.0, video_size=video_size, sample_rate_hz=sample_rate_hz, channels=2
    )
    source_duration_s = probe(tone).duration_s

    audio = normalize_audio(tone, VIDEO_ID, data_dir=data_dir)

    info = probe(audio.path)
    (stream,) = info.streams
    assert (stream.codec_type, stream.codec_name) == ("audio", "pcm_s16le")
    assert (info.audio_streams[0].sample_rate_hz, info.audio_streams[0].channels) == (16_000, 1)
    assert audio.duration_s == pytest.approx(info.duration_s)
    assert audio.duration_s == pytest.approx(source_duration_s, abs=0.05)
    assert audio.duration_s == pytest.approx(3.0, abs=0.05)


def first_loud_sample_s(wav_path: Path, threshold: int = 3000) -> float:
    with wave.open(os.fspath(wav_path), "rb") as wav:
        rate = wav.getframerate()
        samples = array("h", wav.readframes(wav.getnframes()))
    return next(i for i, sample in enumerate(samples) if abs(sample) > threshold) / rate


@pytest.mark.ffmpeg
def test_normalize_keeps_the_timeline_across_a_timestamp_gap(
    tmp_path: Path, data_dir: Path
) -> None:
    # Silence with a beep at 3.2 s; the packets between 1 s and 3 s are dropped but the
    # timestamps kept, so the source is 4 s long with a 2 s hole.
    gap = tmp_path / "gap.mp4"
    beep = "aevalsrc=if(between(t\\,3.2\\,3.4)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=4"
    command = ffmpeg_command(
        *("-f", "lavfi", "-i", beep, "-af", "aselect='not(between(t,1,3))'", "-c:a", "aac"), gap
    )
    run_command(command, timeout_s=GENERATE_TIMEOUT_S)

    audio = normalize_audio(gap, VIDEO_ID, data_dir=data_dir)

    # Without filling the gap the WAV is 2 s long and the beep moves to 1.2 s.
    assert audio.duration_s == pytest.approx(4.0, abs=0.05)
    assert first_loud_sample_s(audio.path) == pytest.approx(3.2, abs=0.05)


@pytest.mark.ffmpeg
def test_normalize_accepts_a_fragmented_mp4_whose_clock_starts_late(
    tmp_path: Path, data_dir: Path
) -> None:
    # Silence with a beep at 3.2 s, in fragments whose first timestamp is 62 s, as Twitch sends
    # many VODs.
    late = tmp_path / "late.mp4"
    beep = "aevalsrc=if(between(t\\,3.2\\,3.4)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=4"
    command = ffmpeg_command(
        *("-f", "lavfi", "-i", beep, "-c:a", "aac", "-output_ts_offset", "62"),
        *("-movflags", "+empty_moov+default_base_moof+frag_discont+negative_cts_offsets"),
        *("-frag_duration", "1000000"),
        late,
    )
    run_command(command, timeout_s=GENERATE_TIMEOUT_S)
    info = probe(late)
    assert info.start_s == pytest.approx(62.0, abs=0.05)
    assert info.duration_s == pytest.approx(66.0, abs=0.05)  # counted from 0

    audio = normalize_audio(late, VIDEO_ID, data_dir=data_dir)

    assert audio.duration_s == pytest.approx(4.0, abs=0.05)
    assert first_loud_sample_s(audio.path) == pytest.approx(3.2, abs=0.05)


@pytest.mark.ffmpeg
def test_normalize_rejects_a_truncated_source_instead_of_keeping_a_short_wav(
    tmp_path: Path, data_dir: Path
) -> None:
    tone = tmp_path / "tone.mp4"
    command = ffmpeg_command(
        *("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10", "-ac", "2"),
        *("-c:a", "aac", "-movflags", "+faststart"),
        tone,
    )
    run_command(command, timeout_s=GENERATE_TIMEOUT_S)
    truncated = tmp_path / "truncated.mp4"
    truncated.write_bytes(tone.read_bytes()[: tone.stat().st_size // 2])

    # FFmpeg decodes about 4.9 s, reports the bad data and still exits with 0.
    with pytest.raises(FFmpegOutputError, match=r"says it lasts 10\.000 s"):
        normalize_audio(truncated, VIDEO_ID, data_dir=data_dir)

    assert list(normalized_audio_path(data_dir, VIDEO_ID).parent.iterdir()) == []


def generate(output: Path, *args: str | Path) -> Path:
    run_command(ffmpeg_command(*args, output), timeout_s=GENERATE_TIMEOUT_S)
    return output


def beep(at_s: float, duration_s: float) -> str:
    """A lavfi source: silence with a 0.2 s beep at `at_s`."""
    return (
        f"aevalsrc=if(between(t\\,{at_s}\\,{at_s + 0.2})\\,0.5*sin(2*PI*440*t)\\,0)"
        f":s=48000:d={duration_s}"
    )


def zero_aac_payload(
    ts: Path, from_s: float, to_s: float, max_ts_packets: int | None = None
) -> int:
    """Zero the AAC bytes of the audio's TS packets from `from_s` to `to_s` (from its start).

    TS packet headers, adaptation fields and PES headers (with their timestamps) are kept, as
    when data inside a downloaded segment is damaged. Returns how many bytes were zeroed.
    """
    entries = ("-select_streams", "a:0", "-show_entries", "stream=id:packet=pts_time,pos")
    listing = json.loads(
        run_command(ffprobe_command(*entries, "-of", "json", ts), timeout_s=60).stdout
    )
    pid = int(listing["streams"][0]["id"], 16)
    packets = [(float(p["pts_time"]), int(p["pos"])) for p in listing["packets"] if "pos" in p]
    first_s = packets[0][0]
    content = bytearray(ts.read_bytes())
    start = min(pos for pts_s, pos in packets if pts_s >= first_s + from_s)
    end = min((pos for pts_s, pos in packets if pts_s >= first_s + to_s), default=len(content))
    zeroed = touched = 0
    for pos in range(start, end, 188):
        assert content[pos] == 0x47  # a TS packet starts here
        if ((content[pos + 1] & 0x1F) << 8 | content[pos + 2]) != pid:
            continue
        if max_ts_packets is not None and touched == max_ts_packets:
            break
        payload = pos + 4
        if content[pos + 3] & 0x20:  # adaptation field
            payload += 1 + content[pos + 4]
        if content[pos + 1] & 0x40 and content[payload : payload + 3] == b"\0\0\1":  # PES header
            payload += 9 + content[payload + 8]
        content[payload : pos + 188] = bytes(pos + 188 - payload)
        zeroed += pos + 188 - payload
        touched += 1
    ts.write_bytes(content)
    return zeroed


@pytest.mark.ffmpeg
@pytest.mark.parametrize(
    ("damage", "accepted"),
    [
        pytest.param(None, True, id="intact"),
        pytest.param((5.0, 10.0, 2), True, id="two-ts-packets"),  # about 2 frames: tolerated
        pytest.param((2.0, 8.0, None), False, id="six-seconds"),
    ],
)
def test_normalize_rejects_aac_damaged_inside_the_final_mpegts(
    tmp_path: Path, data_dir: Path, damage: tuple[float, float, int | None] | None, accepted: bool
) -> None:
    sine = "sine=frequency=440:sample_rate=48000:d=10"
    ts = generate(tmp_path / "tone.ts", "-f", "lavfi", "-i", sine, "-c:a", "aac")
    if damage is not None:
        assert zero_aac_payload(ts, *damage) > 0
    if accepted:
        audio = normalize_audio(ts, VIDEO_ID, data_dir=data_dir)
        assert audio.duration_s == pytest.approx(10.0, abs=0.1)
        return

    # FFmpeg's parser lumps the zeroed bytes into one packet: one decode error out of ~190
    # frames, which -max_error_rate allows, and 6 s of silence in a WAV of the right length.
    with pytest.raises(FFmpegOutputError, match="of its audio bytes are not intact AAC frames"):
        normalize_audio(ts, VIDEO_ID, data_dir=data_dir)

    assert normalized_files(data_dir) == []


@pytest.mark.ffmpeg
def test_normalize_rejects_a_short_burst_of_damaged_aac_at_a_low_bitrate(
    tmp_path: Path, data_dir: Path
) -> None:
    # At 16 kbit/s a few hundred zeroed bytes hold several percent of the audio, though no
    # packet FFmpeg makes of them is larger than a valid AAC frame.
    sine = "sine=frequency=440:sample_rate=48000:d=10"
    ts = generate(
        tmp_path / "tone.ts", "-f", "lavfi", "-i", sine, "-ac", "2", "-c:a", "aac", "-b:a", "16k"
    )
    assert zero_aac_payload(ts, 3.0, 3.5) > 0

    with pytest.raises(FFmpegOutputError, match="of its audio bytes are not intact AAC frames"):
        normalize_audio(ts, VIDEO_ID, data_dir=data_dir)


def zero_ts_bytes(ts: Path, from_s: float, to_s: float) -> int:
    """Zero every byte of `ts` from its audio at `from_s` to `to_s`, packet headers included.

    Returns how many bytes were zeroed.
    """
    entries = ("-select_streams", "a:0", "-show_entries", "packet=pts_time,pos")
    listing = json.loads(
        run_command(ffprobe_command(*entries, "-of", "json", ts), timeout_s=60).stdout
    )
    packets = [(float(p["pts_time"]), int(p["pos"])) for p in listing["packets"] if "pos" in p]
    first_s = packets[0][0]
    start = min(pos for pts_s, pos in packets if pts_s >= first_s + from_s)
    end = min(pos for pts_s, pos in packets if pts_s >= first_s + to_s)
    content = bytearray(ts.read_bytes())
    content[start:end] = bytes(end - start)
    ts.write_bytes(content)
    return end - start


@pytest.mark.ffmpeg
def test_mpegts_without_packets_for_seconds_is_rejected_not_padded_with_silence(
    tmp_path: Path, data_dir: Path
) -> None:
    # The demuxer skips the bytes until packets start again: FFmpeg decodes every frame it gets,
    # without an error, and the 6 s gap after them would become silence.
    sine = "sine=frequency=440:sample_rate=48000:d=10"
    ts = generate(tmp_path / "tone.ts", "-f", "lavfi", "-i", sine, "-c:a", "aac")
    assert zero_ts_bytes(ts, 2.0, 8.0) > 0

    with pytest.raises(FFmpegOutputError, match="of its bytes are not intact MPEG-TS packets"):
        normalize_audio(ts, VIDEO_ID, data_dir=data_dir)
    assert normalized_files(data_dir) == []

    downloader = FakeDownloader("mp4", source=ts, duration_s=10.0)
    with pytest.raises(DownloadIntegrityError, match="not intact MPEG-TS packets"):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)
    assert list(raw_audio_dir(data_dir).iterdir()) == []


def group_adts_frames(adts: bytes, blocks: int) -> bytes:
    """Rewrite ADTS frames so that each holds `blocks` raw data blocks behind one header."""
    frames: list[bytes] = []
    position = 0
    while position < len(adts):
        length = (adts[position + 3] & 0x03) << 11 | adts[position + 4] << 3
        length |= adts[position + 5] >> 5
        frames.append(adts[position : position + length])
        position += length
    grouped = bytearray()
    for i in range(0, len(frames), blocks):
        group = frames[i : i + blocks]
        assert all(frame[1] & 0x01 for frame in group)  # 7-byte headers, no CRC
        payload = b"".join(frame[7:] for frame in group)
        length = 7 + len(payload)
        header = bytearray(group[0][:7])
        header[3] = (header[3] & 0xFC) | length >> 11
        header[4] = length >> 3 & 0xFF
        header[5] = (header[5] & 0x1F) | (length & 0x07) << 5
        header[6] = (header[6] & 0xFC) | (len(group) - 1)
        grouped += header + payload
    return bytes(grouped)


@pytest.mark.ffmpeg
@pytest.mark.parametrize("blocks", [2, 4])
def test_normalize_accepts_adts_frames_holding_several_aac_blocks(
    tmp_path: Path, blocks: int
) -> None:
    noise = "anoisesrc=r=48000:d=10:seed=19"
    adts = generate(tmp_path / "noise.aac", "-f", "lavfi", "-i", noise, "-b:a", "256k")
    grouped = tmp_path / f"blocks-{blocks}.aac"
    grouped.write_bytes(group_adts_frames(adts.read_bytes(), blocks))
    wavs = []
    for source, scale in [(adts, 1), (grouped, blocks)]:
        # Each grouped frame lasts `blocks` frames, which -itsscale tells the muxer.
        ts = generate(
            source.with_suffix(".ts"),
            *("-itsscale", str(scale), "-i", source, "-c:a", "copy", "-muxdelay", "0"),
        )
        assert scan_mpegts(ts) == ByteDamage(0.0, 0.0)
        audio = normalize_audio(ts, VIDEO_ID, data_dir=tmp_path / f"data-{scale}")
        assert audio.duration_s == pytest.approx(10.0, abs=0.1)
        wavs.append(audio.path.read_bytes())

    assert wavs[0] == wavs[1]  # decoded alike


@pytest.mark.ffmpeg
def test_normalize_accepts_m2ts(tmp_path: Path, data_dir: Path) -> None:
    # A 4-byte timestamp before each 188-byte packet.
    sine = "sine=frequency=440:sample_rate=48000:d=10"
    m2ts = generate(
        tmp_path / "tone.m2ts",
        *("-f", "lavfi", "-i", sine, "-c:a", "aac", "-f", "mpegts", "-mpegts_m2ts_mode", "1"),
    )

    audio = normalize_audio(m2ts, VIDEO_ID, data_dir=data_dir)

    assert audio.duration_s == pytest.approx(10.0, abs=0.1)


@pytest.mark.ffmpeg
@pytest.mark.parametrize("container", ["mp4", "mpegts"])
def test_normalize_rejects_audio_damaged_inside_instead_of_padding_it_with_silence(
    tmp_path: Path, data_dir: Path, container: str
) -> None:
    tone = generate(
        tmp_path / "tone.mp4",
        *("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10"),
        *("-c:a", "aac", "-movflags", "+faststart"),
    )
    entries = ("-select_streams", "a:0", "-show_entries", "packet=pts_time,pos,size")
    listing = run_command(ffprobe_command(*entries, "-of", "json", tone), timeout_s=60).stdout
    content = bytearray(tone.read_bytes())
    noise = random.Random(19)
    for packet in json.loads(listing)["packets"]:
        if 2 <= float(packet["pts_time"]) < 8:  # overwrite the audio data of seconds 2 to 8
            start, size = int(packet["pos"]), int(packet["size"])
            # Random bytes, not zeros: some FFmpeg builds (6.1) decode an all-zero AAC packet
            # as valid silence, which is indistinguishable from a quiet stream.
            content[start : start + size] = noise.randbytes(size)
    damaged = tmp_path / "damaged.mp4"
    damaged.write_bytes(content)
    if container == "mpegts":
        damaged = generate(tmp_path / "damaged.ts", "-i", damaged, "-c:a", "copy")

    # FFmpeg alone exits with 0 and the 6 s become silence (FFmpeg 6.1 even with
    # -max_error_rate); the WAV still has the right length.
    with pytest.raises(FFmpegOutputError, match="could not be decoded"):
        normalize_audio(damaged, VIDEO_ID, data_dir=data_dir)

    assert normalized_files(data_dir) == []


@pytest.mark.ffmpeg
def test_normalize_joins_mpegts_whose_timestamps_reset(tmp_path: Path, data_dir: Path) -> None:
    # Like HLS segments across an EXT-X-DISCONTINUITY: two 4 s recordings, each with
    # timestamps from the start, one after the other.
    parts = [
        generate(tmp_path / f"part{hz}.ts", "-f", "lavfi", "-i", f"sine={hz}:d=4", "-c:a", "aac")
        for hz in (440, 880)
    ]
    joined = tmp_path / "joined.ts"
    joined.write_bytes(b"".join(part.read_bytes() for part in parts))

    audio = normalize_audio(joined, VIDEO_ID, data_dir=data_dir)

    assert audio.duration_s == pytest.approx(8.0, abs=0.1)


@pytest.mark.ffmpeg
def test_long_gap_in_mpegts_is_kept_as_silence(tmp_path: Path, data_dir: Path) -> None:
    # 24 s with a beep at 22.5 s; packets between 2 s and 22 s are dropped but the timestamps
    # kept. By default FFmpeg joins MPEG-TS timestamp jumps of more than 10 s.
    gap = generate(
        tmp_path / "gap.ts",
        *("-f", "lavfi", "-i", beep(22.5, 24), "-af", "aselect='not(between(t,2,22))'"),
        *("-c:a", "aac"),
    )
    downloader = FakeDownloader("mp4", source=gap, duration_s=24.0)

    path = download_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)
    audio = normalize_audio(path, VIDEO_ID, data_dir=data_dir)

    assert audio.duration_s == pytest.approx(24.0, abs=0.1)
    assert first_loud_sample_s(audio.path) == pytest.approx(22.5, abs=0.05)


def test_prepare_downloads_then_normalizes(
    make_test_media: Callable[..., Path], data_dir: Path
) -> None:
    source = make_test_media("tone.m4a", video_size=None)
    downloader = FakeDownloader("m4a", source=source, duration_s=1.0)

    audio = prepare_vod_audio(VIDEO_ID, data_dir=data_dir, downloader=downloader)

    assert (raw_audio_dir(data_dir) / f"{VIDEO_ID}.m4a").is_file()
    assert audio.path == normalized_audio_path(data_dir, VIDEO_ID)
    assert audio.duration_s == pytest.approx(1.0, abs=0.05)


def test_prepare_checks_a_new_download_once_and_an_earlier_one_again(data_dir: Path) -> None:
    runner = downloaded_probe()
    runner.output_probe = probe_output(duration_s=4.0)

    def prepare() -> list[str]:
        runner.commands.clear()
        prepare_vod_audio(VIDEO_ID, data_dir=data_dir, downloader=FakeDownloader(), runner=runner)
        args = [arg for command in runner.commands for arg in command.args]
        return [arg for arg in args if arg in ("-count_frames", "-progress")]

    assert sorted(prepare()) == ["-count_frames", "-progress"]
    # A file left by an earlier run may have been changed since.
    assert sorted(prepare()) == ["-count_frames", "-progress"]


def test_the_audio_checks_never_keep_the_app_from_closing(source: Path, data_dir: Path) -> None:
    daemons: set[bool] = set()
    fake = FakeFFmpeg()

    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if {"-count_frames", "-progress"} & set(command.args):
            daemons.add(threading.current_thread().daemon)
        return fake(command, timeout_s=timeout_s)

    normalize_audio(source, VIDEO_ID, data_dir=data_dir, runner=runner)

    assert daemons == {True}  # Python waits for any other thread when it exits


# --- Live --------------------------------------------------------------------------------------

LIVE_VOD_ENV = "AUTOCLIPPER_LIVE_AUDIO_VOD_ID"


@pytest.mark.live
def test_live_download_and_normalize_a_real_vod(tmp_path: Path) -> None:
    """Download and normalize one real, public, short VOD.

    Run with ``-m live`` and a short public VOD's ID in ``AUTOCLIPPER_LIVE_AUDIO_VOD_ID``. It
    downloads the whole VOD's audio into ``tmp_path``, so pick a VOD of a few minutes.
    """
    video_id = os.environ.get(LIVE_VOD_ENV, "").strip()
    if not video_id:
        pytest.skip(f"set {LIVE_VOD_ENV} to a short public VOD's ID to run this test")

    audio = prepare_vod_audio(video_id, data_dir=tmp_path / "data")

    assert audio.duration_s > 0


# --- Video segments (#46) ------------------------------------------------------------------------


class FakeVideoTool:
    """Plays TwitchDownloaderCLI videodownload: records each command, copies `source` to the
    command's ``-o`` path, and can be told to fail. Every other command (the probes and
    duration reads) runs for real, so the checks exercise the actual FFmpeg."""

    def __init__(self, source: Path, *, error: Exception | None = None) -> None:
        self.source = source
        self.error = error
        self.commands: list[FFmpegCommand] = []
        self.timeouts: list[float] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if "videodownload" not in command.args:
            return run_subprocess(command, timeout_s=timeout_s)
        self.commands.append(command)
        self.timeouts.append(timeout_s)
        if self.error is not None:
            raise self.error
        args = list(command.args)
        output = Path(args[args.index("-o") + 1])
        shutil.copyfile(self.source, output)
        return CommandResult(0)


@pytest.fixture
def video_tool_binary(tmp_path: Path) -> Path:
    """A fake TwitchDownloaderCLI on PATH (shutil.which needs the execute bit on POSIX)."""
    name = "TwitchDownloaderCLI.exe" if sys.platform == "win32" else "TwitchDownloaderCLI"
    binary = tmp_path / "bin" / name
    binary.parent.mkdir(exist_ok=True)
    binary.write_bytes(b"")
    binary.chmod(0o755)
    return binary


def test_the_videodownload_command(tmp_path: Path) -> None:
    """One segment's command: the tool, the VOD, TimeSpans, overwrite and the output."""
    binary = tmp_path / "TwitchDownloaderCLI.exe"
    output = tmp_path / "segment.mp4"

    command = build_videodownload_command(binary, VIDEO_ID, output, begin_s=50, end_s=3660)

    assert list(command.args) == [
        str(binary),
        "videodownload",
        "--id",
        VIDEO_ID,
        # The pinned 1.56.5 release names them --beginning/--ending (VideoDownloadArgs.cs).
        "--beginning",
        "00:00:50",
        "--ending",
        "01:01:00",
        "--collision",
        "Overwrite",
        "-o",
        str(output),
    ]
    with pytest.raises(ValueError, match="digits"):
        build_videodownload_command(binary, "v123", output, begin_s=0, end_s=10)
    with pytest.raises(ValueError, match="range"):
        build_videodownload_command(binary, VIDEO_ID, output, begin_s=10, end_s=10)


def test_a_segment_range_is_validated_before_anything_is_run(
    tmp_path: Path, video_tool_binary: Path
) -> None:
    tool = FakeVideoTool(tmp_path / "vod.mp4")

    for begin, end in ((60.0, 50.0), (-1.0, 50.0), (100.2, 100.4)):  # reversed, negative,
        # and one that rounds to empty whole seconds
        with pytest.raises(ValueError, match="segment range"):
            download_video_segment(
                VIDEO_ID, begin_s=begin, end_s=end, output_dir=tmp_path, runner=tool
            )
    with pytest.raises(InvalidVideoIdError):
        download_video_segment(
            "not-a-vod", begin_s=0.0, end_s=10.0, output_dir=tmp_path, runner=tool
        )
    assert tool.commands == []


def test_a_segment_of_a_youtube_video_is_refused(tmp_path: Path) -> None:
    tool = FakeVideoTool(tmp_path / "vod.mp4")

    with pytest.raises(InvalidVideoIdError, match="isn't a Twitch video ID"):
        download_video_segment(
            "yt-AbCdEfGhIjK", begin_s=0.0, end_s=10.0, output_dir=tmp_path / "out", runner=tool
        )

    assert tool.commands == []
    assert not (tmp_path / "out").exists()


def test_a_video_tool_that_writes_no_file_is_a_tool_error(
    tmp_path: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    def writes_nothing(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(0)

    with pytest.raises(DownloadToolError, match="exited successfully but wrote no file"):
        download_video_segment(
            VIDEO_ID, begin_s=0.0, end_s=10.0, output_dir=tmp_path / "out", runner=writes_nothing
        )


def test_a_missing_video_tool_explains_how_to_install_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without TwitchDownloaderCLI on PATH the fetch says so, as the chat download does."""
    empty_path = tmp_path / "empty"  # a directory without the binary
    empty_path.mkdir()
    monkeypatch.setenv("PATH", str(empty_path))

    with pytest.raises(DownloadToolError, match="TwitchDownloaderCLI"):
        download_video_segment(
            VIDEO_ID,
            begin_s=0.0,
            end_s=10.0,
            output_dir=tmp_path / "out",
            runner=FakeVideoTool(tmp_path / "vod.mp4"),
        )


@pytest.mark.ffmpeg
def test_a_video_segment_is_downloaded_named_and_cached(
    data_dir: Path, make_test_media: Callable[..., Path], video_tool_binary: Path
) -> None:
    """The tool's MP4 is verified, renamed by range, and a second call reuses it (#46)."""
    video = make_test_media("vod.mp4", duration_s=20.0)
    tool = FakeVideoTool(video)
    directory = raw_video_dir(data_dir) / VIDEO_ID

    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
        segment = download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    (command,) = tool.commands
    assert command.args[command.args.index("--beginning") + 1] == "00:00:50"
    assert command.args[command.args.index("--ending") + 1] == "00:01:00"
    assert segment.path == directory / "segment-50-60.mp4"
    assert segment.begin_s == 50.0  # the file's own time 0 is VOD time 50
    assert segment.end_s == pytest.approx(70.0, abs=0.5)  # 50 + the probed 20 s

    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
        again = download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )
    assert again == segment
    assert len(tool.commands) == 1  # the cached file was reused
    assert sorted(p.name for p in directory.iterdir()) == ["segment-50-60.mp4"]


@pytest.mark.ffmpeg
def test_staging_files_never_pass_as_complete_downloads(
    data_dir: Path, make_test_media: Callable[..., Path], video_tool_binary: Path
) -> None:
    """An interrupted download's staging file and checkpoint don't shadow a fresh fetch; the
    tool runs again and only its verified output is kept (#46)."""
    video = make_test_media("vod.mp4", duration_s=20.0)
    tool = FakeVideoTool(video)
    directory = raw_video_dir(data_dir) / VIDEO_ID
    directory.mkdir(parents=True)
    (directory / "segment-50-60.download.mp4").write_bytes(b"half a download")
    (directory / "segment-50-60.download.mp4.ytdl").write_bytes(b"{}")

    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
        segment = download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    assert len(tool.commands) == 1  # the staging file was not mistaken for a complete one
    assert segment.path == directory / "segment-50-60.mp4"
    assert segment.path.read_bytes() == video.read_bytes()
    # The planted checkpoint is inert test junk; only the verified file is served.


@pytest.mark.ffmpeg
def test_a_failing_video_tool_is_a_download_tool_error(
    data_dir: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.ffmpeg import FFmpegCommand as _Command
    from autoclipper.ffmpeg import FFmpegExitError

    tool = FakeVideoTool(
        data_dir / "vod.mp4",
        error=FFmpegExitError(_Command(("tool",)), 1, b"the VOD's video is gone"),
    )
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with pytest.raises(DownloadToolError, match="video download failed"):
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    assert not directory.exists() or not any(directory.iterdir())


@pytest.mark.ffmpeg
def test_a_segment_that_ignores_the_range_is_rejected(
    data_dir: Path,
    make_test_media: Callable[..., Path],
    video_tool_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A file far longer than the range means the range was ignored: its VOD time would be
    unknown, so it is deleted instead of kept (#46)."""
    video = make_test_media("vod.mp4", duration_s=60.0)
    tool = FakeVideoTool(video)
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with pytest.raises(DownloadIntegrityError, match="range looks ignored"):
        download_video_segment(
            VIDEO_ID, begin_s=100.0, end_s=110.0, output_dir=directory, runner=tool
        )

    assert not any(directory.iterdir())  # the staging file was cleaned up


@pytest.mark.ffmpeg
def test_a_segment_far_shorter_than_requested_is_rejected(
    data_dir: Path,
    make_test_media: Callable[..., Path],
    video_tool_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    video = make_test_media("vod.mp4", duration_s=12.0)
    tool = FakeVideoTool(video)
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with pytest.raises(DownloadIntegrityError, match="plays for only"):
        download_video_segment(
            VIDEO_ID, begin_s=100.0, end_s=160.0, output_dir=directory, runner=tool
        )

    assert not any(directory.iterdir())


@pytest.mark.parametrize(
    ("stdout", "stderr", "expected"),
    [
        pytest.param(
            b"[ERROR] - Invalid VOD, deleted/expired VOD possibly?\n",
            b"",
            VodNotFoundByToolError,
            id="tool-invalid-vod-is-not-proof",
        ),
        pytest.param(
            b"",
            b"Unhandled exception. System.NullReferenceException: Invalid VOD, deleted/expired "
            b"VOD possibly?\n   at TwitchDownloaderCore.VideoDownloader.DownloadAsync()\n",
            VodNotFoundByToolError,
            id="tool-crash-invalid-vod-is-not-proof",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Response status code does not indicate "
            b"success: 404 (Not Found).\n",
            VodUnavailableError,
            id="http-404-stderr",
        ),
        pytest.param(
            b"",
            b"HTTP Error 410 (Gone): this video is no longer available\n",
            VodUnavailableError,
            id="http-410-stderr",
        ),
        pytest.param(
            b"[ERROR] - Unable to get video playlist. You may need an OAuth token if this is a "
            b"sub-only VOD.\n",
            b"",
            VodAccessRestrictedError,
            id="sub-only-stdout",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Response status code does not indicate "
            b"success: 403 (Forbidden).\n",
            VodAccessRestrictedError,
            id="http-403-stderr",
        ),
        pytest.param(
            b"",
            b"Unhandled exception. System.AggregateException: One or more errors occurred. "
            b"(Insufficient access to VOD, OAuth may be required.)\n"
            b" ---> System.NullReferenceException: Insufficient access to VOD, OAuth may be "
            b"required.\n   at TwitchDownloaderCore.VideoDownloader.GetQualityPlaylist()\n",
            VodAccessRestrictedError,
            id="twitchdownloader-insufficient-access-stderr",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Response status code does not indicate "
            b"success: 403 (Forbidden).\n"
            b"   at TwitchDownloaderCore.Tools.DownloadTools.DownloadFileAsync()\n"
            b"   at TwitchDownloaderCore.VideoDownloader.DownloadVideoPartAsync()\n",
            DownloadNetworkError,
            id="fragment-403-stays-retryable",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Response status code does not indicate "
            b"success: 403 (Forbidden).\n"
            b"   at TwitchDownloaderCore.VideoDownloader.GetQualityPlaylist()\n",
            VodAccessRestrictedError,
            id="vod-403-is-restricted",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Response status code does not indicate "
            b"success: 404 (Not Found).\n"
            b"   at TwitchDownloaderCore.Tools.DownloadTools.DownloadFileAsync()\n"
            b"   at TwitchDownloaderCore.VideoDownloader.GetHeaderFile()\n",
            DownloadNetworkError,
            id="fragment-404-stays-retryable",
        ),
        pytest.param(
            b"",
            b"System.IO.DirectoryNotFoundException: The directory does not exist.\n",
            DownloadToolError,
            id="local-directory-not-found-stays-tool-error",
        ),
        pytest.param(
            b"",
            b"Error: vod_manifest_restricted (subscriber-only)\n",
            VodAccessRestrictedError,
            id="manifest-restricted-stderr",
        ),
        pytest.param(
            b"",
            b"Unable to find FFmpeg on PATH; install FFmpeg to finalize downloads\n",
            MissingDownloadToolError,
            id="missing-ffmpeg-stderr",
        ),
        pytest.param(
            b"",
            b"System.Net.Http.HttpRequestException: Connection reset by peer\n",
            DownloadNetworkError,
            id="connection-reset-stderr",
        ),
    ],
)
def test_video_segment_classifies_permanent_refusals_missing_tools_and_network_errors(
    data_dir: Path,
    video_tool_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
    stdout: bytes,
    stderr: bytes,
    expected: type[AudioDownloadError],
) -> None:
    """TwitchDownloaderCLI exit output on stdout or stderr is classified into permanent VOD
    refusals, actionable missing-tool errors, or retryable network errors."""

    def failing_runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(1, stdout=stdout, stderr=stderr)

    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with pytest.raises(expected) as caught:
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=failing_runner
        )
    if expected is MissingDownloadToolError:
        assert isinstance(caught.value, MissingDownloadToolError)
        assert caught.value.tool == "ffmpeg"
        assert "yt-dlp" not in str(caught.value)
    assert not any(directory.iterdir())


_INVALID_VOD_CRASH = (
    b"Unhandled exception. System.NullReferenceException: Invalid VOD, deleted/expired VOD "
    b"possibly?\n   at TwitchDownloaderCore.VideoDownloader.DownloadAsync()\n"
)


class FlakyVideoTool(FakeVideoTool):
    """`FakeVideoTool` whose first `failures` videodownload runs end like the tool's crash."""

    def __init__(self, source: Path, *, failures: int, stderr: bytes = _INVALID_VOD_CRASH) -> None:
        super().__init__(source)
        self.failures = failures
        self.stderr = stderr

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if "videodownload" in command.args and self.failures > 0:
            self.failures -= 1
            self.commands.append(command)
            return CommandResult(3762504530 & 0x7FFFFFFF, stderr=self.stderr)
        return super().__call__(command, timeout_s=timeout_s)


@pytest.mark.ffmpeg
def test_a_tool_crash_is_tried_again_and_the_segment_arrives(
    data_dir: Path,
    make_test_media: Callable[..., Path],
    video_tool_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The final QA's failure: the tool crashed with "Invalid VOD" for a VOD that exists, then
    worked again. Two failed tries are retried after a short wait and the third one lands."""
    waits: list[float] = []
    monkeypatch.setattr(
        "autoclipper.ingest.media._wait", lambda seconds, stop: bool(waits.append(seconds))
    )
    video = make_test_media("vod.mp4", duration_s=10.0)
    tool = FlakyVideoTool(video, failures=2)
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with caplog.at_level(logging.WARNING, logger="autoclipper.ingest.media"):
        segment = download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    assert len(tool.commands) == 3
    assert waits == [2.0, 5.0]
    assert segment.path.is_file()
    tries = [r.getMessage() for r in caplog.records if "download try" in r.getMessage()]
    assert len(tries) == 2
    assert "try 1 failed" in tries[0]
    assert "VodNotFoundByToolError" in tries[0]


def test_a_tool_that_keeps_failing_gives_up_after_three_tries(
    data_dir: Path, video_tool_binary: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = FlakyVideoTool(tmp_path / "unused.mp4", failures=10)
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    with pytest.raises(VodNotFoundByToolError) as caught:
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    assert len(tool.commands) == 3
    # A failed fetch to try again later, not a VOD that is gone.
    assert isinstance(caught.value, DownloadToolError)
    assert not isinstance(caught.value, VodUnavailableError)
    assert not any(directory.iterdir())


@pytest.mark.parametrize(
    "error",
    [
        pytest.param(
            FFmpegTimeoutError(FFmpegCommand(("TwitchDownloaderCLI", "videodownload")), 60.0, b""),
            id="timeout",
        ),
        pytest.param(None, id="subscriber-only"),
    ],
)
def test_a_timeout_or_a_refusal_is_not_tried_again(
    data_dir: Path,
    video_tool_binary: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception | None,
) -> None:
    """A timeout already used its whole limit, and Twitch refusing the VOD won't change."""
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
    directory = raw_video_dir(data_dir) / VIDEO_ID
    if error is not None:
        tool: FakeVideoTool = FakeVideoTool(tmp_path / "unused.mp4", error=error)
        expected: type[AudioDownloadError] = DownloadNetworkError
    else:
        tool = FlakyVideoTool(
            tmp_path / "unused.mp4",
            failures=10,
            stderr=b"Insufficient access to VOD, OAuth may be required.\n",
        )
        expected = VodAccessRestrictedError

    with pytest.raises(expected):
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=tool
        )

    assert len(tool.commands) == 1


def test_missing_video_tool_raises_actionable_missing_tool_error_not_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Missing TwitchDownloaderCLI or FFmpegNotFoundError keeps install guidance and never
    masquerades as a deleted VOD or a yt-dlp error."""
    empty_path = tmp_path / "empty"
    empty_path.mkdir()
    monkeypatch.setenv("PATH", str(empty_path))

    with pytest.raises(MissingDownloadToolError) as caught:
        download_video_segment(
            VIDEO_ID,
            begin_s=0.0,
            end_s=10.0,
            output_dir=tmp_path / "out",
            runner=FakeVideoTool(tmp_path / "vod.mp4"),
        )
    assert isinstance(caught.value, DownloadToolError)
    assert not isinstance(caught.value, VodUnavailableError)
    assert caught.value.tool == "TwitchDownloaderCLI"
    assert "TwitchDownloaderCLI" in str(caught.value)
    assert "docs/development/setup.md" in str(caught.value)
    assert "yt-dlp" not in str(caught.value)


def test_video_segment_runner_not_found_and_timeout_are_classified_distinctly(
    data_dir: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """FFmpegNotFoundError from the runner stays a missing-tool error (never VodUnavailableError),
    and FFmpegTimeoutError becomes a retryable DownloadNetworkError."""
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    missing_tool = FakeVideoTool(data_dir / "vod.mp4", error=FFmpegNotFoundError("ffmpeg"))
    with pytest.raises(MissingDownloadToolError) as missing_exc:
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=missing_tool
        )
    assert missing_exc.value.tool == "ffmpeg"
    assert "docs/development/setup.md" in str(missing_exc.value)

    timed_out = FakeVideoTool(
        data_dir / "vod.mp4",
        error=FFmpegTimeoutError(FFmpegCommand(("TwitchDownloaderCLI",)), 120.0, b""),
    )
    with pytest.raises(DownloadNetworkError, match="timed out"):
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=timed_out
        )


def test_video_segment_missing_ffprobe_during_validation_and_cache_hit_raises_missing_tool(
    data_dir: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If ffprobe is missing during segment verification or cache-hit probe, raise
    MissingDownloadToolError and remove any staging file."""
    directory = raw_video_dir(data_dir) / VIDEO_ID
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    def tool_ok_ffprobe_missing(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del timeout_s
        if "videodownload" in command.args:
            output = Path(command.args[command.args.index("-o") + 1])
            output.write_bytes(b"fake-mp4")
            return CommandResult(0)
        raise FFmpegNotFoundError(command.program)

    with pytest.raises(MissingDownloadToolError) as fresh_exc:
        download_video_segment(
            VIDEO_ID,
            begin_s=50.0,
            end_s=60.0,
            output_dir=directory,
            runner=tool_ok_ffprobe_missing,
        )
    assert fresh_exc.value.tool == "ffprobe"
    assert not any(directory.iterdir())  # staging file cleaned up

    cached = directory / "segment-50-60.mp4"
    cached.write_bytes(b"cached-mp4")
    with pytest.raises(MissingDownloadToolError) as cached_exc:
        download_video_segment(
            VIDEO_ID,
            begin_s=50.0,
            end_s=60.0,
            output_dir=directory,
            runner=tool_ok_ffprobe_missing,
        )
    assert cached_exc.value.tool == "ffprobe"


# --- Download progress (#287) ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("status", "fraction"),
    [
        ({"status": "downloading", "fragment_index": 3, "fragment_count": 12}, 0.25),
        # Fragments win over bytes: Twitch's HLS byte totals are estimates.
        (
            {
                "status": "downloading",
                "fragment_index": 6,
                "fragment_count": 12,
                "downloaded_bytes": 1,
                "total_bytes_estimate": 100,
            },
            0.5,
        ),
        ({"status": "downloading", "downloaded_bytes": 30, "total_bytes": 120}, 0.25),
        ({"status": "downloading", "downloaded_bytes": 60, "total_bytes_estimate": 80}, 0.75),
        ({"status": "downloading", "downloaded_bytes": 90, "total_bytes_estimate": 60}, 1.0),
        ({"status": "finished", "downloaded_bytes": 5}, 1.0),
        ({"status": "downloading", "downloaded_bytes": 30}, None),  # no total
        ({"status": "downloading", "fragment_index": 3, "fragment_count": 0}, None),
        ({"status": "downloading", "fragment_index": True, "fragment_count": 2}, None),
        ({"status": "error"}, None),
    ],
)
def test_a_download_fraction_comes_from_fragments_else_bytes(
    status: dict[str, object], fraction: float | None
) -> None:
    assert download_fraction(status) == fraction


def test_progress_is_throttled_rises_only_and_always_ends_at_one() -> None:
    now = [0.0]
    seen: list[float] = []
    throttle = ProgressThrottle(seen.append, interval_s=1.0, step=0.01, clock=lambda: now[0])

    for at, fraction in ((0.0, 0.0), (0.1, 0.005), (0.2, 0.02), (0.3, 0.021), (1.5, 0.022)):
        now[0] = at
        throttle(fraction)
    throttle(0.01)  # never backwards
    throttle(0.022)  # nor the same again
    now[0] = 1.6
    throttle(1.0)  # the end always gets through

    assert seen == [0.0, 0.02, 0.022, 1.0]


def test_progress_from_several_threads_never_goes_backwards() -> None:
    seen: list[float] = []
    reporting, passed = threading.Event(), threading.Event()

    def report(fraction: float) -> None:
        if fraction == 0.5:  # another thread's higher fraction comes in meanwhile
            reporting.set()
            passed.wait(0.3)
        seen.append(fraction)

    throttle = ProgressThrottle(report, interval_s=0.0, step=0.0)
    slow = Thread(target=throttle, args=(0.5,))
    slow.start()
    assert reporting.wait(10)
    throttle(0.6)
    passed.set()
    slow.join(10)

    assert seen == [0.5, 0.6]


def test_a_failing_progress_report_stops_the_reports_not_the_download(
    caplog: pytest.LogCaptureFixture,
) -> None:
    calls: list[float] = []

    def broken(fraction: float) -> None:
        calls.append(fraction)
        raise RuntimeError("the job went away")

    throttle = ProgressThrottle(broken, interval_s=0.0, step=0.0)
    throttle(0.1)
    throttle(0.2)

    assert calls == [0.1]
    assert "progress report failed" in caplog.text


def test_download_audio_hands_its_progress_callback_to_the_downloader(data_dir: Path) -> None:
    seen: list[float] = []

    class Reporting:
        def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
            assert request.on_progress is not None
            request.on_progress(0.5)
            raise RuntimeError("offline")

    with pytest.raises(AudioDownloadError):
        download_audio(VIDEO_ID, data_dir=data_dir, downloader=Reporting(), on_progress=seen.append)

    assert seen == [0.5]
    # The callback isn't part of what makes two requests the same.
    url, out = vod_url(VIDEO_ID), raw_audio_dir(data_dir)
    assert DownloadRequest(url, out, STEM, on_progress=seen.append) == DownloadRequest(
        url, out, STEM
    )


@pytest.mark.ffmpeg
def test_an_hls_download_reports_its_fraction_fragment_by_fragment(
    hls_server: HlsServer, tmp_path: Path
) -> None:
    seen: list[float] = []
    request = DownloadRequest("unused", tmp_path / "out", STEM, on_progress=seen.append)
    request.output_dir.mkdir()

    hls_downloader(hls_server)(request)

    assert seen == sorted(set(seen))  # rising, no repeats
    assert seen[-1] == 1.0
    count = len(hls_server.segments)
    assert {index / count for index in range(1, count)} <= set(seen)


def test_a_stopping_server_starts_no_further_segment_try(
    data_dir: Path, video_tool_binary: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The wait between tries ends when the caller's stop is set, with no further tool run."""
    from autoclipper.ingest import media as media_module

    monkeypatch.setattr(media_module, "_wait", media_module.wait_or_stop)  # really wait
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
    tool = FlakyVideoTool(tmp_path / "unused.mp4", failures=10)
    stop = threading.Event()
    timer = threading.Timer(0.2, stop.set)
    timer.start()
    started = time.monotonic()
    try:
        with pytest.raises(VodNotFoundByToolError):
            download_video_segment(
                VIDEO_ID,
                begin_s=50.0,
                end_s=60.0,
                output_dir=raw_video_dir(data_dir) / VIDEO_ID,
                runner=tool,
                stop=stop,
            )
    finally:
        timer.cancel()

    assert len(tool.commands) == 1
    assert time.monotonic() - started < 1.5


@pytest.mark.parametrize(("took_s", "tries"), [(5.0, 3), (120.0, 1)])
def test_only_a_quick_segment_failure_is_tried_again(
    data_dir: Path,
    video_tool_binary: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    took_s: float,
    tries: int,
) -> None:
    from autoclipper.ingest import media as media_module

    clock = [1000.0]
    monkeypatch.setattr(media_module, "_monotonic", lambda: clock[0])
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
    tool = FlakyVideoTool(tmp_path / "unused.mp4", failures=10)
    real_call = tool.__call__

    def slow(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        clock[0] += took_s
        return real_call(command, timeout_s=timeout_s)

    with pytest.raises(VodNotFoundByToolError):
        download_video_segment(
            VIDEO_ID,
            begin_s=50.0,
            end_s=60.0,
            output_dir=raw_video_dir(data_dir) / VIDEO_ID,
            runner=slow,
        )

    assert len(tool.commands) == tries


# --- Coverage edge cases -------------------------------------------------------------------------


def test_classify_video_download_error_keeps_a_missing_tool_error_unchanged() -> None:
    error = MissingDownloadToolError(VIDEO_ID, "no tool", tool="TwitchDownloaderCLI")

    assert classify_video_download_error(error, VIDEO_ID) is error


def test_classify_video_download_error_recognizes_a_missing_twitchdownloader() -> None:
    classified = classify_video_download_error(
        RuntimeError("failed"), VIDEO_ID, stdout="TwitchDownloaderCLI was not found on PATH"
    )

    assert isinstance(classified, MissingDownloadToolError)
    assert classified.tool == "TwitchDownloaderCLI"


def test_youtube_ytdlp_options_without_settings_keeps_the_default_cache(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import autoclipper.config as config_module
    from autoclipper.tools import discovery

    monkeypatch.setattr(discovery, "youtube_runtime", lambda *args, **kwargs: None)

    def no_settings() -> object:
        raise RuntimeError("settings unavailable")

    monkeypatch.setattr(config_module, "get_settings", no_settings)
    with caplog.at_level(logging.DEBUG, logger="autoclipper.ingest.media"):
        options = youtube_ytdlp_options()

    assert "cachedir" not in options
    assert options["remote_components"] == ["ejs:github"]
    runtimes = options["js_runtimes"]
    assert isinstance(runtimes, dict)
    assert set(runtimes) == {"deno", "node"}
    assert "yt-dlp cache stays in its default folder" in caplog.text


def test_ytdlp_logger_sends_info_messages_to_debug(caplog: pytest.LogCaptureFixture) -> None:
    logger = media_module._YtDlpLogger()  # pyright: ignore[reportPrivateUsage]

    with caplog.at_level(logging.DEBUG, logger="autoclipper.ingest.media"):
        logger.info("progress line")

    assert "yt-dlp message=progress line" in caplog.text


def test_ytdlp_downloader_progress_hook_skips_statuses_without_a_fraction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output = tmp_path / f"{STEM}.m4a"
    seen: list[float] = []
    request = DownloadRequest("https://example.invalid/v", tmp_path, STEM, on_progress=seen.append)

    def fake_extract(request: DownloadRequest, options: dict[str, Any]) -> object:
        del request
        hooks = options["progress_hooks"]
        assert isinstance(hooks, list)
        assert hooks
        hooks[-1]({"status": "downloading"})
        hooks[-1]({"status": "finished"})
        output.write_bytes(b"audio")
        return {"requested_downloads": [{"filepath": str(output)}], "duration": 4}

    monkeypatch.setattr(media_module, "_extract", fake_extract)

    media = YtDlpDownloader()(request)

    assert media == DownloadedMedia(output, 4.0)
    assert seen == [1.0]


@pytest.mark.parametrize(
    "result",
    [
        {},
        {"requested_downloads": []},
        {"requested_downloads": [{"filepath": "a"}, {"filepath": "b"}]},
    ],
    ids=["missing", "zero", "two"],
)
def test_ytdlp_downloader_rejects_unexpected_download_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, result: dict[str, object]
) -> None:
    def fake_extract(request: DownloadRequest, options: dict[str, Any]) -> object:
        del request, options
        return result

    monkeypatch.setattr(media_module, "_extract", fake_extract)

    with pytest.raises(RuntimeError, match="expected yt-dlp to report one downloaded file"):
        YtDlpDownloader()(DownloadRequest("https://example.invalid/v", tmp_path, STEM))


@pytest.mark.parametrize(
    "downloads",
    [[None], [{}], [{"filepath": 5}]],
    ids=["item-not-object", "filepath-missing", "filepath-not-string"],
)
def test_ytdlp_downloader_rejects_download_entries_without_a_file_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, downloads: list[object]
) -> None:
    result = {"requested_downloads": downloads}

    def fake_extract(request: DownloadRequest, options: dict[str, Any]) -> object:
        del request, options
        return result

    monkeypatch.setattr(media_module, "_extract", fake_extract)

    with pytest.raises(RuntimeError, match="no file path"):
        YtDlpDownloader()(DownloadRequest("https://example.invalid/v", tmp_path, STEM))


def test_discard_unresumable_partials_ignores_a_missing_directory(tmp_path: Path) -> None:
    missing = tmp_path / "missing"

    media_module._discard_unresumable_partials(missing, STEM)  # pyright: ignore[reportPrivateUsage]

    assert not missing.exists()


def test_delete_staging_files_skips_directories(tmp_path: Path) -> None:
    (tmp_path / f"{STEM}.part").write_bytes(b"partial")
    (tmp_path / f"{STEM}.dir").mkdir()
    (tmp_path / "other.part").write_bytes(b"other")

    media_module._delete_staging_files(tmp_path, STEM)  # pyright: ignore[reportPrivateUsage]

    assert sorted(path.name for path in tmp_path.iterdir()) == [f"{STEM}.dir", "other.part"]


def test_a_broken_configured_ffmpeg_is_a_download_tool_error(
    data_dir: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.tools import discovery

    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])

    def resolve(tool: str, **_kwargs: object) -> discovery.ResolvedTool:
        if tool == "ffmpeg":
            raise discovery.ConfiguredToolError(
                "ffmpeg",
                "AUTOCLIPPER_FFMPEG_PATH",
                Path("bad-ffmpeg"),
                reason="is not executable",
            )
        return discovery.ResolvedTool("twitch_downloader", video_tool_binary, "path")

    monkeypatch.setattr(discovery, "resolve_tool", resolve)
    directory = raw_video_dir(data_dir) / VIDEO_ID

    with pytest.raises(DownloadToolError, match="AUTOCLIPPER_FFMPEG_PATH"):
        download_video_segment(
            VIDEO_ID,
            begin_s=50.0,
            end_s=60.0,
            output_dir=directory,
            runner=FakeVideoTool(data_dir / "vod.mp4"),
        )

    assert not directory.exists()  # the tool is resolved before anything is written


def test_a_segment_ffprobe_failure_is_a_download_integrity_error(
    data_dir: Path, video_tool_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(video_tool_binary.parent) + os.pathsep + os.environ["PATH"])
    directory = raw_video_dir(data_dir) / VIDEO_ID

    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del timeout_s
        if "videodownload" in command.args:
            output = Path(command.args[command.args.index("-o") + 1])
            output.write_bytes(b"fake-segment")
            return CommandResult(0)
        raise FFmpegOutputError("bad probe output")

    with pytest.raises(DownloadIntegrityError, match="FFmpeg can't read it"):
        download_video_segment(
            VIDEO_ID, begin_s=50.0, end_s=60.0, output_dir=directory, runner=runner
        )

    assert not any(directory.iterdir())


def test_segment_problem_requires_video_and_audio_and_reports_damage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "segment.mp4"
    path.write_bytes(b"")
    audio = AudioStream(index=0, codec_name="aac", sample_rate_hz=48_000, channels=2)
    video = VideoStream(index=0, codec_name="h264", width=64, height=36)

    no_video = MediaInfo(path, "mp4", 10.0, (audio,))
    assert (
        media_module._segment_problem(no_video, 10.0, None)  # pyright: ignore[reportPrivateUsage]
        == "segment.mp4 has no video stream"
    )
    no_audio = MediaInfo(path, "mp4", 10.0, (video,))
    assert (
        media_module._segment_problem(no_audio, 10.0, None)  # pyright: ignore[reportPrivateUsage]
        == "segment.mp4 has no audio stream"
    )
    monkeypatch.setattr(media_module, "_byte_damage", lambda info: ByteDamage(0.5, 0.0))
    both = MediaInfo(path, "mp4", 10.0, (video, audio))

    assert (
        media_module._segment_problem(both, 10.0, None)  # pyright: ignore[reportPrivateUsage]
        == "segment.mp4 is damaged: 50.0% of its bytes are not intact MPEG-TS packets"
    )


def test_segment_problem_reports_too_many_undecoded_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "segment.mp4"
    path.write_bytes(b"")
    audio = AudioStream(index=0, codec_name="aac", sample_rate_hz=48_000, channels=2)
    video = VideoStream(index=0, codec_name="h264", width=64, height=36)
    info = MediaInfo(path, "mp4", 10.0, (video, audio))
    monkeypatch.setattr(media_module, "_byte_damage", lambda info: None)
    monkeypatch.setattr(media_module, "_undecoded_fraction", lambda *args, **kwargs: 0.5)

    assert (
        media_module._segment_problem(info, 10.0, None)  # pyright: ignore[reportPrivateUsage]
        == "segment.mp4 is damaged: 50.0% of its audio frames fail to decode"
    )


def test_byte_damage_scans_raw_adts_files(tmp_path: Path) -> None:
    path = tmp_path / "audio.aac"
    path.write_bytes(b"")
    audio = AudioStream(index=0, codec_name="aac", sample_rate_hz=48_000, channels=2)
    info = MediaInfo(path, "aac", 0.0, (audio,))

    assert media_module._byte_damage(info) == ByteDamage(0.0, 0.0)  # pyright: ignore[reportPrivateUsage]


def test_empty_mpegts_file_has_no_damage(tmp_path: Path) -> None:
    path = written(tmp_path, "empty.ts", b"")

    assert scan_mpegts(path) == ByteDamage(0.0, 0.0)


def test_mpegts_packet_whose_adaptation_field_overruns_is_damaged(tmp_path: Path) -> None:
    content = bytearray(mpegts(FRAME * 8, FRAME * 8))
    content[4] = 200  # adaptation_field_length pushes the payload start past the packet

    damage = scan_mpegts(written(tmp_path, "bad-adaptation.ts", bytes(content)))

    assert damage.transport == pytest.approx(188 / len(content))


def test_mpegts_with_only_a_lone_sync_byte_is_all_damaged(tmp_path: Path) -> None:
    path = written(tmp_path, "lone-sync.ts", b"\x47" + bytes(800))

    assert scan_mpegts(path) == ByteDamage(1.0, 0.0)


def test_psi_sections_reject_empty_short_and_other_table_payloads() -> None:
    assert media_module._psi_section(b"", 0) == b""  # pyright: ignore[reportPrivateUsage]
    assert media_module._psi_section(b"\x00", 0) == b""  # pyright: ignore[reportPrivateUsage]
    assert (
        media_module._psi_section(psi(0x02, b""), 0) == b""  # pyright: ignore[reportPrivateUsage]
    )


def test_program_and_stream_map_parsers_handle_missing_entries() -> None:
    network_only = psi(0x00, bytes([0, 0, 0xE0, 0x10]))

    assert media_module._first_program_pid(network_only) is None  # pyright: ignore[reportPrivateUsage]
    assert media_module._adts_stream_pid(psi(0x02, b"")) is None  # pyright: ignore[reportPrivateUsage]


def test_adts_scan_waits_for_a_complete_header_between_batches() -> None:
    scan = media_module._AdtsScan()  # pyright: ignore[reportPrivateUsage]
    data = FRAME * 1400 + b"\xff\xf1"

    scan.feed(data)

    assert scan.finish() == pytest.approx(2 / len(data))


def test_played_duration_requires_ffmpeg_progress_output() -> None:
    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(0, stdout=b"progress=end\n")

    with pytest.raises(FFmpegOutputError, match="no out_time_us"):
        media_module._played_duration_s(Path("segment.ts"), runner)  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize(
    "stdout",
    [
        b"not json",
        b"{}",
        b'{"streams": [{"nb_read_frames": "x", "nb_read_packets": "1"}]}',
    ],
    ids=["not-json", "no-streams", "not-a-number"],
)
def test_undecoded_fraction_requires_frame_and_packet_counts(stdout: bytes) -> None:
    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(0, stdout=stdout)

    with pytest.raises(FFmpegOutputError, match="no frame and packet counts"):
        media_module._undecoded_fraction(Path("audio.ts"), runner, timeout_s=1.0)  # pyright: ignore[reportPrivateUsage]


def test_undecoded_fraction_requires_at_least_one_packet() -> None:
    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(
            0, stdout=b'{"streams": [{"nb_read_frames": "0", "nb_read_packets": "0"}]}'
        )

    with pytest.raises(FFmpegOutputError, match="no audio packets"):
        media_module._undecoded_fraction(Path("audio.ts"), runner, timeout_s=1.0)  # pyright: ignore[reportPrivateUsage]
