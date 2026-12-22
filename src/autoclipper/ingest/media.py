"""Download a Twitch VOD's audio with yt-dlp and normalize it to 16 kHz mono WAV with FFmpeg.

Files live under the data directory (docs/architecture/overview.md §5). Callers pass it in,
normally ``get_settings().data_dir``:

- ``raw/audio/<video_id>.<ext>``: the audio-only stream as downloaded, never edited. The
  extension names the container ffprobe finds: ``ts`` (MPEG-TS) for Twitch's HLS segments,
  otherwise the one yt-dlp reports.
- ``interim/audio/<video_id>.wav``: 16 kHz mono 16-bit PCM for feature extraction.
- ``raw/video/<video_id>/segment-<begin>-<end>.<ext>``: a downloaded video segment of the VOD
  (#46), covering ``[begin, end)`` of VOD time (the file's own time 0 is VOD time ``begin``),
  for the API's preview and export media. Fetched with TwitchDownloaderCLI ``videodownload
  --beginning --ending`` (the pinned tool the chat replay already uses); yt-dlp's
  ``--download-sections`` would need FFmpeg inside yt-dlp, which this package never allows.

Downloading VOD media through yt-dlp is unofficial (docs/data/data-sources.md § 3). Only public
VODs and audio-only formats are downloaded for features: no cookies or login are passed, and
there is no fallback to formats with video. Video segments (#46) do ask for a video format (up
to 1080p) and a time range, again without cookies or login.

A Twitch VOD's audio comes as thousands of fragments; `TWITCH_CONCURRENT_FRAGMENTS` download at
once and join in order, so the file is the same as one at a time (`autoclipper.ingest.hls`).

yt-dlp only downloads: its own FFmpeg use (remuxing, fix-ups, FFmpeg as HLS downloader) is turned
off, so every FFmpeg and FFprobe run goes through `autoclipper.ffmpeg`, with a timeout.

Resuming: yt-dlp downloads to ``<video_id>.download.<ext>`` (with ``.part`` and ``.ytdl`` files
while in progress, which it resumes on the next run). A partial download that can't be resumed
safely is deleted first (`YtDlpDownloader`). A finished download is probed, checked for damaged
bytes and against the duration the source reports, and only then renamed to
``<video_id>.<ext>``. A file with that name is therefore a complete, checked download, and it is
never fetched again. Delete it to download again. Video segments follow the same staging and
checking, and a segment file with its final name is a complete, checked download of that range.

Download failures raise a subclass of `AudioDownloadError`, so the CLI can map them to exit codes
(docs/development/conventions.md §7). yt-dlp has no error codes, so `classify_download_error`
reads its exception types and messages; see that function for the heuristics.

Progress (#287): a `DownloadRequest` may carry an `on_progress` callback, which
`YtDlpDownloader` calls with the fraction downloaded (`download_fraction`: fragments done of
the count for Twitch's HLS, else bytes of the known or estimated total), throttled by
`ProgressThrottle`. The API reports it as the audio stage's ``stage_fraction``.
"""

import contextvars
import gc
import io
import json
import logging
import math
import mmap
import os
import re
import socket
import threading
import time
import traceback
import warnings
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, Protocol

from autoclipper.background import in_background, wait_for_all
from autoclipper.disk_space import check_free_space
from autoclipper.ffmpeg import (
    TIMELINE_AUDIO_FILTER,
    TIMELINE_OPTIONS,
    FFmpegCommand,
    FFmpegError,
    FFmpegExitError,
    FFmpegNotFoundError,
    FFmpegOutputError,
    FFmpegTimeoutError,
    MediaInfo,
    Runner,
    ffmpeg_command,
    ffprobe_command,
    probe,
    run_command,
    run_subprocess,
    says_file_is_bad,
)
from autoclipper.fsutil import replace_with_retry, retry_windows_lock
from autoclipper.ingest.chat import (
    RETRY_WITHIN_S as CHAT_RETRY_WITHIN_S,
)
from autoclipper.ingest.chat import (
    TOOL_NAME as TWITCHDOWNLOADER_TOOL_NAME,
)
from autoclipper.ingest.chat import (
    ChatDownloadError,
    find_twitchdownloader,
    wait_or_stop,
)
from autoclipper.schemas import YOUTUBE_PREFIX, YOUTUBE_VIDEO_ID, is_youtube_video_id

log = logging.getLogger(__name__)

VOD_URL_TEMPLATE: Final = "https://www.twitch.tv/videos/{video_id}"
YOUTUBE_URL_TEMPLATE: Final = "https://www.youtube.com/watch?v={youtube_id}"

# yt-dlp format selector (README "FORMAT SELECTION"): the best audio-only format. Twitch VODs
# normally offer one. There is deliberately no fallback to formats with video (#19 is audio only,
# and data governance asks for minimal downloads): without one, NoAudioOnlyFormatError.
AUDIO_FORMAT_SELECTOR: Final = "bestaudio"
# A YouTube video's audio (#376): AAC in MP4 when offered, so the whole video's file joins it
# without converting (`autoclipper.ingest.youtube.download_youtube_video`).
YOUTUBE_AUDIO_FORMAT_SELECTOR: Final = "bestaudio[ext=m4a]/bestaudio"

# yt-dlp's API defaults to 0 fragment retries (its CLI uses 10); a VOD is thousands of HLS
# fragments, so retry each one with capped exponential backoff (conventions §6).
NETWORK_RETRIES: Final = 10
MAX_RETRY_SLEEP_S: Final = 30.0

# How many of a Twitch VOD's fragments download at once. On pieces of a VOD nobody had fetched
# lately, 1, 4, 8 and 16 at once got 5, 20, 33 and 46 fragments a second: 8 saves about 95 % of
# the time 16 would, with half the connections to Twitch.
TWITCH_CONCURRENT_FRAGMENTS: Final = 8

# A finished download that plays for longer or shorter than the duration the source reports
# (Twitch: whole seconds from the VOD's metadata), by more than the larger of these, is treated
# as damaged, e.g. audio duplicated by a broken resume. Not yet measured on real Twitch VODs;
# adjust if real downloads trip it.
DOWNLOAD_DURATION_TOLERANCE_S: Final = 2.0
DOWNLOAD_DURATION_TOLERANCE_FRACTION: Final = 0.002
# FFmpeg reading a whole file without decoding it (to measure how long it plays): seconds even
# for a long VOD.
READ_CHECK_TIMEOUT_S: Final = 600.0

# The WAV may differ from its source's duration by the larger of these (encoder delay and frame
# rounding are tens of milliseconds); more means part of the source wasn't converted.
NORMALIZED_DURATION_TOLERANCE_S: Final = 0.5
NORMALIZED_DURATION_TOLERANCE_FRACTION: Final = 0.001

# How FFmpeg reads a source's timeline; export reads sources the same way (see
# `autoclipper.ffmpeg.TIMELINE_OPTIONS`), so a time here is the same time in an export.
_TIMELINE_OPTIONS: Final = TIMELINE_OPTIONS

# A download is rejected, and normalizing fails, when more than this fraction of the audio is
# damaged, measured two ways: by frames FFmpeg fails to decode (-max_error_rate; it then exits
# with `_MAX_ERROR_RATE_EXIT_CODE`), and, in MPEG-TS and raw ADTS files, by damaged bytes
# (`_byte_damage`), which FFmpeg drops or lumps together without counting them as failed frames.
# Isolated damaged frames are tolerated (they become silence), but 1 % of a 6-hour VOD is
# already about 3.6 minutes of lost audio, so more means a damaged file, not glitches.
MAX_DECODE_ERROR_RATE: Final = 0.01
_MAX_ERROR_RATE_EXIT_CODE: Final = 69
# FFmpeg 6.1 ignores -max_error_rate for audio (it exits with 0 however many frames fail), so
# failed frames are also counted directly: packets ffprobe reads minus frames it decodes. An
# intact file decodes one frame fewer when its container trims the encoder delay (MP4), so this
# many missing frames are not counted as damage.
_UNDECODED_FRAMES_ALLOWED: Final = 2

# MPEG-TS (ISO/IEC 13818-1) is a run of 188-byte packets, each starting with a sync byte. Some
# variants put a 4-byte timestamp before each packet (M2TS) or 16 parity bytes after it, so the
# layouts are (bytes per packet, where the 188 bytes start in them). A sync byte starts packets
# only if `_TS_SYNC_CONFIRMATIONS` more follow at the same spacing.
_TS_PACKET_BYTES: Final = 188
_TS_LAYOUTS: Final = ((188, 0), (192, 4), (204, 0))
_TS_SYNC: Final = 0x47
_TS_SYNC_CONFIRMATIONS: Final = 3
_PAT_PID: Final = 0
_PES_START: Final = b"\x00\x00\x01"
_ADTS_STREAM_TYPE: Final = 0x0F  # AAC in ADTS frames, in a PMT (ISO/IEC 13818-1 table 2-34)

# ADTS (ISO/IEC 13818-7): each AAC frame starts with a 7-byte header (9 with a CRC) holding a
# 12-bit sync word and the frame's length in bytes, header and all its raw data blocks included.
_ADTS_HEADER_BYTES: Final = 7
# The ADTS check works through its input in pieces of this size.
_ADTS_SCAN_BATCH_BYTES: Final = 1 << 16

# What `normalize_audio` writes.
SAMPLE_RATE_HZ: Final = 16_000
CHANNELS: Final = 1
CODEC: Final = "pcm_s16le"

# Disk-space estimates before writing media (`autoclipper.disk_space`). An audio-only stream is
# at most about 256 kbit/s; the normalized WAV (16 kHz mono 16-bit PCM) is 32,000 B/s, and both
# files exist together while normalizing.
AUDIO_BYTES_PER_S: Final = 32_000
WAV_BYTES_PER_S: Final = SAMPLE_RATE_HZ * CHANNELS * 2
AUDIO_UNKNOWN_DURATION_BYTES: Final = 1024 * 1024 * 1024
# A 1080p H.264 video segment is at most about 12 Mbit/s.
VIDEO_SEGMENT_BYTES_PER_S: Final = 1_500_000

# Decoding and resampling run far faster than real time; an hour covers multi-day VODs on slow
# machines.
NORMALIZE_TIMEOUT_S: Final = 3600.0

# yt-dlp's file name (without extension) while a download is incomplete.
_STAGING_SUFFIX: Final = ".download"

# The keys in a ``.ytdl`` checkpoint's ``extra_state`` that say how many bytes of the ``.part``
# file it covers and which fragment that was written for (`autoclipper.ingest.hls`). An earlier
# version of the app moves the checkpoint's own fragment on but keeps these as they were.
PART_BYTES: Final = "part_bytes"
PART_FRAGMENT: Final = "part_fragment"

# A download's progress is passed on at most this often, or when it has moved this much (#287);
# yt-dlp calls its hooks for every chunk of every fragment.
PROGRESS_INTERVAL_S: Final = 1.0
PROGRESS_STEP: Final = 0.01

# File extensions for containers whose ffprobe name differs from what yt-dlp reports: Twitch's
# HLS formats say "mp4", but without yt-dlp's FFmpeg remux the file is the MPEG-TS segments.
_CONTAINER_EXTENSIONS: Final = {"mpegts": "ts"}

# Twitch video IDs are decimal digits. Only ASCII digits: `\d` would also accept other scripts'.
_VIDEO_ID: Final = re.compile(r"[0-9]{1,20}")
_EXTENSION: Final = re.compile(r"[A-Za-z0-9]{1,10}")

# Upper bound for yt-dlp's message inside our exception messages.
_MESSAGE_CHARS: Final = 1000


# --- Paths -------------------------------------------------------------------------------------


class InvalidVideoIdError(ValueError):
    """A video ID is neither a Twitch video ID (ASCII digits) nor a YouTube one (``yt-<id>``)."""


def validate_video_id(video_id: str) -> str:
    """Return `video_id` unchanged if it is a video ID, so it is safe in paths and URLs.

    A Twitch VOD's ID is its digits; a YouTube video's is ``yt-`` and its 11-character ID (#376,
    `autoclipper.schemas.YOUTUBE_VIDEO_ID`): letters, digits, ``-`` and ``_`` only.

    Raises:
        InvalidVideoIdError: `video_id` is neither a string of 1 to 20 ASCII digits nor a
            YouTube video ID (so no path separators, dots, ``v`` prefix or whitespace).
    """
    if not isinstance(video_id, str) or (
        _VIDEO_ID.fullmatch(video_id) is None and YOUTUBE_VIDEO_ID.fullmatch(video_id) is None
    ):
        raise InvalidVideoIdError(
            f"invalid video ID {video_id!r}: expected a Twitch video ID (digits, e.g. "
            "'9000000001') or a YouTube one ('yt-' and its 11-character ID)"
        )
    return video_id


# A YouTube ID's path key (#376): `yt-`, the ID in lower case, `-` and 3 hex digits saying which
# of its 11 characters were upper case.
_YOUTUBE_PATH_KEY: Final = re.compile(r"yt-([a-z0-9_-]{11})-([0-9a-f]{3})")


def video_path_key(video_id: str) -> str:
    """The name a video's files go by on disk: safe on case-insensitive file systems (#376).

    A Twitch ID is digits, so it is its own key. YouTube IDs are case-sensitive, and Windows and
    macOS ignore case by default, so two IDs that differ only in case would share files. Their key
    is the ID in lower case plus which characters were upper case (``yt-AbC…`` ->
    ``yt-abc…-005``); `video_id_from_path_key` turns it back.

    Raises:
        InvalidVideoIdError: `video_id` isn't a video ID.
    """
    validate_video_id(video_id)
    if not is_youtube_video_id(video_id):
        return video_id
    youtube = video_id.removeprefix(YOUTUBE_PREFIX)
    upper = sum(1 << i for i, char in enumerate(youtube) if char.isupper())
    return f"{YOUTUBE_PREFIX}{youtube.lower()}-{upper:03x}"


def video_id_from_path_key(key: str) -> str:
    """The video ID a `video_path_key` names.

    Raises:
        InvalidVideoIdError: `key` isn't a path key.
    """
    match = _YOUTUBE_PATH_KEY.fullmatch(key)
    if match is None:
        if _VIDEO_ID.fullmatch(key) is None:
            raise InvalidVideoIdError(f"invalid video path key {key!r}")
        return key
    lower, mask = match.group(1), int(match.group(2), 16)
    youtube = "".join(c.upper() if mask >> i & 1 else c for i, c in enumerate(lower))
    if mask >> len(lower) or video_path_key(f"{YOUTUBE_PREFIX}{youtube}") != key:
        raise InvalidVideoIdError(f"invalid video path key {key!r}")
    return f"{YOUTUBE_PREFIX}{youtube}"


def vod_url(video_id: str) -> str:
    """Return a video's page URL (#376).

    ``https://www.twitch.tv/videos/<id>`` for a Twitch VOD and
    ``https://www.youtube.com/watch?v=<id>`` for a YouTube video.
    """
    validate_video_id(video_id)
    if is_youtube_video_id(video_id):
        return YOUTUBE_URL_TEMPLATE.format(youtube_id=video_id.removeprefix(YOUTUBE_PREFIX))
    return VOD_URL_TEMPLATE.format(video_id=video_id)


def raw_audio_dir(data_dir: Path) -> Path:
    """Return the directory that holds downloaded audio: ``<data_dir>/raw/audio``."""
    return data_dir / "raw" / "audio"


def raw_video_dir(data_dir: Path) -> Path:
    """Return the directory that holds downloaded video segments: ``<data_dir>/raw/video``."""
    return data_dir / "raw" / "video"


def normalized_audio_path(data_dir: Path, video_id: str) -> Path:
    """Where `normalize_audio` writes a VOD's WAV: ``<data_dir>/interim/audio/<key>.wav``."""
    return data_dir / "interim" / "audio" / f"{video_path_key(video_id)}.wav"


# --- Errors ------------------------------------------------------------------------------------


class AudioDownloadError(Exception):
    """Downloading a VOD's audio failed. Base class of the download errors below.

    Attributes:
        video_id: The VOD that could not be downloaded.
    """

    headline: str = "downloading the audio of VOD {video_id} failed"
    video_id: str

    def __init__(self, video_id: str, detail: str) -> None:
        self.video_id = video_id
        detail = " ".join(detail.split())
        if len(detail) > _MESSAGE_CHARS:
            detail = detail[: _MESSAGE_CHARS - 3] + "..."
        super().__init__(f"{self.headline.format(video_id=video_id)}: {detail}")


class VodUnavailableError(AudioDownloadError):
    """The VOD doesn't exist (any more): deleted, expired, unpublished or geo-blocked."""

    headline = (
        "VOD {video_id} is unavailable (deleted, expired, never existed or blocked in this region)"
    )


class VodAccessRestrictedError(AudioDownloadError):
    """The VOD is subscriber-only or needs a login, which AutoClipper never uses."""

    headline = (
        "VOD {video_id} is subscriber-only or requires a login; AutoClipper downloads only "
        "public VODs and passes no login"
    )


class NoAudioOnlyFormatError(AudioDownloadError):
    """The VOD offers no audio-only format; formats with video are never downloaded instead."""

    headline = (
        "VOD {video_id} offers no audio-only format, and AutoClipper doesn't download video "
        "to get the audio"
    )


class DownloadNetworkError(AudioDownloadError):
    """A network request failed after retries. Running again resumes the partial download."""

    headline = "network failure while downloading VOD {video_id}; run again to resume"


class DownloadIntegrityError(AudioDownloadError):
    """The finished download was unreadable, had no audio or had the wrong duration.

    It has been deleted, with any partial files, so running again starts from the beginning.
    """

    headline = (
        "the download of VOD {video_id} was damaged and has been deleted; run again to "
        "download it from the start"
    )


class DownloadToolError(AudioDownloadError):
    """The download tool failed for another reason, e.g. a Twitch change it doesn't handle yet."""

    headline = (
        "yt-dlp could not download VOD {video_id}; if this persists, update it "
        "(uv lock --upgrade-package yt-dlp)"
    )


class VodNotFoundByToolError(DownloadToolError):
    """TwitchDownloaderCLI found no video for the VOD: its "Invalid VOD" answer.

    The tool says "Invalid VOD, deleted/expired VOD possibly?" whenever Twitch answers its
    video query with empty data. Twitch does that for a deleted VOD, but it also did it for a
    while for public VODs that Helix still listed, so the tool's answer alone isn't evidence
    that the VOD is gone: it is a failed fetch, worth trying again, unless Twitch's API
    confirms the VOD doesn't exist.
    """

    headline = (
        "TwitchDownloaderCLI found no video data for VOD {video_id} (its guess is a deleted or "
        "expired VOD, which only Twitch's API can confirm)"
    )


class MissingDownloadToolError(DownloadToolError):
    """A required external download tool (TwitchDownloaderCLI or FFmpeg) is not installed.

    Attributes:
        tool: Name of the missing executable when known (e.g. ``"TwitchDownloaderCLI"`` or
            ``"ffmpeg"``).
    """

    headline = "a required download tool for VOD {video_id} is not installed"
    tool: str | None

    def __init__(self, video_id: str, detail: str, *, tool: str | None = None) -> None:
        self.tool = tool
        super().__init__(video_id, detail)


# Message patterns, checked in this order on the messages of the whole exception chain. The
# phrases are from yt-dlp 2026.08.19 (yt_dlp/extractor/twitch.py, extractor/common.py,
# YoutubeDL.py, downloader/common.py, downloader/fragment.py); yt-dlp may reword them, so
# unmatched errors fall through to DownloadToolError rather than being guessed.
_RESTRICTED: Final = re.compile(
    r"subscriber-only|logged in|registered users|login required"
    r"|vod_manifest_restricted|unauthorized_entitlements"
    # YouTube (#376): private, members-only and age-restricted videos.
    r"|private video|video is private|members[- ]only|join this channel"
    r"|sign in to confirm your age",
    re.IGNORECASE,
)
_UNAVAILABLE: Final = re.compile(
    r"does not exist|has been (?:deleted|removed)|no longer available|video unavailable"
    r"|not available from your location",
    re.IGNORECASE,
)
# YouTube (#376) puts its "Video unavailable" heading over temporary refusals too: a session that
# asked for too many videos (yt-dlp adds the rate-limit advice) or a captcha. A retry later works,
# so these are network errors, checked before `_RESTRICTED` and `_UNAVAILABLE`.
_TEMPORARY_REFUSAL: Final = re.compile(
    r"isn.t available, try again later|rate-limited by youtube|captcha challenge", re.IGNORECASE
)
_NO_AUDIO_FORMAT: Final = re.compile(r"requested format is not available", re.IGNORECASE)
# "[download] Got error: ... Giving up after N retries" is how yt-dlp's downloaders report
# requests that failed on every retry; the HTTP error itself isn't attached.
_NETWORK: Final = re.compile(
    r"unable to download (?:video data|webpage|json metadata|m3u8 information)"
    r"|\[download\] got error|giving up after \d+ retries"
    r"|fragment \d+ not found|content too short|timed out|connection (?:reset|refused|aborted)"
    r"|name resolution|getaddrinfo failed|network is unreachable",
    re.IGNORECASE,
)
_GONE_HTTP_STATUSES: Final = frozenset({404, 410})

# Patterns for TwitchDownloaderCLI 1.56.5 `videodownload` failures (stdout or stderr).
# Missing-tool checks run before refusal checks so "not found on PATH" or missing FFmpeg
# never gets misclassified as a deleted VOD.
_MISSING_TWITCHDOWNLOADER: Final = re.compile(
    r"twitchdownloadercli(?:\.exe)?\s+(?:was\s+)?not\s+found",
    re.IGNORECASE,
)
_MISSING_FFMPEG: Final = re.compile(
    r"unable to find ffmpeg|ffmpeg(?:\.exe)?\s+(?:was\s+)?not\s+found"
    r"|cannot find ffmpeg|could not find ffmpeg|ffmpeg is not (?:installed|available)",
    re.IGNORECASE,
)
_LOCAL_FS_ERROR: Final = re.compile(
    r"DirectoryNotFoundException|FileNotFoundException|System\.IO\.IOException"
    r"|UnauthorizedAccessException|Access to the path .* is denied",
    re.IGNORECASE,
)
_FRAGMENT_DOWNLOAD_CONTEXT: Final = re.compile(
    r"DownloadFileAsync|GetHeaderFile|DownloadVideoPart|DownloadThread"
    r"|fragment\s+\d+|init-0\.mp4|\b\d+\.ts\b",
    re.IGNORECASE,
)
_VIDEO_RESTRICTED: Final = re.compile(
    _RESTRICTED.pattern
    + r"|insufficient\s+access\s+to\s+(?:the\s+)?vod"
    + r"|oauth(?:\s+token)?\s+(?:may\s+be|is)\s+required"
    + r"|sub[- ]?only|subscribers?[- ]?only"
    + r"|requires?\s+(?:a\s+)?subscription|subscription\s+required"
    + r"|need\s+(?:an?\s+)?oauth(?:\s+token)?"
    + r"|only\s+available\s+to\s+subscribers"
    + r"|\bvideo\s+is\s+private\b|\bprivate\s+video\b",
    re.IGNORECASE,
)
_VIDEO_HTTP_FORBIDDEN: Final = re.compile(
    r"response status code does not indicate success:\s*403\b"
    r"|\b(?:http\s+error\s+|status(?:\s+code)?[:\s]+)403\b"
    r"|\b403\s*\(\s*forbidden\s*\)",
    re.IGNORECASE,
)
# TwitchDownloaderCLI 1.56.5's answer when Twitch's video query comes back empty
# (VideoDownloader / ChatDownloader: "Invalid VOD, deleted/expired VOD possibly?"). Not
# evidence on its own (`VodNotFoundByToolError`), so it is checked before `_VIDEO_UNAVAILABLE`.
_TOOL_VOD_NOT_FOUND: Final = re.compile(
    r"invalid\s+vod|deleted/expired\s+vod|expired\s+vod\s+possibly", re.IGNORECASE
)
_VIDEO_UNAVAILABLE: Final = re.compile(
    _UNAVAILABLE.pattern
    + r"|\b(?:vod|video)\s+(?:is\s+)?(?:not\s+found|deleted|expired|unavailable)"
    + r"|unable\s+to\s+(?:get|find)\s+(?:video|vod)\s+info",
    re.IGNORECASE,
)
_VIDEO_HTTP_GONE: Final = re.compile(
    r"response status code does not indicate success:\s*(?:404|410)\b"
    r"|\b(?:http\s+error\s+|status(?:\s+code)?[:\s]+)(?:404|410)\b"
    r"|\b404\s*\(\s*not\s+found\s*\)|\b410\s*\(\s*gone\s*\)",
    re.IGNORECASE,
)
_VIDEO_NETWORK: Final = re.compile(
    _NETWORK.pattern
    + r"|response status code does not indicate success:\s*(?:429|50[234])\b"
    + r"|\b(?:429\s*\(\s*too\s+many\s+requests\s*\)|50[234]\s*\()"
    + r"|unable\s+to\s+connect|no\s+such\s+host\s+is\s+known|temporary\s+failure\s+in\s+name",
    re.IGNORECASE,
)


def classify_video_download_error(
    exc: BaseException, video_id: str, *, stdout: str = ""
) -> AudioDownloadError:
    """Turn a ``TwitchDownloaderCLI videodownload`` failure into a typed `AudioDownloadError`.

    Checked in order so missing tools, local filesystem errors, and fragment-level CDN glitches
    are never misclassified as permanent VOD refusals:

    1. `MissingDownloadToolError`: ``FFmpegNotFoundError`` or tool output stating that
       ``TwitchDownloaderCLI`` or ``ffmpeg`` is not installed.
    2. `DownloadNetworkError`: ``FFmpegTimeoutError`` (timed out and killed).
    3. `DownloadToolError`: local filesystem errors (e.g. ``DirectoryNotFoundException``).
    4. `VodAccessRestrictedError`: subscriber-only, insufficient VOD access / OAuth-required,
       private, or VOD-level HTTP 403 refusal (fragment/part 403s stay retryable as
       `DownloadNetworkError`).
    5. `VodNotFoundByToolError`: the tool's own "Invalid VOD, deleted/expired VOD possibly?",
       which Twitch's empty answers trigger for VODs that exist too: a failed fetch, not proof
       that the VOD is gone (the API service asks Helix before calling it unavailable).
    6. `VodUnavailableError`: deleted, expired or nonexistent VOD in other words, or a
       VOD-level HTTP 404/410 refusal (fragment/header 404s stay retryable as
       `DownloadNetworkError`).
    7. `DownloadNetworkError`: transient network/connectivity, fragment 403/404, or HTTP
       429/502/503/504 failure.
    8. `DownloadToolError`: any other tool failure, e.g. a crash with an unknown message.
    """
    if isinstance(exc, MissingDownloadToolError):
        return exc
    if isinstance(exc, FFmpegNotFoundError):
        return MissingDownloadToolError(video_id, str(exc), tool=exc.program)

    exc_text = str(exc) or type(exc).__name__
    stdout_clean = stdout.strip()
    combined = f"{exc_text}\n{stdout_clean}" if stdout_clean else exc_text
    if isinstance(exc, FFmpegExitError) and not exc.stderr_tail and stdout_clean:
        tail = stdout_clean[-_MESSAGE_CHARS:]
        detail = f"{exc.command.program} exited with code {exc.returncode}: {tail}"
    else:
        detail = exc_text

    if _MISSING_TWITCHDOWNLOADER.search(combined):
        return MissingDownloadToolError(video_id, detail, tool=TWITCHDOWNLOADER_TOOL_NAME)
    if _MISSING_FFMPEG.search(combined):
        return MissingDownloadToolError(video_id, detail, tool="ffmpeg")
    if isinstance(exc, FFmpegTimeoutError):
        return DownloadNetworkError(video_id, f"the video download timed out: {detail}")
    if _LOCAL_FS_ERROR.search(combined):
        return DownloadToolError(video_id, f"the video download failed: {detail}")
    if _VIDEO_RESTRICTED.search(combined):
        return VodAccessRestrictedError(video_id, detail)
    if _TOOL_VOD_NOT_FOUND.search(combined):
        return VodNotFoundByToolError(video_id, detail)
    if _VIDEO_UNAVAILABLE.search(combined):
        return VodUnavailableError(video_id, detail)
    if _VIDEO_HTTP_FORBIDDEN.search(combined):
        if _FRAGMENT_DOWNLOAD_CONTEXT.search(combined):
            return DownloadNetworkError(video_id, detail)
        return VodAccessRestrictedError(video_id, detail)
    if _VIDEO_HTTP_GONE.search(combined):
        if _FRAGMENT_DOWNLOAD_CONTEXT.search(combined):
            return DownloadNetworkError(video_id, detail)
        return VodUnavailableError(video_id, detail)
    if _VIDEO_NETWORK.search(combined):
        return DownloadNetworkError(video_id, detail)
    return DownloadToolError(video_id, f"the video download failed: {detail}")


def classify_download_error(
    exc: BaseException, video_id: str, *, media_gone_is_unavailable: bool = True
) -> AudioDownloadError:
    """Turn an exception raised while downloading into the matching `AudioDownloadError`.

    yt-dlp reports every failure as ``yt_dlp.utils.DownloadError`` and keeps the original
    exception in ``exc_info``, ``cause``, ``__cause__`` or ``__context__``. All of them are
    examined, first matching rule wins:

    0. `DownloadNetworkError`: YouTube refused for now (rate-limited or a captcha), even under
       its "Video unavailable" heading.
    1. `VodAccessRestrictedError`: a message mentions subscriber-only content, logging in or
       Twitch's restriction error codes.
    2. `VodUnavailableError`: a message says the video does not exist, was deleted or is
       geo-blocked; or an exception is a ``GeoRestrictedError``, or an HTTP 404/410 error.
    3. `NoAudioOnlyFormatError`: yt-dlp says the requested format is not available.
    4. `DownloadNetworkError`: an exception is one of yt-dlp's network errors
       (``TransportError``, ``HTTPError`` with another status, ``ContentTooShortError``) or a
       message describes a failed request, retries given up, a timeout or a lost connection.
    5. `DownloadToolError`: anything else (extractor broke, an unexpected exception).

    These are heuristics on yt-dlp's wording, which can change; check them when upgrading.

    Args:
        exc: The exception the downloader raised.
        video_id: The VOD being downloaded, for the error message.
        media_gone_is_unavailable: Whether an HTTP 404/410 means the video is gone. True for
            Twitch, whose media URLs come from the VOD itself. False for YouTube (#377): a 404
            from the media host is a transfer failure, retried by the next run, while YouTube
            refuses a removed video on the watch page with its own wording (rule 2's text).

    Returns:
        The error to raise (from `exc`).
    """
    # Deferred: importing yt-dlp takes about a second.
    from yt_dlp.networking.exceptions import HTTPError, TransportError
    from yt_dlp.utils import ContentTooShortError, GeoRestrictedError

    chain = _exception_chain(exc)
    messages = " | ".join(str(error) for error in chain)
    detail = str(exc) or type(exc).__name__
    if _TEMPORARY_REFUSAL.search(messages):
        return DownloadNetworkError(video_id, detail)
    if _RESTRICTED.search(messages):
        return VodAccessRestrictedError(video_id, detail)
    if _UNAVAILABLE.search(messages) or any(
        isinstance(error, GeoRestrictedError)
        or (
            media_gone_is_unavailable
            and isinstance(error, HTTPError)
            and error.status in _GONE_HTTP_STATUSES
        )
        for error in chain
    ):
        return VodUnavailableError(video_id, detail)
    if _NO_AUDIO_FORMAT.search(messages):
        return NoAudioOnlyFormatError(video_id, detail)
    if _NETWORK.search(messages) or any(
        isinstance(error, TransportError | HTTPError | ContentTooShortError) for error in chain
    ):
        return DownloadNetworkError(video_id, detail)
    return DownloadToolError(video_id, detail)


def _exception_chain(exc: BaseException, limit: int = 20) -> list[BaseException]:
    chain: list[BaseException] = []
    pending: list[BaseException] = [exc]
    while pending and len(chain) < limit:
        current = pending.pop(0)
        if any(current is seen for seen in chain):
            continue
        chain.append(current)
        # yt-dlp's DownloadError and ExtractorError keep the original as a sys.exc_info() tuple.
        exc_info: object = getattr(current, "exc_info", None)
        original = exc_info[1] if isinstance(exc_info, tuple) and len(exc_info) == 3 else None
        linked = (original, getattr(current, "cause", None), current.__cause__, current.__context__)
        pending.extend(error for error in linked if isinstance(error, BaseException))
    return chain


# --- Downloading -------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class DownloadRequest:
    """One download for a `Downloader`.

    Attributes:
        url: The page URL to download from.
        output_dir: The directory to write into.
        stem: The file name without extension; the downloader appends ``.<ext>``. Every file the
            downloader writes, partial ones included, is named ``<stem>.<something>``.
        on_progress: Called with the fraction downloaded so far (0-1) while the download runs,
            when the downloader can tell; None for no reports. A downloader may ignore it.
        format: yt-dlp's format selector; None is `AUDIO_FORMAT_SELECTOR` (audio only). A
            YouTube video's video stream asks for its own (#376).
    """

    url: str
    output_dir: Path
    stem: str
    on_progress: Callable[[float], None] | None = field(default=None, compare=False)
    format: str | None = None


def download_fraction(status: Mapping[str, object]) -> float | None:
    """The fraction of a download done, from one of yt-dlp's progress-hook ``status`` dicts.

    Twitch VODs are HLS: the fragments finished of the playlist's count, which is exact.
    Otherwise the bytes downloaded of the total, or of yt-dlp's estimate of it. None when the
    status says neither (or isn't a download in progress or finished).
    """
    state = status.get("status")
    if state == "finished":
        return 1.0
    if state != "downloading":
        return None

    def number(key: str) -> float | None:
        value = status.get(key)
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        return float(value) if math.isfinite(value) else None

    index, count = number("fragment_index"), number("fragment_count")
    if index is not None and count is not None and count > 0:
        return min(max(index / count, 0.0), 1.0)
    done = number("downloaded_bytes")
    total = number("total_bytes") or number("total_bytes_estimate")
    if done is not None and total is not None and total > 0:
        return min(max(done / total, 0.0), 1.0)
    return None


class ProgressThrottle:
    """Passes rising progress fractions on to `report`, at most about once a `interval_s`.

    A fraction is passed on when it has risen by `step` since the last one passed on, or
    `interval_s` has gone by; 1.0 always is. Fractions that don't rise are dropped. An exception
    `report` raises is logged once and turns reporting off: progress is a nicety, and it must
    never fail the download it describes. Threads may share it: reports go out one at a time.
    """

    def __init__(
        self,
        report: Callable[[float], None],
        *,
        interval_s: float = PROGRESS_INTERVAL_S,
        step: float = PROGRESS_STEP,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._report: Callable[[float], None] | None = report
        self._interval_s = interval_s
        self._step = step
        self._clock = clock
        self._last: float | None = None
        self._last_at = 0.0
        self._lock = threading.Lock()

    def __call__(self, fraction: float) -> None:
        """Pass `fraction` on if it's due."""
        with self._lock:
            self._pass_on(fraction)

    def _pass_on(self, fraction: float) -> None:
        if self._report is None or not math.isfinite(fraction):
            return
        fraction = min(max(fraction, 0.0), 1.0)
        now = self._clock()
        if self._last is not None:
            if fraction <= self._last:
                return
            due = fraction >= 1.0 or fraction - self._last >= self._step
            if not due and now - self._last_at < self._interval_s:
                return
        self._last, self._last_at = fraction, now
        try:
            self._report(fraction)
        except Exception:
            log.warning("progress report failed; no more reports for this download", exc_info=True)
            self._report = None


@dataclass(frozen=True, slots=True)
class VideoSegment:
    """One downloaded video segment of a VOD (#46), for preview and export media.

    Attributes:
        path: The complete, checked MP4/TS file.
        begin_s: The VOD time at the file's own time 0.
        end_s: The VOD time at the end of the file: `begin_s` plus the duration ffprobe reads.
    """

    path: Path
    begin_s: float
    end_s: float


@dataclass(frozen=True, slots=True)
class DownloadedMedia:
    """What a `Downloader` returns.

    Attributes:
        path: The complete file, ``<output_dir>/<stem>.<ext>``.
        duration_s: The media's duration as the source reports it (yt-dlp's ``duration``), in
            seconds, or None if the source doesn't say.
    """

    path: Path
    duration_s: float | None


class Downloader(Protocol):
    """Downloads `request.url` to ``<output_dir>/<stem>.<ext>`` (audio only).

    It continues partial downloads of the same request, and returns only once the file is
    complete. `YtDlpDownloader` is the real implementation; tests pass a fake.
    """

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        """Download and return the complete file."""
        ...


def ytdlp_options(request: DownloadRequest) -> dict[str, object]:
    """Return the yt-dlp options (``YoutubeDL`` params) for `request`.

    Names and meanings are from the ``YoutubeDL`` class docstring and
    ``yt_dlp/downloader/common.py`` / ``fragment.py`` of yt-dlp 2026.08.19 (unchanged in
    2026.11.23). A YouTube page also gets `youtube_ytdlp_options` (#376).
    """
    youtube = _YOUTUBE_HOST.match(request.url) is not None
    return {
        **(youtube_ytdlp_options() if youtube else {}),
        "format": request.format or AUDIO_FORMAT_SELECTOR,
        # The directory goes in `paths`, not in the template, so `%(...)s` in it isn't a field.
        # yt-dlp still expands environment variables in it; YtDlpDownloader rejects those.
        "paths": {"home": str(request.output_dir)},
        "outtmpl": {"default": f"{request.stem}.%(ext)s"},
        # Resume .part files (and HLS progress in .ytdl files) instead of starting over.
        "continuedl": True,
        "nopart": False,
        "retries": NETWORK_RETRIES,
        "fragment_retries": NETWORK_RETRIES,
        # Made safe to stop and resume by `autoclipper.ingest.hls`.
        "concurrent_fragment_downloads": 1 if youtube else TWITCH_CONCURRENT_FRAGMENTS,
        # Fail instead of silently leaving a gap in the audio when a fragment can't be fetched.
        "skip_unavailable_fragments": False,
        "retry_sleep_functions": {
            "http": _retry_sleep_s,
            "fragment": _retry_sleep_s,
            "extractor": _retry_sleep_s,
        },
        # No FFmpeg inside yt-dlp: its own downloaders (not FFmpeg) for every protocol, no
        # fix-up remuxes, and a location without FFmpeg for anything that looks for it
        # (`_no_ffmpeg_location`). FFmpeg runs only through autoclipper.ffmpeg.
        "external_downloader": {"default": "native"},
        "fixup": "never",
        "ffmpeg_location": str(_no_ffmpeg_location(request)),
        "noprogress": True,
        # No ANSI color codes in messages, which end up in logs and exception messages.
        "color": "never",
        "logger": _YtDlpLogger(),
    }


_YOUTUBE_HOST: Final = re.compile(
    r"^https?://(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be)/", re.IGNORECASE
)

YTDLP_CACHE_DIR_NAME: Final = "yt-dlp-cache"
"""Where yt-dlp keeps the YouTube challenge solver script, inside the managed tools folder."""


def youtube_ytdlp_options() -> dict[str, object]:
    """The yt-dlp options reading YouTube needs (#376): a JavaScript runtime and its solver.

    YouTube's pages ask the player's JavaScript to answer challenges before they give out the
    video's streams, so yt-dlp runs it in a JavaScript runtime: Deno from the managed tools
    folder or ``AUTOCLIPPER_DENO_PATH`` (``autoclipper setup-tools`` installs it), else Deno or
    Node.js 22+ on ``PATH``: the one `youtube_runtime` picks, the same one preflight reports.
    The solver script itself isn't in yt-dlp's wheel for every runtime, so its ``ejs:github``
    remote component fetches it once from yt-dlp's GitHub release; yt-dlp checks it against the
    SHA-512 it pins. It is cached in the managed tools folder (`YTDLP_CACHE_DIR_NAME`) when
    that is known.
    """
    from autoclipper.tools.discovery import effective_tools_dir, youtube_runtime

    # The runtime preflight and setup chose (a recent enough Deno, else Node.js 22+); without one,
    # yt-dlp looks for either itself and says what's missing.
    runtime = youtube_runtime()
    runtimes: dict[str, dict[str, str]] = (
        {runtime.name: {"path": str(runtime.path)}}
        if runtime is not None
        else {"deno": {}, "node": {}}
    )
    options: dict[str, object] = {
        "js_runtimes": runtimes,
        "remote_components": ["ejs:github"],
    }
    try:
        from autoclipper.config import get_settings

        tools_dir = effective_tools_dir(get_settings())
        options["cachedir"] = str(tools_dir / YTDLP_CACHE_DIR_NAME)
    except Exception as exc:  # settings unreadable or no home folder: yt-dlp's own cache
        log.debug("yt-dlp cache stays in its default folder: %s", exc)
    return options


def _retry_sleep_s(n: int) -> float:
    # yt-dlp calls this with n = retries so far (0 for the first retry).
    return min(2.0**n, MAX_RETRY_SLEEP_S)


def _no_ffmpeg_location(request: DownloadRequest) -> Path:
    # A path that never exists: yt-dlp then treats FFmpeg as not installed, without running it.
    return request.output_dir / f"{request.stem}.no-ffmpeg"


class _YtDlpLogger:
    """Sends yt-dlp's console output to `logging` instead of stdout/stderr."""

    def debug(self, msg: str) -> None:
        log.debug("yt-dlp message=%s", msg)

    def info(self, msg: str) -> None:
        log.debug("yt-dlp message=%s", msg)

    def warning(self, msg: str) -> None:
        log.warning("yt-dlp warning=%s", msg)

    def error(self, msg: str) -> None:
        # yt-dlp raises the error afterwards, and the caller reports it.
        log.debug("yt-dlp error=%s", msg)


class YtDlpDownloader:
    """The real `Downloader`: yt-dlp's Python API (``yt_dlp.YoutubeDL``).

    Args:
        extra_options: yt-dlp options that override `ytdlp_options`; meant for tests.
    """

    def __init__(self, extra_options: Mapping[str, object] | None = None) -> None:
        self._extra_options = dict(extra_options or {})

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        """Download with yt-dlp; its exceptions propagate unchanged."""
        # yt-dlp passes `paths` through os.path.expandvars, so a directory name such as
        # `$HOME` or `%TEMP%` would send the download elsewhere. This reads no setting.
        home = str(request.output_dir)
        if os.path.expandvars(home) != home:
            raise ValueError(f"yt-dlp would expand environment variables in {home}; rename it")
        _discard_unresumable_partials(request.output_dir, request.stem)
        options = {**ytdlp_options(request), **self._extra_options}
        if request.on_progress is not None:
            throttle = ProgressThrottle(request.on_progress)

            def hook(status: dict[str, object]) -> None:
                fraction = download_fraction(status)
                if fraction is not None:
                    throttle(fraction)

            hooks = options.get("progress_hooks")
            options["progress_hooks"] = [*(hooks if isinstance(hooks, list) else ()), hook]
        try:
            # A copied context keeps the FFmpeg location set in `_extract` inside this call.
            info = contextvars.copy_context().run(_extract, request, options)
        except BaseException as exc:
            release_failed_download(exc, request.output_dir, request.stem)
            raise
        # After post-processing, the final path of each downloaded format is in
        # info["requested_downloads"][i]["filepath"] (YoutubeDL.process_video_result).
        downloads = info.get("requested_downloads") if isinstance(info, dict) else None
        if not isinstance(downloads, list) or len(downloads) != 1:
            raise RuntimeError(f"expected yt-dlp to report one downloaded file, got {downloads!r}")
        filepath = downloads[0].get("filepath") if isinstance(downloads[0], dict) else None
        if not isinstance(filepath, str):
            raise RuntimeError(f"yt-dlp reported no file path for the download: {downloads[0]!r}")
        duration: object = info.get("duration") if isinstance(info, dict) else None
        duration_s = None
        if isinstance(duration, int | float) and not isinstance(duration, bool):
            duration_s = float(duration) if math.isfinite(duration) and duration > 0 else None
        return DownloadedMedia(Path(filepath), duration_s)


def _extract(request: DownloadRequest, options: dict[str, object]) -> object:
    # Deferred: importing yt-dlp takes about a second.
    from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor

    from autoclipper.ingest.hls import HlsYoutubeDL

    # yt-dlp's HLS downloader checks whether FFmpeg is installed by running `ffmpeg -bsfs` and
    # `ffprobe -bsfs` (no timeout). That check ignores the `ffmpeg_location` option (a "Fixme" in
    # yt_dlp/downloader/external.py) and reads this context variable, which yt-dlp's CLI sets
    # for --ffmpeg-location. The ignore: yt-dlp declares it with default None, so Pyright infers
    # ContextVar[None].
    FFmpegPostProcessor._ffmpeg_location.set(str(_no_ffmpeg_location(request)))  # pyright: ignore[reportArgumentType]
    # The ignore: Pyright's bundled yt-dlp stubs (typeshed, 2026.3.17) type params as a
    # TypedDict that disagrees with yt-dlp's docs and source (e.g. `retry_sleep_functions`
    # keys 'http'/'extractor', float delays; a logger needing stdout/stderr methods).
    with HlsYoutubeDL(options) as ydl:  # pyright: ignore[reportArgumentType]
        return ydl.extract_info(request.url, download=True)


def _discard_unresumable_partials(directory: Path, stem: str) -> None:
    """Delete a partial download that yt-dlp would append to instead of resuming.

    yt-dlp 2026.08.19 resumes an HLS download from the fragment number in ``<name>.ytdl``. When
    that file is missing or unreadable but ``<name>.part`` holds data, it starts again from the
    first fragment and appends to the ``.part`` file, duplicating the audio
    (``_prepare_frag_download`` in yt_dlp/downloader/fragment.py). Deleting the partial files
    makes it start clean. A plain HTTP download (which has no ``.ytdl``) then restarts instead
    of resuming; Twitch VODs are HLS.

    A ``.part`` file longer than its checkpoint covers (`PART_BYTES`: the app closed before
    writing the next one) is cut back to it, and a shorter one starts again.

    Fragments that were still downloading (``<name>.part-Frag<n>.part``) are always fetched
    again. One may hold every byte and only lack its final name; yt-dlp would ask for the rest
    of it, and the server's "416 Range Not Satisfiable" would fail this run and every later one.
    """
    if not directory.is_dir():
        return
    # Names first, files second: another download's files come and go in the same folder.
    names = [path.name for path in directory.iterdir()]
    part_name = re.compile(rf"{re.escape(stem)}\.{_EXTENSION.pattern}\.part")
    fragment_name = re.compile(rf"{part_name.pattern}-Frag\d+\.part")
    for unfinished in [directory / name for name in names if fragment_name.fullmatch(name)]:
        retry_windows_lock(lambda path=unfinished: path.unlink(missing_ok=True))
    for part in [directory / name for name in names if part_name.fullmatch(name)]:
        size = part.stat().st_size
        if size == 0:
            continue
        covered = _checkpoint_bytes(part.with_suffix(".ytdl"), size)
        if covered is None or covered > size:
            log.warning("restarting download: partial file has no usable .ytdl path=%s", part)
            _delete_staging_files(directory, stem)
            return
        if covered < size:
            os.truncate(part, covered)


def _checkpoint_bytes(path: Path, part_size: int) -> int | None:
    """How much of a ``.part`` file of `part_size` its checkpoint covers; None if unreadable.

    All of it when the checkpoint doesn't say, or says it for another fragment (yt-dlp's own,
    from an earlier version).
    """
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    # The shape yt-dlp writes: {"downloader": {"current_fragment": {"index": <int>}, ...}}.
    downloader = data.get("downloader") if isinstance(data, dict) else None
    fragment = downloader.get("current_fragment") if isinstance(downloader, dict) else None
    index = fragment.get("index") if isinstance(fragment, dict) else None
    if not isinstance(index, int) or isinstance(index, bool) or index < 0:
        return None
    state = downloader.get("extra_state") if isinstance(downloader, dict) else None
    if not isinstance(state, dict) or state.get(PART_FRAGMENT) != index:
        return part_size
    covered = state.get(PART_BYTES)
    return covered if isinstance(covered, int) else part_size


def _delete_staging_files(directory: Path, stem: str) -> None:
    for path in directory.iterdir():
        if path.name.startswith(f"{stem}.") and path.is_file():
            path.unlink(missing_ok=True)


def release_failed_download(exc: BaseException, directory: Path, stem: str) -> None:
    """Close what a failed yt-dlp call left open on `directory`'s ``<stem>.*`` files.

    When a fragment request fails for good, yt-dlp 2026.08.19 raises without closing its
    ``.part`` stream (the HTTP downloader's error skips the fragment downloader's cleanup) or the
    HTTP error responses it kept for retrying. Both stay open while the exception's traceback is
    referenced, and on Windows an open file can't be renamed or deleted, so a retry would fail
    and a file that must go (a raw chat replay) would stay.

    The ``.part`` stream is closed explicitly. Then the frames in the exception's tracebacks are
    cleared (the traceback keeps file and line numbers) and garbage is collected, which frees the
    rest now instead of whenever the caller drops the exception. Their ResourceWarnings, about
    yt-dlp's leak rather than this code, are ignored while that happens.
    """
    _close_files_left_open(directory, stem)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", ResourceWarning)
        for error in _exception_chain(exc):
            traceback.clear_frames(error.__traceback__)
        gc.collect()


def _close_files_left_open(directory: Path, stem: str) -> None:
    """Close streams yt-dlp left open on this download's staging files.

    The garbage collector's object list finds a stream wherever it is referenced. Outside
    Windows, yt-dlp opens the ``.part`` file with ``os.fdopen`` (``locked_file`` in
    yt_dlp/utils/_utils.py), so the stream's ``name`` is a file descriptor, not a path; such
    streams are matched to the staging files by device and inode instead. Network connections are
    streams with a number for a name too, but not files: they are left to the garbage collector.
    """
    directory = directory.resolve()
    staging = {
        (info.st_dev, info.st_ino)
        for path in (directory.iterdir() if directory.is_dir() else ())
        if path.name.startswith(f"{stem}.") and path.is_file()
        for info in [path.stat()]
    }
    for obj in gc.get_objects():
        if not isinstance(obj, io.IOBase):
            continue
        name = getattr(obj, "name", None)
        try:
            if obj.closed or isinstance(getattr(obj, "raw", obj), socket.SocketIO):
                continue
            if isinstance(name, str):
                ours = Path(name).name.startswith(f"{stem}.") and (
                    Path(name).resolve().parent == directory
                )
            elif isinstance(name, int):
                info = os.fstat(name)
                ours = (info.st_dev, info.st_ino) in staging
            else:
                ours = False
            if ours:
                obj.close()
        except (OSError, ValueError) as exc:
            log.warning("could not close a file yt-dlp left open path=%s error=%s", name, exc)


def audio_download_estimate_bytes(duration_s: float | None) -> int:
    """Estimated room for the downloaded audio and the normalized WAV together."""
    if duration_s is None or duration_s <= 0:
        return AUDIO_UNKNOWN_DURATION_BYTES
    return math.ceil(duration_s * (AUDIO_BYTES_PER_S + WAV_BYTES_PER_S))


def check_audio_download_space(data_dir: Path, duration_s: float | None) -> None:
    """Check the drive has room for a VOD's audio download and its normalized WAV."""
    check_free_space(
        raw_audio_dir(data_dir),
        audio_download_estimate_bytes(duration_s),
        what="download this video's audio",
    )


def _check_wav_space(output: Path, played_s: float) -> None:
    check_free_space(
        output.parent,
        math.ceil(played_s * WAV_BYTES_PER_S),
        what="convert this video's audio",
    )


def download_audio(
    video_id: str,
    *,
    data_dir: Path,
    downloader: Downloader | None = None,
    runner: Runner | None = None,
    on_progress: Callable[[float], None] | None = None,
    duration_s: float | None = None,
) -> Path:
    """Download a VOD's audio to ``<data_dir>/raw/audio/<key>.<ext>``, resuming if needed.

    ``<key>`` is `video_path_key`: the Twitch ID, or a case-safe form of the YouTube one.

    Returns at once if a complete download exists (see the module docstring for how partial and
    complete downloads are told apart). Before downloading, checks that the drive has room for
    the estimated audio download and WAV conversion plus a safety margin
    (`autoclipper.disk_space.InsufficientDiskSpaceError`). A new download is checked before it
    is kept: it must have an audio stream, no more than `MAX_DECODE_ERROR_RATE` of damaged bytes
    (`_byte_damage`) and, when the source reports a duration, play for that long within
    `DOWNLOAD_DURATION_TOLERANCE_S` or `DOWNLOAD_DURATION_TOLERANCE_FRACTION`, whichever is
    larger.

    Args:
        video_id: The Twitch video ID (digits), or a YouTube video's (``yt-<id>``, #376), whose
            audio-only stream is AAC when YouTube offers it (`YOUTUBE_AUDIO_FORMAT_SELECTOR`).
        data_dir: The data directory, normally ``get_settings().data_dir``.
        downloader: Does the download. Defaults to `YtDlpDownloader`; tests pass a fake.
        runner: Executes FFmpeg and FFprobe for the check. Defaults to the real binaries; tests
            pass a fake.
        on_progress: Called with the fraction downloaded while a download runs (#287), as the
            downloader reports it (`DownloadRequest.on_progress`). Not called when the audio is
            already downloaded.
        duration_s: The VOD's length in seconds, for the free-space estimate; None uses a fixed
            fallback estimate.

    Returns:
        The path of the complete download.

    Raises:
        InvalidVideoIdError: `video_id` is not a Twitch video ID. Checked before anything else.
        InsufficientDiskSpaceError: The drive hasn't room for the download and its WAV.
        VodUnavailableError, VodAccessRestrictedError, NoAudioOnlyFormatError,
            DownloadNetworkError, DownloadToolError: The download failed; see
            `classify_download_error`.
        DownloadIntegrityError: The finished download was damaged; it has been deleted.
        AudioDownloadError: More than one complete download exists for the VOD.
        FFmpegError: FFmpeg or FFprobe could not run (not installed, timed out, stopped). The
            finished download is kept, and the next run checks it again.
    """
    path, _ = _download_audio(
        video_id,
        data_dir=data_dir,
        downloader=downloader,
        runner=runner,
        on_progress=on_progress,
        duration_s=duration_s,
    )
    return path


def _download_audio(
    video_id: str,
    *,
    data_dir: Path,
    downloader: Downloader | None,
    runner: Runner | None,
    on_progress: Callable[[float], None] | None,
    duration_s: float | None,
) -> tuple[Path, float | None]:
    """`download_audio`, and how long the file it just checked plays (None for an earlier one)."""
    key = video_path_key(video_id)
    audio_dir = raw_audio_dir(data_dir)
    existing = _complete_downloads(audio_dir, key)
    if len(existing) > 1:
        names = ", ".join(path.name for path in existing)
        raise AudioDownloadError(
            video_id, f"found several downloads in {audio_dir} ({names}); delete all but one"
        )
    if existing:
        log.info("audio already downloaded video_id=%s path=%s", video_id, existing[0])
        return existing[0], None

    check_audio_download_space(data_dir, duration_s)
    audio_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{key}{_STAGING_SUFFIX}"
    request = DownloadRequest(
        vod_url(video_id),
        audio_dir,
        stem,
        on_progress=on_progress,
        format=YOUTUBE_AUDIO_FORMAT_SELECTOR if is_youtube_video_id(video_id) else None,
    )
    download = YtDlpDownloader() if downloader is None else downloader
    log.info("downloading audio video_id=%s url=%s", video_id, request.url)
    try:
        media = download(request)
    except Exception as exc:  # Every downloader failure becomes a typed error (module docs).
        raise classify_download_error(
            exc, video_id, media_gone_is_unavailable=not is_youtube_video_id(video_id)
        ) from exc

    extension = _staged_extension(media.path, audio_dir, stem)
    if extension is None:
        raise DownloadToolError(
            video_id, f"the downloader returned {media.path}, expected an existing {stem}.<ext>"
        )
    played_s = None
    try:
        info = probe(media.path, runner=runner)
        if info.audio_streams:
            # Damage is checked here, not only when normalizing: a kept download is never fetched
            # again, so a damaged one would fail normalization on every later run.
            try:
                played_s = _checked_duration_s(info, runner)
                problem = _download_problem(info, played_s, media.duration_s)
            except _DamagedAudioError as exc:
                problem = f"{info.path.name} is damaged: {exc}"
        else:
            problem = f"{info.path.name} has no audio stream"
    except (FFmpegExitError, FFmpegOutputError) as exc:
        if not says_file_is_bad(exc):
            raise  # the check didn't run to its end: the download is kept for the next run
        _delete_staging_files(audio_dir, stem)
        raise DownloadIntegrityError(video_id, f"FFmpeg can't read it: {exc}") from exc
    if problem is not None:
        _delete_staging_files(audio_dir, stem)
        raise DownloadIntegrityError(video_id, problem)

    final = audio_dir / f"{key}.{_container_extension(info) or extension}"
    replace_with_retry(media.path, final)  # a scanner may hold the new file a moment
    log.info("downloaded audio video_id=%s path=%s", video_id, final)
    return final, played_s


# A segment far shorter than asked for is unusable, and one much longer means the range was
# ignored (the whole VOD would have the wrong time 0 for preview and cuts).
SEGMENT_MIN_PLAYED_FRACTION: Final = 0.25
SEGMENT_MAX_OVERSHOOT_S: Final = 30.0
VIDEO_SEGMENT_TIMEOUT_BASE_S: Final = 120.0
VIDEO_SEGMENT_TIMEOUT_PER_S: Final = 10.0
"""Roughly ten times real time, far more than a healthy download needs."""
VIDEO_SEGMENT_TIMEOUT_CAP_S: Final = 7200.0
VIDEO_SEGMENT_RETRY_DELAYS_S: tuple[float, ...] = (2.0, 5.0)
"""Seconds to wait before each new try of a failed ``videodownload`` (so three tries in all).

Only failures that may pass are tried again (`_worth_retrying`): a tool crash, the tool's
"Invalid VOD" answer for a VOD Twitch still lists (`VodNotFoundByToolError`) and network
errors, and only when the try failed within `chat.RETRY_WITHIN_S` (a minute). A timeout already
took its whole limit, a late failure most of it, and a missing tool or a refusal won't change,
so they fail at once. A segment is about a minute of video, so a render waits at most a few
seconds more. The waits end early, with no further try, when the caller's `stop` is set (the
server is stopping). Read at call time."""

_wait = wait_or_stop
"""How segment downloads wait between tries; tests replace it so they don't wait."""

_monotonic = time.monotonic
"""The clock a try is timed with; tests replace it."""


def _worth_retrying(error: AudioDownloadError, cause: BaseException) -> bool:
    """Whether a failed tool run may work when tried again in a moment."""
    if isinstance(cause, FFmpegTimeoutError):
        return False
    return isinstance(error, DownloadNetworkError | DownloadToolError) and not isinstance(
        error, MissingDownloadToolError
    )


def build_videodownload_command(
    binary: Path,
    video_id: str,
    output_path: Path,
    *,
    begin_s: int,
    end_s: int,
    ffmpeg_path: Path | None = None,
) -> FFmpegCommand:
    """Return the TwitchDownloaderCLI ``videodownload`` argument list for one VOD segment.

    ``--beginning`` and ``--ending`` are TimeSpans (``hh:mm:ss``; the ranges are whole
    seconds; those are the argument names of the pinned 1.56.5 release) and ``--collision
    Overwrite`` keeps the tool from prompting (stdin is closed), like the chat download. When
    ``ffmpeg_path`` is provided, ``--ffmpeg-path`` passes AutoClipper's resolved FFmpeg binary
    so TwitchDownloaderCLI uses the same copy even when FFmpeg is not on ``PATH``. The tool
    writes one MP4 of the VOD's own video and audio.

    Raises:
        ValueError: ``video_id`` is not all digits, or the range isn't ``0 <= begin < end``.
    """
    if not video_id.isdigit():
        raise ValueError(f"video_id must be digits only, got {video_id!r}")
    if not 0 <= begin_s < end_s:
        raise ValueError(f"the segment range must be 0 <= begin < end, got {begin_s}-{end_s}")
    args: list[str] = [
        str(binary),
        "videodownload",
        "--id",
        video_id,
        "--beginning",
        _timespan(begin_s),
        "--ending",
        _timespan(end_s),
        "--collision",
        "Overwrite",
        "-o",
        str(output_path),
    ]
    if ffmpeg_path is not None:
        args.extend(("--ffmpeg-path", str(ffmpeg_path)))
    return FFmpegCommand(tuple(args))


def _timespan(seconds: int) -> str:
    """A TwitchDownloader TimeSpan: ``hh:mm:ss`` (the ranges are whole seconds)."""
    hours, rest = divmod(seconds, 3600)
    minutes, whole = divmod(rest, 60)
    return f"{hours:02d}:{minutes:02d}:{whole:02d}"


def download_video_segment(
    video_id: str,
    *,
    begin_s: float,
    end_s: float,
    output_dir: Path,
    runner: Runner | None = None,
    stop: threading.Event | None = None,
) -> VideoSegment:
    """Download one video segment of a VOD with TwitchDownloaderCLI (#46), to ``<output_dir>``.

    The segment covers ``[begin_s, end_s)`` of VOD time (both finite, ``0 <= begin < end``,
    rounded to whole seconds); the downloaded file's own time 0 is ``begin_s``. Segments are
    cached by range: a complete, checked file for the same range is never fetched again
    (delete it to download again), and the file name carries the range,
    ``segment-<begin>-<end>.<ext>``.

    yt-dlp's ``--download-sections`` can fetch ranges too, but only by running FFmpeg itself
    (docs/data/data-sources.md § 3), which this package forbids: every FFmpeg run goes through
    `autoclipper.ffmpeg`. TwitchDownloaderCLI's ``videodownload``, the pinned tool the chat
    replay already uses, takes ``--beginning``/``--ending`` directly.

    A new download is checked before it is kept, like the audio: it must have a video and an
    audio stream, no more than `MAX_DECODE_ERROR_RATE` of damaged bytes, and play for roughly
    the requested length (a much shorter file is a broken download; a much longer one means
    the range was ignored, so the file's VOD time would be unknown). The returned
    `VideoSegment.end_s` is the *probed* duration, not the requested one, so preview coverage
    and export bounds stay honest.

    A tool run that fails within a minute in a way that may pass (a crash, a network error, the
    tool's "Invalid VOD" answer) is tried again after `VIDEO_SEGMENT_RETRY_DELAYS_S`, unless
    `stop` is set while it waits; each try is logged.

    Args:
        video_id: The Twitch video ID, digits only.
        begin_s: Where the segment starts, in seconds from the VOD's start.
        end_s: Where the segment ends (exclusive), in seconds from the VOD's start.
        output_dir: The segment's directory, normally ``raw_video_dir(data_dir)/<video_id>``.
        runner: Executes TwitchDownloaderCLI, FFmpeg and FFprobe. Defaults to the real
            binaries with timeouts; tests pass a fake.
        stop: Set when the caller is shutting down: no further try starts.

    Returns:
        The complete, checked segment.

    Raises:
        InvalidVideoIdError: `video_id` is not a Twitch video ID. Checked before anything else.
        InsufficientDiskSpaceError: The drive hasn't room for the requested segment.
        ValueError: `begin_s` or `end_s` is not a finite ``0 <= begin < end`` range, or one
            that rounds to empty whole seconds.
        VodUnavailableError, VodAccessRestrictedError: Twitch refused the VOD permanently
            (deleted, expired, nonexistent, subscriber-only or otherwise restricted).
        MissingDownloadToolError: TwitchDownloaderCLI or FFmpeg is not installed on ``PATH``.
        DownloadNetworkError: The video download timed out or failed transiently on the network.
        VodNotFoundByToolError: TwitchDownloaderCLI found no video for the VOD on every try,
            which doesn't prove it is gone (a `DownloadToolError`).
        DownloadToolError: TwitchDownloaderCLI failed for another reason.
        DownloadIntegrityError: The finished segment was damaged or the wrong length; it has
            been deleted.
        FFmpegError: FFprobe or FFmpeg could not run while verifying the segment.
    """
    validate_video_id(video_id)
    if is_youtube_video_id(video_id):
        raise InvalidVideoIdError(f"{video_id!r} isn't a Twitch video ID (digits)")
    if not (math.isfinite(begin_s) and math.isfinite(end_s) and 0.0 <= begin_s < end_s):
        raise ValueError(f"the segment range must be 0 <= begin < end, got {begin_s!r}-{end_s!r}")
    # TwitchDownloader's TimeSpans are whole seconds; the caller's margin (the fetch spans
    # more than the candidate) absorbs the sub-second rounding.
    begin, end = round(begin_s), round(end_s)
    if not begin < end:
        raise ValueError(f"the segment range rounds empty: {begin_s!r}-{end_s!r}")
    requested_s = end - begin
    name = f"segment-{begin:g}-{end:g}"
    # Only a final ``<name>.<ext>`` is complete; staging files carry an extra extension
    # (``segment-<b>-<e>.download.mp4``, its ``.part``/``.ytdl``) and must not pass.
    complete = [path for path in sorted(output_dir.glob(f"{name}.*")) if path.name.count(".") == 1]
    if complete:
        log.info(
            "video segment already downloaded video_id=%s range=%g-%g path=%s",
            video_id,
            begin,
            end,
            complete[0],
        )
        try:
            info = probe(complete[0], runner=runner)
        except FFmpegNotFoundError as exc:
            raise MissingDownloadToolError(video_id, str(exc), tool=exc.program) from exc
        return VideoSegment(complete[0], float(begin), begin + info.duration_s)

    check_free_space(
        output_dir,
        math.ceil(requested_s * VIDEO_SEGMENT_BYTES_PER_S),
        what="download this part of the video",
    )
    from autoclipper.tools.discovery import ConfiguredToolError, resolve_tool

    try:
        binary = find_twitchdownloader()
    except ChatDownloadError as exc:
        raise MissingDownloadToolError(video_id, str(exc), tool=TWITCHDOWNLOADER_TOOL_NAME) from exc
    try:
        resolved_ffmpeg = resolve_tool("ffmpeg")
    except ConfiguredToolError as exc:
        raise DownloadToolError(video_id, str(exc)) from exc
    output_dir.mkdir(parents=True, exist_ok=True)
    staging = output_dir / f"{name}{_STAGING_SUFFIX}.mp4"
    staging.unlink(missing_ok=True)  # the tool doesn't resume; a leftover restarts cleanly
    command = build_videodownload_command(
        binary,
        video_id,
        staging,
        begin_s=begin,
        end_s=end,
        ffmpeg_path=resolved_ffmpeg.path if resolved_ffmpeg is not None else None,
    )
    timeout_s = min(
        VIDEO_SEGMENT_TIMEOUT_BASE_S + VIDEO_SEGMENT_TIMEOUT_PER_S * requested_s,
        VIDEO_SEGMENT_TIMEOUT_CAP_S,
    )
    log.info(
        "downloading video segment video_id=%s range=%g-%g tool=%s",
        video_id,
        begin,
        end,
        binary,
    )
    execute = run_subprocess if runner is None else runner
    delays = VIDEO_SEGMENT_RETRY_DELAYS_S
    for attempt in range(1, len(delays) + 2):
        error: AudioDownloadError
        cause: Exception
        started = _monotonic()
        try:
            result = execute(command, timeout_s=timeout_s)
        except FFmpegError as exc:
            error, cause = classify_video_download_error(exc, video_id), exc
        else:
            if result.returncode == 0:
                break
            cause = FFmpegExitError(command, result.returncode, result.stderr)
            stdout_text = result.stdout.decode("utf-8", errors="replace").strip()
            error = classify_video_download_error(cause, video_id, stdout=stdout_text)
        _unlink_staging(staging)
        took_s = _monotonic() - started
        retry = (
            attempt <= len(delays)
            and _worth_retrying(error, cause)
            and took_s <= CHAT_RETRY_WITHIN_S
        )
        log.warning(
            "video segment download try %d failed video_id=%s range=%g-%g error=%s after_s=%.0f%s",
            attempt,
            video_id,
            begin,
            end,
            type(error).__name__,
            took_s,
            f"; trying again in {delays[attempt - 1]:g} s" if retry else "",
        )
        if retry and _wait(delays[attempt - 1], stop):
            log.info("video segment not tried again: stopping video_id=%s", video_id)
            retry = False
        if not retry:
            raise error from cause

    if not staging.is_file():
        raise DownloadToolError(
            video_id, f"{TWITCHDOWNLOADER_TOOL_NAME} exited successfully but wrote no file"
        )
    try:
        info = probe(staging, runner=runner)
        problem = _segment_problem(info, requested_s, runner)
    except FFmpegNotFoundError as exc:
        staging.unlink(missing_ok=True)
        raise MissingDownloadToolError(video_id, str(exc), tool=exc.program) from exc
    except (FFmpegExitError, FFmpegOutputError) as exc:
        staging.unlink(missing_ok=True)
        raise DownloadIntegrityError(video_id, f"FFmpeg can't read it: {exc}") from exc
    if problem is not None:
        staging.unlink(missing_ok=True)
        raise DownloadIntegrityError(video_id, problem)

    final = output_dir / f"{name}.{_container_extension(info) or 'mp4'}"
    replace_with_retry(staging, final)
    log.info(
        "downloaded video segment video_id=%s range=%g-%g path=%s",
        video_id,
        begin,
        end,
        final,
    )
    return VideoSegment(final, float(begin), begin + info.duration_s)


def _unlink_staging(path: Path) -> None:
    """Delete a failed try's file; one that stays (still open) mustn't hide why the try failed."""
    try:
        retry_windows_lock(lambda: path.unlink(missing_ok=True))
    except OSError as exc:
        log.warning("could not delete a failed download path=%s error=%s", path, exc)


def _segment_problem(info: MediaInfo, requested_s: float, runner: Runner | None) -> str | None:
    """Why a downloaded segment can't be kept, or None if it is fine (#46)."""
    if not info.video_streams:
        return f"{info.path.name} has no video stream"
    if not info.audio_streams:
        return f"{info.path.name} has no audio stream"
    try:
        played_s = _checked_duration_s(info, runner)
    except _DamagedAudioError as exc:
        return f"{info.path.name} is damaged: {exc}"
    if played_s < max(2.0, SEGMENT_MIN_PLAYED_FRACTION * requested_s):
        return (
            f"{info.path.name} plays for only {played_s:.1f} s of the requested {requested_s:g} s"
        )
    if played_s > requested_s + SEGMENT_MAX_OVERSHOOT_S:
        return (
            f"{info.path.name} plays for {played_s:.1f} s, far past the requested "
            f"{requested_s:g} s: the time range looks ignored, so its VOD time is unknown"
        )
    return None


class _DamagedAudioError(Exception):
    """More than `MAX_DECODE_ERROR_RATE` of a file's audio is damaged; the message says what."""


def _checked_duration_s(
    info: MediaInfo, runner: Runner | None, *, timeout_s: float = READ_CHECK_TIMEOUT_S
) -> float:
    """How long `info`'s first audio stream plays (`_played_duration_s`), once it is checked.

    The checks are `_byte_damage` and `_undecoded_fraction`. All three read the whole file and
    use about one CPU core each, so they run at the same time and take as long as the slowest.

    Raises:
        _DamagedAudioError: Too much of the audio is damaged.
        FFmpegError: A read failed.
    """
    damage_read = in_background(lambda: _byte_damage(info), name="audio-check-bytes")
    undecoded_read = in_background(
        lambda: _undecoded_fraction(info.path, runner, timeout_s=timeout_s),
        name="audio-check-frames",
    )
    played_read = in_background(
        lambda: _played_duration_s(info.path, runner), name="audio-check-length"
    )
    # All of them, whatever the first says: the caller may move or delete the file next.
    wait_for_all(damage_read, undecoded_read, played_read)
    damage = damage_read.result()
    if damage is not None and damage.fraction > MAX_DECODE_ERROR_RATE:
        raise _DamagedAudioError(str(damage))
    undecoded = undecoded_read.result()
    if undecoded > MAX_DECODE_ERROR_RATE:
        raise _DamagedAudioError(f"{undecoded:.1%} of its audio frames fail to decode")
    return played_read.result()


def _download_problem(
    info: MediaInfo, played_s: float, expected_duration_s: float | None
) -> str | None:
    if expected_duration_s is not None and not _durations_agree(
        played_s,
        expected_duration_s,
        tolerance_s=DOWNLOAD_DURATION_TOLERANCE_S,
        tolerance_fraction=DOWNLOAD_DURATION_TOLERANCE_FRACTION,
    ):
        return (
            f"{info.path.name} plays for {played_s:.3f} s, but the source reports "
            f"{expected_duration_s:.3f} s (audio duplicated or missing)"
        )
    return None


def _played_duration_s(path: Path, runner: Runner | None) -> float:
    """Return how long FFmpeg reads the first audio stream to be, by copying it to nowhere.

    ffprobe's container duration can't be used: for MPEG-TS it comes from the first and last
    timestamps, so segments that a broken resume wrote twice don't change it. FFmpeg, reading
    the stream, moves timestamps that jump back to the end, and the copy gets longer. It reads
    the timeline the way `normalize_audio` does (`_TIMELINE_OPTIONS`), so the two agree. This
    reads the whole file but decodes nothing.
    """
    command = ffmpeg_command(
        *_TIMELINE_OPTIONS,
        *("-progress", "pipe:1", "-i", path, "-map", "0:a:0"),
        *("-c", "copy", "-f", "null", "-"),
    )
    result = run_command(command, timeout_s=READ_CHECK_TIMEOUT_S, runner=runner)
    # -progress prints key=value blocks; the last out_time_us is where the copy ended.
    times = re.findall(rb"^out_time_us=(\d+)\r?$", result.stdout, re.MULTILINE)
    if not times:
        raise FFmpegOutputError(f"ffmpeg reported no out_time_us while reading {path}")
    return int(times[-1]) / 1_000_000


def _undecoded_fraction(path: Path, runner: Runner | None, *, timeout_s: float) -> float:
    """Return the fraction of the first audio stream's packets that FFmpeg fails to decode.

    ffprobe reads every packet and decodes it (``-count_frames``); a packet that fails to
    decode gives no frame. Up to `_UNDECODED_FRAMES_ALLOWED` missing frames are not counted.
    """
    command = ffprobe_command(
        *("-select_streams", "a:0", "-count_frames", "-count_packets"),
        *("-show_entries", "stream=nb_read_frames,nb_read_packets", "-of", "json", path),
    )
    result = run_command(command, timeout_s=timeout_s, runner=runner)
    try:
        streams = json.loads(result.stdout)["streams"]
        frames = int(streams[0]["nb_read_frames"])
        packets = int(streams[0]["nb_read_packets"])
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise FFmpegOutputError(f"ffprobe reported no frame and packet counts for {path}") from exc
    if packets <= 0:
        raise FFmpegOutputError(f"ffprobe read no audio packets from {path}")
    return max(0, packets - frames - _UNDECODED_FRAMES_ALLOWED) / packets


def _container_extension(info: MediaInfo) -> str | None:
    # ffprobe's format_name can list several names, e.g. "mov,mp4,m4a,3gp,3g2,mj2".
    names = info.format_name.split(",")
    return next((_CONTAINER_EXTENSIONS[n] for n in names if n in _CONTAINER_EXTENSIONS), None)


def _durations_agree(
    actual_s: float, expected_s: float, *, tolerance_s: float, tolerance_fraction: float
) -> bool:
    return abs(actual_s - expected_s) <= max(tolerance_s, tolerance_fraction * expected_s)


def _complete_downloads(audio_dir: Path, key: str) -> list[Path]:
    if not audio_dir.is_dir():
        return []
    # `<key>.<ext>` only: staging files (`<key>.download.<ext>[.part]`) have more dots.
    name = re.compile(rf"{re.escape(key)}\.{_EXTENSION.pattern}")
    return sorted(p for p in audio_dir.iterdir() if name.fullmatch(p.name) and p.is_file())


def _staged_extension(staged: Path, audio_dir: Path, stem: str) -> str | None:
    if not staged.is_file() or staged.resolve().parent != audio_dir.resolve():
        return None
    prefix = f"{stem}."
    extension = staged.name[len(prefix) :] if staged.name.startswith(prefix) else ""
    return extension if _EXTENSION.fullmatch(extension) else None


# --- Damaged bytes -----------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ByteDamage:
    """How much of a file's audio data is damaged, as fractions of bytes.

    Attributes:
        transport: Of the file's bytes, those outside intact MPEG-TS packets (0 for other
            containers).
        frames: Of the first audio stream's ADTS data, the bytes outside intact AAC frames (0
            when the stream isn't ADTS).
    """

    transport: float
    frames: float

    @property
    def fraction(self) -> float:
        """Both together: about the fraction of the audio that damaged bytes held."""
        return self.transport + self.frames

    def __str__(self) -> str:
        parts = []
        if self.transport:
            parts.append(f"{self.transport:.1%} of its bytes are not intact MPEG-TS packets")
        if self.frames:
            parts.append(f"{self.frames:.1%} of its audio bytes are not intact AAC frames")
        return " and ".join(parts) or "no damaged bytes"


def _byte_damage(info: MediaInfo) -> ByteDamage | None:
    """Check the bytes of `info.path` for damage, or return None for containers not checked.

    FFmpeg turns audio lost to damaged bytes into silence without counting it as failed frames
    (which -max_error_rate limits): the MPEG-TS demuxer skips bytes until packets start again,
    and the ADTS parser lumps bytes without a frame header into one packet, which fails as a
    single frame however much audio it held. The timestamps after the damage then leave a gap,
    which normalizing fills with silence like a real gap in the audio. So the bytes are checked
    instead: an MPEG-TS file (Twitch's HLS segments) for intact packets and, when its first audio
    stream is AAC, intact ADTS frames in that stream (`scan_mpegts`); a raw ADTS file for intact
    frames (`scan_adts`). Other containers (MP4) index every frame, so FFmpeg counts damage there
    as failed frames.
    """
    names = info.format_name.split(",")
    is_aac = bool(info.audio_streams) and info.audio_streams[0].codec_name == "aac"
    if "mpegts" in names:
        return scan_mpegts(info.path, check_frames=is_aac)
    if "aac" in names:
        return scan_adts(info.path)
    return None


def scan_mpegts(path: Path, *, check_frames: bool = True) -> ByteDamage:
    """Measure the damaged bytes of an MPEG-TS file.

    Bytes outside intact packets are damaged: where a packet should start but its sync byte is
    missing, up to where packets start again (`_ts_resync`), a packet that ends past the end of
    the file, and packets flagged with a transport error (whose payload FFmpeg still uses). If
    `check_frames`, the packets of the first ADTS AAC stream in the first program are put back
    together (`_AdtsScan`); a PES packet whose header is damaged is lost whole, as FFmpeg skips
    it. The file is memory-mapped, not read into memory: a multi-hour VOD is hundreds of
    megabytes.
    """
    frames = _AdtsScan()
    with path.open("rb") as file:
        size = os.fstat(file.fileno()).st_size
        if size == 0:
            return ByteDamage(0.0, 0.0)
        with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
            pmt_pid: int | None = None
            audio_pid: int | None = None
            position, (stride, offset) = _ts_resync(data, 0)
            damaged = position
            while position < size:
                end = position + offset + _TS_PACKET_BYTES
                if end > size or data[position + offset] != _TS_SYNC:
                    resumed, (stride, offset) = _ts_resync(data, position + 1)
                    damaged += resumed - position
                    position = resumed
                    continue
                packet = data[end - _TS_PACKET_BYTES : end]
                position += stride
                if packet[1] & 0x80:  # transport_error_indicator
                    damaged += stride
                pid = (packet[1] & 0x1F) << 8 | packet[2]
                if pid not in (_PAT_PID, pmt_pid, audio_pid) or not packet[3] & 0x10:
                    continue  # another stream, or no payload
                start = 5 + packet[4] if packet[3] & 0x20 else 4  # after an adaptation field
                if start > _TS_PACKET_BYTES:
                    damaged += stride
                    continue
                payload, unit_start = packet[start:], bool(packet[1] & 0x40)
                if pid == audio_pid:
                    if check_frames:
                        frames.feed_pes(payload, unit_start=unit_start)
                elif unit_start and pid == _PAT_PID and pmt_pid is None:
                    pmt_pid = _first_program_pid(payload)
                elif unit_start and pid == pmt_pid and audio_pid is None:
                    audio_pid = _adts_stream_pid(payload)
    return ByteDamage(damaged / size, frames.finish() if check_frames else 0.0)


def scan_adts(path: Path) -> ByteDamage:
    """Measure the damaged bytes of a raw ADTS file (``.aac``), read in pieces."""
    frames = _AdtsScan()
    with path.open("rb") as file:
        while chunk := file.read(_ADTS_SCAN_BATCH_BYTES):
            frames.feed(chunk)
    return ByteDamage(0.0, frames.finish())


def _ts_resync(data: mmap.mmap, start: int) -> tuple[int, tuple[int, int]]:
    """Where MPEG-TS packets start, at or after `start`, and their layout (`_TS_LAYOUTS`).

    That is at the first sync byte followed by `_TS_SYNC_CONFIRMATIONS` more (or the end of the
    file) at one of the layouts' spacings. ``len(data)`` if packets don't start again.
    """
    size = len(data)
    sync = data.find(bytes([_TS_SYNC]), start)
    while sync != -1:
        for stride, offset in _TS_LAYOUTS:
            last = min(size, sync + stride * (_TS_SYNC_CONFIRMATIONS + 1))
            following = range(sync + stride, last, stride)
            if sync - offset >= start and all(data[p] == _TS_SYNC for p in following):
                return sync - offset, (stride, offset)
        sync = data.find(bytes([_TS_SYNC]), sync + 1)
    return size, _TS_LAYOUTS[0]


def _psi_section(payload: bytes, table_id: int) -> bytes:
    """The PSI section starting in `payload`, without its CRC, or b"" if it isn't `table_id`.

    Only what is in this packet: a section continued in the next packet is cut short.
    """
    if not payload:
        return b""
    section = payload[1 + payload[0] :]  # after the pointer field
    if len(section) < 3 or section[0] != table_id:
        return b""
    length = (section[1] & 0x0F) << 8 | section[2]
    return section[: max(0, 3 + length - 4)]


def _first_program_pid(payload: bytes) -> int | None:
    """The PMT PID of the first program in the PAT section starting in `payload`."""
    section = _psi_section(payload, table_id=0x00)
    for offset in range(8, len(section) - 3, 4):  # 4-byte entries after the 8-byte header
        if section[offset] << 8 | section[offset + 1]:  # program 0 is the network PID
            return (section[offset + 2] & 0x1F) << 8 | section[offset + 3]
    return None


def _adts_stream_pid(payload: bytes) -> int | None:
    """The PID of the first ADTS AAC stream in the PMT section starting in `payload`."""
    section = _psi_section(payload, table_id=0x02)
    if len(section) < 12:
        return None
    offset = 12 + ((section[10] & 0x0F) << 8 | section[11])  # after the program descriptors
    while offset + 5 <= len(section):
        if section[offset] == _ADTS_STREAM_TYPE:
            return (section[offset + 1] & 0x1F) << 8 | section[offset + 2]
        offset += 5 + ((section[offset + 3] & 0x0F) << 8 | section[offset + 4])
    return None


class _AdtsScan:
    """Counts the bytes of an ADTS stream, fed piece by piece, that aren't in intact frames.

    A frame is intact when its header is valid and the next frame's header follows right after
    it (or the stream ends there), so neither a sync word that happens to occur in damaged bytes
    nor a frame length read from them is trusted on its own. Bytes from a frame that isn't intact
    to the next sync word count as damaged, so the frame just before damaged bytes counts too. A
    frame's length covers all its raw data blocks, so frames holding several are intact too.
    """

    def __init__(self) -> None:
        self._pending = bytearray()
        self._total = 0
        self._damaged = 0
        self._skipping_pes = True  # until the first PES packet starts

    def feed(self, data: bytes) -> None:
        """Add bytes of the stream."""
        self._total += len(data)
        self._pending += data
        if len(self._pending) >= _ADTS_SCAN_BATCH_BYTES:
            self._scan(final=False)

    def feed_pes(self, payload: bytes, *, unit_start: bool) -> None:
        """Add an MPEG-TS packet's payload of the stream's PES packets."""
        if unit_start:
            self._skipping_pes = len(payload) < 9 or payload[:3] != _PES_START
            if not self._skipping_pes:
                payload = payload[9 + payload[8] :]  # after the PES header
        if self._skipping_pes:
            self._total += len(payload)
            self._damaged += len(payload)
        else:
            self.feed(payload)

    def finish(self) -> float:
        """Check the rest of the stream; return the fraction of its bytes that are damaged."""
        self._scan(final=True)
        return self._damaged / self._total if self._total else 0.0

    def _scan(self, *, final: bool) -> None:
        data = self._pending
        end = len(data)
        position = 0
        while position < end:
            if not final and end - position < _ADTS_HEADER_BYTES:
                break  # wait for the rest of the header
            length = _adts_frame_length(data, position)
            if length is not None:
                after = position + length
                if after + _ADTS_HEADER_BYTES <= end:
                    intact = _adts_frame_length(data, after) is not None
                elif not final:
                    break  # wait for the next frame's header
                else:
                    intact = after <= end  # the last frame
                if intact:
                    position = after
                    continue
            next_sync = data.find(b"\xff", position + 1)
            resumed = end if next_sync == -1 else next_sync
            self._damaged += resumed - position
            position = resumed
        del data[:position]


def _adts_frame_length(data: bytearray, position: int) -> int | None:
    """The length of the ADTS frame whose header starts at `position`, or None if none does."""
    header = data[position : position + _ADTS_HEADER_BYTES]
    if (
        len(header) < _ADTS_HEADER_BYTES
        or header[0] != 0xFF
        or header[1] & 0xF6 != 0xF0  # the rest of the sync word, and layer 0
        or (header[2] >> 2) & 0x0F > 12  # sampling frequency indexes 13-15 are reserved
    ):
        return None
    length = (header[3] & 0x03) << 11 | header[4] << 3 | header[5] >> 5
    header_bytes = _ADTS_HEADER_BYTES if header[1] & 0x01 else _ADTS_HEADER_BYTES + 2  # CRC
    return length if length > header_bytes else None


# --- Normalizing -------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class NormalizedAudio:
    """A VOD's audio as 16 kHz mono 16-bit PCM WAV.

    Attributes:
        path: The WAV file.
        duration_s: Its duration in seconds, as ffprobe reads it from the file.
    """

    path: Path
    duration_s: float


def normalize_audio(
    source: Path,
    video_id: str,
    *,
    data_dir: Path,
    runner: Runner | None = None,
    timeout_s: float = NORMALIZE_TIMEOUT_S,
    force: bool = False,
) -> NormalizedAudio:
    """Convert a VOD's first audio stream to ``<data_dir>/interim/audio/<video_id>.wav``.

    The WAV is 16 kHz, mono (channels mixed down), 16-bit PCM, and keeps the source's timeline:
    gaps in the audio's timestamps become silence, so a time in the WAV is the same time in the
    source, and timestamp resets (which jump back) are joined (`_TIMELINE_OPTIONS`). Conversion
    fails if more than `MAX_DECODE_ERROR_RATE` of the audio can't be decoded, counted in frames
    and, for MPEG-TS and raw ADTS, in damaged bytes (`_byte_damage`, checked before converting,
    and before an existing WAV is reused); FFmpeg would otherwise turn it into silence. The WAV
    is written to a temporary file, probed and checked before it is renamed into place: the
    format must be right, and its duration must match the source's, within
    `NORMALIZED_DURATION_TOLERANCE_S` or `NORMALIZED_DURATION_TOLERANCE_FRACTION`, whichever is
    larger. The source's duration is how long FFmpeg reads it to be and, for containers with an
    index (not MPEG-TS), also the container's duration, which catches a truncated file. If the
    WAV exists already and passes the same checks, it is returned (pass `force` to convert
    again).

    Args:
        source: The downloaded media file; any container FFmpeg reads, with or without video.
        video_id: The Twitch video ID, digits only.
        data_dir: The data directory, normally ``get_settings().data_dir``.
        runner: Executes FFmpeg and FFprobe. Defaults to the real binaries; tests pass a fake.
        timeout_s: Seconds the conversion may take.
        force: Convert again even if the WAV exists.

    Returns:
        The WAV's path and probed duration.

    Raises:
        InvalidVideoIdError: `video_id` is not a Twitch video ID.
        FileNotFoundError: `source` is not an existing file.
        InsufficientDiskSpaceError: The drive hasn't room for the WAV before writing it.
        FFmpegError: FFmpeg or FFprobe failed (as for `autoclipper.ffmpeg.run_command` and
            `probe`); `FFmpegOutputError` if `source` has no audio stream, more than
            `MAX_DECODE_ERROR_RATE` of it can't be decoded (frames FFmpeg fails to decode, or
            damaged bytes), or the WAV has the wrong format or duration. No WAV is written or
            returned then.
    """
    return _normalize_audio(
        source, video_id, data_dir=data_dir, runner=runner, timeout_s=timeout_s, force=force
    )


def _normalize_audio(
    source: Path,
    video_id: str,
    *,
    data_dir: Path,
    runner: Runner | None,
    timeout_s: float = NORMALIZE_TIMEOUT_S,
    force: bool = False,
    played_s: float | None = None,
) -> NormalizedAudio:
    """`normalize_audio`; `played_s` is what `_checked_duration_s` just found for `source`."""
    output = normalized_audio_path(data_dir, video_id)
    if not source.is_file():
        raise FileNotFoundError(f"audio file not found: {source}")
    source_info = probe(source, runner=runner)
    if not source_info.audio_streams:
        raise FFmpegOutputError(f"{source} has no audio stream")
    if played_s is None:
        try:
            played_s = _checked_duration_s(source_info, runner, timeout_s=timeout_s)
        except _DamagedAudioError as exc:
            raise FFmpegOutputError(
                f"more than {MAX_DECODE_ERROR_RATE:.0%} of the audio in {source} could not be "
                f"decoded (damaged file): {exc}"
            ) from None
    if output.exists() and not force:
        try:
            info = _check_normalized(probe(output, runner=runner), source_info, played_s)
        except (FFmpegExitError, FFmpegOutputError) as exc:
            log.warning(
                "converting again video_id=%s existing=%s problem=%s", video_id, output, exc
            )
        else:
            log.info("audio already normalized video_id=%s path=%s", video_id, output)
            return NormalizedAudio(output, info.duration_s)

    _check_wav_space(output, played_s)
    output.parent.mkdir(parents=True, exist_ok=True)
    partial = output.with_name(f"{output.name}.part")
    command = ffmpeg_command(
        "-y",  # A leftover partial file from an interrupted run is replaced.
        *_TIMELINE_OPTIONS,
        *("-max_error_rate", str(MAX_DECODE_ERROR_RATE)),
        "-i",
        source,
        "-map",
        "0:a:0",  # The first audio stream only.
        "-map_metadata",
        "-1",
        "-af",
        TIMELINE_AUDIO_FILTER,  # follow the timestamps: gaps become silence
        "-ac",
        str(CHANNELS),
        "-ar",
        str(SAMPLE_RATE_HZ),
        "-c:a",
        CODEC,
        "-f",
        "wav",  # Needed: the .part extension doesn't name a format.
        "-rf64",
        "auto",  # RF64 header past 4 GiB (about 37 hours at 16 kHz mono), plain WAV below.
        partial,
    )
    try:
        try:
            run_command(command, timeout_s=timeout_s, runner=runner)
        except FFmpegExitError as exc:
            if exc.returncode != _MAX_ERROR_RATE_EXIT_CODE:
                raise
            raise FFmpegOutputError(
                f"more than {MAX_DECODE_ERROR_RATE:.0%} of the audio in {source} could not be "
                f"decoded (damaged file); FFmpeg said:\n{exc.stderr_tail}"
            ) from exc
        info = _check_normalized(probe(partial, runner=runner), source_info, played_s)
        replace_with_retry(partial, output)
    finally:
        partial.unlink(missing_ok=True)
    log.info(
        "normalized audio video_id=%s path=%s duration_s=%.3f", video_id, output, info.duration_s
    )
    return NormalizedAudio(output, info.duration_s)


def _check_normalized(info: MediaInfo, source: MediaInfo, played_s: float) -> MediaInfo:
    streams = info.audio_streams
    if (
        len(info.streams) != 1
        or len(streams) != 1
        or (streams[0].codec_name, streams[0].sample_rate_hz, streams[0].channels)
        != (CODEC, SAMPLE_RATE_HZ, CHANNELS)
    ):
        raise FFmpegOutputError(
            f"{info.path} is not {SAMPLE_RATE_HZ} Hz mono {CODEC} audio; streams: {info.streams}"
        )
    expected = [("plays for", played_s)]
    # MPEG-TS has no index: its container duration is only the first-to-last timestamp span,
    # which timestamp resets make meaningless. Other containers (MP4) store the duration, and a
    # truncated file plays shorter than that. One made of fragments (many Twitch VODs) can start
    # its clock at, say, 62 s and count its length from 0: then the audio is that much shorter.
    if "mpegts" not in source.format_name.split(","):
        lengths = (source.duration_s, source.duration_s - source.start_s)
        says_s = min(lengths, key=lambda length_s: abs(length_s - info.duration_s))
        expected.append(("says it lasts", says_s))
    for how, expected_s in expected:
        if not _durations_agree(
            info.duration_s,
            expected_s,
            tolerance_s=NORMALIZED_DURATION_TOLERANCE_S,
            tolerance_fraction=NORMALIZED_DURATION_TOLERANCE_FRACTION,
        ):
            raise FFmpegOutputError(
                f"{info.path} is {info.duration_s:.3f} s long, but {source.path} {how} "
                f"{expected_s:.3f} s: part of the source could not be converted (damaged or "
                "truncated file)"
            )
    return info


def check_audio_conversion_space(
    source: Path, video_id: str, *, data_dir: Path, runner: Runner | None = None
) -> None:
    """Check the drive has room for the WAV `normalize_audio` will write from `source`.

    Probes `source` read-only (no write or delete) so callers can check before touching a
    cached WAV or its source metadata.
    """
    if not source.is_file():
        raise FileNotFoundError(f"audio file not found: {source}")
    source_info = probe(source, runner=runner)
    if not source_info.audio_streams:
        raise FFmpegOutputError(f"{source} has no audio stream")
    played_s = _played_duration_s(source, runner)
    _check_wav_space(normalized_audio_path(data_dir, video_id), played_s)


def prepare_vod_audio(
    video_id: str,
    *,
    data_dir: Path,
    downloader: Downloader | None = None,
    runner: Runner | None = None,
    on_progress: Callable[[float], None] | None = None,
    duration_s: float | None = None,
) -> NormalizedAudio:
    """Download a VOD's audio (`download_audio`) and normalize it (`normalize_audio`).

    Both steps skip work that is already done, so running this again after a failure resumes. A
    file downloaded by this call is checked once, not again before it is converted.
    `on_progress` gets the download's fraction done (`download_audio`). `duration_s` is the
    VOD's length for the download's free-space estimate.

    Raises:
        The exceptions of `download_audio` and `normalize_audio`.
    """
    source, played_s = _download_audio(
        video_id,
        data_dir=data_dir,
        downloader=downloader,
        runner=runner,
        on_progress=on_progress,
        duration_s=duration_s,
    )
    return _normalize_audio(source, video_id, data_dir=data_dir, runner=runner, played_s=played_s)
