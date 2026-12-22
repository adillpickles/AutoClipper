"""A YouTube channel's latest videos and finished live streams, for the Channels page (§ 9.7).

yt-dlp reads the first page of the channel's Videos and Live tabs, both at once, as flat lists:
no page of any single video is opened, and no Google API key or JavaScript runtime is needed.
Shorts have a tab of their own, which isn't read. Entries the app can't analyze are left out:
live now, upcoming, members-only, or without a length.

YouTube's lists don't give dates, only "3 weeks ago". yt-dlp turns that into a time, which is
kept as an estimate (`YouTubeChannelVideo.created_at`); looking a video up gives its real date.
"""

import logging
import re
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Final
from urllib.parse import quote

from autoclipper.ingest.media import DownloadNetworkError, classify_download_error
from autoclipper.ingest.youtube import (
    _BOT_CHECK,
    _TEMPORARY,
    _UNSUPPORTED_LIVE,
    YouTubeLookupError,
    _number,
    _text,
)
from autoclipper.schemas import YOUTUBE_PREFIX

log = logging.getLogger(__name__)

TAB_PAGE_SIZE: Final = 30
"""Entries read from each tab: YouTube's first page, so one request per tab."""

CACHE_TTL_S: Final = 180.0
"""How long a channel's listing is reused, so opening the page again or switching between tabs
doesn't ask YouTube again. Shorter than the page's own refresh."""
MAX_CACHED_CHANNELS: Final = 64

LOOKUP_TIMEOUT_S: Final = 25.0
"""The longest a lookup waits for the two tabs. yt-dlp's own timeout counts for each of YouTube's
addresses and each try, which adds up to minutes on a network that drops YouTube's packets."""

AVATAR_SIZE_PX: Final = 176

_VIDEO_ID: Final = re.compile(r"[A-Za-z0-9_-]{11}")
_AVATAR_SIZE: Final = re.compile(r"=s[0-9]+")
_RESTRICTED: Final = frozenset({"private", "premium_only", "subscriber_only", "needs_auth"})
"""yt-dlp's ``availability`` values of a video the app can't download."""

# yt-dlp's wording (2026.11.23, yt_dlp/extractor/youtube/_tab.py).
_NO_TAB: Final = re.compile(r"channel does not have a \w+ tab", re.IGNORECASE)
_GONE: Final = re.compile(
    r"HTTP Error 404|does not exist|has been terminated|channel is(?:n.t| not) available",
    re.IGNORECASE,
)

type TabFetcher = Callable[[str], Mapping[str, object]]
"""Reads yt-dlp's flat playlist info for a channel tab's URL; tests pass a fake."""


@dataclass(frozen=True, slots=True)
class YouTubeChannelVideo:
    """One video or finished live stream in a channel's list."""

    video_id: str
    title: str
    duration_s: float
    created_at: datetime | None
    """Roughly when it was published, from "3 weeks ago"; None when YouTube doesn't say."""
    thumbnail_url: str | None
    view_count: int
    was_live: bool


@dataclass(frozen=True, slots=True)
class YouTubeChannel:
    """A channel and the first page of its videos and of its finished live streams."""

    channel_id: str
    name: str
    handle: str | None
    avatar_url: str | None
    videos: tuple[YouTubeChannelVideo, ...]
    streams: tuple[YouTubeChannelVideo, ...]
    more: bool
    """Whether YouTube may list more than this first page."""

    def latest(self, limit: int) -> tuple[list[YouTubeChannelVideo], bool]:
        """The newest `limit` videos and streams together, and whether any were left out.

        Half the places go to each kind, and one kind takes what the other doesn't fill, so a
        channel that posts daily still shows its streams. How many of each there are never
        depends on the estimated dates, so an old video doesn't come and go as they shift.
        """
        n_streams = min(len(self.streams), max(limit // 2, limit - len(self.videos)))
        n_videos = min(len(self.videos), limit - n_streams)
        items = [*self.videos[:n_videos], *self.streams[:n_streams]]
        items.sort(key=lambda v: v.created_at or datetime.min.replace(tzinfo=UTC), reverse=True)
        return items, self.more or len(items) < len(self.videos) + len(self.streams)


def ytdlp_tab(url: str) -> Mapping[str, object]:
    """yt-dlp's flat list for a channel tab (the real `TabFetcher`)."""
    import yt_dlp  # Deferred: importing yt-dlp takes about a second.

    from autoclipper.ingest.media import _YtDlpLogger

    options: dict[str, object] = {
        "skip_download": True,
        "extract_flat": "in_playlist",
        "playlistend": TAB_PAGE_SIZE,
        "extractor_args": {"youtubetab": {"approximate_date": ["1"]}},
        "extractor_retries": 1,
        "socket_timeout": 10,
        "cachedir": False,
        "noprogress": True,
        "color": "never",
        "logger": _YtDlpLogger(),
    }
    # The ignore: Pyright's bundled yt-dlp stubs type params as a TypedDict (see media._extract).
    with yt_dlp.YoutubeDL(options) as ydl:  # pyright: ignore[reportArgumentType]
        info = ydl.extract_info(url, download=False)
    return info if isinstance(info, Mapping) else {}


def fetch_youtube_channel(
    page: str,
    *,
    fetch_tab: TabFetcher = ytdlp_tab,
    clock: Callable[[], datetime] = lambda: datetime.now(tz=UTC),
) -> YouTubeChannel:
    """Read the channel at ``youtube.com/<page>`` (`autoclipper.schemas.parse_youtube_channel`).

    Raises:
        YouTubeLookupError: ``unavailable`` when there is no such channel, ``failed`` when
            YouTube couldn't be read.
    """

    def tab(name: str) -> Mapping[str, object] | None:
        """The tab's list, or None when the channel has no such tab."""
        try:
            return fetch_tab(f"https://www.youtube.com/{quote(page, safe='/@')}/{name}")
        except Exception as exc:  # yt-dlp reports everything as DownloadError; read its words
            if _NO_TAB.search(str(exc)):
                return None
            raise _channel_error(exc, page) from exc

    found: dict[str, Mapping[str, object] | None] = {}
    failed: list[YouTubeLookupError] = []

    def read(name: str) -> None:
        try:
            found[name] = tab(name)
        except YouTubeLookupError as exc:
            failed.append(exc)

    # Daemon threads: one stuck on a silent network never holds up closing the app.
    readers = [
        threading.Thread(target=read, args=(name,), name=f"youtube-{name}", daemon=True)
        for name in ("videos", "streams")
    ]
    deadline = time.monotonic() + LOOKUP_TIMEOUT_S
    for reader in readers:
        reader.start()
    for reader in readers:
        reader.join(max(0.0, deadline - time.monotonic()))
    if failed:
        raise failed[0]
    if len(found) < len(readers):
        raise YouTubeLookupError("failed", "YouTube took too long to answer. Try again later.")
    videos, streams = found["videos"], found["streams"]
    # A channel with neither (only Shorts, or nothing yet) still has a name and a picture.
    info = videos or streams or tab("featured") or {}
    channel_id = _text(info.get("channel_id"))
    name = _text(info.get("channel"))
    if channel_id is None or name is None:
        raise _not_found(page, "YouTube gave no channel for this page")
    handle = _text(info.get("uploader_id"))
    now = clock()
    past_streams = _entries(streams, now, was_live=True)
    listed = {stream.video_id for stream in past_streams}
    return YouTubeChannel(
        channel_id=channel_id,
        name=name,
        handle=handle.removeprefix("@") if handle and handle.startswith("@") else None,
        avatar_url=_avatar_url(info.get("thumbnails")),
        # A channel without tabs answers both requests with the same page.
        videos=tuple(v for v in _entries(videos, now, was_live=False) if v.video_id not in listed),
        streams=past_streams,
        more=any(len(_items(t)) >= TAB_PAGE_SIZE for t in (videos, streams)),
    )


def _items(tab: Mapping[str, object] | None) -> list[Mapping[str, object]]:
    raw = tab.get("entries") if tab else None
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes):
        return []
    return [entry for entry in raw if isinstance(entry, Mapping)]


def _entries(
    tab: Mapping[str, object] | None, now: datetime, *, was_live: bool
) -> tuple[YouTubeChannelVideo, ...]:
    """The tab's videos the app can analyze, newest first as YouTube lists them."""
    found: list[YouTubeChannelVideo] = []
    newest_possible = now
    for entry in _items(tab):
        youtube_id = _text(entry.get("id")) or ""
        duration = _number(entry.get("duration"))
        live_status = _text(entry.get("live_status"))
        if (
            _VIDEO_ID.fullmatch(youtube_id) is None
            or duration is None
            or duration <= 0
            or live_status in _UNSUPPORTED_LIVE
            or entry.get("availability") in _RESTRICTED
            or "/shorts/" in (_text(entry.get("url")) or "")
        ):
            continue
        created_at = _estimated_date(entry.get("timestamp"), now)
        if created_at is not None:
            # "1 hour ago" can be rounded to later than "55 minutes ago": a video is never newer
            # than the one listed before it.
            created_at = newest_possible = min(created_at, newest_possible)
        found.append(
            YouTubeChannelVideo(
                video_id=f"{YOUTUBE_PREFIX}{youtube_id}",
                title=_text(entry.get("title")) or youtube_id,
                duration_s=duration,
                created_at=created_at,
                thumbnail_url=_widest_thumbnail(entry.get("thumbnails")),
                view_count=max(0, int(_number(entry.get("view_count")) or 0)),
                was_live=was_live or live_status == "was_live",
            )
        )
    return tuple(found)


def _estimated_date(value: object, now: datetime) -> datetime | None:
    """When yt-dlp says a video was published, from YouTube's "3 weeks ago".

    yt-dlp rounds a time given in days or longer to the nearest midnight, up to half a day off.
    That is undone, so "1 day ago" stays a day before `now`.
    """
    stamp = _number(value)
    if stamp is None:
        return None
    try:
        date = datetime.fromtimestamp(stamp, tz=UTC)
    except (OverflowError, OSError, ValueError):
        return None
    if stamp % 86_400 == 0 and now - date >= timedelta(hours=12):
        return now - timedelta(days=max(1, round((now - date) / timedelta(days=1))))
    return date


def _thumbnails(raw: object) -> list[Mapping[str, object]]:
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes):
        return []
    return [t for t in raw if isinstance(t, Mapping) and _text(t.get("url"))]


def _widest_thumbnail(raw: object) -> str | None:
    best = max(_thumbnails(raw), key=lambda t: _number(t.get("width")) or 0, default=None)
    return None if best is None else _text(best.get("url"))


def _avatar_url(raw: object) -> str | None:
    """The channel's picture at the size the page shows (banners are in the same list)."""
    for thumbnail in _thumbnails(raw):
        width = _number(thumbnail.get("width"))
        if thumbnail.get("id") == "avatar_uncropped" or (
            width is not None and width == _number(thumbnail.get("height"))
        ):
            url = _text(thumbnail.get("url")) or ""
            return _AVATAR_SIZE.sub(f"=s{AVATAR_SIZE_PX}", url, count=1)
    return None


def _not_found(page: str, detail: str) -> YouTubeLookupError:
    message = (
        "No YouTube channel with that handle was found. Check the spelling, or leave out the @ "
        "for a Twitch channel."
        if page.startswith("@")
        else "That YouTube channel wasn't found. The link may be wrong, or the channel is "
        "gone or blocked in this region."
    )
    return YouTubeLookupError("unavailable", message, detail=detail)


def _channel_error(exc: BaseException, page: str) -> YouTubeLookupError:
    text = str(exc)
    if _BOT_CHECK.search(text) or _TEMPORARY.search(text) or "HTTP Error 429" in text:
        return YouTubeLookupError(
            "failed",
            "YouTube is limiting requests from this computer for now. Try again later.",
            detail=text,
        )
    if _GONE.search(text):
        return _not_found(page, text)
    if isinstance(classify_download_error(exc, "youtube"), DownloadNetworkError):
        return YouTubeLookupError(
            "failed",
            "YouTube couldn't be reached. Check the connection and try again.",
            detail=text,
        )
    return YouTubeLookupError(
        "failed", "This YouTube channel couldn't be read. Try again later.", detail=text
    )


class YouTubeChannelCache:
    """Channel listings kept for `CACHE_TTL_S`, so the page's refreshes don't each ask YouTube."""

    def __init__(
        self,
        fetch_tab: TabFetcher = ytdlp_tab,
        *,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._fetch_tab = fetch_tab
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[float, YouTubeChannel]] = {}

    def get(self, page: str) -> YouTubeChannel:
        """The channel at `page`, from the last `CACHE_TTL_S` or read now.

        Raises:
            YouTubeLookupError: As `fetch_youtube_channel`; a failure isn't kept.
        """
        with self._lock:
            entry = self._entries.get(page)
            if entry is not None and self._monotonic() - entry[0] < CACHE_TTL_S:
                return entry[1]
        channel = fetch_youtube_channel(page, fetch_tab=self._fetch_tab)
        with self._lock:
            # Also under its ID, which the page asks for once a handle or link is tracked.
            for key in {page, f"channel/{channel.channel_id}"}:
                self._entries.pop(key, None)
                self._entries[key] = (self._monotonic(), channel)
            while len(self._entries) > MAX_CACHED_CHANNELS:
                self._entries.pop(next(iter(self._entries)))
        return channel


__all__ = [
    "CACHE_TTL_S",
    "TAB_PAGE_SIZE",
    "TabFetcher",
    "YouTubeChannel",
    "YouTubeChannelCache",
    "YouTubeChannelVideo",
    "fetch_youtube_channel",
    "ytdlp_tab",
]
