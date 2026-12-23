"""Timeline data for the clip editor (#269): waveform peaks, chat rate and a filmstrip sprite.

The editor's timeline draws three lanes under its ruler for the clip's trimmable span: frame
thumbnails, the audio waveform and chat activity (api-contract.md § 6.8). This module computes
them from files the pipeline already has; the API service resolves which files (§ 5).

- `waveform` reads the VOD's normalized 16 kHz WAV (``data/interim/audio/<video_id>.wav``) and
  returns the peak amplitude per step, scaled to 0-1 against the span's own loud level
  (`WAVEFORM_REFERENCE_PERCENTILE`), so a quiet clip still shows its shape, with a floor
  (`WAVEFORM_REFERENCE_FLOOR`) so near-silence stays near 0 instead of drawing noise full height.
- `chat_rate` reads the pseudonymized chat table (``data/interim/chat/<video_id>.parquet``,
  only its ``offset_s`` column) and returns messages per second per step, 0 where chat was quiet
  and None where chat is missing: no table at all, or a stretch inside a suspect gap of the
  replay (`autoclipper.ingest.chat_coverage`).
- `lanes` reads both for one VOD, leaving out a lane whose file is missing or unreadable.
- `filmstrip` builds one horizontal JPEG sprite of evenly spaced frames from a video file with
  FFmpeg, and caches it on disk (`FilmstripCache`). `TimelineFilmstrips` tracks the sprites the
  API asks for, so each is built once, on a background worker.

Positions are float seconds of VOD time (``*_s``). Step ``k`` covers
``[start_s + k * step_s, start_s + (k + 1) * step_s)``, the last one cut at ``end_s``, as in the
contract's points. Every input is bounded: at most `MAX_STEPS` steps, `MAX_FRAMES` frames and
`MAX_SPAN_S` seconds (a longer span is cut to its first `MAX_SPAN_S` seconds).

**How the filmstrip picks frames.** Decoding every frame of a 90 s 1080p60 span takes seconds;
decoding only its keyframes (Twitch sends one every 2 s) takes a fraction of one. So the sprite is
built in one of two ways, chosen per request from the packet list (read without decoding):

- ``keyframes``: when every tile's slot of the span holds a keyframe, the decoder skips all other
  frames and each tile shows the keyframe nearest its slot's centre. `Filmstrip.frame_times_s`
  are those keyframes' times.
- ``decoded``: otherwise (keyframes sparser than the tiles, as in some local recordings, or that
  don't decode on their own, below), every frame is decoded and each tile shows the first frame at
  or after its slot's centre that an earlier tile hasn't taken. After a gap in the video's
  timestamps (a Twitch stream that reconnected) the tiles whose centres fall in the gap show the
  frames just after it, and tiles past the end of the video repeat the last frame shown.
  `Filmstrip.frame_times_s` are
  the frames the tiles hold, found by applying the same rule to the packet list.

Either way the frames are picked by an FFmpeg ``select`` expression on their timestamps, scaled,
and joined by the ``tile`` filter into a single image.

In some videos (H.264 with open GOPs) the decoder, given only the keyframes, hands them out in
the wrong order and with other frames' times. So the ``keyframes`` run also prints the times it
picked, and unless those are the wanted keyframes, its sprite is replaced by a ``decoded`` one.
"""

import contextlib
import functools
import hashlib
import json
import logging
import math
import re
import threading
import wave
import weakref
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal

import numpy as np
import numpy.typing as npt
import polars as pl

from autoclipper.ffmpeg import (
    PROBE_TIMEOUT_S,
    TIMELINE_OPTIONS,
    FFmpegError,
    FFmpegExitError,
    FFmpegOutputError,
    Runner,
    ffmpeg_command,
    ffprobe_command,
    run_command,
)
from autoclipper.fsutil import replace_with_retry
from autoclipper.ingest.chat_coverage import chat_coverage
from autoclipper.ingest.media import normalized_audio_path
from autoclipper.ingest.vod import chat_path
from autoclipper.schemas import MAX_FILMSTRIP_FRAMES, MAX_TIMELINE_SERVED_S

log = logging.getLogger(__name__)

MAX_STEPS: Final = 1000
"""Most waveform and chat steps per request: the contract's most points (§ 6.8)."""

MAX_FRAMES: Final = MAX_FILMSTRIP_FRAMES
"""Most filmstrip frames per sprite (§ 6.8)."""

MAX_SPAN_S: Final = MAX_TIMELINE_SERVED_S
"""Longest span served: twice the longest export (api-contract.md § 5, ``max_duration_s``)."""

MIN_FRAME_SPACING_S: Final = 0.25
"""Closest spacing of filmstrip frames; fewer frames (but at least 2) are made for a shorter
span."""

MIN_TILE_HEIGHT: Final = 16
MAX_TILE_HEIGHT: Final = 240
"""Filmstrip tile heights, in pixels (rounded down to an even number)."""

MAX_TILE_ASPECT: Final = 4
"""Widest tile, as a multiple of its height. A video with a very wide sample aspect ratio would
otherwise make a sprite wider than a JPEG can be (65,535 px), and FFmpeg would refuse it."""

WAVEFORM_REFERENCE_PERCENTILE: Final = 99.0
"""The step peak that maps to 1.0: the span's own loud level, so a quiet clip isn't flat.

A percentile rather than the maximum keeps one transient (a slammed desk, a gunshot) from
shrinking the rest of the waveform. It is high enough that a scream of a few seconds, often the
moment itself, sets the scale instead of being clipped to the height of the talking around it:
only the loudest 1 % of steps (a fraction of a second in a 90 s span) is drawn at full height.
"""

WAVEFORM_REFERENCE_FLOOR: Final = 10 ** (-30 / 20)
"""The smallest reference: -30 dBFS. A span of near-silence (room tone, a muted segment) is
scaled against this instead of its own noise, so it stays near 0 rather than filling the lane."""

WAVEFORM_DECIMALS: Final = 3

CHAT_WINDOW_S: Final = 2.0
"""Chat rate is counted over this window centred on each step (or the step, if longer).

Steps are a fraction of a second; counting each alone would give 0 or several messages per
second at random. Two seconds smooths that without blurring a burst into its neighbours.
"""

CHAT_DECIMALS: Final = 3

FILMSTRIP_VERSION: Final = 2
"""Part of the cache key: bump it when the way sprites are made changes."""

MAX_CACHED_FILMSTRIPS: Final = 400
"""Sprites kept on disk (about 50 KB each); the oldest beyond this are removed."""

FILMSTRIP_JPEG_QUALITY: Final = 5
"""FFmpeg's MJPEG quantizer (2 = best, 31 = worst)."""

_FILMSTRIP_TIMEOUT_BASE_S: Final = 30.0
_FILMSTRIP_TIMEOUT_PER_S: Final = 1.0  # of span, for a full decode of a slow source
_PACKET_PROBE_TIMEOUT_S: Final = 60.0
# Keyframes are matched to their timestamps within this much; FFmpeg rounds a seek's offset to
# the stream's time base, far finer than this, and keyframes are never this close together.
_MATCH_EPSILON_S: Final = 0.002
# The run prints the times it picked with six significant digits: to 0.0005 s at 100 s and later.
_PRINTED_EPSILON_S: Final = _MATCH_EPSILON_S + 0.001
# The keyframe sampling run seeks this far before the first keyframe it needs.
_SEEK_MARGIN_S: Final = 0.1
# The packet read goes this far past the span: packets are stored in decoding order.
_READ_PAST_END_S: Final = 1.0

_PRINTED_TIME: Final = re.compile(r"\bpts_time:(\d+(?:\.\d+)?)")

type Sampling = Literal["keyframes", "decoded"]
type _Floats = npt.NDArray[np.float64]


# --- Spans and steps ---------------------------------------------------------------------------


def checked_span(start_s: float, end_s: float) -> tuple[float, float]:
    """Validate a span and cut it to `MAX_SPAN_S`.

    Returns:
        ``(start_s, end_s)`` with ``end_s - start_s <= MAX_SPAN_S``.

    Raises:
        ValueError: A bound isn't finite, ``start_s`` is negative or ``end_s <= start_s``.
    """
    if not (math.isfinite(start_s) and math.isfinite(end_s)):
        raise ValueError(f"span bounds must be finite, got {start_s!r}-{end_s!r}")
    if start_s < 0:
        raise ValueError(f"start_s must be >= 0, got {start_s!r}")
    if end_s <= start_s:
        raise ValueError(f"end_s must be after start_s, got {start_s!r}-{end_s!r}")
    return start_s, min(end_s, start_s + MAX_SPAN_S)


def step_count(start_s: float, end_s: float, step_s: float) -> int:
    """How many steps of `step_s` cover ``[start_s, end_s)`` (the last may be shorter), capped.

    Raises:
        ValueError: `step_s` isn't a positive finite number.
    """
    if not (math.isfinite(step_s) and step_s > 0):
        raise ValueError(f"step_s must be a positive number of seconds, got {step_s!r}")
    # The slack keeps a span of exactly n steps (with float error) at n.
    return min(MAX_STEPS, max(1, math.ceil((end_s - start_s) / step_s - 1e-9)))


# --- Waveform ----------------------------------------------------------------------------------


def waveform(wav_path: Path, start_s: float, end_s: float, step_s: float) -> tuple[float, ...]:
    """Peak amplitude per step of a 16-bit PCM WAV, scaled to 0-1.

    Each step's peak is the largest absolute sample in it (of any channel), as a fraction of full
    scale. Peaks are divided by the reference (the span's `WAVEFORM_REFERENCE_PERCENTILE`
    percentile step peak, at least `WAVEFORM_REFERENCE_FLOOR`) and capped at 1. Steps past the
    end of the WAV are 0.

    Args:
        wav_path: The WAV whose time 0 is VOD time 0 (``data/interim/audio/<video_id>.wav``).
        start_s: Span start, seconds from VOD start.
        end_s: Span end; the span is cut to `MAX_SPAN_S` (`checked_span`).
        step_s: Step length; `step_count` steps are returned (at most `MAX_STEPS`).

    Returns:
        One value per step, rounded to `WAVEFORM_DECIMALS`.

    Raises:
        ValueError: An invalid span or step.
        OSError: The WAV can't be read.
        wave.Error: The file isn't a PCM WAV, or isn't 16-bit.
    """
    start_s, end_s = checked_span(start_s, end_s)
    n = step_count(start_s, end_s, step_s)
    with wave.open(str(wav_path), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise wave.Error(f"{wav_path} isn't 16-bit PCM ({8 * wav.getsampwidth()}-bit)")
        rate = wav.getframerate()
        channels = wav.getnchannels()
        total = wav.getnframes()
        edges_s = np.minimum(start_s + step_s * np.arange(n + 1), end_s)
        edges = np.minimum(np.round(edges_s * rate).astype(np.int64), total)
        first = int(edges[0])
        wav.setpos(first)
        raw = wav.readframes(int(edges[-1]) - first)
    samples = np.frombuffer(raw, dtype="<i2").astype(np.int32)
    magnitudes = np.abs(samples).reshape(-1, channels).max(axis=1)
    bounds = np.clip(edges - first, 0, magnitudes.size)
    filled = bounds[1:] > bounds[:-1]
    peaks = np.zeros(n)
    if filled.any():
        # Each filled step reduces up to the next filled step's start, which is its own end:
        # the steps between them are empty.
        peaks[filled] = np.maximum.reduceat(magnitudes, bounds[:-1][filled]) / 32768.0
        reference = max(
            float(np.percentile(peaks[filled], WAVEFORM_REFERENCE_PERCENTILE)),
            WAVEFORM_REFERENCE_FLOOR,
        )
        peaks = np.minimum(peaks / reference, 1.0)
    return tuple(round(float(value), WAVEFORM_DECIMALS) for value in peaks)


# --- Chat --------------------------------------------------------------------------------------


def chat_rate(
    chat_table_path: Path,
    start_s: float,
    end_s: float,
    step_s: float,
    *,
    duration_s: float | None = None,
    window_s: float = CHAT_WINDOW_S,
) -> tuple[float | None, ...]:
    """Chat messages per second per step, from the pseudonymized chat table.

    Step ``k``'s value is the number of messages in a window of ``max(window_s, step_s)``
    seconds centred on the step, divided by that window's length (cut at VOD time 0 and at
    `duration_s`). A step without messages is 0.

    Chat is missing, and the step None, when the table doesn't exist (no chat replay arrived) or,
    given `duration_s`, when the step's centre lies in a suspect gap of the replay: a long
    stretch with no messages between busy chat, which means the download lost them
    (`autoclipper.ingest.chat_coverage`).

    Args:
        chat_table_path: ``data/interim/chat/<video_id>.parquet``; only ``offset_s`` is read.
        start_s: Span start, seconds from VOD start.
        end_s: Span end; the span is cut to `MAX_SPAN_S` (`checked_span`).
        step_s: Step length; `step_count` steps are returned (at most `MAX_STEPS`).
        duration_s: The VOD's length, to find suspect gaps and cut windows at the end.
        window_s: The counting window (`CHAT_WINDOW_S`).

    Raises:
        ValueError: An invalid span, step or window.
        polars.exceptions.PolarsError, OSError: The table exists but can't be read.
    """
    start_s, end_s = checked_span(start_s, end_s)
    n = step_count(start_s, end_s, step_s)
    if not (math.isfinite(window_s) and window_s > 0):
        raise ValueError(f"window_s must be a positive number of seconds, got {window_s!r}")
    if duration_s is not None and not (math.isfinite(duration_s) and duration_s > 0):
        raise ValueError(f"duration_s must be a positive number of seconds, got {duration_s!r}")
    if not chat_table_path.is_file():
        return (None,) * n
    offsets = _chat_offsets(*_file_identity(chat_table_path))
    step_starts = start_s + step_s * np.arange(n)
    centres = (step_starts + np.minimum(step_starts + step_s, end_s)) / 2
    half = max(window_s, step_s) / 2
    lows = np.maximum(centres - half, 0.0)
    highs = centres + half
    if duration_s is not None:
        highs = np.minimum(highs, duration_s)
    counts = np.searchsorted(offsets, highs, side="left") - np.searchsorted(
        offsets, lows, side="left"
    )
    widths = highs - lows
    missing = widths <= 0
    if duration_s is not None:
        for gap_start_s, gap_end_s in _suspect_gaps(*_file_identity(chat_table_path), duration_s):
            missing |= (centres >= gap_start_s) & (centres < gap_end_s)
    rates = counts / np.where(missing, 1.0, widths)
    return tuple(
        None if skip else round(float(rate), CHAT_DECIMALS)
        for rate, skip in zip(rates, missing, strict=True)
    )


def _file_identity(path: Path) -> tuple[str, int, int]:
    """``(resolved path, size, mtime_ns)``: changes when the file is replaced."""
    stat = path.stat()
    return str(path.resolve()), stat.st_size, stat.st_mtime_ns


@functools.lru_cache(maxsize=8)
def _chat_offsets(path: str, size: int, mtime_ns: int) -> _Floats:
    """The table's message offsets, sorted; cached per file version (`_file_identity`)."""
    del size, mtime_ns  # part of the cache key only
    offsets = pl.read_parquet(path, columns=["offset_s"])["offset_s"].drop_nulls().to_numpy()
    sorted_offsets = np.sort(offsets.astype(np.float64))
    sorted_offsets.setflags(write=False)  # shared between callers through the cache
    return sorted_offsets


@functools.lru_cache(maxsize=8)
def _suspect_gaps(
    path: str, size: int, mtime_ns: int, duration_s: float
) -> tuple[tuple[float, float], ...]:
    return chat_coverage(_chat_offsets(path, size, mtime_ns).tolist(), duration_s).suspect_gaps


type Lanes = tuple[tuple[float, ...] | None, tuple[float | None, ...] | None]
"""A span's ``(waveform, chat)``; a lane is None when its source is missing."""


def lanes(
    data_dir: Path, video_id: str, start_s: float, end_s: float, step_s: float, *, duration_s: float
) -> Lanes:
    """The waveform and chat lanes of one VOD's span, from the files ingest wrote.

    The waveform is None without the VOD's WAV (no audio arrived) and the chat lane None
    without its chat table (no chat replay arrived). A lane whose file can't be read is None
    too, and logged: the timeline still shows the other lanes.

    Args:
        data_dir: The pipeline's data directory (``interim/audio`` and ``interim/chat``).
        video_id: The VOD.
        start_s: Span start, VOD time.
        end_s: Span end.
        step_s: Seconds per point.
        duration_s: The VOD's length, to find suspect gaps in its chat replay.
    """
    wav = normalized_audio_path(data_dir, video_id)
    table = chat_path(data_dir, video_id)
    peaks: tuple[float, ...] | None = None
    rates: tuple[float | None, ...] | None = None
    if wav.is_file():
        try:
            peaks = waveform(wav, start_s, end_s, step_s)
        except Exception:  # an unreadable WAV leaves out its lane, never the timeline
            log.warning("timeline waveform failed video_id=%s", video_id, exc_info=True)
    if table.is_file():
        try:
            rates = chat_rate(table, start_s, end_s, step_s, duration_s=duration_s)
        except Exception:  # an unreadable chat table leaves out its lane, never the timeline
            log.warning("timeline chat failed video_id=%s", video_id, exc_info=True)
    return peaks, rates


# --- Filmstrip ---------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Filmstrip:
    """A sprite of evenly spaced frames, left to right, each `tile_width` x `tile_height`.

    Attributes:
        path: The JPEG, ``frame_count * tile_width`` by `tile_height` pixels.
        frame_times_s: VOD time each tile shows (see the module docstring), ascending.
        tile_width: One tile's width in pixels: `tile_height` at the video's display aspect.
        tile_height: One tile's height in pixels.
        sampling: ``keyframes`` or ``decoded`` (the module docstring).
    """

    path: Path
    frame_times_s: tuple[float, ...]
    tile_width: int
    tile_height: int
    sampling: Sampling

    @property
    def frame_count(self) -> int:
        """How many tiles the sprite holds."""
        return len(self.frame_times_s)


@dataclass(frozen=True, slots=True)
class FilmstripRequest:
    """What one sprite shows; `FilmstripCache.request` builds a bounded one.

    Attributes:
        video_path: The video file.
        origin_s: VOD time at the file's time 0 (a downloaded segment starts later).
        start_s: Span start, VOD time.
        end_s: Span end, VOD time.
        frames: Tiles, within ``[1, MAX_FRAMES]``.
        tile_height: Tile height in pixels, even, within the tile bounds.
        identity: The video file's ``(resolved path, size, mtime_ns)``.
    """

    video_path: Path
    origin_s: float
    start_s: float
    end_s: float
    frames: int
    tile_height: int
    identity: tuple[str, int, int]

    @property
    def key(self) -> str:
        """The cache key: a hash of the media identity, span, frame count and size."""
        material = json.dumps(
            [
                FILMSTRIP_VERSION,
                *self.identity,
                round(self.origin_s, 3),
                round(self.start_s, 3),
                round(self.end_s, 3),
                self.frames,
                self.tile_height,
            ]
        )
        return hashlib.sha256(material.encode("utf-8")).hexdigest()[:32]


# One lock per sprite file, shared by every cache object, so a sprite is built once at a time.
# A lock lives only while a build holds it, so sprites built long ago don't keep theirs.
_BUILD_LOCKS: weakref.WeakValueDictionary[Path, threading.Lock] = weakref.WeakValueDictionary()
_BUILD_LOCKS_GUARD = threading.Lock()


def _build_lock(path: Path) -> threading.Lock:
    """The lock for building `path`; the caller keeps it alive by holding a reference."""
    with _BUILD_LOCKS_GUARD:
        lock = _BUILD_LOCKS.get(path)
        if lock is None:
            lock = threading.Lock()
            _BUILD_LOCKS[path] = lock
        return lock


class FilmstripCache:
    """Filmstrip sprites on disk, keyed by media identity, span, frame count and tile size.

    Each sprite is ``fs_<key>.jpg`` with a ``fs_<key>.json`` sidecar holding its frame times
    and tile size. Both are written to a temporary name and renamed into place, the sidecar
    last, so a reader never sees a partial sprite: a sprite counts as cached only with its
    sidecar. At most `max_files` sprites are kept; building one more removes the oldest.

    Args:
        directory: Where the sprites go; created on the first build.
        max_files: How many sprites to keep.
        runner: Runs FFmpeg and FFprobe; defaults to `autoclipper.ffmpeg.run_subprocess`.
    """

    def __init__(
        self,
        directory: Path,
        *,
        max_files: int = MAX_CACHED_FILMSTRIPS,
        runner: Runner | None = None,
    ) -> None:
        self.directory = directory
        self.max_files = max_files
        self.runner = runner

    def request(
        self,
        video_path: Path,
        start_s: float,
        end_s: float,
        frames: int,
        tile_height: int,
        *,
        origin_s: float = 0.0,
    ) -> FilmstripRequest:
        """Bound the inputs and identify the video file.

        The span is checked and cut (`checked_span`) and must start at or after `origin_s`;
        `frames` is capped to `MAX_FRAMES` and to one per `MIN_FRAME_SPACING_S` (but 2 are
        always allowed), and `tile_height` is clamped to the tile bounds and made even.

        Raises:
            ValueError: An invalid span, or one that starts before the file does.
            OSError: The video file can't be read (`FileNotFoundError` when it's gone).
        """
        start_s, end_s = checked_span(start_s, end_s)
        if not (math.isfinite(origin_s) and 0 <= origin_s <= start_s):
            raise ValueError(f"origin_s must be within [0, start_s], got {origin_s!r}")
        most = max(2, math.floor((end_s - start_s) / MIN_FRAME_SPACING_S))
        frames = min(MAX_FRAMES, most, max(1, frames))
        height = min(MAX_TILE_HEIGHT, max(MIN_TILE_HEIGHT, tile_height)) // 2 * 2
        return FilmstripRequest(
            video_path=video_path,
            origin_s=origin_s,
            start_s=start_s,
            end_s=end_s,
            frames=frames,
            tile_height=height,
            identity=_file_identity(video_path),
        )

    def sprite_path(self, request: FilmstripRequest) -> Path:
        """Where the request's sprite is (or will be) stored."""
        return self.directory / f"fs_{request.key}.jpg"

    def lookup(self, request: FilmstripRequest) -> Filmstrip | None:
        """The cached sprite for `request`, or None when it hasn't been built."""
        sprite = self.sprite_path(request)
        try:
            meta = json.loads(sprite.with_suffix(".json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not sprite.is_file():
            return None
        try:
            return Filmstrip(
                path=sprite,
                frame_times_s=tuple(float(t) for t in meta["frame_times_s"]),
                tile_width=int(meta["tile_width"]),
                tile_height=int(meta["tile_height"]),
                sampling=meta["sampling"],
            )
        except (KeyError, TypeError, ValueError):
            return None

    def build(self, request: FilmstripRequest) -> Filmstrip:
        """Return the cached sprite, or build it with FFmpeg and cache it.

        Raises:
            FFmpegError: FFprobe or FFmpeg is missing or failed, or wrote no image.
            OSError: The cache directory can't be written.
        """
        sprite = self.sprite_path(request)
        lock = _build_lock(sprite)  # held in a local so it outlives the build
        with lock:
            cached = self.lookup(request)
            if cached is not None:
                return cached
            self.directory.mkdir(parents=True, exist_ok=True)
            built = _render_filmstrip(request, sprite, runner=self.runner)
            sidecar = sprite.with_suffix(".json")
            partial = sidecar.with_name(f"{sidecar.stem}.part.json")
            meta = {
                "version": FILMSTRIP_VERSION,
                "frame_times_s": list(built.frame_times_s),
                "tile_width": built.tile_width,
                "tile_height": built.tile_height,
                "sampling": built.sampling,
            }
            try:
                partial.write_text(json.dumps(meta), encoding="utf-8")
                replace_with_retry(partial, sidecar)
            except BaseException:
                partial.unlink(missing_ok=True)
                raise
        self._prune(keep=sprite)
        return built

    def _prune(self, *, keep: Path) -> None:
        """Remove the oldest sprites beyond `max_files`, never `keep`."""
        try:
            sprites = sorted(
                (p for p in self.directory.glob("fs_*.jpg") if not p.stem.endswith(".part")),
                key=lambda p: p.stat().st_mtime_ns,
            )
        except OSError:
            return
        for old in sprites[: max(0, len(sprites) - self.max_files)]:
            if old == keep:
                continue
            with contextlib.suppress(OSError):
                old.with_suffix(".json").unlink(missing_ok=True)
                old.unlink(missing_ok=True)


def filmstrip(
    video_path: Path,
    start_s: float,
    end_s: float,
    frames: int,
    tile_height: int,
    *,
    cache_dir: Path,
    origin_s: float = 0.0,
    runner: Runner | None = None,
) -> Filmstrip:
    """A cached sprite of `frames` evenly spaced frames of ``[start_s, end_s)`` (VOD time).

    The span is split into `frames` equal slots, one tile each (see the module docstring for
    which frame a tile shows). Tiles past the end of the video repeat the last frame shown.

    Args:
        video_path: The video file.
        start_s: Span start, VOD time; at or after `origin_s`.
        end_s: Span end; the span is cut to `MAX_SPAN_S`.
        frames: Tiles, capped to `MAX_FRAMES` and one per `MIN_FRAME_SPACING_S`.
        tile_height: Tile height in pixels, clamped to the tile bounds and made even.
        cache_dir: The `FilmstripCache` directory.
        origin_s: VOD time at the file's time 0.
        runner: Runs FFmpeg and FFprobe; tests pass a fake.

    Raises:
        ValueError: An invalid span.
        OSError: The video file can't be read, or the cache can't be written.
        FFmpegError: FFprobe or FFmpeg is missing or failed.
    """
    cache = FilmstripCache(cache_dir, runner=runner)
    return cache.build(
        cache.request(video_path, start_s, end_s, frames, tile_height, origin_s=origin_s)
    )


MAX_TRACKED_FILMSTRIPS: Final = 512
"""Sprite states `TimelineFilmstrips` remembers, pending or finished; the oldest beyond it are
dropped (a dropped pending build is skipped when its worker reaches it; a dropped sprite is found
on disk again by its next request)."""

MAX_PENDING_FILMSTRIPS: Final = 32
"""Pending sprite builds `TimelineFilmstrips` keeps tracked; older ones beyond it are dropped with
their requests, so a flood of timeline spans cannot queue an unbounded FFmpeg backlog. The clip
editor polls one span at a time; 32 leaves room for several tabs and rapid clip changes."""


@dataclass(frozen=True, slots=True)
class FilmstripState:
    """Where one requested sprite stands (`TimelineFilmstrips.get`).

    Attributes:
        status: ``preparing`` (queued or being built), ``ready`` or ``failed``.
        frame_times_s: VOD time each tile shows: while preparing, the middle of each tile's
            slot; once ready, the frame the tile holds (`Filmstrip.frame_times_s`).
        tile_width: While preparing, `tile_height` at 16:9; once ready, the sprite's own.
        tile_height: One tile's height in pixels.
        media_id: The media ID the sprite is served under, once ready.
        path: The sprite, once ready.
    """

    status: Literal["preparing", "ready", "failed"]
    frame_times_s: tuple[float, ...]
    tile_width: int
    tile_height: int
    media_id: str | None = None
    path: Path | None = None


class TimelineFilmstrips:
    """The sprites timeline requests ask for, each built once on a background worker.

    `get` never runs FFmpeg. It reports a sprite already on disk (`FilmstripCache`) as ready,
    giving it a media ID through `register`, and a new one as ``preparing`` with a key for the
    caller's worker to pass to `build`. A failure is reported once and then forgotten, so a
    later request tries again. At most `MAX_TRACKED_FILMSTRIPS` sprites are remembered and at
    most `MAX_PENDING_FILMSTRIPS` of them may be preparing; older ones are evicted, and a
    queued build for an evicted sprite becomes a no-op.

    Thread-safe. `register` runs with this object's lock held, so it must not call back here,
    and callers must not hold a lock `register` takes while calling in.

    Args:
        cache: Where sprites are stored.
        register: Gives a sprite file a media ID the media route serves.
    """

    def __init__(self, cache: FilmstripCache, register: Callable[[Path], str]) -> None:
        self.cache = cache
        self._register = register
        self._lock = threading.Lock()
        self._states: dict[str, FilmstripState] = {}
        self._requests: dict[str, FilmstripRequest] = {}

    def get(
        self,
        video_path: Path,
        start_s: float,
        end_s: float,
        frames: int,
        tile_height: int,
        *,
        origin_s: float = 0.0,
    ) -> tuple[FilmstripState, str | None]:
        """The state of a sprite of `frames` tiles over ``[start_s, end_s)`` of `video_path`.

        The arguments are bounded as in `FilmstripCache.request`; `origin_s` is the VOD time
        at the file's time 0.

        Returns:
            The state, and the key to pass to `build` when the caller has to queue the build
            (None when the sprite is ready, failed or already queued).

        Raises:
            ValueError: An invalid span, or one that starts before the file does.
            OSError: The video file can't be read.
        """
        request = self.cache.request(
            video_path, start_s, end_s, frames, tile_height, origin_s=origin_s
        )
        key = request.key
        with self._lock:
            state = self._states.get(key)
            if state is not None and state.status == "failed":
                del self._states[key]  # reported once: the next request tries again
                return state, None
            if state is not None and (
                state.status == "preparing" or (state.path is not None and state.path.is_file())
            ):
                return state, None
            built = self.cache.lookup(request)  # a sprite made earlier, or before a restart
            if built is not None:
                return self._ready_locked(key, built), None
            n = request.frames
            slot_s = (request.end_s - request.start_s) / n
            state = FilmstripState(
                "preparing",
                tuple(round(request.start_s + (k + 0.5) * slot_s, 3) for k in range(n)),
                tile_width=max(2, round(request.tile_height * 16 / 9 / 2) * 2),
                tile_height=request.tile_height,
            )
            self._remember_locked(key, state)
            self._requests[key] = request
            return state, key

    def source(self, key: str) -> Path | None:
        """The video file the sprite queued under `key` is built from (None if not queued).

        The caller leases it for the build, so nothing removes it while FFmpeg reads it.
        """
        with self._lock:
            request = self._requests.get(key)
        return None if request is None else request.video_path

    def build(self, key: str) -> None:
        """Build the sprite `get` queued under `key` (on a worker): ready, or failed.

        A video file moved, removed or replaced since `get` isn't built under the old file's
        key: the sprite is forgotten instead, so the next request queues it again for whatever
        file the media is in now.
        """
        with self._lock:
            request = self._requests.get(key)
            state = self._states.get(key)
        if request is None or state is None or state.status != "preparing":
            return
        try:
            identity = _file_identity(request.video_path)
        except OSError:
            identity = None
        if identity != request.identity:
            with self._lock:
                if self._requests.get(key) is request:
                    del self._requests[key]
                if self._states.get(key) is state:
                    del self._states[key]
            return
        try:
            built = self.cache.build(request)
        except (FFmpegError, OSError, ValueError) as exc:
            log.warning("filmstrip failed source=%s: %s", request.video_path, exc)
            self.fail(key, request=request, state=state)
            return
        with self._lock:
            if self._requests.get(key) is request:
                del self._requests[key]
            if self._states.get(key) is state:
                self._ready_locked(key, built)

    def fail(
        self,
        key: str,
        *,
        request: FilmstripRequest | None = None,
        state: FilmstripState | None = None,
    ) -> None:
        """Mark the sprite queued under `key` failed (its build raised).

        `build` passes the request and state it started with; if the key was evicted and
        recreated meanwhile, that old build leaves the recreated entry alone. Called without
        them (an unexpected build error on the worker), the current preparing sprite fails.
        """
        with self._lock:
            current_request = self._requests.get(key)
            current_state = self._states.get(key)
            if (request is not None and current_request is not request) or (
                state is not None and current_state is not state
            ):
                return
            if current_request is not None:
                del self._requests[key]
            if current_state is not None and current_state.status == "preparing":
                self._states[key] = FilmstripState(
                    "failed",
                    current_state.frame_times_s,
                    current_state.tile_width,
                    current_state.tile_height,
                )

    def _ready_locked(self, key: str, built: Filmstrip) -> FilmstripState:
        state = FilmstripState(
            "ready",
            built.frame_times_s,
            built.tile_width,
            built.tile_height,
            media_id=self._register(built.path),
            path=built.path,
        )
        self._remember_locked(key, state)
        return state

    def _remember_locked(self, key: str, state: FilmstripState) -> None:
        self._states.pop(key, None)  # newest last, so the oldest are dropped first
        self._states[key] = state
        if state.status == "preparing":
            preparing = [k for k, s in self._states.items() if s.status == "preparing" and k != key]
            for old in preparing[: max(0, len(preparing) + 1 - MAX_PENDING_FILMSTRIPS)]:
                self._drop_locked(old)
        excess = len(self._states) - MAX_TRACKED_FILMSTRIPS
        if excess > 0:
            for old in [k for k in self._states if k != key][:excess]:
                self._drop_locked(old)

    def _drop_locked(self, key: str) -> None:
        del self._states[key]
        self._requests.pop(key, None)


@dataclass(frozen=True, slots=True)
class _VideoInfo:
    container_start_s: float
    width: int
    height: int
    sample_aspect: float


def _render_filmstrip(
    request: FilmstripRequest, sprite: Path, *, runner: Runner | None
) -> Filmstrip:
    """Write the sprite for `request` to `sprite` (atomically) and describe it."""
    source = request.video_path
    info = _probe_video(source, runner=runner)
    # File time: seconds from the container start, as FFmpeg's -ss counts them.
    start_ft = request.start_s - request.origin_s
    end_ft = request.end_s - request.origin_s
    n = request.frames
    step_s = (end_ft - start_ft) / n
    frames, keyframes = _packet_times(
        source, info.container_start_s, start_ft, end_ft, runner=runner
    )
    chosen = _keyframe_per_slot(keyframes, start_ft, step_s, n)

    height = request.tile_height
    width = round(height * info.width * info.sample_aspect / info.height / 2) * 2
    width = min(MAX_TILE_ASPECT * height, max(2, width))
    write = functools.partial(
        _write_sprite,
        source,
        sprite,
        tiles=n,
        tile_size=(width, height),
        timeout_s=_FILMSTRIP_TIMEOUT_BASE_S + _FILMSTRIP_TIMEOUT_PER_S * (end_ft - start_ft),
        runner=runner,
    )
    sampling: Sampling = "decoded"
    frame_times_ft: Sequence[float] = ()
    if chosen is not None:
        seek_ft = max(0.0, chosen[0] - _SEEK_MARGIN_S)
        terms = "+".join(
            f"between(t,{t - seek_ft - _MATCH_EPSILON_S:.6f},{t - seek_ft + _MATCH_EPSILON_S:.6f})"
            for t in chosen
        )
        try:
            shown = write(
                terms,
                seek_ft=seek_ft,
                length_s=chosen[-1] - seek_ft + 1.0,
                input_options=("-skip_frame", "nokey"),
            )
        except (FFmpegExitError, FFmpegOutputError):  # not one of the times came up: no image
            shown = []
        if len(shown) == n and all(
            abs(seek_ft + got - want) <= _PRINTED_EPSILON_S
            for got, want in zip(shown, chosen, strict=True)
        ):
            sampling, frame_times_ft = "keyframes", chosen
    if sampling == "decoded":
        # Rounded as FFmpeg is given them, so the frames worked out are the ones it picks.
        seek_ft, half_s, slot_s = (round(v, 6) for v in (start_ft, step_s / 2, step_s))
        length_s = end_ft - start_ft
        write(
            f"gte(t,{half_s:.6f}+selected_n*{slot_s:.6f})",
            seek_ft=seek_ft,
            length_s=length_s,
        )
        frame_times_ft = _decoded_frames(frames, seek_ft, half_s, slot_s, n, length_s)
        if not frame_times_ft:  # no packet had a time: report the slot centres
            frame_times_ft = [start_ft + (k + 0.5) * step_s for k in range(n)]
    log.debug(
        "filmstrip built sampling=%s frames=%d span_s=%.1f path=%s",
        sampling,
        n,
        end_ft - start_ft,
        sprite,
    )
    return Filmstrip(
        path=sprite,
        frame_times_s=tuple(round(request.origin_s + t, 3) for t in frame_times_ft),
        tile_width=width,
        tile_height=height,
        sampling=sampling,
    )


def _write_sprite(
    source: Path,
    sprite: Path,
    terms: str,
    *,
    seek_ft: float,
    length_s: float,
    tiles: int,
    tile_size: tuple[int, int],
    timeout_s: float,
    input_options: tuple[str, ...] = (),
    runner: Runner | None,
) -> list[float]:
    """Write one sprite (atomically) of the frames the ``select`` expression `terms` keeps.

    Returns:
        The decoder's time of each frame kept, in seconds from `seek_ft`.
    """
    width, height = tile_size
    # metadata=print writes the frames' times to stdout, but only of frames with metadata. tpad
    # repeats the last frame shown should the video end before every tile is filled.
    filters = (
        f"select='{terms}',scale={width}:{height},setsar=1,"
        "metadata=mode=add:key=tile:value=1,metadata=mode=print:file=-,"
        f"tpad=stop_mode=clone:stop={tiles},tile={tiles}x1"
    )
    partial = sprite.with_name(f"{sprite.stem}.part.jpg")
    command = ffmpeg_command(
        "-y",
        *input_options,
        *("-ss", f"{seek_ft:.6f}", "-t", f"{length_s:.6f}"),
        *TIMELINE_OPTIONS,
        *("-i", source),
        *("-map", "0:v:0", "-an", "-sn", "-dn"),
        *("-vf", filters),
        *("-frames:v", "1", "-q:v", str(FILMSTRIP_JPEG_QUALITY)),
        *("-f", "image2", "-update", "1", partial),
    )
    try:
        stdout = run_command(command, timeout_s=timeout_s, runner=runner).stdout
        if not partial.is_file() or partial.stat().st_size == 0:
            raise FFmpegOutputError(f"FFmpeg wrote no filmstrip image for {source}")
        replace_with_retry(partial, sprite)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    return [float(time) for time in _PRINTED_TIME.findall(stdout.decode("utf-8", errors="replace"))]


def _keyframe_per_slot(
    keyframes: Sequence[float], start_ft: float, step_s: float, n: int
) -> list[float] | None:
    """The keyframe nearest each slot's centre, inside the slot; None if a slot has none."""
    times = np.asarray(sorted(keyframes), dtype=np.float64)
    chosen: list[float] = []
    for k in range(n):
        low = start_ft + k * step_s
        high = low + step_s
        inside = times[(times >= low) & (times < high)]
        if inside.size == 0:
            return None
        centre = low + step_s / 2
        chosen.append(float(inside[np.argmin(np.abs(inside - centre))]))
    return chosen


def _decoded_frames(
    frames: Sequence[float], seek_ft: float, half_s: float, slot_s: float, n: int, length_s: float
) -> list[float]:
    """The frame each tile of a ``decoded`` sprite holds (file time), or [] without frames.

    Replays the run's filters over the video's frame times: of the frames in
    ``[seek_ft, seek_ft + length_s)``, ``select`` keeps each one at or after
    ``half_s + selected_n * slot_s`` (its time from `seek_ft`, ``selected_n`` counting the
    frames kept so far), and ``tpad`` fills the tiles left over with the last frame kept. So
    after a gap in the timestamps the next tiles take the frames just after it, one each.

    Args:
        frames: Every video frame's time, file time (`_packet_times`).
        seek_ft: Where the run starts reading, file time.
        half_s: The first tile's offset from `seek_ft`: half a slot.
        slot_s: Seconds per tile.
        n: Tiles.
        length_s: How much the run reads.
    """
    kept: list[float] = []
    for time_ft in sorted(frames):
        offset = time_ft - seek_ft
        if offset < 0:
            continue
        if offset >= length_s or len(kept) == n:
            break
        if offset >= half_s + len(kept) * slot_s:
            kept.append(time_ft)
    return kept + kept[-1:] * (n - len(kept)) if kept else []


def _probe_video(path: Path, *, runner: Runner | None) -> _VideoInfo:
    """The container start and the first video stream's size and sample aspect ratio."""
    if not path.is_file():
        raise FileNotFoundError(f"video file not found: {path}")
    command = ffprobe_command(
        "-select_streams",
        "v:0",
        "-print_format",
        "json",
        "-show_entries",
        "format=start_time:stream=width,height,sample_aspect_ratio",
        path,
    )
    root = _json_object(run_command(command, timeout_s=PROBE_TIMEOUT_S, runner=runner).stdout)
    streams = root.get("streams")
    if not isinstance(streams, list) or not streams or not isinstance(streams[0], dict):
        raise FFmpegOutputError(f"{path} has no video stream")
    stream: dict[str, object] = streams[0]
    width, height = stream.get("width"), stream.get("height")
    if not (isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0):
        raise FFmpegOutputError(f"unexpected ffprobe output for {path}: no video size")
    container = root.get("format")
    start = _seconds(container.get("start_time") if isinstance(container, dict) else None)
    return _VideoInfo(
        container_start_s=0.0 if start is None else start,
        width=width,
        height=height,
        sample_aspect=_aspect(stream.get("sample_aspect_ratio")),
    )


def _packet_times(
    path: Path,
    container_start_s: float,
    start_ft: float,
    end_ft: float,
    *,
    runner: Runner | None,
) -> tuple[list[float], list[float]]:
    """Video frame times and keyframe times (file time) in about ``[start_ft, end_ft]``.

    Read from the packets, without decoding; a packet without a time, or one the decoder
    discards (before the start of an MP4's edit list), is left out. The packet list is printed
    as CSV (``pts_time,flags`` per line): a 90 s span at 60 fps is 5,400 packets, which ffprobe
    prints as CSV in about half the time it takes as JSON.

    Returns:
        ``(frames, keyframes)``, each in the order the packets are stored (decoding order).
    """
    end = f"{container_start_s + end_ft + _READ_PAST_END_S:.6f}"
    # Without a start, ffprobe reads from the beginning of the file instead of seeking.
    interval = f"{container_start_s + start_ft:.6f}%{end}" if start_ft > 0 else f"%{end}"
    command = ffprobe_command(
        "-select_streams",
        "v:0",
        "-read_intervals",
        interval,
        "-print_format",
        "csv=print_section=0",
        "-show_entries",
        "packet=pts_time,flags",
        path,
    )
    stdout = run_command(command, timeout_s=_PACKET_PROBE_TIMEOUT_S, runner=runner).stdout
    frames: list[float] = []
    keyframes: list[float] = []
    for line in stdout.decode("utf-8", errors="replace").splitlines():
        time_text, _, flags = line.strip().partition(",")
        time_s = _seconds(time_text)
        # Flags are "K" or "_" (keyframe), then "D" or "_": the decoder drops a "D" packet.
        if time_s is None or flags[1:2] == "D":
            continue
        frames.append(time_s - container_start_s)
        if flags.startswith("K"):
            keyframes.append(time_s - container_start_s)
    return frames, keyframes


def _json_object(stdout: bytes) -> dict[str, object]:
    try:
        data: object = json.loads(stdout.decode("utf-8", errors="replace"))
    except json.JSONDecodeError as exc:
        raise FFmpegOutputError(f"unexpected ffprobe output: {exc}") from None
    if not isinstance(data, dict):
        raise FFmpegOutputError("unexpected ffprobe output: not a JSON object")
    return data


def _seconds(value: object) -> float | None:
    # ffprobe prints times as JSON strings, or "N/A" / nothing when unknown.
    if not isinstance(value, str | int | float) or value == "N/A":
        return None
    try:
        seconds = float(value)
    except ValueError:
        return None
    return seconds if math.isfinite(seconds) else None


def _aspect(value: object) -> float:
    """A sample aspect ratio like ``"4:3"``; 1.0 when unknown (``"0:1"``, ``"N/A"``, missing)."""
    if not isinstance(value, str):
        return 1.0
    num, _, den = value.partition(":")
    try:
        ratio = float(num) / float(den)
    except (ValueError, ZeroDivisionError):
        return 1.0
    return ratio if math.isfinite(ratio) and ratio > 0 else 1.0
