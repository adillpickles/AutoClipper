"""YouTube videos (#376): their details and "Most replayed" curve, and the whole video.

A YouTube link (``watch?v=``, ``youtu.be/``, ``/live/``) runs the same analysis as a Twitch VOD.
Its ``video_id`` is ``yt-<YouTube ID>`` (`autoclipper.schemas.parse_vod`). Everything comes from
yt-dlp; there is no Twitch API call, chat replay or viewer-clip snapshot for a YouTube video.

- **Details** (`fetch_youtube_video`): yt-dlp's info for the page, without downloading: title,
  channel, length, upload time, thumbnail and, when YouTube has one, the "Most replayed" curve
  (``heatmap``: about 100 points of ``start_time``, ``end_time`` and ``value`` 0-1). The details
  become a `Vod` row and a `Broadcaster` row like a Twitch VOD's (`to_vod`, `to_broadcaster`),
  and the curve is saved next to them (`write_youtube_meta`, ``processed/youtube/<id>.json``).
- **Scoring** (`heatmap_window_scores`): each 10 s window's score is the curve's mean over the
  window, weighted by overlap, so uneven points and a curve longer or shorter than the video
  are handled. Everyone watches the opening, so the curve's first point is capped at the next
  one's value (`_capped_opening`); otherwise the intro would be the top moment of every video.
- **Video** (`download_youtube_video`): the analysis downloads the audio like a Twitch VOD's
  (`autoclipper.ingest.media.download_audio`, AAC when offered), and then the video
  stream (H.264 up to 1080p when offered), which `autoclipper.ffmpeg` joins with that audio
  into ``raw/video/<key>/full.mp4`` (`video_path_key`: YouTube IDs are case-sensitive). The
  server reads it like a video file the user gave (previews, exports, highlights), so no part
  of the video is downloaded again. The drive's free space is checked before the download and
  before the join (`NotEnoughSpaceError`).
- **Paths**: every file named after a YouTube video uses its `video_path_key`, never the raw
  ID, so two IDs that differ only in case never share a file on Windows or macOS.

yt-dlp needs a JavaScript runtime to read YouTube's pages (`youtube_ytdlp_options`): Deno from
the managed tools folder (``autoclipper setup-tools``), or Deno or Node.js 22+ on ``PATH``. The
challenge solver script is fetched once from yt-dlp's GitHub release and checked against the
hash pinned in yt-dlp (its ``ejs:github`` remote component).

Downloading from YouTube is subject to YouTube's terms of service: the user is responsible for
having the right to use the video (docs/data/data-sources.md § 3a).
"""

import errno
import json
import logging
import math
import re
import shutil
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Final, Literal

import polars as pl

from autoclipper.export.seek import covered_span, probe_media_and_times, probe_stream_ends
from autoclipper.ffmpeg import (
    FFmpegError,
    FFmpegExitError,
    FFmpegOutputError,
    Runner,
    ffmpeg_command,
    run_command,
)
from autoclipper.fsutil import replace_with_retry
from autoclipper.ingest.media import (
    Downloader,
    DownloadIntegrityError,
    DownloadRequest,
    YtDlpDownloader,
    classify_download_error,
    raw_video_dir,
    video_path_key,
    vod_url,
    youtube_ytdlp_options,
)
from autoclipper.ingest.twitch_api import Broadcaster, Vod
from autoclipper.schemas import YOUTUBE_PREFIX, is_youtube_video_id

log = logging.getLogger(__name__)

YOUTUBE_META_VERSION: Final = 1
"""The ``version`` of ``processed/youtube/<id>.json``; bump when its fields change."""

VIDEO_FORMAT_SELECTOR: Final = (
    "bestvideo[height<=1080][vcodec^=avc1]/bestvideo[height<=1080]/bestvideo"
)
"""The video-only stream to download: H.264 (which browsers play and the preview reuses as it
is) up to 1080p, else the best other codec up to 1080p, else the best there is."""

AUDIO_SHARE: Final = 0.2
"""The audio download's share of a YouTube video's download stage; the video is the rest."""

MERGE_TIMEOUT_BASE_S: Final = 120.0
MERGE_TIMEOUT_PER_S: Final = 0.1
"""Joining copies the streams without decoding: seconds per second of video, plus a base."""

VIDEO_DURATION_TOLERANCE_S: Final = 3.0
VIDEO_DURATION_TOLERANCE_FRACTION: Final = 0.01
"""How far the joined video may play from the length YouTube reports."""

VIDEO_BYTES_PER_S_ESTIMATE: Final = 600_000
"""Bytes per second of video assumed before the picture is downloaded (about 4.8 Mbit/s, YouTube's
1080p H.264 at 30 fps), to check the drive has room for it and for the joined copy."""

FREE_SPACE_MARGIN_BYTES: Final = 256 * 1024 * 1024
"""Room left on the drive after the download and the join, for everything else."""

NO_SPACE_PREFIX: Final = "no space: "
"""Starts the catalog error of a video step stopped by a full drive: analyze reports the rest of
the error, which says how much room it needs, as ``upstream_unavailable`` (try again later)."""

CURVE_RECHECK_AFTER: Final = timedelta(hours=1)
"""How long a saved "no Most replayed curve" answer is trusted: YouTube adds the curve once a
video has enough views, so an analysis after this asks again (the media is kept)."""

UNSUPPORTED_PREFIX: Final = "unsupported: "
"""Starts the catalog error of a video that is live, upcoming or has no length (not yet
analyzable): ingest records it as ``failed`` so a later run tries again, and analyze reports it
as ``vod_unsupported``."""

_UNSUPPORTED_LIVE: Final = frozenset({"is_live", "is_upcoming", "post_live"})
"""yt-dlp's ``live_status`` values of a video that isn't a finished recording yet."""

# yt-dlp's wording (2026.11.23, yt_dlp/extractor/youtube/_video.py) for a video it can't get.
_UNAVAILABLE: Final = re.compile(
    r"video unavailable|private video|video is private|has been removed|"
    r"no longer available|does not exist|not available in your country|"
    r"members[- ]only|join this channel|sign in to confirm your age|age[- ]restricted|"
    r"inappropriate for some users",
    re.IGNORECASE,
)
# A premiere or a scheduled stream that hasn't started: not analyzable yet, but it will be.
_UPCOMING: Final = re.compile(
    r"premieres in|premiere will begin|this live event will begin|live event will begin in|"
    r"scheduled for",
    re.IGNORECASE,
)
_BOT_CHECK: Final = re.compile(r"not a bot", re.IGNORECASE)


# --- The video's details -------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class HeatmapPoint:
    """One point of YouTube's "Most replayed" curve.

    ``value`` is how often ``[start_s, end_s)`` is replayed, 0-1 (1 is the most replayed part).
    """

    start_s: float
    end_s: float
    value: float


@dataclass(frozen=True, slots=True)
class YouTubeVideo:
    """What the analysis needs about one YouTube video.

    Attributes:
        video_id: ``yt-<YouTube ID>``.
        title: The video's title.
        channel_id: YouTube's channel ID (``UC...``).
        channel_name: The channel's name.
        channel_handle: The channel's handle without ``@``, when yt-dlp reports it.
        duration_s: Length in seconds.
        created_at: When the video was published (or its stream started), UTC.
        thumbnail_url: The thumbnail yt-dlp picked, if any.
        view_count: Views at `fetched_at` (0 when unknown).
        live_status: yt-dlp's ``live_status`` (``not_live``, ``was_live``, ...), if known.
        heatmap: The "Most replayed" curve, or None when YouTube has none (new or little-watched
            videos).
        fetched_at: When the details were read (UTC).
    """

    video_id: str
    title: str
    channel_id: str
    channel_name: str
    channel_handle: str | None
    duration_s: float
    created_at: datetime
    thumbnail_url: str | None
    view_count: int
    live_status: str | None
    heatmap: tuple[HeatmapPoint, ...] | None
    fetched_at: datetime


type LookupProblem = Literal["unavailable", "unsupported", "failed"]


class YouTubeLookupError(Exception):
    """yt-dlp couldn't read a YouTube video's details.

    Attributes:
        problem: ``unavailable`` (private, removed, members-only, age-restricted or blocked
            here: retrying won't help), ``unsupported`` (still live, upcoming, or no length)
            or ``failed`` (the network, YouTube's bot check or yt-dlp itself: try again).
        message: A plain sentence for the user, with no path or tool output.
    """

    def __init__(self, problem: LookupProblem, message: str, *, detail: str | None = None) -> None:
        self.problem = problem
        self.message = message
        super().__init__(detail or message)


type InfoFetcher = Callable[[str], Mapping[str, object]]
"""Reads yt-dlp's info dict for a page URL without downloading; tests pass a fake."""


def youtube_id(video_id: str) -> str:
    """The YouTube ID of a ``yt-<id>`` video ID.

    Raises:
        ValueError: `video_id` isn't a YouTube video ID.
    """
    if not is_youtube_video_id(video_id):
        raise ValueError(f"{video_id!r} isn't a YouTube video ID (yt-<id>)")
    return video_id.removeprefix(YOUTUBE_PREFIX)


def ytdlp_info(url: str) -> Mapping[str, object]:
    """yt-dlp's info dict for `url`, read without downloading anything (the real `InfoFetcher`)."""
    import yt_dlp  # Deferred: importing yt-dlp takes about a second.

    from autoclipper.ingest.media import _YtDlpLogger

    options: dict[str, object] = {
        "skip_download": True,
        "noplaylist": True,
        "noprogress": True,
        "color": "never",
        "logger": _YtDlpLogger(),
        **youtube_ytdlp_options(),
    }
    # The ignore: Pyright's bundled yt-dlp stubs type params as a TypedDict (see media._extract).
    with yt_dlp.YoutubeDL(options) as ydl:  # pyright: ignore[reportArgumentType]
        info = ydl.extract_info(url, download=False)
    if not isinstance(info, Mapping):
        raise YouTubeLookupError("failed", "YouTube didn't return this video's details.")
    return info


def fetch_youtube_video(
    video_id: str,
    *,
    fetch_info: InfoFetcher | None = None,
    clock: Callable[[], datetime] = lambda: datetime.now(tz=UTC),
) -> YouTubeVideo:
    """Read a YouTube video's details and "Most replayed" curve with yt-dlp.

    Raises:
        ValueError: `video_id` isn't a YouTube video ID.
        YouTubeLookupError: The video is unavailable, unsupported (live, upcoming, no length) or
            the lookup failed.
    """
    youtube_id(video_id)
    fetch = ytdlp_info if fetch_info is None else fetch_info
    try:
        info = fetch(vod_url(video_id))
    except YouTubeLookupError:
        raise
    except Exception as exc:  # yt-dlp reports everything as DownloadError; read its words
        raise _lookup_error(exc) from exc
    return youtube_video_from_info(info, video_id=video_id, fetched_at=clock())


def _lookup_error(exc: BaseException) -> YouTubeLookupError:
    text = str(exc)
    if _BOT_CHECK.search(text):
        return YouTubeLookupError(
            "failed",
            "YouTube asked to confirm this isn't a bot, so the video couldn't be read. Try "
            "again later.",
            detail=text,
        )
    if _UPCOMING.search(text):
        return YouTubeLookupError(
            "unsupported",
            "This YouTube video hasn't premiered or started yet. Analyze it once the replay is up.",
            detail=text,
        )
    if _UNAVAILABLE.search(text):
        return YouTubeLookupError(
            "unavailable",
            "YouTube won't show this video here: it's private, removed, members-only, "
            "age-restricted or blocked in this region.",
            detail=text,
        )
    classified = classify_download_error(exc, "youtube")
    from autoclipper.ingest.media import DownloadNetworkError

    if isinstance(classified, DownloadNetworkError):
        return YouTubeLookupError(
            "failed",
            "YouTube couldn't be reached. Check the connection and try again.",
            detail=text,
        )
    return YouTubeLookupError(
        "failed",
        "This YouTube video couldn't be read. If it keeps happening, run `autoclipper "
        "setup-tools` (YouTube needs Deno or Node.js 22+) and update yt-dlp.",
        detail=text,
    )


def youtube_video_from_info(
    info: Mapping[str, object], *, video_id: str, fetched_at: datetime
) -> YouTubeVideo:
    """A `YouTubeVideo` from yt-dlp's info dict.

    Raises:
        YouTubeLookupError: ``unsupported`` for a live or upcoming video or one without a length.
    """
    live_status = _text(info.get("live_status"))
    if live_status in _UNSUPPORTED_LIVE or info.get("is_live") is True:
        raise YouTubeLookupError(
            "unsupported",
            "This YouTube stream is still live or hasn't started. Analyze it once the "
            "replay is up.",
        )
    duration = _number(info.get("duration"))
    if duration is None or duration <= 0:
        raise YouTubeLookupError(
            "unsupported",
            "YouTube doesn't report a length for this video, so it can't be analyzed.",
        )
    handle = _text(info.get("uploader_id"))
    channel_id = _text(info.get("channel_id")) or handle or "youtube"
    return YouTubeVideo(
        video_id=video_id,
        title=_text(info.get("title")) or video_id,
        channel_id=channel_id,
        channel_name=_text(info.get("channel")) or _text(info.get("uploader")) or channel_id,
        channel_handle=handle.removeprefix("@") if handle and handle.startswith("@") else None,
        duration_s=float(duration),
        created_at=_published_at(info) or fetched_at,
        thumbnail_url=_text(info.get("thumbnail")),
        view_count=int(_number(info.get("view_count")) or 0),
        live_status=live_status,
        heatmap=parse_heatmap(info.get("heatmap")),
        fetched_at=fetched_at,
    )


def parse_heatmap(raw: object) -> tuple[HeatmapPoint, ...] | None:
    """The "Most replayed" points in yt-dlp's ``heatmap``, in time order; None when there are none.

    Points without a finite, non-negative span or a finite value are dropped; values are clamped
    to 0-1.
    """
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes):
        return None
    points: list[HeatmapPoint] = []
    for item in raw:
        if not isinstance(item, Mapping):
            continue
        start = _number(item.get("start_time"))
        end = _number(item.get("end_time"))
        value = _number(item.get("value"))
        if start is None or end is None or value is None or start < 0 or end <= start:
            continue
        points.append(HeatmapPoint(float(start), float(end), min(max(float(value), 0.0), 1.0)))
    points.sort(key=lambda p: (p.start_s, p.end_s))
    return tuple(points) or None


def _published_at(info: Mapping[str, object]) -> datetime | None:
    for key in ("release_timestamp", "timestamp"):
        stamp = _number(info.get(key))
        if stamp is not None:
            try:
                return datetime.fromtimestamp(stamp, tz=UTC)
            except (OverflowError, OSError, ValueError):
                continue
    upload_date = _text(info.get("upload_date"))
    if upload_date and re.fullmatch(r"[0-9]{8}", upload_date):
        try:
            return datetime.strptime(upload_date, "%Y%m%d").replace(tzinfo=UTC)
        except ValueError:
            return None
    return None


def _text(value: object) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if math.isfinite(value) else None


def to_vod(video: YouTubeVideo) -> Vod:
    """The video as a ``vods`` row (data-model.md): an archive with nothing muted."""
    return Vod(
        video_id=video.video_id,
        broadcaster_id=video.channel_id,
        stream_id=None,
        title=video.title,
        created_at=video.created_at,
        duration_s=video.duration_s,
        type="archive",
        language="other",
        view_count=video.view_count,
        muted_segments=(),
        game_ids=None,
        fetched_at=video.fetched_at,
        thumbnail_url=video.thumbnail_url,
    )


def to_broadcaster(video: YouTubeVideo) -> Broadcaster:
    """The video's channel as a ``broadcasters`` row: its handle as the login when it has one."""
    login = (video.channel_handle or video.channel_id).lower()
    return Broadcaster(
        broadcaster_id=video.channel_id,
        login=login,
        display_name=video.channel_name,
        broadcaster_type="",
        fetched_at=video.fetched_at,
    )


# --- Saved details -------------------------------------------------------------------------------


def youtube_meta_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/processed/youtube/<key>.json`` (`video_path_key`): the curve and details."""
    return data_dir / "processed" / "youtube" / f"{video_path_key(video_id)}.json"


def write_youtube_meta(data_dir: Path, video: YouTubeVideo) -> Path:
    """Save the video's details and "Most replayed" curve, atomically."""
    path = youtube_meta_path(data_dir, video.video_id)
    payload = {
        "version": YOUTUBE_META_VERSION,
        "video_id": video.video_id,
        "title": video.title,
        "channel_id": video.channel_id,
        "channel_name": video.channel_name,
        "channel_handle": video.channel_handle,
        "duration_s": video.duration_s,
        "created_at": video.created_at.isoformat(),
        "thumbnail_url": video.thumbnail_url,
        "view_count": video.view_count,
        "live_status": video.live_status,
        "heatmap": None
        if video.heatmap is None
        else [[p.start_s, p.end_s, p.value] for p in video.heatmap],
        "fetched_at": video.fetched_at.isoformat(),
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.part")
    try:
        temp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8", newline="\n")
        replace_with_retry(temp, path)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise
    return path


def read_youtube_heatmap(data_dir: Path, video_id: str) -> tuple[HeatmapPoint, ...] | None:
    """The saved "Most replayed" curve of a YouTube video, or None (none saved, or unreadable)."""
    path = youtube_meta_path(data_dir, video_id)
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    raw = data.get("heatmap") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return None
    return parse_heatmap(
        [
            {"start_time": item[0], "end_time": item[1], "value": item[2]}
            for item in raw
            if isinstance(item, list) and len(item) == 3
        ]
    )


def curve_recheck_due(data_dir: Path, video_id: str, now: datetime) -> bool:
    """Whether to ask YouTube again for a video saved without a "Most replayed" curve.

    True when the saved details have no curve and were read more than `CURVE_RECHECK_AFTER`
    before `now` (or when they don't say when). False when they have a curve or can't be read.
    """
    try:
        data: object = json.loads(youtube_meta_path(data_dir, video_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict) or data.get("heatmap") is not None:
        return False
    try:
        fetched_at = datetime.fromisoformat(str(data.get("fetched_at")))
    except ValueError:
        return True
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=UTC)
    return now - fetched_at >= CURVE_RECHECK_AFTER


def youtube_meta_exists(data_dir: Path, video_id: str) -> bool:
    """Whether the video's details were saved (the metadata step's output)."""
    return youtube_meta_path(data_dir, video_id).is_file()


# --- Scoring -------------------------------------------------------------------------------------


def _capped_opening(heatmap: Sequence[HeatmapPoint]) -> list[HeatmapPoint]:
    """The curve with its first point no higher than the second (everyone watches the start)."""
    points = list(heatmap)
    if len(points) >= 2 and points[0].value > points[1].value:
        first = points[0]
        points[0] = HeatmapPoint(first.start_s, first.end_s, points[1].value)
    return points


def heatmap_window_scores(windows: pl.DataFrame, heatmap: Sequence[HeatmapPoint]) -> pl.DataFrame:
    """Each window's "Most replayed" score: the curve's overlap-weighted mean over the window.

    The curve's opening point is capped first (`_capped_opening`). A window the curve doesn't
    reach (a video longer than its curve) scores 0.

    Args:
        windows: ``window_id``, ``start_s`` and ``end_s`` of each window.
        heatmap: The curve, in any order.

    Returns:
        ``window_id``, ``start_s``, ``end_s`` and ``score`` (0-1), one row per window, in the
        windows' order.
    """
    points = _capped_opening(sorted(heatmap, key=lambda p: (p.start_s, p.end_s)))
    scores: list[float] = []
    for start, end in zip(windows["start_s"].to_list(), windows["end_s"].to_list(), strict=True):
        weight = 0.0
        total = 0.0
        for point in points:
            overlap = min(end, point.end_s) - max(start, point.start_s)
            if overlap > 0:
                weight += overlap
                total += overlap * point.value
        scores.append(total / weight if weight > 0 else 0.0)
    return windows.select("window_id", "start_s", "end_s").with_columns(
        score=pl.Series(scores, dtype=pl.Float64)
    )


def heatmap_covers(windows: pl.DataFrame, heatmap: Sequence[HeatmapPoint]) -> bool:
    """Whether the curve reaches any of `windows` (``start_s``, ``end_s``) at all."""
    for start, end in zip(windows["start_s"].to_list(), windows["end_s"].to_list(), strict=True):
        if any(min(end, p.end_s) > max(start, p.start_s) for p in heatmap):
            return True
    return False


def replay_peak(heatmap: Sequence[HeatmapPoint], start_s: float, end_s: float) -> float | None:
    """The highest "Most replayed" value over ``[start_s, end_s)``, opening capped; None if none."""
    values = [
        p.value
        for p in _capped_opening(sorted(heatmap, key=lambda p: (p.start_s, p.end_s)))
        if p.start_s < end_s and p.end_s > start_s
    ]
    return max(values) if values else None


# --- The whole video -----------------------------------------------------------------------------


def youtube_video_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/raw/video/<key>/full.mp4`` (`video_path_key`): the video with its audio."""
    return raw_video_dir(data_dir) / video_path_key(video_id) / "full.mp4"


class NotEnoughSpaceError(Exception):
    """The drive holding the data folder hasn't room for the video and its joined copy.

    Attributes:
        needed_bytes: About how much room the download and join need, or None when the drive
            filled up while they ran.
        free_bytes: Free bytes on the drive.
        message: A plain sentence for the user with the sizes, no path.
    """

    def __init__(self, needed_bytes: int | None, free_bytes: int) -> None:
        self.needed_bytes = needed_bytes
        self.free_bytes = free_bytes
        if needed_bytes is None:
            self.message = (
                "There isn't enough free disk space to download this video: the drive filled up "
                f"while it downloaded and has {_gigabytes(free_bytes)} free. Free some space and "
                "try again."
            )
        else:
            self.message = (
                f"There isn't enough free disk space to download this video: it needs about "
                f"{_gigabytes(needed_bytes)} and the drive has {_gigabytes(free_bytes)} free. "
                "Free some space and try again."
            )
        super().__init__(self.message)


def _gigabytes(n: int) -> str:
    return f"{max(n, 0) / 1024**3:.1f} GB"


def free_bytes(directory: Path) -> int:
    """Free bytes on the drive holding `directory` (or its nearest existing parent)."""
    for candidate in (directory, *directory.parents):
        if candidate.exists():
            return shutil.disk_usage(candidate).free
    return shutil.disk_usage(Path.cwd()).free


def _require_space(directory: Path, needed_bytes: int) -> None:
    free = free_bytes(directory)
    needed = needed_bytes + FREE_SPACE_MARGIN_BYTES
    if free < needed:
        raise NotEnoughSpaceError(needed, free)


# ENOSPC, and Windows' ERROR_HANDLE_DISK_FULL and ERROR_DISK_FULL.
_DISK_FULL_ERRNOS: Final = frozenset({errno.ENOSPC})
_DISK_FULL_WINERRORS: Final = frozenset({39, 112})
_DISK_FULL: Final = re.compile(
    r"no space left on device|not enough space on the disk|disk (?:is )?full", re.IGNORECASE
)


def _disk_full(exc: BaseException) -> bool:
    """Whether `exc` (or what it wraps) says the drive is full."""
    seen: list[BaseException] = []
    pending: list[BaseException] = [exc]
    while pending and len(seen) < 20:
        current = pending.pop()
        if any(current is other for other in seen):
            continue
        seen.append(current)
        if isinstance(current, OSError) and (
            current.errno in _DISK_FULL_ERRNOS
            or getattr(current, "winerror", None) in _DISK_FULL_WINERRORS
        ):
            return True
        text = str(current) + " " + str(getattr(current, "stderr_tail", ""))
        if _DISK_FULL.search(text):
            return True
        exc_info: object = getattr(current, "exc_info", None)  # yt-dlp's DownloadError
        original = exc_info[1] if isinstance(exc_info, tuple) and len(exc_info) == 3 else None
        for linked in (original, current.__cause__, current.__context__):
            if isinstance(linked, BaseException):
                pending.append(linked)
    return False


def _covered_s(path: Path, runner: Runner | None) -> tuple[float | None, float | None]:
    """How long `path`'s first video and first audio stream play (None: no such stream).

    Each stream's own packets, not the container's duration, which the longer stream sets: a
    picture that stopped early would otherwise pass for a whole one.
    """
    info, times = probe_media_and_times(path, runner=runner)
    video = info.video_streams[0].index if info.video_streams else None
    audio = info.audio_streams[0].index if info.audio_streams else None
    indexes = [index for index in (video, audio) if index is not None]
    if not indexes:
        return None, None
    ends = probe_stream_ends(
        path,
        indexes,
        container_start_s=times.container_start_s,
        duration_hint_s=info.duration_s,
        runner=runner,
    )

    def played(index: int | None) -> float | None:
        if index is None:
            return None
        start_s, end_s = covered_span(times, [index], info.duration_s, ends)
        return max(end_s - max(start_s, 0.0), 0.0)

    return played(video), played(audio)


def _short_problem(what: str, played_s: float | None, expected_s: float | None) -> str | None:
    if played_s is None:
        return f"{what} has no stream"
    if expected_s is not None and played_s < expected_s - max(
        VIDEO_DURATION_TOLERANCE_S, VIDEO_DURATION_TOLERANCE_FRACTION * expected_s
    ):
        return f"{what} plays {played_s:.1f} s, but YouTube says the video is {expected_s:.1f} s"
    return None


def _picture_problem(path: Path, expected_s: float | None, runner: Runner | None) -> str | None:
    """Why a downloaded picture can't be joined (unreadable, no video, cut short), or None."""
    try:
        video_s, _ = _covered_s(path, runner)
    except (FFmpegError, OSError) as exc:
        return f"the downloaded picture can't be read: {exc}"
    return _short_problem("the downloaded picture", video_s, expected_s)


def _joined_problem(path: Path, expected_s: float | None, runner: Runner | None) -> str | None:
    """Why a joined file isn't the whole video (unreadable, a stream missing or short), or None."""
    picture, sound = _joined_problems(path, expected_s, runner)
    return picture or sound


def _joined_problems(
    path: Path, expected_s: float | None, runner: Runner | None
) -> tuple[str | None, str | None]:
    """What's wrong with a joined file's picture side and with its audio side (None: fine)."""
    try:
        video_s, audio_s = _covered_s(path, runner)
    except (FFmpegError, OSError) as exc:
        return f"the joined file can't be read: {exc}", None
    return (
        _short_problem("the joined file's video", video_s, expected_s),
        _short_problem("the joined file's audio", audio_s, expected_s),
    )


_STAGED: Final = re.compile(r"video\.download\.[A-Za-z0-9]{1,10}")
"""A finished picture download: yt-dlp's partial files carry another extension (``.part``)."""


def _evict(directory: Path, stem: str) -> None:
    for leftover in directory.glob(f"{stem}.*"):
        leftover.unlink(missing_ok=True)


def download_youtube_video(
    video_id: str,
    *,
    data_dir: Path,
    audio_file: Path,
    duration_s: float | None,
    downloader: Downloader | None = None,
    runner: Runner | None = None,
    on_progress: Callable[[float], None] | None = None,
) -> Path:
    """Download a YouTube video's picture and join it with its downloaded audio (#376).

    Returns at once when ``full.mp4`` exists and both its streams play YouTube's length (an
    older, short one is deleted and made again). The video stream goes to
    ``raw/video/<key>/video.download.<ext>`` (resumed like the audio), then FFmpeg copies it and
    `audio_file`'s audio into ``full.mp4`` without re-encoding, checks each stream plays the
    whole length, and deletes the video-only file.

    A finished picture left by an earlier run is checked before it is joined, and one that is
    unreadable or short is deleted and downloaded again; so is one FFmpeg can't join. A picture
    still downloading, or one whose join stopped on a full drive, is kept to resume. The audio is
    never deleted here.

    Raises:
        AudioDownloadError: The download failed (`classify_download_error`; a missing media file
            on YouTube's servers is a network error, tried again, not a missing video).
        DownloadIntegrityError: The picture or the joined file is unreadable, lacks a stream or
            is short; the bad file is deleted.
        NotEnoughSpaceError: The drive hasn't room for the download and its joined copy (an
            estimate from the length for a picture still to download, the real sizes before
            joining), or it filled up while they ran.
        FFmpegError: FFmpeg couldn't run.
    """
    youtube_id(video_id)
    final = youtube_video_path(data_dir, video_id)
    expected = duration_s
    if final.is_file():
        problem = _joined_problem(final, expected, runner)
        if problem is None:
            log.info("youtube video already downloaded video_id=%s path=%s", video_id, final)
            return final
        log.warning("youtube video kept was bad video_id=%s problem=%s", video_id, problem)
        final.unlink(missing_ok=True)
    directory = final.parent
    stem = "video.download"

    # A picture an earlier run finished: used if it's whole, else downloaded again.
    staged = next(
        (p for p in sorted(directory.glob(f"{stem}.*")) if _STAGED.fullmatch(p.name)), None
    )
    if staged is not None:
        problem = _picture_problem(staged, expected, runner)
        if problem is not None:
            log.warning("youtube picture kept was bad video_id=%s problem=%s", video_id, problem)
            _evict(directory, stem)
            staged = None

    if staged is None:
        # Room for the picture and for the joined copy, which exist together until the join
        # ends. A download already partly done needs only the rest.
        if duration_s is not None:
            estimate = int(duration_s * VIDEO_BYTES_PER_S_ESTIMATE)
            have = sum(p.stat().st_size for p in directory.glob(f"{stem}.*") if p.is_file())
            _require_space(directory, 2 * estimate - min(have, estimate))
        directory.mkdir(parents=True, exist_ok=True)
        request = DownloadRequest(
            vod_url(video_id),
            directory,
            stem,
            on_progress=on_progress,
            format=VIDEO_FORMAT_SELECTOR,
        )
        download = YtDlpDownloader() if downloader is None else downloader
        log.info("downloading youtube video video_id=%s", video_id)
        try:
            media = download(request)
        except Exception as exc:  # every downloader failure becomes a typed error
            if _disk_full(exc):
                raise NotEnoughSpaceError(None, free_bytes(directory)) from exc
            raise classify_download_error(exc, video_id, media_gone_is_unavailable=False) from exc
        problem = _picture_problem(media.path, expected, runner)
        if problem is not None:
            _evict(directory, stem)
            raise DownloadIntegrityError(video_id, problem)
        staged = media.path

    partial = directory / "full.part.mp4"
    # The real sizes: the picture is here, only the joined copy is still to write.
    _require_space(directory, staged.stat().st_size + audio_file.stat().st_size)
    timeout_s = MERGE_TIMEOUT_BASE_S + MERGE_TIMEOUT_PER_S * (expected or 3600.0)
    try:
        run_command(
            ffmpeg_command(
                "-y",
                *("-i", staged, "-i", audio_file),
                *("-map", "0:v:0", "-map", "1:a:0", "-c", "copy"),
                *("-movflags", "+faststart", "-f", "mp4", partial),
            ),
            timeout_s=timeout_s,
            runner=runner,
        )
        picture_problem, sound_problem = _joined_problems(partial, expected, runner)
        if picture_problem is not None:
            _evict(directory, stem)  # the picture passed its check but didn't join: fetch again
        if picture_problem or sound_problem:
            raise DownloadIntegrityError(video_id, picture_problem or sound_problem or "")
        replace_with_retry(partial, final)
    except (FFmpegExitError, FFmpegOutputError, OSError) as exc:
        partial.unlink(missing_ok=True)
        if _disk_full(exc):  # the picture is fine: kept for the next try
            raise NotEnoughSpaceError(None, free_bytes(directory)) from exc
        if isinstance(exc, OSError):
            raise
        _evict(directory, stem)  # FFmpeg can't join this picture: download it again
        raise DownloadIntegrityError(
            video_id, f"joining the video and audio failed: {exc}"
        ) from exc
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    _evict(directory, stem)
    log.info("downloaded youtube video video_id=%s path=%s", video_id, final)
    return final


__all__ = [
    "AUDIO_SHARE",
    "CURVE_RECHECK_AFTER",
    "NO_SPACE_PREFIX",
    "UNSUPPORTED_PREFIX",
    "VIDEO_FORMAT_SELECTOR",
    "HeatmapPoint",
    "InfoFetcher",
    "NotEnoughSpaceError",
    "YouTubeLookupError",
    "YouTubeVideo",
    "curve_recheck_due",
    "download_youtube_video",
    "fetch_youtube_video",
    "free_bytes",
    "heatmap_covers",
    "heatmap_window_scores",
    "parse_heatmap",
    "read_youtube_heatmap",
    "replay_peak",
    "to_broadcaster",
    "to_vod",
    "write_youtube_meta",
    "youtube_id",
    "youtube_meta_exists",
    "youtube_meta_path",
    "youtube_video_from_info",
    "youtube_video_path",
]
