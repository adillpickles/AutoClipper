"""Request and response models of the backend API (docs/architecture/api-contract.md).

FastAPI-free, so the CLI and tests can use them too. `AnalysisResult` and its parts live in
`autoclipper.analysis` and are re-exported here. Requests are strict (`ConfigDict(strict=True,
extra="forbid")`, enums as `Literal`); responses always serialize every field, ``null`` for an
empty optional value.
"""

import math
import re
from typing import Annotated, Final, Literal, Self
from urllib.parse import unquote

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

from autoclipper.analysis import (
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    FiniteFloat,
    ScorerInfo,
    SignalStrength,
    UtcDatetime,
    VodSummary,
)
from autoclipper.clip_count import MAX_CLIP_COUNT

__all__ = [
    "AiHelperSettings",
    "AiKeyCheck",
    "AiProvider",
    "AiProviderId",
    "AnalysisResult",
    "AnalysisWarning",
    "ApiError",
    "AppSettings",
    "ArchiveKind",
    "ArchiveOmission",
    "ArchiveStatus",
    "Candidate",
    "CandidateMedia",
    "CaptionOptions",
    "CaptionPlacement",
    "CaptionStyle",
    "ChannelInfo",
    "ChannelVod",
    "ChannelVodsResponse",
    "CheckAiKeyRequest",
    "ClipLength",
    "ClipTimeline",
    "CreateExportRequest",
    "CreateHighlightsRequest",
    "CreateJobRequest",
    "DeleteJobResponse",
    "ErrorResponse",
    "Export",
    "ExportAvailability",
    "Filmstrip",
    "FrameRegion",
    "Framing",
    "Health",
    "HighlightsSegment",
    "HighlightsVideo",
    "Job",
    "JobChannel",
    "JobChannelsResponse",
    "JobListResponse",
    "JobOptions",
    "JobOutputs",
    "JobRenderProgress",
    "JobRenderSummary",
    "JobSummary",
    "OutputCopy",
    "PreflightCheck",
    "PreflightReport",
    "PreflightStatus",
    "PreviewMedia",
    "Profile",
    "ProfileSettings",
    "Progress",
    "Rect",
    "ScorerInfo",
    "SignalStrength",
    "StorageCleanupRequest",
    "StorageCleanupResult",
    "StorageGroup",
    "StorageGroupId",
    "StorageTarget",
    "StorageUsage",
    "StorageVod",
    "ToolSetupItem",
    "ToolSetupName",
    "ToolSetupRequest",
    "ToolSetupState",
    "ToolSetupStatus",
    "UpdateAiHelperRequest",
    "UpdateProfilesRequest",
    "UpdateSettingsRequest",
    "VideoUpload",
    "VodInfo",
    "VodSummary",
    "caption_options_or_none",
    "invalid_vod_message",
    "is_youtube_shorts",
    "is_youtube_video_id",
    "parse_channel",
    "parse_vod",
    "parse_youtube_channel",
]

# The API's version as `/health` reports it (§ 9.5, § 10): 1.2 adds the UI overhaul's
# endpoints and fields (#259), so a client can tell an older backend from a newer one.
SCHEMA_VERSION: Final = "1.2"

type State = Literal["queued", "running", "done", "failed"]
type ArchiveKind = Literal["clips", "highlights"]
# Request layouts (§ 6.1). The open enum of `export.layouts` lists which ones a server renders.
type Layout = Literal["center_crop", "configured_region", "stacked", "fit", "screenshare"]
# Caption looks (§ 6.6); `Health.caption_styles` lists which ones a server renders.
type CaptionStyle = Literal["classic", "bold", "karaoke", "boxed", "minimal"]
# Clip length presets for analysis (§ 3.1); `auto` is the default 20-45 s.
type ClipLength = Literal["auto", "short", "medium", "long"]
type Order = Literal["chronological", "rank", "custom"]
# Where burned-in captions sit (§ 6.6a); null keeps the caption style's own height.
type CaptionPlacement = Literal["top", "center"]

LEGACY_BOTTOM_PLACEMENT: Final = "bottom"
"""A placement before #353, the same height as most styles' own: read as null (§ 6.6a)."""

CAPTION_STYLES: Final[tuple[CaptionStyle, ...]] = ("classic", "bold", "karaoke", "boxed", "minimal")
"""Every caption style the contract defines, in display order (§ 6.6)."""

CLIP_LENGTHS_S: Final[dict[ClipLength, tuple[float, float]]] = {
    "auto": (20.0, 45.0),
    "short": (15.0, 30.0),
    "medium": (30.0, 60.0),
    "long": (60.0, 90.0),
}
"""Target clip duration range of each `clip_length` preset, in seconds (§ 3.1)."""

MIN_RANGE_S: Final = 60.0
"""The shortest analysis range a job may ask for (§ 3.1, ``invalid_range``)."""

MIN_RECT_SIZE: Final = 0.05
"""Smallest width or height of a crop rectangle, as a fraction of the frame (§ 6.1)."""

_RECT_TOLERANCE: Final = 1e-6
_ID_PATTERN: Final = r"^[A-Za-z0-9_-]{1,64}$"
_HEX_COLOR: Final = re.compile(r"^#[0-9A-Fa-f]{6}$")
type PreflightStatus = Literal["ok", "warn", "fail"]
type ToolSetupState = Literal["idle", "running", "done", "failed"]
type ToolSetupName = Literal["ffmpeg", "twitch_downloader", "deno"]

# api-contract.md § 3.1, case-insensitive; the ID is in group 1 or 2.
VOD_PATTERN: Final = re.compile(
    r"^(?:(?:https?://)?(?:www\.|m\.)?twitch\.tv/videos/([0-9]+)/?(?:[?#].*)?|([0-9]+))$",
    re.IGNORECASE,
)

YOUTUBE_PREFIX: Final = "yt-"
"""A YouTube video's ``video_id`` is this prefix and its 11-character YouTube ID (#376), so it
never looks like a Twitch ID (digits) and is safe in file names and URLs."""
_YOUTUBE_ID: Final = r"([A-Za-z0-9_-]{11})"
# api-contract.md § 3.1 (#376): watch, youtu.be and live links, and the stored `yt-<id>` form.
# The host is matched without case; the ID keeps its case (YouTube IDs are case-sensitive).
_YOUTUBE_PATTERNS: Final = (
    re.compile(
        r"^(?:https?://)?(?:(?:www|m|music)\.)?youtube\.com/watch/?\?(?:[^#]*&)?v="
        + _YOUTUBE_ID
        + r"(?:[&#].*)?$",
        re.IGNORECASE,
    ),
    re.compile(r"^(?:https?://)?youtu\.be/" + _YOUTUBE_ID + r"/?(?:[?#].*)?$", re.IGNORECASE),
    re.compile(
        r"^(?:https?://)?(?:(?:www|m)\.)?youtube\.com/live/" + _YOUTUBE_ID + r"/?(?:[?#].*)?$",
        re.IGNORECASE,
    ),
    re.compile(r"^yt-" + _YOUTUBE_ID + r"$"),
)
_YOUTUBE_SHORTS: Final = re.compile(
    r"^(?:https?://)?(?:(?:www|m)\.)?youtube\.com/shorts/", re.IGNORECASE
)
YOUTUBE_VIDEO_ID: Final = re.compile(r"yt-[A-Za-z0-9_-]{11}")
"""A YouTube video's ``video_id`` (`YOUTUBE_PREFIX` and the YouTube ID)."""

# api-contract.md § 9.7: channel URL or bare login. An `@handle` is a YouTube channel.
_CHANNEL_LOGIN_PATTERN: Final = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_]{0,24})$")
_CHANNEL_URL_PATTERN: Final = re.compile(
    r"^(?:https?://)?(?:www\.|m\.)?twitch\.tv/([A-Za-z0-9][A-Za-z0-9_]{0,24})"
    r"(?:/(?:videos|home|about|schedule|clips))?/?(?:[?#].*)?$",
    re.IGNORECASE,
)
_TWITCH_RESERVED_PATHS: Final = frozenset(
    {
        "clips",
        "directory",
        "downloads",
        "drops",
        "inventory",
        "jobs",
        "login",
        "moderator",
        "p",
        "popout",
        "prime",
        "search",
        "settings",
        "signup",
        "subscriptions",
        "turbo",
        "u",
        "user",
        "videos",
        "wallet",
    }
)

YOUTUBE_CHANNEL_PREFIX: Final = "yt:"
"""What starts a YouTube channel's key, before its channel ID: Twitch logins and IDs never
contain `:` (§ 3.7, § 9.7)."""
_YOUTUBE_CHANNEL_URL: Final = re.compile(
    r"^(?:https?://)?(?:(?:www|m)\.)?youtube\.com/([^?#]+)", re.IGNORECASE
)
_YOUTUBE_CHANNEL_ID: Final = re.compile(r"UC[A-Za-z0-9_-]{22}")
# Handles and custom names aren't only ASCII, so this leaves out what can't be in one.
_YOUTUBE_CHANNEL_NAME: Final = re.compile(r"[^\s\x00-\x1f\x7f\ufffd/\\?#@%&:;,<>\"'`]{1,100}")


def parse_vod(text: str) -> str | None:
    """The video ID in a Twitch VOD or YouTube link, or a bare ID (§ 3.1); None if it isn't one.

    A Twitch VOD's ID is its digits; a YouTube video's is ``yt-<its YouTube ID>`` (#376).
    ``/shorts/`` links aren't videos this app analyzes (`is_youtube_shorts`).
    """
    trimmed = text.strip()
    match = VOD_PATTERN.match(trimmed)
    if match is not None:
        video_id = match.group(1) or match.group(2)
        # Only ASCII digits: `[0-9]` with IGNORECASE matches nothing else, but be explicit.
        return video_id if video_id.isascii() else None
    for pattern in _YOUTUBE_PATTERNS:
        youtube = pattern.match(trimmed)
        if youtube is not None and youtube.group(1).isascii():
            return YOUTUBE_PREFIX + youtube.group(1)
    return None


def is_youtube_video_id(video_id: str) -> bool:
    """Whether `video_id` is a YouTube video's (``yt-<id>``), not a Twitch VOD's (#376)."""
    return YOUTUBE_VIDEO_ID.fullmatch(video_id) is not None


def is_youtube_shorts(text: str) -> bool:
    """Whether `text` is a YouTube Shorts link, which the app doesn't analyze (#376)."""
    return _YOUTUBE_SHORTS.match(text.strip()) is not None


INVALID_VOD_LINK_MESSAGE: Final = (
    "That isn't a stream or video link. Paste a Twitch VOD link (twitch.tv/videos/<id>) or a "
    "YouTube video link."
)
"""The message of ``422 invalid_vod_link`` (§ 3.6)."""

YOUTUBE_SHORTS_MESSAGE: Final = (
    "YouTube Shorts aren't supported: they're already short clips. Paste a longer YouTube "
    "video or a Twitch VOD."
)
"""The message of ``422 invalid_vod_link`` for a ``/shorts/`` link (§ 3.6, #376)."""


def invalid_vod_message(text: str) -> str:
    """Why `text` isn't a link `parse_vod` accepts: Shorts get their own message (#376)."""
    return YOUTUBE_SHORTS_MESSAGE if is_youtube_shorts(text) else INVALID_VOD_LINK_MESSAGE


def parse_channel(text: str) -> str | None:
    """The normalized lowercase channel login from a Twitch channel URL or bare login (§ 9.7).

    Rejects VOD links, clip links, non-Twitch URLs, bare numeric IDs, and reserved Twitch routes.
    A YouTube channel, a bare ``@handle`` included, is `parse_youtube_channel`'s.
    """
    trimmed = text.strip()
    if not trimmed:
        return None
    url_match = _CHANNEL_URL_PATTERN.match(trimmed)
    if url_match is not None:
        login = url_match.group(1)
        if not login.isascii():
            return None
        lowered = login.lower()
        if lowered in _TWITCH_RESERVED_PATHS or lowered.isdigit():
            return None
        return lowered
    login_match = _CHANNEL_LOGIN_PATTERN.match(trimmed)
    if login_match is not None:
        login = login_match.group(1)
        lowered = login.lower()
        if not login.isascii() or login.isdigit() or lowered in _TWITCH_RESERVED_PATHS:
            return None
        return lowered
    return None


def parse_youtube_channel(text: str) -> str | None:
    """The page of the YouTube channel `text` names (§ 9.7), or None if it doesn't name one.

    ``@handle`` (in lower case), ``channel/UC…``, ``c/<name>`` or ``user/<name>``: the path after
    ``youtube.com/``, with percent-encoding undone. `text` is a link to the channel or one of its
    tabs, a bare ``@handle``, or the channel's ``yt:UC…`` key. A name without ``@`` or a link is a
    Twitch login (`parse_channel`), and ``@`` before a reserved Twitch route stays refused.
    """
    trimmed = text.strip()
    if trimmed.startswith(YOUTUBE_CHANNEL_PREFIX):
        channel_id = trimmed.removeprefix(YOUTUBE_CHANNEL_PREFIX)
        return f"channel/{channel_id}" if _YOUTUBE_CHANNEL_ID.fullmatch(channel_id) else None
    if trimmed.startswith("@"):
        handle = trimmed[1:]
        if handle.lower() in _TWITCH_RESERVED_PATHS or not _YOUTUBE_CHANNEL_NAME.fullmatch(handle):
            return None
        return f"@{handle.lower()}"
    match = _YOUTUBE_CHANNEL_URL.match(trimmed)
    if match is None:
        return None
    first, _, rest = match.group(1).partition("/")
    first, name = unquote(first), unquote(rest.partition("/")[0])
    if first.startswith("@"):
        return f"@{first[1:].lower()}" if _YOUTUBE_CHANNEL_NAME.fullmatch(first[1:]) else None
    kind = first.lower()
    if kind == "channel":
        return f"channel/{name}" if _YOUTUBE_CHANNEL_ID.fullmatch(name) else None
    if kind in ("c", "user"):
        return f"{kind}/{name}" if _YOUTUBE_CHANNEL_NAME.fullmatch(name) else None
    return None


class _Response(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class _Request(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)


def _round_ms(value: float | None) -> float | None:
    return None if value is None else round(value, 3)


def _finite_or_none(value: float | None) -> float | None:
    if value is not None and not math.isfinite(value):
        raise ValueError("must be a finite number")
    return value


class Rect(BaseModel):
    """A normalized source rectangle: fractions 0-1 of the frame's width and height (§ 6.1).

    Strict in requests (export crops) and echoed in responses (exports, framing).
    """

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(ge=MIN_RECT_SIZE, le=1)
    h: float = Field(ge=MIN_RECT_SIZE, le=1)

    @model_validator(mode="after")
    def _inside_frame(self) -> Self:
        if self.x + self.w > 1 + _RECT_TOLERANCE or self.y + self.h > 1 + _RECT_TOLERANCE:
            raise ValueError("the rectangle must stay inside the frame (x + w <= 1, y + h <= 1)")
        return self


class JobOutputs(BaseModel):
    """What a job produces once it finishes (§ 3.1): the top clips, a highlights video, or both."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    clips: bool = True
    highlights: bool = False


class CaptionOptions(BaseModel):
    """Changes to a caption style's look (§ 6.6a): its colours and where captions sit.

    A null field keeps the style's own value. Colours are ``#RRGGBB``, any case, kept
    upper-case. An object whose fields are all null is the style's own look and is stored and
    echoed as null (`caption_options_or_none`), so ``{}`` and ``null`` are the same request.
    Strict in requests, echoed in responses. The placement ``bottom`` offered before #353 is
    still accepted, from requests and from saved profiles, jobs and renders, and reads as null.
    """

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    text_color: str | None = None
    stroke_color: str | None = None
    # The lit word: `bold`'s word being spoken and `karaoke`'s words already spoken; `classic`,
    # `boxed` and `minimal` light the word being spoken in it when it's set.
    highlight_color: str | None = None
    placement: CaptionPlacement | None = None
    # The vertical centre of the caption block as a share of the frame's height (0 top, 1
    # bottom); null keeps the style's own place. Unused when `placement` is set.
    placement_y: float | None = None

    @field_validator("text_color", "stroke_color", "highlight_color")
    @classmethod
    def _hex_color(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if _HEX_COLOR.fullmatch(value) is None:
            raise ValueError("must be a colour written #RRGGBB")
        return value.upper()

    @field_validator("placement", mode="before")
    @classmethod
    def _legacy_bottom(cls, value: object) -> object:
        # `bottom` sat where four of the five styles already do, so #353 dropped it.
        return None if value == LEGACY_BOTTOM_PLACEMENT else value

    @field_validator("placement_y")
    @classmethod
    def _placement_y(cls, value: float | None) -> float | None:
        if value is None:
            return None
        if not math.isfinite(value) or not 0.0 <= value <= 1.0:
            raise ValueError("must be a number from 0 to 1")
        return value

    def is_default(self) -> bool:
        """True when every field is null: the caption style's own look."""
        return all(
            value is None
            for value in (
                self.text_color,
                self.stroke_color,
                self.highlight_color,
                self.placement,
                self.placement_y,
            )
        )


def caption_options_or_none(options: CaptionOptions | None) -> CaptionOptions | None:
    """`options`, or None when it changes nothing (absent, or every field null)."""
    return None if options is None or options.is_default() else options


# How every model holds caption options: an object that changes nothing becomes null.
CaptionOptionsField = Annotated[CaptionOptions | None, AfterValidator(caption_options_or_none)]


class JobOptions(BaseModel):
    """A job's analysis and output options, as stored and echoed on `Job` (§ 3.1, § 3.2).

    The defaults are the behaviour before #259: the whole VOD, 20-45 s clips, automatic clip
    count, the top clips rendered with the server's default layout and captions.
    """

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    range_start_s: float | None = None
    range_end_s: float | None = None
    clip_length: ClipLength = "auto"
    # The requested clip count (§ 3.1); null is automatic for the analyzed length.
    clip_count: Annotated[int, Field(ge=1, le=MAX_CLIP_COUNT)] | None = None
    outputs: JobOutputs = JobOutputs()
    layout: Layout | None = None
    caption_style: CaptionStyle | None = None
    captions: bool | None = None
    # Colours and placement for the automatic renders' captions (§ 6.6a); null is the style's.
    caption_options: CaptionOptionsField = None

    @field_validator("range_start_s", "range_end_s")
    @classmethod
    def _finite(cls, value: float | None) -> float | None:
        return _finite_or_none(value)


class ApiError(_Response):
    """The inner error object (§ 8)."""

    code: str
    message: str
    details: dict[str, object] | None = None


class ErrorResponse(_Response):
    """Every non-2xx body (§ 8)."""

    error: ApiError


class Progress(_Response):
    """Where running work is (§ 3.4)."""

    stage: str
    stage_index: int = Field(ge=1)
    stage_count: int = Field(ge=1)
    stage_fraction: Annotated[float, Field(ge=0, le=1)] | None = None
    message: str
    # Estimates over the whole job or render (#259), for progress pills; null when the server
    # has no estimate. Never a measurement: show them as approximate.
    overall_fraction: Annotated[float, Field(ge=0, le=1)] | None = None
    eta_s: Annotated[float, Field(ge=0)] | None = None


class VideoUpload(_Response):
    """Result of ``POST /api/v1/uploads`` (§ 3.1a)."""

    upload_id: str
    filename: str
    size_bytes: int = Field(ge=1)
    duration_s: FiniteFloat | None = None


class CreateJobRequest(_Request):
    """``POST /api/v1/jobs`` (§ 3.1). Every option is optional; the defaults are `JobOptions`'s."""

    vod: str
    video_path: str | None = None
    upload_id: str | None = None
    reanalyze: bool = False
    range_start_s: float | None = None
    range_end_s: float | None = None
    clip_length: ClipLength = "auto"
    # The requested clip count (§ 3.1); null is automatic for the analyzed length.
    clip_count: Annotated[int, Field(ge=1, le=MAX_CLIP_COUNT)] | None = None
    outputs: JobOutputs = JobOutputs()
    layout: Layout | None = None
    caption_style: CaptionStyle | None = None
    captions: bool | None = None
    caption_options: CaptionOptionsField = None

    @field_validator("range_start_s", "range_end_s")
    @classmethod
    def _finite(cls, value: float | None) -> float | None:
        return _finite_or_none(value)

    def options(self) -> JobOptions:
        """The job options this request asks for, normalized so equal requests compare equal.

        The range is rounded to milliseconds and an open start (0) is written as null.
        """
        start = _round_ms(self.range_start_s)
        return JobOptions(
            range_start_s=None if start == 0 else start,
            range_end_s=_round_ms(self.range_end_s),
            clip_length=self.clip_length,
            clip_count=self.clip_count,
            outputs=self.outputs,
            layout=self.layout,
            caption_style=self.caption_style,
            captions=self.captions,
            caption_options=self.caption_options,
        )


class JobRenderProgress(_Response):
    """How far the renders a job makes by itself once it's done have got (§ 3.4, § 6.1a).

    They are the job's automatic renders (`JobRenderSummary.automatic`): its top clips and, when
    it asked for one, its highlights video. Renders dropped by the waiting cap aren't counted.
    """

    total: int = Field(ge=0)
    done: int = Field(ge=0)
    failed: int = Field(ge=0)
    # True for the moment between the job turning done and its renders being queued: `total`
    # isn't known yet.
    queuing: bool = False


type VideoSource = Literal["file", "upload", "download"]
"""Where a job's video comes from (§ 3.2): its `video_path`, an upload, or Twitch downloads."""


class Job(_Response):
    """An analysis job (§ 3.2)."""

    job_id: str
    video_id: str
    video_path: str | None
    state: State
    progress: Progress | None
    warnings: tuple[AnalysisWarning, ...]
    error: ApiError | None
    created_at: UtcDatetime
    started_at: UtcDatetime | None
    updated_at: UtcDatetime
    finished_at: UtcDatetime | None
    # The options it was created with (#259); defaults for jobs saved before options existed.
    options: JobOptions = JobOptions()
    # 1-based place in the analysis queue while queued (1 = starts next), else null.
    queue_position: int | None = Field(default=None, ge=1)
    # Once done: how far its automatic renders have got (§ 3.4); null before and when failed.
    automatic_renders: JobRenderProgress | None = None
    # Where its video comes from (§ 3.2): the user's `video_path`, an upload, or downloads.
    video_source: VideoSource = "download"


class JobRenderSummary(_Response):
    """Summary of one export or highlights render belonging to a job (§ 3.7)."""

    render_id: str
    kind: Literal["export", "highlights"]
    candidate_id: str | None
    state: State
    file_available: bool
    download_url: str | None
    duration_s: FiniteFloat | None
    created_at: UtcDatetime
    finished_at: UtcDatetime | None
    # Queued by the job itself when it finished (§ 6.1a), not asked for by a user.
    automatic: bool = False


class ArchiveOmission(_Response):
    """A requested render left out of a job's ZIP download (§ 7.6)."""

    render_id: str
    candidate_id: str | None
    rank: int | None
    reason: Literal["queued", "running", "failed", "file_missing"]


class ArchiveStatus(_Response):
    """What a job's ZIP download would contain right now (``GET /jobs/{id}/archives/{kind}``)."""

    kind: ArchiveKind
    ready_count: int
    omitted: tuple[ArchiveOmission, ...]
    filename: str
    download_url: str | None


class JobSummary(_Response):
    """One analysis job in the persistent library index (``GET /api/v1/jobs``, § 3.7)."""

    job_id: str
    video_id: str
    video_path: str | None
    state: State
    progress: Progress | None = None
    title: str | None
    broadcaster_id: str | None
    broadcaster_display_name: str | None
    duration_s: FiniteFloat | None
    thumbnail_url: str | None
    candidate_count: int | None
    result_available: bool
    export_count: int = Field(ge=0)
    missing_export_count: int = Field(ge=0)
    highlights_count: int = Field(ge=0)
    missing_highlights_count: int = Field(ge=0)
    exports: tuple[JobRenderSummary, ...]
    highlights: tuple[JobRenderSummary, ...]
    warning_count: int = Field(ge=0)
    error: ApiError | None
    created_at: UtcDatetime
    started_at: UtcDatetime | None
    updated_at: UtcDatetime
    finished_at: UtcDatetime | None
    # #259: the job's options, its queue place, and the channel's login and avatar once known.
    options: JobOptions = JobOptions()
    queue_position: int | None = Field(default=None, ge=1)
    broadcaster_login: str | None = None
    profile_image_url: str | None = None
    # As on `Job` (§ 3.4).
    automatic_renders: JobRenderProgress | None = None
    # As on `Job` (§ 3.2).
    video_source: VideoSource = "download"
    # On a status lookup, the job representing this analysis's Library row (§ 3.7).
    library_row_job_id: str | None = None


class JobListResponse(_Response):
    """Paginated job listing returned by ``GET /api/v1/jobs`` (§ 3.7)."""

    items: tuple[JobSummary, ...]
    total: int = Field(ge=0)
    limit: int = Field(ge=1)
    offset: int = Field(ge=0)
    has_more: bool
    next_cursor: str | None


class JobCounts(_Response):
    """Counts of all running and queued analysis jobs (§ 3.7)."""

    running: int = Field(ge=0)
    queued: int = Field(ge=0)


class JobChannel(_Response):
    """One channel of the Library in ``GET /api/v1/jobs/channels`` (§ 3.7a, #283)."""

    key: str
    channel: str
    broadcaster_id: str | None
    broadcaster_login: str | None
    broadcaster_display_name: str | None
    profile_image_url: str | None
    vod_count: int = Field(ge=1)
    latest_created_at: UtcDatetime
    jobs: tuple[JobSummary, ...]


class JobChannelsResponse(_Response):
    """The Library's channels, returned by ``GET /api/v1/jobs/channels`` (§ 3.7a, #283)."""

    items: tuple[JobChannel, ...]
    total: int = Field(ge=0)


class JobStatusRequest(_Request):
    """Jobs to look up in a single library polling request (§ 3.7)."""

    job_ids: list[Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")]]


class DeleteJobResponse(_Response):
    """Result of ``DELETE /api/v1/jobs/{job_id}`` (§ 3.8)."""

    job_id: str
    deleted: Literal[True] = True
    deleted_files: int = Field(ge=0)
    # Every job removed: `job_id` and the older analyses of its Library row (§ 3.8).
    deleted_job_ids: tuple[str, ...] = ()


class PreviewMedia(_Response):
    """Whether and how a candidate can be previewed (§ 5)."""

    status: Literal["available", "preparing", "unavailable"]
    kind: Literal["video_file"] | None
    url: str | None
    media_start_s: FiniteFloat | None
    media_end_s: FiniteFloat | None
    reason: str | None
    message: str | None


class ExportAvailability(_Response):
    """Whether a candidate can be exported now, and within which bounds (§ 5)."""

    status: Literal["available", "unavailable"]
    reason: str | None
    message: str | None
    min_start_s: FiniteFloat | None
    max_end_s: FiniteFloat | None
    max_duration_s: FiniteFloat | None
    layouts: tuple[str, ...]


class CandidateMedia(_Response):
    """``GET /jobs/{job_id}/candidates/{candidate_id}/media`` (§ 5)."""

    job_id: str
    candidate_id: str
    video_id: str
    preview: PreviewMedia
    export: ExportAvailability


class CreateExportRequest(_Request):
    """``POST /api/v1/exports`` (§ 6.1)."""

    job_id: str
    candidate_id: str
    start_s: float
    end_s: float
    layout: Layout
    captions: bool
    # #259: overrides from the clip editor. Null means the server picks (detected facecam,
    # the layout's own crop, classic captions).
    crop: Rect | None = None
    facecam_crop: Rect | None = None
    caption_style: CaptionStyle | None = None
    # Colours and placement of the captions (§ 6.6a); null is the style's own look.
    caption_options: CaptionOptionsField = None

    @field_validator("start_s", "end_s")
    @classmethod
    def _finite(cls, value: float) -> float:
        if value != value or value in (float("inf"), float("-inf")):
            raise ValueError("must be a finite number")
        return value


FACECAM_LAYOUTS: Final = frozenset({"stacked", "screenshare"})
"""Layouts with a facecam pane: the only ones `CreateExportRequest.facecam_crop` applies to."""


class FrameRegion(_Response):
    """A region of the source frame the server found (§ 6.7), in fractions 0-1.

    Looser than the request `Rect`: a detected box may be tiny or touch the frame's edge.
    `clamped` keeps a measured box inside the frame, so a detector's rounding never fails a
    response.
    """

    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(ge=0, le=1)
    h: float = Field(ge=0, le=1)

    @classmethod
    def clamped(cls, x: float, y: float, w: float, h: float) -> "FrameRegion":
        """The part of ``(x, y, w, h)`` inside the frame; NaN counts as 0."""

        def unit(value: float) -> float:
            return min(1.0, max(0.0, value)) if math.isfinite(value) else 0.0

        left, top = unit(x), unit(y)
        right, bottom = unit(x + w), unit(y + h)
        return cls(x=left, y=top, w=max(0.0, right - left), h=max(0.0, bottom - top))


class FramedPart(_Response):
    """One part of a clip framed part by part (§ 6.2, § 6.7, #301, #313), in VOD seconds.

    ``kind`` is an open enum: ``facecam`` (the facecam stacked over the gameplay),
    ``full_camera`` (a 9:16 crop on the streamer, whose camera fills the frame) or
    ``gameplay`` (a 9:16 crop on the action).

    ``crop`` is the part of the source frame the render cuts out for the gameplay pane or the
    whole picture, and ``facecam_crop`` the one for the facecam pane, which takes
    ``facecam_fraction`` of the height; the last two are set only for ``facecam``. All three are
    null when the clip follows people (``Framing.crop_path`` has its crop), for an export with a
    ``crop`` of its own, and for a clip framed before they were added.
    """

    start_s: float
    end_s: float
    kind: str
    crop: FrameRegion | None = None
    facecam_crop: FrameRegion | None = None
    facecam_fraction: float | None = Field(default=None, gt=0, lt=1)


class Export(_Response):
    """A clip export (§ 6.2)."""

    export_id: str
    job_id: str
    candidate_id: str
    video_id: str
    start_s: float
    end_s: float
    layout: str
    captions: bool
    state: State
    progress: Progress | None
    error: ApiError | None
    download_url: str | None
    filename: str | None = None
    # Set when a finished ``stacked`` export fell back (#218): the layout it was rendered with
    # and one sentence saying why. Both null otherwise.
    effective_layout: str | None = None
    layout_note: str | None = None
    created_at: UtcDatetime
    started_at: UtcDatetime | None
    updated_at: UtcDatetime
    finished_at: UtcDatetime | None
    # Echoed from the request (#259); null when not sent.
    crop: Rect | None = None
    facecam_crop: Rect | None = None
    caption_style: CaptionStyle | None = None
    caption_options: CaptionOptionsField = None
    # What the layout note is about (#313), an open enum set exactly when `layout_note` is:
    # ``no_facecam``, ``full_camera``, ``facecam_part`` or ``detection_failed``; null for other
    # notes (a channel preset, an estimated box, a job option that fell back).
    layout_note_kind: str | None = None
    # How a done ``stacked`` export without a ``facecam_crop`` was framed (#301, #313): its
    # parts in VOD seconds, and whether the facecam came from the VOD's (``vod``) or the
    # channel's (``channel``) facecam memory. Null when it wasn't framed that way.
    parts: tuple[FramedPart, ...] | None = None
    facecam_remembered: Literal["vod", "channel"] | None = None


class HighlightsSegment(BaseModel):
    """One moment of a highlights video (§ 7.1). Strict in requests, echoed in responses."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    candidate_id: str
    start_s: float
    end_s: float

    @field_validator("start_s", "end_s")
    @classmethod
    def _finite(cls, value: float) -> float:
        if value != value or value in (float("inf"), float("-inf")):
            raise ValueError("must be a finite number")
        return value


class CreateHighlightsRequest(_Request):
    """``POST /api/v1/highlights`` (§ 7.1).

    `segments` is a list, not a tuple: strict mode validates the parsed JSON body, where a
    tuple field would reject the JSON array.
    """

    job_id: str
    segments: Annotated[list[HighlightsSegment], Field(min_length=1, max_length=20)] | None = None
    count: Annotated[int, Field(ge=1, le=MAX_CLIP_COUNT)] | None = None
    order: Order = "chronological"
    captions: bool = False
    caption_style: CaptionStyle | None = None
    caption_options: CaptionOptionsField = None


class HighlightsVideo(_Response):
    """A highlights video (§ 7.2)."""

    highlights_id: str
    job_id: str
    video_id: str
    segments: tuple[HighlightsSegment, ...]
    order: Order
    captions: bool
    state: State
    progress: Progress | None
    error: ApiError | None
    download_url: str | None
    filename: str | None = None
    duration_s: float | None
    created_at: UtcDatetime
    started_at: UtcDatetime | None
    updated_at: UtcDatetime
    finished_at: UtcDatetime | None
    caption_style: CaptionStyle | None = None
    caption_options: CaptionOptions | None = None


class Health(_Response):
    """``GET /api/v1/health`` (§ 9.5)."""

    status: Literal["ok"] = "ok"
    schema_version: str = SCHEMA_VERSION
    job_runner: Literal["mock", "pipeline"]
    captions_available: bool = False
    # The caption styles this server renders (§ 6.6, open enum); requests must use one of them.
    caption_styles: tuple[str, ...] = ("classic",)
    # Whether renders apply `caption_options` (§ 6.6a); they're accepted and stored either way.
    caption_options: bool = False
    # The layouts this server renders (§ 6.1, open enum); job and profile layouts must be one.
    layouts: tuple[str, ...] = ("center_crop", "stacked")


class PreflightCheck(_Response):
    """One local-environment readiness check (§ 9.6)."""

    name: str
    label: str
    status: PreflightStatus
    message: str
    fix: str | None
    source: str | None = None


class PreflightReport(_Response):
    """``GET /api/v1/preflight`` (§ 9.6)."""

    status: PreflightStatus
    checks: tuple[PreflightCheck, ...]


class ChannelInfo(_Response):
    """A resolved Twitch or YouTube channel (§ 9.7)."""

    platform: Literal["twitch", "youtube"] = "twitch"
    broadcaster_id: str
    login: str
    display_name: str
    profile_image_url: str | None


class ChannelVod(_Response):
    """One recent VOD of a Twitch channel, or one video of a YouTube channel (§ 9.7)."""

    video_id: str
    title: str
    # YouTube's lists only say "3 weeks ago": then the date is an estimate, or null without one.
    created_at: UtcDatetime | None
    created_at_estimated: bool = False
    # Whether it was a live stream; always true on Twitch.
    was_live: bool = True
    duration_s: FiniteFloat
    thumbnail_url: str | None
    url: str
    view_count: int = Field(ge=0)
    analyzed: bool
    last_job_id: str | None
    # The newest queued or running job of this VOD (#259), so a tile can show its progress.
    active_job_id: str | None = None


class ChannelVodsResponse(_Response):
    """``GET /api/v1/channels/vods`` (§ 9.7)."""

    channel: ChannelInfo
    vods: tuple[ChannelVod, ...]
    truncated: bool


class ToolSetupRequest(_Request):
    """``POST /api/v1/tools/setup`` (§ 9.8)."""

    tools: Annotated[list[ToolSetupName], Field(min_length=1, max_length=3)] | None = None
    force: bool = False


class OutputCopy(_Response):
    """The latest copy of a finished render into the output folder (§ 9.9)."""

    render_id: str
    kind: Literal["export", "highlights"]
    state: Literal["copied", "failed"]
    filename: str | None
    message: str | None
    finished_at: UtcDatetime


class AppSettings(_Response):
    """``GET``/``PUT /api/v1/settings`` (§ 9.9)."""

    output_folder: str | None
    last_copy: OutputCopy | None


class UpdateSettingsRequest(_Request):
    """``PUT /api/v1/settings``: ``output_folder`` null or blank turns copying off."""

    output_folder: Annotated[str, Field(max_length=4096)] | None


type StorageGroupId = Literal[
    "source_media", "uploads", "renders", "working", "kept", "output_folder"
]
type StorageTarget = Literal["source_media", "uploads", "renders", "working"]


class StorageGroup(_Response):
    """One row of ``GET /api/v1/storage`` (§ 9.13)."""

    id: StorageGroupId
    bytes: Annotated[int, Field(ge=0)]
    deletable: bool


class StorageVod(_Response):
    """One video's downloaded source media (§ 9.13)."""

    video_id: str
    title: str | None
    channel: str | None
    bytes: Annotated[int, Field(ge=0)]
    in_use: bool


class StorageUsage(_Response):
    """``GET /api/v1/storage``: AutoClipper's disk use by group and free space (§ 9.13)."""

    groups: tuple[StorageGroup, ...]
    vods: tuple[StorageVod, ...]
    free_bytes: Annotated[int, Field(ge=0)] | None
    busy: bool


class StorageCleanupRequest(_Request):
    """``POST /api/v1/storage/cleanup``: one safe cleanup action (§ 9.13)."""

    target: StorageTarget
    video_id: str | None = None


class StorageCleanupResult(_Response):
    """What ``POST /api/v1/storage/cleanup`` removed and the usage that remains (§ 9.13)."""

    target: StorageTarget
    video_id: str | None
    freed_bytes: Annotated[int, Field(ge=0)]
    deleted_files: Annotated[int, Field(ge=0)]
    failed_files: Annotated[int, Field(ge=0)]
    usage: StorageUsage


class SaveTwitchKeysRequest(_Request):
    """``PUT /api/v1/settings/twitch``: the Twitch app's keys to check and save (§ 9.12).

    Surrounding spaces are ignored; the values are never echoed back or logged.
    """

    client_id: Annotated[str, Field(min_length=1, max_length=200)]
    client_secret: Annotated[str, Field(min_length=1, max_length=200)]


type AiProviderId = Literal["deepseek"]
"""The AI helper's providers (#385, § 9.11); `autoclipper.models.ai_helper.PROVIDERS`."""


class AiProvider(_Response):
    """One provider the AI helper can use (§ 9.11)."""

    provider: AiProviderId
    label: str
    model_label: str


class AiHelperSettings(_Response):
    """``GET``/``PUT /api/v1/ai-helper`` (§ 9.11). Never includes the key itself."""

    enabled: bool
    provider: AiProviderId
    key_saved: bool
    providers: tuple[AiProvider, ...]


class UpdateAiHelperRequest(_Request):
    """``PUT /api/v1/ai-helper``: a left-out (or null) ``api_key`` keeps the saved key.

    A blank ``api_key`` removes it.
    """

    enabled: bool
    provider: AiProviderId
    api_key: Annotated[str, Field(max_length=1024)] | None = None


class CheckAiKeyRequest(_Request):
    """``POST /api/v1/ai-helper/test``: checks ``api_key``, or the saved key when it's left out."""

    provider: AiProviderId
    api_key: Annotated[str, Field(max_length=1024)] | None = None


class AiKeyCheck(_Response):
    """The answer to ``POST /api/v1/ai-helper/test``: whether the provider accepted the key."""

    ok: bool
    message: str


class ToolSetupItem(_Response):
    """Status and progress of one managed tool group during setup (§ 9.8)."""

    tool: ToolSetupName
    label: str
    stage: str
    message: str
    bytes_downloaded: int | None = None
    bytes_total: int | None = None
    fraction: Annotated[float, Field(ge=0, le=1)] | None = None
    error: ApiError | None = None


class ToolSetupStatus(_Response):
    """``GET /api/v1/tools/setup`` and ``POST /api/v1/tools/setup`` (§ 9.8)."""

    state: ToolSetupState
    items: tuple[ToolSetupItem, ...]
    error: ApiError | None
    started_at: UtcDatetime | None
    updated_at: UtcDatetime
    finished_at: UtcDatetime | None


# --- UI overhaul additions (#259) ---------------------------------------------------------------


class VodInfo(_Response):
    """``GET /api/v1/vods/lookup``: what the setup page shows about one VOD (§ 3.10)."""

    video_id: str
    title: str
    broadcaster_id: str
    broadcaster_login: str
    broadcaster_display_name: str
    profile_image_url: str | None
    created_at: UtcDatetime
    duration_s: FiniteFloat = Field(gt=0)
    thumbnail_url: str | None
    # The newest job of this VOD that is done with its result on disk (any source or options).
    existing_job_id: str | None
    # When `existing_job_id` finished, so the setup page can say "analyzed 2 days ago".
    existing_job_finished_at: UtcDatetime | None = None
    # The newest queued or running job of this VOD (any source or options), like
    # `ChannelVod.active_job_id`, so the setup page can open its progress instead.
    active_job_id: str | None = None


type MediaStatus = Literal["ready", "preparing", "unavailable"]


class CropPathPoint(_Response):
    """One move of a clip's 9:16 crop (§ 6.7 ``crop_path``).

    The crop's middle starts moving to ``x`` (0-1 of the frame's width) at ``at_s`` (VOD
    seconds) and is there ``ease_s`` later, 0 being at once.
    """

    at_s: float
    x: float = Field(ge=0, le=1)
    ease_s: float = Field(ge=0)


class Framing(_Response):
    """``GET /jobs/{job_id}/candidates/{candidate_id}/framing``: the source frame (§ 6.7).

    Where the facecam is in the candidate's source frame, so the editor can lay out its crop
    boxes. ``facecam_source`` is an open enum: ``detected``, ``estimated``, ``preset`` or
    ``configured``.
    """

    status: MediaStatus
    source_width: int | None = Field(ge=1)
    source_height: int | None = Field(ge=1)
    facecam: FrameRegion | None
    facecam_source: str | None
    # Where the streamer's face is, when the facecam came with one: an export without a
    # `facecam_crop` trims the facecam pane around it, not around the box's middle (§ 6.1).
    face: FrameRegion | None = None
    default_layout: str
    # Share of the 1920 px output height the facecam pane gets in a `stacked` export with crop
    # overrides (§ 6.1), so the editor can lock its boxes to the panes' shapes.
    stacked_facecam_fraction: float = Field(gt=0, lt=1)
    message: str | None = None
    # How a ``stacked`` export of the untrimmed candidate is framed (#301, #313): its parts in
    # VOD seconds and whether the facecam is the remembered one. Null when not framed that way.
    parts: tuple[FramedPart, ...] | None = None
    facecam_remembered: Literal["vod", "channel"] | None = None
    # Where the 9:16 crop of a ``stacked`` export is over the clip, for a clip of people talking
    # to a camera (no facecam): the first point is the clip's start. Null for any other clip.
    crop_path: tuple[CropPathPoint, ...] | None = None


class Filmstrip(_Response):
    """One horizontal sprite of frame thumbnails across a timeline span (§ 6.8).

    ``reason`` is a `MediaUnavailableReason` (§ 5) and ``message`` says why, both set only
    when the filmstrip is ``unavailable``.
    """

    status: MediaStatus
    url: str | None
    frame_count: int = Field(ge=0)
    frame_times_s: tuple[FiniteFloat, ...]
    tile_width: int | None = Field(ge=1)
    tile_height: int | None = Field(ge=1)
    reason: str | None = None
    message: str | None = None


MAX_TIMELINE_SPAN_S: Final = 600.0
"""The longest span one timeline request may cover (§ 6.8)."""
MAX_TIMELINE_SERVED_S: Final = 180.0
"""The longest span a timeline response covers: twice the longest export (§ 6.8)."""
TIMELINE_DEFAULT_MARGIN_S: Final = 30.0
"""Without `start_s`/`end_s`, the timeline covers the candidate plus this much on each side."""
_TIMELINE_STEPS_S: Final = (0.1, 0.25, 0.5, 1.0)
_MAX_TIMELINE_POINTS: Final = 1000
MAX_FILMSTRIP_FRAMES: Final = 30
FILMSTRIP_SECONDS_PER_FRAME: Final = 4.0
FILMSTRIP_TILE_HEIGHT: Final = 90


def timeline_step_s(span_s: float) -> float:
    """Seconds per waveform and chat point (§ 6.8).

    The finest of 0.1, 0.25, 0.5 or 1 s that keeps the span at most 1000 points.
    """
    for step in _TIMELINE_STEPS_S:
        if math.ceil(span_s / step - 1e-9) <= _MAX_TIMELINE_POINTS:
            return step
    return _TIMELINE_STEPS_S[-1]


def timeline_points(span_s: float, step_s: float) -> int:
    """How many points a span has: point ``i`` covers ``[i * step_s, (i + 1) * step_s)``."""
    return max(1, math.ceil(span_s / step_s - 1e-9))


def served_timeline_span(
    start_s: float,
    end_s: float,
    *,
    clip_start_s: float,
    clip_end_s: float,
    bounds: tuple[float, float] | None,
) -> tuple[float, float] | None:
    """The part of a requested timeline span that a response covers (§ 6.8).

    The span is cut to `bounds` (the candidate's export bounds, when export is available) and
    then to `MAX_TIMELINE_SERVED_S`, keeping the clip's middle at its centre where the span
    allows (otherwise the end nearest the clip).

    Returns:
        ``(start_s, end_s)``, or None when the span and `bounds` don't overlap.
    """
    if bounds is not None:
        start_s, end_s = max(start_s, bounds[0]), min(end_s, bounds[1])
        if not start_s < end_s:
            return None
    if end_s - start_s <= MAX_TIMELINE_SERVED_S:
        return start_s, end_s
    middle = (clip_start_s + clip_end_s) / 2
    start = min(max(start_s, middle - MAX_TIMELINE_SERVED_S / 2), end_s - MAX_TIMELINE_SERVED_S)
    return start, start + MAX_TIMELINE_SERVED_S


def filmstrip_frame_times(start_s: float, end_s: float) -> tuple[float, ...]:
    """The VOD times a span's filmstrip tiles show (§ 6.8).

    One tile per ~4 s, 2-30 tiles, each at the middle of its equal slice of the span.
    """
    span = end_s - start_s
    count = min(MAX_FILMSTRIP_FRAMES, max(2, math.ceil(span / FILMSTRIP_SECONDS_PER_FRAME)))
    slice_s = span / count
    return tuple(round(start_s + (k + 0.5) * slice_s, 3) for k in range(count))


class ClipTimeline(_Response):
    """``GET /jobs/{job_id}/candidates/{candidate_id}/timeline``: the editor's lanes (§ 6.8)."""

    status: Literal["ready", "unavailable"]
    message: str | None = None
    start_s: FiniteFloat = Field(ge=0)
    end_s: FiniteFloat
    step_s: FiniteFloat = Field(gt=0)
    # 0-1 audio peaks per step; null when there's no audio.
    waveform: tuple[Annotated[float, Field(ge=0, le=1)], ...] | None
    # Chat messages per second per step; null when there's no chat replay, a null entry where
    # nothing was measured.
    chat: tuple[Annotated[float, Field(ge=0)] | None, ...] | None
    filmstrip: Filmstrip


class CaptionWord(_Response):
    """One spoken word of a clip's captions, in VOD seconds (§ 6.9)."""

    text: str
    start_s: FiniteFloat
    end_s: FiniteFloat


class CaptionLineModel(_Response):
    """One caption line on screen, in VOD seconds, with its timed words (§ 6.9)."""

    text: str
    start_s: FiniteFloat
    end_s: FiniteFloat
    words: tuple[CaptionWord, ...] = ()


class ClipCaptions(_Response):
    """``GET /jobs/{job_id}/candidates/{candidate_id}/captions``: a rendered clip's words (§ 6.9).

    ``ready``: the lines burned into `export_id`, which covers `start_s` to `end_s`.
    ``preparing``: no finished captioned render yet, but one is queued or running, so the editor
    asks again (#349). ``none``: neither (or its words couldn't be read). For ``preparing`` and
    ``none`` every other field is null or empty and the editor shows a labelled sample.
    """

    status: Literal["ready", "preparing", "none"]
    export_id: str | None = None
    start_s: FiniteFloat | None = None
    end_s: FiniteFloat | None = None
    lines: tuple[CaptionLineModel, ...] = ()


PROFILE_ID_PATTERN: Final = _ID_PATTERN
MAX_PROFILES: Final = 8
MAX_PROFILE_NAME_LENGTH: Final = 40
BUILTIN_PROFILE_IDS: Final = ("clips", "clips_highlights", "highlights")


class Profile(BaseModel):
    """A saved set of job options the start and setup pages apply (§ 9.10).

    Strict in ``PUT /profiles``, echoed by ``GET``. `builtin` is derived from `profile_id`: the
    three built-ins can be edited but not deleted.
    """

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    profile_id: Annotated[str, Field(pattern=PROFILE_ID_PATTERN)]
    name: str
    builtin: bool = False
    outputs: JobOutputs = JobOutputs()
    layout: Layout | None = None
    caption_style: CaptionStyle | None = None
    captions: bool | None = None
    clip_length: ClipLength = "auto"
    # As on a job (§ 3.1, § 6.6a); the built-ins have none.
    caption_options: CaptionOptionsField = None

    @field_validator("name")
    @classmethod
    def _trimmed_name(cls, value: str) -> str:
        name = value.strip()
        if not 1 <= len(name) <= MAX_PROFILE_NAME_LENGTH:
            raise ValueError(f"must be 1 to {MAX_PROFILE_NAME_LENGTH} characters after trimming")
        return name


class ProfileSettings(_Response):
    """``GET``/``PUT /api/v1/profiles`` (§ 9.10)."""

    profiles: tuple[Profile, ...]
    default_profile_id: str


class UpdateProfilesRequest(_Request):
    """``PUT /api/v1/profiles``: the complete new list, replacing the saved one."""

    profiles: Annotated[list[Profile], Field(min_length=1, max_length=MAX_PROFILES)]
    default_profile_id: Annotated[str, Field(pattern=PROFILE_ID_PATTERN)]


BUILTIN_PROFILES: Final = (
    Profile(
        profile_id="clips",
        name="Clips",
        builtin=True,
        outputs=JobOutputs(clips=True, highlights=False),
        layout="stacked",
        caption_style="classic",
        captions=True,
    ),
    Profile(
        profile_id="clips_highlights",
        name="Clips + highlights",
        builtin=True,
        outputs=JobOutputs(clips=True, highlights=True),
        layout="stacked",
        caption_style="classic",
        captions=True,
    ),
    Profile(
        profile_id="highlights",
        name="Highlights",
        builtin=True,
        outputs=JobOutputs(clips=False, highlights=True),
        layout="stacked",
        caption_style="classic",
        captions=True,
    ),
)
"""The seeded profiles (§ 9.10): what a fresh library offers."""

DEFAULT_PROFILE_ID: Final = "clips"
