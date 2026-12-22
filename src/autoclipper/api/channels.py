"""Channel listings (§ 9.7) and single VOD lookups (§ 3.10), on Twitch and YouTube.

The Twitch channel listing resolves a Twitch channel link or login via Helix Get Users, checks
whether the channel is currently live via Get Streams so an in-progress recording isn't offered as
a past broadcast, and lists recent archive VODs via Get Videos (paginated up to `limit`). It marks
VODs that already have an analysis result on disk or a finished job in the current server
session. The VOD lookup (#259) resolves one VOD link with Get Videos and its channel with Get
Users. A YouTube channel or video is read with yt-dlp instead
(`autoclipper.ingest.youtube_channel`, `autoclipper.ingest.youtube`) and needs no Twitch
credentials. In ``mock`` mode both serve matching synthetic scenarios, also without credentials.

``/vods/{video_id}/frames`` (§ 3.10a) is a strip of pictures from the whole video for the setup
page, from the site's own seek pictures (`autoclipper.ingest.storyboard`).
"""

import logging
import re
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager, nullcontext
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Final

from fastapi import FastAPI, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from autoclipper.analyze import result_path
from autoclipper.api import mock
from autoclipper.api.service import ApiException, MockService
from autoclipper.config import MissingSettingError, TwitchCredentials, get_settings
from autoclipper.ingest.media import validate_video_id, vod_url
from autoclipper.ingest.storyboard import (
    DEFAULT_FRAMES,
    MAX_FRAMES,
    MIN_FRAMES,
    SheetFetcher,
    Storyboard,
    StoryboardError,
    film_strip,
    storyboard_from_info,
)
from autoclipper.ingest.twitch_api import (
    Broadcaster,
    HelixClient,
    TwitchAPIError,
    TwitchAuthError,
    TwitchNotFoundError,
    TwitchRateLimitError,
    Vod,
    resolve_thumbnail_url,
)
from autoclipper.ingest.youtube import (
    InfoFetcher,
    YouTubeLookupError,
    fetch_youtube_video,
    to_broadcaster,
    ytdlp_info,
)
from autoclipper.ingest.youtube_channel import TabFetcher, YouTubeChannelCache, ytdlp_tab
from autoclipper.schemas import (
    ChannelInfo,
    ChannelVod,
    ChannelVodsResponse,
    VodInfo,
    invalid_vod_message,
    is_youtube_video_id,
    parse_channel,
    parse_vod,
    parse_youtube_channel,
)

log = logging.getLogger(__name__)

DEFAULT_CHANNEL_VOD_LIMIT: Final = 20
MAX_CHANNEL_VOD_LIMIT: Final = 100
# Twitch Get Videos reference specifies 320x180 for VOD thumbnails (docs/data/data-sources.md § 1).
THUMBNAIL_WIDTH: Final = 320
THUMBNAIL_HEIGHT: Final = 180

_JSON_TYPE: Final = "application/json; charset=utf-8"
_NO_STORE: Final = {"Cache-Control": "no-store"}
# A finished video's pictures don't change; the page asks again on every visit.
_FRAMES_CACHE: Final = {"Cache-Control": "private, max-age=3600"}
_INT_QUERY_PATTERN: Final = re.compile(r"^[+-]?[0-9]+$")

type HelixFactory = Callable[[], HelixClient]


class ChannelVodsQuery(BaseModel):
    """Strict query parameters for ``GET /api/v1/channels/vods`` (§ 1, § 9.7)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    channel: str = Field(description="Twitch channel URL or login, or YouTube URL or @handle.")
    limit: int = Field(
        default=DEFAULT_CHANNEL_VOD_LIMIT,
        ge=1,
        le=MAX_CHANNEL_VOD_LIMIT,
        description="Maximum number of recent VODs or videos to return.",
    )

    @field_validator("limit", mode="before")
    @classmethod
    def _strict_int_query(cls, value: object) -> object:
        if isinstance(value, bool):
            raise ValueError("limit must be an integer")
        if isinstance(value, str):
            stripped = value.strip()
            if not _INT_QUERY_PATTERN.fullmatch(stripped):
                raise ValueError("limit must be an integer")
            return int(stripped)
        return value


class VodLookupQuery(BaseModel):
    """Strict query parameters for ``GET /api/v1/vods/lookup`` (§ 1, § 3.10)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    vod: str = Field(description="Twitch VOD link or numeric video ID.")


class VodFramesQuery(BaseModel):
    """Strict query parameters for ``GET /api/v1/vods/{video_id}/frames`` (§ 3.10a)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    count: int = Field(
        default=DEFAULT_FRAMES,
        ge=MIN_FRAMES,
        le=MAX_FRAMES,
        description="How many pictures to put side by side.",
    )


class _SeekPictures:
    """Where the looked-up videos' seek pictures are, so a page isn't read twice for them.

    A YouTube lookup reads the same page (`info` passes it on); a Twitch VOD's is read here.
    """

    _KEPT: Final = 64

    def __init__(self, fetch_info: InfoFetcher, fetch_sheet: SheetFetcher | None) -> None:
        self._fetch_info = fetch_info
        self._fetch_sheet = fetch_sheet
        self._lock = threading.Lock()
        self._found: OrderedDict[str, tuple[Storyboard, float]] = OrderedDict()

    def info(self, url: str) -> Mapping[str, object]:
        """yt-dlp's info for a page, noting its seek pictures."""
        info = self._fetch_info(url)
        board = storyboard_from_info(info)
        duration = info.get("duration")
        if board is not None and isinstance(duration, int | float) and duration > 0:
            with self._lock:
                self._found[url] = (board, float(duration))
                self._found.move_to_end(url)
                while len(self._found) > self._KEPT:
                    self._found.popitem(last=False)
        return info

    def strip(self, video_id: str, count: int) -> bytes | None:
        """`count` pictures of the video side by side (JPEG), or None when there are none."""
        url = vod_url(video_id)
        with self._lock:
            found = self._found.get(url)
        if found is None:
            try:
                self.info(url)
            except Exception as exc:  # yt-dlp's errors; the page does without the pictures
                log.info("no preview pictures video_id=%s: %s", video_id, type(exc).__name__)
                return None
            with self._lock:
                found = self._found.get(url)
            if found is None:
                return None
        board, duration_s = found
        try:
            return film_strip(board, duration_s, count, fetch=self._fetch_sheet)
        except StoryboardError as exc:
            log.warning("no preview pictures video_id=%s: %s", video_id, exc)
            with self._lock:
                self._found.pop(url, None)  # its links may have expired: read the page again
            return None


class _SharedHelix:
    """Concurrency-safe session cache for a `HelixClient`, reusing its app token across lookups."""

    def __init__(
        self,
        *,
        credentials_provider: Callable[[], TwitchCredentials] | None = None,
        client_builder: Callable[[TwitchCredentials], HelixClient] = HelixClient,
    ) -> None:
        self._credentials_provider = (
            credentials_provider
            if credentials_provider is not None
            else lambda: get_settings().require_twitch_credentials()
        )
        self._client_builder = client_builder
        self._lock = threading.Lock()
        self._credentials: TwitchCredentials | None = None
        self._client: HelixClient | None = None

    def run[T](self, fn: Callable[[HelixClient], T]) -> T:
        with self._lock:
            creds = self._credentials_provider()
            if self._client is None or self._credentials != creds:
                if self._client is not None:
                    self._client.close()
                self._client = self._client_builder(creds)
                self._credentials = creds
            return fn(self._client)

    def close(self) -> None:
        with self._lock:
            if self._client is not None:
                self._client.close()
                self._client = None
                self._credentials = None


def _has_saved_analysis(artifacts_dir: Path, video_id: str) -> bool:
    """True when an analysis result JSON already exists on disk for `video_id`."""
    try:
        return result_path(artifacts_dir, video_id).is_file()
    except ValueError:
        return False


def list_channel_vods(
    service: MockService,
    channel: str,
    *,
    limit: int = DEFAULT_CHANNEL_VOD_LIMIT,
    helix_factory: HelixFactory | None = None,
    shared_helix: _SharedHelix | None = None,
    youtube: YouTubeChannelCache | None = None,
) -> ChannelVodsResponse:
    """Resolve `channel` and return up to `limit` completed archive VODs with analyzed status.

    A YouTube channel's videos and finished streams come from `youtube` (default: yt-dlp, not
    cached), outside mock mode.

    Raises:
        ApiException: With the contract's § 8 / § 9.7 status and error code on invalid input,
            missing Helix credentials, unknown channel, auth error, or Twitch failure.
    """
    youtube_page = parse_youtube_channel(channel)
    if youtube_page is not None:
        if service.job_runner == "mock":
            return _mock_listing(
                mock.youtube_channel_scenario_for(
                    youtube_page,
                    limit=limit,
                    done_jobs=service.done_jobs_by_video(),
                    active_jobs=service.active_jobs_by_video(),
                )
            )
        return _list_youtube_channel(
            service, youtube_page, limit, YouTubeChannelCache() if youtube is None else youtube
        )
    login = parse_channel(channel)
    if login is None:
        if parse_vod(channel) is not None:
            message = (
                "That's a VOD link or ID, not a channel. Paste a channel link like "
                "twitch.tv/<name> or youtube.com/@<name>."
            )
        else:
            message = (
                "That isn't a Twitch or YouTube channel. Paste a link like twitch.tv/<name> or "
                "youtube.com/@<name>, a Twitch name or a YouTube @handle."
            )
        raise ApiException(422, "invalid_channel", message)

    if helix_factory is None and service.job_runner == "mock":
        return _mock_listing(
            mock.channel_scenario_for(
                login,
                limit=limit,
                done_jobs=service.done_jobs_by_video(),
                active_jobs=service.active_jobs_by_video(),
            )
        )

    def _fetch(helix: HelixClient) -> tuple[Broadcaster, list[Vod], bool]:
        (resolved,) = helix.get_users([login])
        live_stream_id = helix.get_live_stream_id(resolved.broadcaster_id)
        fetch_limit = limit + 1 if live_stream_id is not None else limit
        listing = helix.get_archive_videos(resolved.broadcaster_id, max_results=fetch_limit)
        completed = [
            vod
            for vod in listing.items
            if live_stream_id is None or vod.stream_id != live_stream_id
        ]
        is_truncated = listing.truncated or len(completed) > limit
        return resolved, completed[:limit], is_truncated

    try:
        if helix_factory is not None:
            with helix_factory() as helix:
                broadcaster, vod_items, truncated = _fetch(helix)
        else:
            cache = shared_helix if shared_helix is not None else _SharedHelix()
            ctx: AbstractContextManager[object] = (
                nullcontext() if shared_helix is not None else _close_on_exit(cache)
            )
            with ctx:
                broadcaster, vod_items, truncated = cache.run(_fetch)
    except MissingSettingError as exc:
        raise ApiException(
            503,
            "twitch_credentials_missing",
            "Twitch API credentials aren't configured on this server. Add "
            "your Twitch keys in Settings, or set TWITCH_CLIENT_ID and "
            "TWITCH_CLIENT_SECRET in .env, to browse channel VODs.",
            {"missing": list(exc.names)},
        ) from None
    except TwitchNotFoundError:
        raise ApiException(
            404,
            "channel_not_found",
            "No Twitch channel with that name was found. Check the spelling and try again.",
        ) from None
    except TwitchAuthError as exc:
        log.warning("twitch auth failed during channel lookup login=%s: %s", login, exc)
        raise ApiException(
            502,
            "twitch_auth_failed",
            "Twitch rejected this server's API credentials. Check TWITCH_CLIENT_ID and "
            "TWITCH_CLIENT_SECRET and try again.",
        ) from None
    except TwitchRateLimitError as exc:
        log.warning("twitch rate limit during channel lookup login=%s: %s", login, exc)
        raise ApiException(
            503,
            "upstream_unavailable",
            "Twitch rate-limited this request. Wait a moment and try again.",
        ) from None
    except TwitchAPIError as exc:
        log.warning("twitch API error during channel lookup login=%s: %s", login, exc)
        raise ApiException(
            502,
            "upstream_unavailable",
            "Twitch isn't responding right now. Try again in a moment.",
        ) from None

    # Read completed jobs after the Twitch round trip so jobs that finished mid-lookup are shown.
    done_jobs = service.done_jobs_by_video()
    active_jobs = service.active_jobs_by_video()
    artifacts_dir = (
        service.artifacts_dir if service.artifacts_dir is not None else service.output_dir
    )
    vods = tuple(
        ChannelVod(
            video_id=vod.video_id,
            title=vod.title,
            created_at=vod.created_at,
            duration_s=vod.duration_s,
            thumbnail_url=resolve_thumbnail_url(
                vod.thumbnail_url, width=THUMBNAIL_WIDTH, height=THUMBNAIL_HEIGHT
            ),
            url=f"https://www.twitch.tv/videos/{vod.video_id}",
            view_count=vod.view_count,
            analyzed=(
                vod.video_id in done_jobs or _has_saved_analysis(artifacts_dir, vod.video_id)
            ),
            last_job_id=done_jobs.get(vod.video_id),
            active_job_id=active_jobs.get(vod.video_id),
        )
        for vod in vod_items
    )
    # Remembered like a lookup (#259), so jobs queued from the channel page show the VOD and
    # channel in the Library while they wait.
    for vod, item in zip(vods, vod_items, strict=True):
        service.remember_vod_info(
            VodInfo(
                video_id=vod.video_id,
                title=vod.title,
                broadcaster_id=broadcaster.broadcaster_id,
                broadcaster_login=broadcaster.login,
                broadcaster_display_name=broadcaster.display_name,
                profile_image_url=broadcaster.profile_image_url,
                created_at=item.created_at,
                duration_s=vod.duration_s,
                thumbnail_url=vod.thumbnail_url,
                existing_job_id=vod.last_job_id,
            )
        )
    return ChannelVodsResponse(
        channel=ChannelInfo(
            broadcaster_id=broadcaster.broadcaster_id,
            login=broadcaster.login,
            display_name=broadcaster.display_name,
            profile_image_url=broadcaster.profile_image_url,
        ),
        vods=vods,
        truncated=truncated,
    )


def _mock_listing(outcome: mock.MockChannelOutcome) -> ChannelVodsResponse:
    if outcome.error is not None:
        assert outcome.error_status is not None
        raise ApiException(
            outcome.error_status,
            outcome.error.code,
            outcome.error.message,
            outcome.error.details,
        )
    assert outcome.response is not None
    return outcome.response


def _list_youtube_channel(
    service: MockService, page: str, limit: int, youtube: YouTubeChannelCache
) -> ChannelVodsResponse:
    """A YouTube channel's latest videos and finished live streams (§ 9.7)."""
    try:
        channel = youtube.get(page)
    except YouTubeLookupError as exc:
        log.warning("youtube channel lookup failed problem=%s: %s", exc.problem, exc)
        if exc.problem == "unavailable":
            raise ApiException(404, "channel_not_found", exc.message) from None
        raise ApiException(502, "upstream_unavailable", exc.message) from None
    videos, truncated = channel.latest(limit)
    info = ChannelInfo(
        platform="youtube",
        broadcaster_id=channel.channel_id,
        login=(channel.handle or channel.channel_id).lower(),
        display_name=channel.name,
        profile_image_url=channel.avatar_url,
    )
    # Read after the YouTube round trip, like the Twitch listing.
    done_jobs = service.done_jobs_by_video()
    active_jobs = service.active_jobs_by_video()
    artifacts_dir = (
        service.artifacts_dir if service.artifacts_dir is not None else service.output_dir
    )
    vods = tuple(
        ChannelVod(
            video_id=video.video_id,
            title=video.title,
            created_at=video.created_at,
            created_at_estimated=video.created_at is not None,
            was_live=video.was_live,
            duration_s=video.duration_s,
            thumbnail_url=video.thumbnail_url,
            url=vod_url(video.video_id),
            view_count=video.view_count,
            analyzed=(
                video.video_id in done_jobs or _has_saved_analysis(artifacts_dir, video.video_id)
            ),
            last_job_id=done_jobs.get(video.video_id),
            active_job_id=active_jobs.get(video.video_id),
        )
        for video in videos
    )
    for vod in vods:
        service.remember_vod_info(
            VodInfo(
                video_id=vod.video_id,
                title=vod.title,
                broadcaster_id=info.broadcaster_id,
                broadcaster_login=info.login,
                broadcaster_display_name=info.display_name,
                profile_image_url=info.profile_image_url,
                # Not kept on a job: the analysis reads the video's real date.
                created_at=vod.created_at or datetime.now(tz=UTC),
                duration_s=vod.duration_s,
                thumbnail_url=vod.thumbnail_url,
                existing_job_id=vod.last_job_id,
            )
        )
    return ChannelVodsResponse(channel=info, vods=vods, truncated=truncated)


def _run_helix[T](
    fn: Callable[[HelixClient], T],
    *,
    helix_factory: HelixFactory | None,
    shared_helix: _SharedHelix | None,
) -> T:
    """Run `fn` with a Helix client: the factory's (tests), the shared one, or a one-shot one."""
    if helix_factory is not None:
        with helix_factory() as helix:
            return fn(helix)
    cache = shared_helix if shared_helix is not None else _SharedHelix()
    ctx: AbstractContextManager[object] = (
        nullcontext() if shared_helix is not None else _close_on_exit(cache)
    )
    with ctx:
        return cache.run(fn)


def lookup_vod(
    service: MockService,
    vod: str,
    *,
    helix_factory: HelixFactory | None = None,
    shared_helix: _SharedHelix | None = None,
    youtube_info: InfoFetcher | None = None,
) -> VodInfo:
    """Resolve a VOD link or ID to what the setup page shows about it (§ 3.10, #259).

    A YouTube link (#376) is read with yt-dlp (`youtube_info`, default yt-dlp itself) instead of
    Twitch, outside mock mode.

    Raises:
        ApiException: ``422 invalid_vod_link``, ``404 vod_unavailable``, ``422
            vod_unsupported`` (a highlight or upload), or the Twitch errors of § 8.
    """
    video_id = parse_vod(vod)
    if video_id is None:
        raise ApiException(422, "invalid_vod_link", invalid_vod_message(vod))
    if is_youtube_video_id(video_id) and service.job_runner != "mock":
        return _lookup_youtube(service, video_id, youtube_info)
    if helix_factory is None and service.job_runner == "mock":
        outcome = mock.vod_lookup_for(
            video_id, existing_job_id=service.done_jobs_by_video().get(video_id)
        )
        if outcome.error is not None:
            assert outcome.error_status is not None
            raise ApiException(
                outcome.error_status,
                outcome.error.code,
                outcome.error.message,
                outcome.error.details,
            )
        assert outcome.info is not None
        return outcome.info.model_copy(update=service.vod_lookup_jobs(video_id))

    def _fetch(helix: HelixClient) -> tuple[Vod, Broadcaster | None, bool]:
        (video,) = helix.get_videos([video_id])
        if video.type != "archive":
            return video, None, False  # no channel lookup for a video that can't be analyzed
        # An archive whose stream is still live is still recording, as the channel list
        # checks (§ 9.7). The check is a courtesy: if Twitch can't answer it (other than a rate
        # limit), the VOD is treated as finished instead of failing the whole lookup.
        try:
            live_stream_id = helix.get_live_stream_id(video.broadcaster_id)
        except TwitchRateLimitError:
            raise
        except TwitchAPIError as exc:
            log.warning("could not check whether video_id=%s is still recording: %s", video_id, exc)
            live_stream_id = None
        if live_stream_id is not None and video.stream_id == live_stream_id:
            return video, None, True
        (user,) = helix.get_users_by_id([video.broadcaster_id])
        return video, user, False

    try:
        video, user, recording = _run_helix(
            _fetch, helix_factory=helix_factory, shared_helix=shared_helix
        )
    except MissingSettingError as exc:
        raise ApiException(
            503,
            "twitch_credentials_missing",
            "Twitch API credentials aren't configured on this server. Add "
            "your Twitch keys in Settings, or set TWITCH_CLIENT_ID and "
            "TWITCH_CLIENT_SECRET in .env, to look up VODs.",
            {"missing": list(exc.names)},
        ) from None
    except TwitchNotFoundError:
        raise ApiException(404, mock.VOD_UNAVAILABLE.code, mock.VOD_UNAVAILABLE.message) from None
    except TwitchAuthError as exc:
        log.warning("twitch auth failed during VOD lookup video_id=%s: %s", video_id, exc)
        raise ApiException(
            502,
            "twitch_auth_failed",
            "Twitch rejected this server's API credentials. Check TWITCH_CLIENT_ID and "
            "TWITCH_CLIENT_SECRET and try again.",
        ) from None
    except TwitchRateLimitError as exc:
        log.warning("twitch rate limit during VOD lookup video_id=%s: %s", video_id, exc)
        raise ApiException(
            503,
            "upstream_unavailable",
            "Twitch rate-limited this request. Wait a moment and try again.",
        ) from None
    except TwitchAPIError as exc:
        log.warning("twitch API error during VOD lookup video_id=%s: %s", video_id, exc)
        raise ApiException(
            502,
            "upstream_unavailable",
            "Twitch isn't responding right now. Try again in a moment.",
        ) from None
    if recording:
        error = mock.VOD_RECORDING
        raise ApiException(422, error.code, error.message, error.details)
    if user is None:
        raise ApiException(422, mock.VOD_UNSUPPORTED.code, mock.VOD_UNSUPPORTED.message)
    info = VodInfo(
        video_id=video.video_id,
        title=video.title,
        broadcaster_id=user.broadcaster_id,
        broadcaster_login=user.login,
        broadcaster_display_name=user.display_name,
        profile_image_url=user.profile_image_url,
        created_at=video.created_at,
        duration_s=video.duration_s,
        thumbnail_url=resolve_thumbnail_url(
            video.thumbnail_url, width=THUMBNAIL_WIDTH, height=THUMBNAIL_HEIGHT
        ),
        existing_job_id=None,
    )
    service.remember_vod_info(info)
    # Read after the Twitch round trip, like the channel listing.
    return info.model_copy(update=service.vod_lookup_jobs(video.video_id))


def _lookup_youtube(
    service: MockService, video_id: str, youtube_info: InfoFetcher | None
) -> VodInfo:
    """A YouTube video's details for the setup page, read with yt-dlp (#376)."""
    try:
        video = fetch_youtube_video(video_id, fetch_info=youtube_info)
    except YouTubeLookupError as exc:
        log.warning("youtube lookup failed video_id=%s problem=%s: %s", video_id, exc.problem, exc)
        if exc.problem == "unavailable":
            raise ApiException(404, mock.VOD_UNAVAILABLE.code, exc.message) from None
        if exc.problem == "unsupported":
            raise ApiException(422, mock.VOD_UNSUPPORTED.code, exc.message) from None
        raise ApiException(502, "upstream_unavailable", exc.message) from None
    channel = to_broadcaster(video)
    info = VodInfo(
        video_id=video.video_id,
        title=video.title,
        broadcaster_id=channel.broadcaster_id,
        broadcaster_login=channel.login,
        broadcaster_display_name=channel.display_name,
        profile_image_url=None,
        created_at=video.created_at,
        duration_s=video.duration_s,
        thumbnail_url=video.thumbnail_url,
        existing_job_id=None,
    )
    service.remember_vod_info(info)
    return info.model_copy(update=service.vod_lookup_jobs(video.video_id))


class _close_on_exit:
    """Small context manager that closes a one-shot `_SharedHelix`."""

    def __init__(self, target: _SharedHelix) -> None:
        self._target = target

    def __enter__(self) -> _SharedHelix:
        return self._target

    def __exit__(self, *_: object) -> None:
        self._target.close()


def register_channel_routes(
    app: FastAPI,
    service: MockService,
    *,
    api_prefix: str,
    helix_factory: HelixFactory | None = None,
    youtube_info: InfoFetcher | None = None,
    youtube_tab: TabFetcher | None = None,
    sheet_fetcher: SheetFetcher | None = None,
    credentials_provider: Callable[[], TwitchCredentials] | None = None,
) -> Callable[[], None]:
    """Register channel browsing routes on `app` and return a shutdown callback.

    `youtube_info` reads a video page's details for ``/vods/lookup`` (YouTube) and
    ``/vods/{video_id}/frames``, and `youtube_tab` a YouTube channel's lists for
    ``/channels/vods`` (default: yt-dlp). `sheet_fetcher` downloads the seek pictures.
    `credentials_provider` gives the Twitch keys for each lookup (default: `get_settings()`'s).
    """
    shared_helix = (
        _SharedHelix(credentials_provider=credentials_provider) if helix_factory is None else None
    )
    youtube_channels = YouTubeChannelCache(ytdlp_tab if youtube_tab is None else youtube_tab)
    seek_pictures = _SeekPictures(
        ytdlp_info if youtube_info is None else youtube_info, sheet_fetcher
    )

    @app.get(f"{api_prefix}/vods/lookup", response_model=VodInfo)
    def get_vod_lookup(query: Annotated[VodLookupQuery, Query()]) -> Response:
        info = lookup_vod(
            service,
            query.vod,
            helix_factory=helix_factory,
            shared_helix=shared_helix,
            youtube_info=seek_pictures.info,
        )
        return Response(
            content=info.model_dump_json(),
            status_code=200,
            media_type=_JSON_TYPE,
            headers=_NO_STORE,
        )

    @app.get(f"{api_prefix}/vods/{{video_id}}/frames")
    def get_vod_frames(video_id: str, query: Annotated[VodFramesQuery, Query()]) -> Response:
        try:
            validate_video_id(video_id)
        except ValueError:
            raise ApiException(422, "invalid_vod_link", invalid_vod_message(video_id)) from None
        strip = None if service.job_runner == "mock" else seek_pictures.strip(video_id, query.count)
        if strip is None:
            return Response(status_code=204, headers=_NO_STORE)
        return Response(content=strip, media_type="image/jpeg", headers=_FRAMES_CACHE)

    @app.get(f"{api_prefix}/channels/vods", response_model=ChannelVodsResponse)
    def get_channel_vods(query: Annotated[ChannelVodsQuery, Query()]) -> Response:
        result = list_channel_vods(
            service,
            query.channel,
            limit=query.limit,
            helix_factory=helix_factory,
            shared_helix=shared_helix,
            youtube=youtube_channels,
        )
        return Response(
            content=result.model_dump_json(),
            status_code=200,
            media_type=_JSON_TYPE,
            headers=_NO_STORE,
        )

    def close() -> None:
        if shared_helix is not None:
            shared_helix.close()

    return close
