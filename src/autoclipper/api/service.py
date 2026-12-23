"""Backend state, persistence and background work (docs/architecture/api-contract.md §§ 3, 5-7, 9).

`MockService` persists job, export and highlights records in a SQLite store under `output_dir`
(`autoclipper.api.store`, § 9.3), validates requests in the contract's order and raises
`ApiException` with the contract's codes. Worker threads run the work: `analysis_workers` (#262)
for analysis jobs, each taking the oldest queued job whose VOD no other worker has in hand, and
`render_workers` (#243) sharing one priority queue of exports and highlights videos.

Jobs run one of two runners (`job_runner`, reported by the health endpoint): ``mock`` walks
through the six analysis stages and finishes with the § 11 scenario keyed by the VOD ID, for
frontend work without credentials; ``pipeline`` (#45) calls the real analysis
(`autoclipper.analyze.analyze_vod`) with the job's optional ``video_path``, range and clip
length (#265), reporting real progress as each stage begins and the warnings found so far, and
fails the job with `AnalyzeError`'s § 3.5 code when the analysis can't produce a result (a
range leaving under a minute of the VOD is ``invalid_range``).

Exports are real: a render worker cuts the requested interval from the job's ``video_path``,
or from the sample preview video when the job has none, and renders it with
`autoclipper.export.clip.render_clip` (exact interval, layout, optional captions), one file per
export. Highlights videos are real too (#72): the worker joins the job's resolved segments with
`autoclipper.export.highlights.render_highlights` (exact cuts, the source's own framing at
1920x1080, fades, optional captions) from the same source, one file per highlights video.
"""

import contextlib
import functools
import hashlib
import itertools
import json
import logging
import math
import os
import queue
import re
import secrets
import sqlite3
import tempfile
import threading
import time
from collections import Counter, deque
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal, NamedTuple, Protocol, TypeVar, cast

import httpx
from pydantic import SecretStr, ValidationError

from autoclipper.analysis import AnalysisResult, AnalysisWarning, Candidate
from autoclipper.analyze import AnalyzeError, analyze_vod
from autoclipper.analyze import result_path as analysis_result_path
from autoclipper.api import ai_settings, mock, storage, timeline_media
from autoclipper.api.estimate import JobEstimate, cached_stages
from autoclipper.api.store import (
    DEFAULT_DB_NAME,
    DEFAULT_MOCK_DB_NAME,
    LEGACY_PLACEMENT_MARK,
    JobStore,
    RenderFraming,
    StoredJobRecord,
    StoredRenderRecord,
    read_result_json,
    write_result_json,
)
from autoclipper.api.timeline_media import FilmstripCache, TimelineFilmstrips
from autoclipper.api.uploads import UPLOAD_ID_PATTERN, validate_video_file
from autoclipper.clip_count import MAX_CLIP_COUNT, resolve_clip_count
from autoclipper.config import MAX_ANALYSIS_WORKERS, MAX_RENDER_WORKERS
from autoclipper.config import get_settings as app_settings
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.export.archive import ArchiveMember, ArchivePlan
from autoclipper.export.captions import (
    CaptioningError,
    CaptionLine,
    Stage,
    Transcriber,
    Word,
    caption_lines_for,
    caption_style_named,
    captions_available,
    transcriber_for,
)
from autoclipper.export.captions import CaptionOptions as RenderCaptionOptions
from autoclipper.export.clip import (
    CAPTION_OPTIONS_VERSION,
    MAX_CLIP_DURATION_S,
    ClipSpec,
    FacecamDetector,
    FacecamSource,
    IntervalOutsideMediaError,
    LayoutWarning,
    SourceMissingError,
    available_layouts,
    choose_facecam,
    frame_clip,
    layout_signature,
    layouts_close,
    render_clip,
    resolve_layout,
)
from autoclipper.export.cut import (
    DURATION_EPSILON_S,
    MIN_CLIP_DURATION_S,
    Interval,
    IntervalTooShortError,
)
from autoclipper.export.encode import EncodeSettings, encode_timeout_s
from autoclipper.export.errors import ExportError
from autoclipper.export.facecam import (
    DETECTOR_VERSION,
    Region,
)
from autoclipper.export.facecam_memory import same_place
from autoclipper.export.filenames import (
    build_archive_filename,
    build_clip_filename,
    build_highlights_filename,
    collision_key,
    deduplicate_filename,
)
from autoclipper.export.framing import ClipFraming, part_crops, still_moves
from autoclipper.export.framing import FramedPart as ClipPart
from autoclipper.export.highlights import (
    HighlightsRequest,
    HighlightsResult,
    Segment,
    render_highlights,
)
from autoclipper.export.highlights import (
    Stage as HighlightsStage,
)
from autoclipper.export.output_folder import (
    CopyCancelled,
    OutputFolderError,
    copy_into_folder,
    remove_stale_partials,
    validate_output_folder,
)
from autoclipper.export.reframe import (
    CROP_OVERRIDE_VERSION,
    DEFAULT_FACECAM_FRACTION,
    STACKED_PLAN_VERSION,
    WHOLE_FRAME_PLAN_VERSION,
    FollowLayout,
    StackedLayout,
    layout_fingerprint,
    stacked_layout_from_region,
)
from autoclipper.export.seek import (
    covered_span,
    probe_media_and_times,
    probe_stream_ends,
    probe_stream_times,
)
from autoclipper.features.chat import Lexicon
from autoclipper.ffmpeg import (
    TIMELINE_AUDIO_FILTER,
    TIMELINE_OPTIONS,
    FFmpegError,
    FFmpegNotFoundError,
    ffmpeg_command,
    probe,
    run_command,
)
from autoclipper.fsutil import replace_with_retry, retry_windows_lock
from autoclipper.ingest.catalog import read_catalog
from autoclipper.ingest.chat import (
    PINNED_TOOL_VERSION as TWITCHDOWNLOADER_VERSION,
)
from autoclipper.ingest.chat import (
    TOOL_NAME as TWITCHDOWNLOADER_TOOL_NAME,
)
from autoclipper.ingest.media import (
    DownloadIntegrityError,
    InvalidVideoIdError,
    MissingDownloadToolError,
    VideoSegment,
    VodAccessRestrictedError,
    VodNotFoundByToolError,
    VodUnavailableError,
    validate_video_id,
)
from autoclipper.ingest.twitch_api import (
    Broadcaster,
    HelixClient,
    TwitchNotFoundError,
    resolve_thumbnail_url,
)
from autoclipper.ingest.vod import IngestTools, read_vod
from autoclipper.ingest.youtube import youtube_video_path
from autoclipper.models.ai_helper import PROVIDERS as AI_PROVIDERS
from autoclipper.models.ai_helper import AiHelperConfig
from autoclipper.models.ai_helper import check_key as check_ai_key
from autoclipper.schemas import (
    BUILTIN_PROFILE_IDS,
    BUILTIN_PROFILES,
    CAPTION_STYLES,
    DEFAULT_PROFILE_ID,
    FACECAM_LAYOUTS,
    FILMSTRIP_TILE_HEIGHT,
    MAX_TIMELINE_SPAN_S,
    MIN_RANGE_S,
    TIMELINE_DEFAULT_MARGIN_S,
    YOUTUBE_CHANNEL_PREFIX,
    AiHelperSettings,
    AiKeyCheck,
    AiProvider,
    AiProviderId,
    ApiError,
    AppSettings,
    ArchiveKind,
    ArchiveOmission,
    CandidateMedia,
    CaptionLineModel,
    CaptionOptions,
    CaptionStyle,
    CaptionWord,
    CheckAiKeyRequest,
    ClipCaptions,
    ClipLength,
    ClipTimeline,
    CreateExportRequest,
    CreateHighlightsRequest,
    CreateJobRequest,
    CropPathPoint,
    DeleteJobResponse,
    Export,
    ExportAvailability,
    Filmstrip,
    FramedPart,
    FrameRegion,
    Framing,
    HighlightsSegment,
    HighlightsVideo,
    Job,
    JobChannel,
    JobChannelsResponse,
    JobCounts,
    JobListResponse,
    JobOptions,
    JobOutputs,
    JobRenderProgress,
    JobRenderSummary,
    JobSummary,
    Layout,
    OutputCopy,
    PreviewMedia,
    ProfileSettings,
    Progress,
    Rect,
    State,
    StorageCleanupRequest,
    StorageCleanupResult,
    StorageGroup,
    StorageUsage,
    StorageVod,
    UpdateAiHelperRequest,
    UpdateProfilesRequest,
    UpdateSettingsRequest,
    VideoUpload,
    VodInfo,
    filmstrip_frame_times,
    invalid_vod_message,
    is_youtube_video_id,
    parse_vod,
    served_timeline_span,
    timeline_points,
    timeline_step_s,
)

log = logging.getLogger(__name__)

_W = TypeVar("_W")
"""A work item's type on one of the service's queues (a job or render ID, or a fetch key)."""

MAX_EXPORT_DURATION_S: Final = MAX_CLIP_DURATION_S  # api-contract.md § 5, labeling.md § 2
MAX_HIGHLIGHTS_DURATION_S: Final = 900.0  # § 7.1
MAX_HIGHLIGHTS_SEGMENTS: Final = 20  # § 7.1
HIGHLIGHTS_CAPTION_POSITION_KEY: Final = "highlights-captions-bottom-v1"
"""The `layout_key` of a highlights video made with the captions' near-bottom default height;
an older captioned render without it is rendered again for the default position."""
# How much more than a candidate (or trim) is fetched for preview and cuts (#46): room to move
# a trim without another download, kept well under the 90 s export bound.
SEGMENT_MARGIN_S: Final = 30.0
# How many clips an older result (saved before clip_count existed) exports by itself (#187,
# PRD § 4), and the fallback when a job has no resolved count. New analyses resolve their own
# count (5-20 automatic by analyzed length, or the job's chosen 1-20).
DEFAULT_CLIP_COUNT: Final = 10
AUTO_EXPORT_TOP: Final = DEFAULT_CLIP_COUNT
# At most this many automatic renders wait on the render workers (#187): three jobs with the most
# clips and a highlights video each. When more jobs finish, the oldest waiting ones are dropped;
# their results page renders them when it's opened.
MAX_QUEUED_AUTO_EXPORTS: Final = 3 * (MAX_CLIP_COUNT + 1)
# Render queue priorities: what a user asked for always goes before automatic exports.
_USER_PRIORITY: Final = 0
_AUTO_PRIORITY: Final = 1
_RENDER_STOP: Final = (-1, -1, None)
"""Put on the render queue by `close()`, once per worker; sorts before any work."""
# How long `close()` waits, in all, for the workers to finish the work in hand.
_CLOSE_TIMEOUT_S: Final = 5.0
# The background read of saved results starts once the app's first page has had its answers, and
# pauses between two files, so requests come first.
_READ_AHEAD_DELAY_S: Final = 3.0
_READ_AHEAD_PAUSE_S: Final = 0.01
# Fetching footage ahead looks this often for a clip to fetch, so renders that just started have
# begun their own downloads by then.
_FETCH_AHEAD_PAUSE_S: Final = 0.25


def default_render_workers(cpu_count: int | None = None) -> int:
    """How many renders to run at once on a machine with `cpu_count` logical CPUs (#243).

    A captioned render is a faster-whisper transcription and then an x264 encode. Two workers
    overlap one clip's transcription with another's encode (one encode runs at a time,
    `autoclipper.export.encode.ENCODE_SLOTS`). A third adds nothing measurable: the encode
    already uses every core, and the shared faster-whisper model runs one transcription at a
    time. 1 below 4 CPUs, else 2.

    Args:
        cpu_count: Logical CPUs; defaults to `os.cpu_count()` (1 when unknown).
    """
    cpus = (os.cpu_count() or 1) if cpu_count is None else cpu_count
    return 1 if cpus < 4 else 2


# Same one-output-frame slack that `render_clip` and `render_highlights` allow at segment ends.
_RENDER_END_TOLERANCE_S: Final = 1.0 / EncodeSettings().frame_rate
# How ``missing.txt`` in a ZIP download describes each omission reason.
_OMISSION_TEXT: Final[dict[str, str]] = {
    "queued": "waiting to render",
    "running": "still rendering",
    "failed": "render failed",
    "file_missing": "file no longer on disk",
}
_OUTPUT_FOLDER_KEY: Final = "output_folder"
_COPY_FOLDER_GONE: Final = (
    "The output folder is missing. Reconnect its drive or choose another folder in Settings."
)
_COPY_FAILED: Final = (
    "Couldn't copy this file into the output folder. Check that the drive has free space."
)
_COPY_SOURCE_GONE: Final = (
    "This file is no longer on disk, so it couldn't be copied. Export it again to save a copy."
)
_PREPARING_MESSAGE: Final = "Fetching the video for this moment…"
_PREPARING_LOCAL_MESSAGE: Final = "Preparing the video for playback…"
_FETCH_FAILED_PREVIEW: Final = (
    "Preview isn't available: downloading the video failed. Trying again later may work."
)
# A render whose video couldn't be fetched (§ 6.3): the export stays available, so this is the
# failed render's message, and "Try again" fetches anew.
_FETCH_FAILED_EXPORT: Final = "The video for this clip couldn't be fetched. Try again later."
_MISSING_TWITCHDOWNLOADER_PREVIEW: Final = (
    f"Preview isn't available: {TWITCHDOWNLOADER_TOOL_NAME} isn't installed on PATH. "
    f"Install release {TWITCHDOWNLOADER_VERSION} (see docs/development/setup.md), or analyze "
    "the VOD with a local video file."
)
_MISSING_TWITCHDOWNLOADER_EXPORT: Final = (
    f"Export isn't available: {TWITCHDOWNLOADER_TOOL_NAME} isn't installed on PATH. "
    f"Install release {TWITCHDOWNLOADER_VERSION} (see docs/development/setup.md), or analyze "
    "the VOD with a local video file."
)
_MISSING_FFMPEG_PREVIEW: Final = (
    "Preview isn't available: FFmpeg or FFprobe isn't installed on PATH. "
    "Install FFmpeg (see docs/development/setup.md), then try again."
)
_MISSING_FFMPEG_EXPORT: Final = (
    "Export isn't available: FFmpeg or FFprobe isn't installed on PATH. "
    "Install FFmpeg (see docs/development/setup.md), then try again."
)
_SEGMENT_PREVIEW_FAILED: Final = (
    "Preview isn't available: this moment's video couldn't be prepared for playback. "
    "Exporting it still works."
)
_SEGMENT_PREVIEW_UNCOVERED: Final = (
    "Preview isn't available: the downloaded video doesn't cover this whole moment. "
    "Exports still cut from the downloaded file."
)
_LOCAL_PREVIEW_FAILED: Final = (
    "Preview isn't available: this file couldn't be prepared for playback. "
    "Exports still cut it directly."
)
_LOCAL_PREVIEW_UNCOVERED: Final = (
    "Preview isn't available: the playable copy of this file doesn't cover this moment. "
    "Exports still cut it directly."
)
OUTPUT_PLAYABLE_VIDEO: Final = "h264"
OUTPUT_PLAYABLE_AUDIO: Final = "aac"
"""What a browser's ``<video>`` element reliably plays (§ 5.1: the preview must be playable)."""
OUTPUT_PLAYABLE_VIDEO_LIB: Final = "libx264"
OUTPUT_PLAYABLE_PIX_FMTS: Final = frozenset({"yuv420p", "yuvj420p"})
"""8-bit 4:2:0 H.264: browsers decode it everywhere; 4:4:4 and 10-bit may not (#46)."""
RENDER_STAGES: Final = ("obtaining_media", "transcribing", "rendering")
_RENDER_MESSAGES: Final = {
    "obtaining_media": "Getting the video",
    "transcribing": "Generating captions",
}
_STAGE_INDEX: Final = {name: index for index, (name, _) in enumerate(mock.JOB_STAGES, start=1)}
"""A job stage name's 1-based position (§ 3.4); the pipeline reports the same stages."""

type Clock = Callable[[], datetime]


class ClipRenderer(Protocol):
    """Renders one export; `render_clip` is the real one, tests pass a fake."""

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        region: tuple[float, float, float, float] | None,
        transcriber: Transcriber | None,
        on_stage: Callable[[Stage], None],
        on_warning: Callable[[LayoutWarning], None] | None = None,
        on_framing: Callable[[ClipFraming], None] | None = None,
        on_caption_lines: Callable[[Sequence[CaptionLine]], None] | None = None,
    ) -> object:
        """Write `spec.output` or raise; `render_clip` returns its `ExportResult`."""
        ...


class HighlightsRenderer(Protocol):
    """Renders one highlights video; `render_highlights` is the real one, tests pass a fake."""

    def __call__(
        self,
        request: HighlightsRequest,
        /,
        *,
        transcriber: Transcriber | None,
        on_stage: Callable[[HighlightsStage], None],
    ) -> HighlightsResult:
        """Write `request.output` and return the result, or raise."""
        ...


class SegmentFetcher(Protocol):
    """Fetches one video segment of a VOD (#46); `download_video_segment` is the real one.

    A fetcher raises the download errors of `autoclipper.ingest.media` (`VodUnavailableError`,
    `VodAccessRestrictedError`, `DownloadNetworkError`, ...); tests pass a fake.
    """

    def __call__(self, video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        """Return the complete segment, covering ``[begin_s, end_s)`` of VOD time."""
        ...


class AnalyzeRunner(Protocol):
    """Analyzes one VOD; `analyze_vod` is the real one, tests pass a fake."""

    def __call__(
        self,
        video_id: str,
        *,
        data_dir: Path,
        artifacts_dir: Path,
        tools: IngestTools,
        lexicon: Lexicon,
        video_file: Path | None,
        baseline: str | None,
        clock: Clock,
        on_stage: Callable[[str], None],
        on_warnings: Callable[[Sequence[AnalysisWarning]], None],
        range_start_s: float | None,
        range_end_s: float | None,
        clip_length: ClipLength,
        clip_count: int | None,
        on_broadcaster: Callable[[Broadcaster], None],
        on_stage_fraction: Callable[[str, float], None],
    ) -> AnalysisResult:
        """Return the analysis or raise."""
        ...


class FilmstripBuilder(Protocol):
    """Writes a filmstrip sprite (#259); `mock.build_filmstrip` is the real one, tests fake it."""

    def __call__(
        self,
        source: Path,
        frame_times_s: Sequence[float],
        output: Path,
        /,
        *,
        tile_width: int,
        tile_height: int,
    ) -> None:
        """Write `output` or raise."""
        ...


class ToolsFactory(Protocol):
    """Builds the ingest tools for one pipeline job; the CLI builds them from settings."""

    def __call__(self) -> IngestTools:
        """Return the tools; the caller closes the Helix client when the job ends."""
        ...


class ApiException(Exception):
    """A request failure with its HTTP status and contract error (§ 8)."""

    def __init__(
        self, status: int, code: str, message: str, details: dict[str, object] | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error = ApiError(code=code, message=message, details=details)


def new_id(prefix: str) -> str:
    """A random, never reused ID: ``prefix`` + 64 random bits as hex (§ 1)."""
    return f"{prefix}_{secrets.token_hex(8)}"


# --- Sample media ------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SampleMedia:
    """The mock's pre-generated files (§ 5, § 11)."""

    preview: Path


PREVIEW_DURATION_S: Final = 360.0  # the longest mock VOD
_SAMPLE_TIMEOUT_S: Final = 600.0


def ensure_sample_media(
    directory: Path, *, preview_duration_s: float = PREVIEW_DURATION_S
) -> SampleMedia:
    """Generate the sample MP4 into `directory` unless it is already there and readable.

    The preview is a 640x360 test pattern with a tone, `preview_duration_s` long; exports and
    highlights videos of a job without a ``video_path`` are cut from it. It goes through the
    shared FFmpeg runner.

    Raises:
        FFmpegError: FFmpeg is missing or failed.
    """
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "preview.mp4"
    if path.is_file():
        try:
            info = probe(path)
            if info.duration_s >= preview_duration_s - 0.5 and info.video_streams:
                return SampleMedia(path)
        except FFmpegError:
            pass  # damaged: generate it again
    partial = path.with_name(f"{path.stem}.part.mp4")
    command = ffmpeg_command(
        "-y",
        *(
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size=640x360:rate=10:duration={preview_duration_s}",
        ),
        *(
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={preview_duration_s}",
        ),
        *("-c:v", "libx264", "-preset", "ultrafast", "-crf", "32", "-pix_fmt", "yuv420p"),
        *("-c:a", "aac", "-movflags", "+faststart", "-shortest", partial),
    )
    try:
        run_command(command, timeout_s=_SAMPLE_TIMEOUT_S)
        replace_with_retry(partial, path)
    finally:
        partial.unlink(missing_ok=True)
    log.info("generated mock sample media path=%s", path)
    return SampleMedia(path)


# --- Records -----------------------------------------------------------------------------------


@dataclass(slots=True)
class _Timestamps:
    created_at: datetime
    updated_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None


@dataclass(slots=True)
class _JobRecord:
    job_id: str
    video_id: str
    video_path: str | None
    times: _Timestamps
    seq: int = 0
    runner: Literal["mock", "pipeline"] = "mock"
    upload_id: str | None = None
    state: State = "queued"
    progress: Progress | None = None
    warnings: tuple[AnalysisWarning, ...] = ()
    error: ApiError | None = None
    result: AnalysisResult | None = None
    title: str | None = None
    broadcaster_id: str | None = None
    broadcaster_display_name: str | None = None
    duration_s: float | None = None
    thumbnail_url: str | None = None
    candidate_count: int | None = None
    result_path: Path | None = None
    # #259: the options it was created with, and the channel's login and avatar once known.
    options: JobOptions = field(default_factory=JobOptions)
    broadcaster_login: str | None = None
    profile_image_url: str | None = None
    # True from the moment the job is done until its automatic renders are queued (§ 6.1a), so
    # its `automatic_renders` say the count isn't known yet. Not persisted.
    queuing_outputs: bool = False
    # It finished under #302 or later, so its automatic renders are marked (`automatic`) and
    # `automatic_renders` can count them; jobs finished before it report None. Persisted.
    renders_tracked: bool = False
    # Its automatic clips' settle pass (#313, `MockService._settle_job`): None for a job from
    # before it, False while it's still to run, True once it has run. Persisted.
    renders_settled: bool | None = None

    def model(
        self,
        *,
        queue_position: int | None = None,
        automatic_renders: JobRenderProgress | None = None,
    ) -> Job:
        return Job(
            job_id=self.job_id,
            video_id=self.video_id,
            video_path=self.video_path,
            state=self.state,
            progress=self.progress,
            warnings=self.warnings,
            error=self.error,
            created_at=self.times.created_at,
            started_at=self.times.started_at,
            updated_at=self.times.updated_at,
            finished_at=self.times.finished_at,
            options=self.options,
            queue_position=queue_position,
            automatic_renders=automatic_renders,
            video_source=self.video_source,
        )

    @property
    def video_source(self) -> Literal["file", "upload", "download"]:
        """Where its video comes from (§ 3.2), from what the record keeps (old ones too)."""
        if self.video_path is not None:
            return "file"
        return "upload" if self.upload_id is not None else "download"

    def to_stored(self) -> StoredJobRecord:
        return StoredJobRecord(
            job_id=self.job_id,
            seq=self.seq,
            runner=self.runner,
            video_id=self.video_id,
            video_path=self.video_path,
            upload_id=self.upload_id,
            state=self.state,
            title=self.title,
            broadcaster_id=self.broadcaster_id,
            broadcaster_display_name=self.broadcaster_display_name,
            duration_s=self.duration_s,
            thumbnail_url=self.thumbnail_url,
            candidate_count=self.candidate_count,
            result_path=self.result_path,
            progress=self.progress,
            warnings=self.warnings,
            error=self.error,
            created_at=self.times.created_at,
            started_at=self.times.started_at,
            updated_at=self.times.updated_at,
            finished_at=self.times.finished_at,
            options=self.options,
            broadcaster_login=self.broadcaster_login,
            profile_image_url=self.profile_image_url,
            renders_tracked=self.renders_tracked,
            renders_settled=self.renders_settled,
        )


@dataclass(slots=True)
class _RenderRecord:
    kind: Literal["export", "highlights"]
    render_id: str
    job_id: str
    video_id: str
    captions: bool
    times: _Timestamps
    request: CreateExportRequest | None = None
    segments: tuple[HighlightsSegment, ...] = ()
    order: Literal["chronological", "rank", "custom"] = "chronological"
    state: State = "queued"
    progress: Progress | None = None
    error: ApiError | None = None
    file: Path | None = None
    duration_s: float | None = None
    filename: str | None = None
    # What the export's layout resolves from when it renders (`_layout_key`), saved in the
    # library database; None for renders saved before #191.
    layout_key: str | None = None
    # How a ``stacked`` export fell back (#218): the layout rendered and a sentence for people,
    # from the render's `LayoutWarning`; None when it rendered as asked.
    effective_layout: str | None = None
    layout_note: str | None = None
    # A highlights video's caption style (#259) and options (#302); an export's are in `request`.
    caption_style: CaptionStyle | None = None
    caption_options: CaptionOptions | None = None
    # Queued at automatic priority (#187): runs after user work and may be dropped while still
    # queued. Cleared when a user asks for it. Not persisted; a restart fails queued renders.
    auto: bool = False
    # Queued by its job when the job finished (§ 6.1a), for the job's `automatic_renders`;
    # unlike `auto`, it stays set when a user asks for the render, and it is persisted.
    automatic: bool = False
    # How a finished export was framed (#313): the fingerprint of the layout it encoded (for
    # reuse), what its layout note is about, its parts and whether its facecam was remembered.
    framing: RenderFraming | None = None
    # A re-render of a clip whose framing changed (#313) or whose file was deleted: the render
    # it replaces. Once it's done, the replaced render's `superseded_by` names it (its file is
    # removed and its ID answers with this one); if it fails, its own `superseded_by` names the
    # replaced one, which stands while its file is there. A superseded render is in no summary,
    # count, ZIP or reuse.
    supersedes: str | None = None
    superseded_by: str | None = None
    # Its copy into the output folder waits for its job's settle pass (#313): set when one of
    # the job's automatic clips finishes before the pass, cleared once the pass has kept the
    # clip (it's copied then) or replaced it (`_release_held_copies`). Persisted, so a restart
    # still copies it.
    copy_held: bool = False
    # A copy into the output folder was queued and is still to be made (§ 9.9): set when it's
    # queued, cleared once it's copied, failed or dropped. Persisted, so a copy still waiting
    # when the server stops is made when it starts again.
    copy_pending: bool = False
    # Where its copy into the output folder was saved, so a render replacing it saves its copy
    # over that file instead of beside it (#313). Persisted.
    copied_to: Path | None = None

    def export_model(self, *, filename: str | None = None) -> Export:
        assert self.request is not None
        return Export(
            export_id=self.render_id,
            job_id=self.job_id,
            candidate_id=self.request.candidate_id,
            video_id=self.video_id,
            start_s=self.request.start_s,
            end_s=self.request.end_s,
            layout=self.request.layout,
            captions=self.captions,
            state=self.state,
            progress=self.progress,
            error=self.error,
            download_url=(
                f"/api/v1/exports/{self.render_id}/file" if self.state == "done" else None
            ),
            filename=filename if self.state == "done" else None,
            effective_layout=self.effective_layout if self.state == "done" else None,
            layout_note=self.layout_note if self.state == "done" else None,
            created_at=self.times.created_at,
            started_at=self.times.started_at,
            updated_at=self.times.updated_at,
            finished_at=self.times.finished_at,
            crop=self.request.crop,
            facecam_crop=self.request.facecam_crop,
            caption_style=self.request.caption_style,
            caption_options=self.request.caption_options,
            layout_note_kind=(
                self.framing.note_kind
                if self.state == "done" and self.framing is not None and self.layout_note
                else None
            ),
            parts=self.framing.parts if self.state == "done" and self.framing else None,
            facecam_remembered=(
                self.framing.remembered if self.state == "done" and self.framing else None
            ),
        )

    def highlights_model(self, *, filename: str | None = None) -> HighlightsVideo:
        done = self.state == "done"
        return HighlightsVideo(
            highlights_id=self.render_id,
            job_id=self.job_id,
            video_id=self.video_id,
            segments=self.segments,
            order=self.order,
            captions=self.captions,
            state=self.state,
            progress=self.progress,
            error=self.error,
            download_url=f"/api/v1/highlights/{self.render_id}/file" if done else None,
            filename=filename if done else None,
            duration_s=self.duration_s if done else None,
            created_at=self.times.created_at,
            started_at=self.times.started_at,
            updated_at=self.times.updated_at,
            finished_at=self.times.finished_at,
            caption_style=self.caption_style,
            caption_options=self.caption_options,
        )

    def file_available(self) -> bool:
        """Whether it finished and its file is still on disk."""
        return self.state == "done" and self.file is not None and self.file.is_file()

    def summary_model(self) -> JobRenderSummary:
        file_available = self.file_available()
        if self.kind == "export":
            url = f"/api/v1/exports/{self.render_id}/file" if file_available else None
            candidate_id = self.request.candidate_id if self.request is not None else None
            duration_s = (
                self.request.end_s - self.request.start_s if self.request is not None else None
            )
        else:
            url = f"/api/v1/highlights/{self.render_id}/file" if file_available else None
            candidate_id = None
            duration_s = self.duration_s if self.state == "done" else None
        return JobRenderSummary(
            render_id=self.render_id,
            kind=self.kind,
            candidate_id=candidate_id,
            state=self.state,
            file_available=file_available,
            download_url=url,
            duration_s=duration_s,
            created_at=self.times.created_at,
            finished_at=self.times.finished_at,
            automatic=self.automatic,
        )

    def to_stored(self) -> StoredRenderRecord:
        return StoredRenderRecord(
            render_id=self.render_id,
            job_id=self.job_id,
            kind=self.kind,
            video_id=self.video_id,
            captions=self.captions,
            request=self.request,
            segments=self.segments,
            order=self.order,
            state=self.state,
            progress=self.progress,
            error=self.error,
            file=self.file,
            duration_s=self.duration_s,
            created_at=self.times.created_at,
            started_at=self.times.started_at,
            updated_at=self.times.updated_at,
            finished_at=self.times.finished_at,
            filename=self.filename,
            layout_key=self.layout_key,
            effective_layout=self.effective_layout,
            layout_note=self.layout_note,
            caption_style=self.caption_style,
            caption_options=self.caption_options,
            automatic=self.automatic,
            framing=self.framing,
            supersedes=self.supersedes,
            superseded_by=self.superseded_by,
            copy_held=self.copy_held,
            copy_pending=self.copy_pending,
            copied_to=self.copied_to,
        )


@dataclass(frozen=True, slots=True)
class _FilmstripState:
    """A mock timeline's filmstrip sprite (#259): being built, built, or failed."""

    status: Literal["preparing", "ready", "failed"]
    frame_times_s: tuple[float, ...]
    tile_width: int
    tile_height: int
    media_id: str | None = None


@dataclass(frozen=True, slots=True)
class _SegmentState:
    """One candidate's downloaded video segment (#46), or where its fetch stands.

    Frozen and replaced wholesale on every change, so a reader holding the lock always sees a
    consistent snapshot (`preparing`, `ready` or `failed`).
    """

    status: Literal["preparing", "ready", "failed"]
    planned_begin_s: float
    planned_end_s: float
    path: Path | None = None
    # The segment's probed coverage, in VOD time (the file's own time 0 is `begin_s`).
    begin_s: float | None = None
    end_s: float | None = None
    media_id: str | None = None
    preview_coverage: Interval | None = None
    # `source_unavailable` or `fetch_failed` (§ 5.2); the messages derive from it.
    reason: str | None = None
    # Custom message for `fetch_failed` (e.g. actionable missing-tool guidance); None uses default.
    message: str | None = None
    # When a segment downloaded fine (`status == "ready"`) but preview transcoding failed
    # transiently (`media_id is None`), report `fetch_failed` once and allow retrying preview
    # preparation on the next media request without losing the downloaded segment for exports.
    preview_preparing: bool = False
    preview_failed: bool = False


@dataclass(frozen=True, slots=True)
class _FileMediaState:
    """Prepared preview copy state for a job's local `video_path` (#46)."""

    status: Literal["preparing", "ready", "failed"]
    media_id: str | None = None
    coverage: Interval | None = None


@dataclass(frozen=True, slots=True)
class _FramingState:
    """One candidate's framing (§ 6.7, #260): being looked for, found, or unreadable.

    `source` and `interval` (file times) are what the facecam is looked for in: the job's own
    video file or the candidate's downloaded segment, over the candidate's interval, so the
    detection is the one a render of the untrimmed candidate finds in the facecam cache.
    """

    status: Literal["preparing", "ready", "failed"]
    source: Path
    interval: Interval
    # The VOD time of the file's time 0 (a downloaded segment's start), for `parts`.
    offset_s: float = 0.0
    width: int | None = None
    height: int | None = None
    # The facecam a render would use, as normalized ``(x, y, width, height)``.
    facecam: tuple[float, float, float, float] | None = None
    facecam_source: FacecamSource | None = None
    # The face the render trims the facecam pane around (`StackedLayout.face`), if any.
    face: Region | None = None
    # Detection raised: report the preset (or no facecam) once, then look again.
    retry: bool = False
    # How a `stacked` render frames the candidate part by part (#301, #313), in VOD seconds,
    # and whether its facecam is the remembered one; None when it isn't framed that way.
    parts: tuple[FramedPart, ...] | None = None
    remembered: Literal["vod", "channel"] | None = None
    # Where the crop of a clip that follows the people in it is, in VOD seconds.
    crop_path: tuple[CropPathPoint, ...] | None = None


type _FramingKey = tuple[str, str, float, float]
"""A framing's job, candidate and trim (VOD seconds; the candidate's own when untrimmed)."""


class _FoundFacecam(NamedTuple):
    """What `MockService._framing_facecam` found: the facecam a render would show and how."""

    region: Region | None
    source: FacecamSource | None
    face: Region | None
    retry: bool
    framing: ClipFraming | None = None


type _FilmstripKey = tuple[str, float, float]
"""A filmstrip's source file and VOD-time span."""

type _FetchWork = (
    tuple[Literal["segment"], str, str]
    | tuple[Literal["segment_preview"], str, str]
    | tuple[Literal["file"], str]
    | tuple[Literal["filmstrip"], str, float, float]
    | tuple[Literal["framing"], _FramingKey]
    # A pipeline timeline's sprite (#269), by its `TimelineFilmstrips` key.
    | tuple[Literal["clip_filmstrip"], str]
)


class _MediaUnavailable(Exception):
    """A render's video segment couldn't be obtained (#46); the reason is the contract's § 5.2."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message


def _classify_segment_error(exc: Exception) -> tuple[str, str, str]:
    """Map a segment-download exception to contract `(reason, preview_message, export_message)`.

    Only real evidence makes a VOD's video `source_unavailable` (§ 5): Twitch refusing it in
    words the downloader can't get wrong. The tool's own "Invalid VOD" guess
    (`VodNotFoundByToolError`) is a failed fetch here; `MockService._segment_failure` asks Helix
    before calling it unavailable.
    """
    if isinstance(exc, VodUnavailableError | VodAccessRestrictedError):
        return ("source_unavailable", _SOURCE_PREVIEW_UNAVAILABLE, _SOURCE_EXPORT_UNAVAILABLE)
    if isinstance(exc, MissingDownloadToolError):
        tool = (exc.tool or "").lower()
        if "ffmpeg" in tool or "ffprobe" in tool:
            return ("fetch_failed", _MISSING_FFMPEG_PREVIEW, _MISSING_FFMPEG_EXPORT)
        return ("fetch_failed", _MISSING_TWITCHDOWNLOADER_PREVIEW, _MISSING_TWITCHDOWNLOADER_EXPORT)
    if isinstance(exc, FFmpegNotFoundError):
        return ("fetch_failed", _MISSING_FFMPEG_PREVIEW, _MISSING_FFMPEG_EXPORT)
    return ("fetch_failed", _FETCH_FAILED_PREVIEW, _FETCH_FAILED_EXPORT)


def _utc_now() -> datetime:
    return datetime.now(tz=UTC)


@dataclass
class MockService:
    """The backend's state and background work.

    Args:
        samples: The sample MP4s (`ensure_sample_media`). A file that isn't there yet is
            generated on first use (`autoclipper serve` in pipeline mode starts without it, #70).
        output_dir: Where export and highlights files go (``exports/`` and ``highlights/``, one
            file per ID).
        step_s: Seconds each stage takes, so ``queued`` and ``running`` are visible; 0 in tests.
        probe_video: Checks a request's ``video_path``; returns True for a readable video with a
            known duration. Defaults to the shared FFmpeg probe.
        clock: The current time, timezone-aware.
        synchronous: Run each job or render inside the request that creates it, with no worker
            threads (tests). The response still shows the record as created (``queued``).
        export_region: ``AUTOCLIPPER_EXPORT_REGION``; ``configured_region`` is offered only
            when it is set.
        transcriber: For captions; None means faster-whisper with the configured model.
        render: Renders an export (default `render_clip`).
        job_runner: ``mock`` (the § 11 scenarios, for frontend work) or ``pipeline`` (the real
            analysis, #45); the health endpoint reports which is running.
        data_dir: Where the pipeline's ingest steps read and write. Required in pipeline mode.
        artifacts_dir: Where the pipeline writes analysis results. Required in pipeline mode.
        lexicon: For the pipeline's chat features. Required in pipeline mode.
        tools_for: Builds the pipeline's ingest tools per job (the CLI builds them from
            settings). Required in pipeline mode.
        analyze: The pipeline's analysis function; tests pass a fake.
        baseline: The scorer the pipeline scores with (§ 4.1 ``scorer``); None uses the
            default ranking.
        auto_export_top: How many top candidates are exported, with the results page's default
            request, as soon as a job finishes (#187); 0 turns it off.
        max_queued_auto_exports: How many automatic exports may wait on the render workers;
            the oldest waiting ones beyond it are dropped (#187).
        render_workers: How many renders (exports and highlights videos) run at once (#243).
            Each worker takes the queue's next item, so user work still starts first. With 1,
            renders run one after another.
        analysis_workers: How many analysis jobs run at once (#262). A free worker takes the
            oldest queued job whose VOD isn't being analyzed by another worker, so two jobs for
            one VOD (different video sources) never share its ingest files at the same time.
            With 1, jobs run one after another, first in, first out.
        facecam_detector: Finds the facecam for the framing endpoint (§ 6.7, #260) and, with
            the default `render`, for renders, so both always agree; None means
            `detect_facecam` with its process-wide cache, which `render_clip` also uses, so a
            render of a framed candidate doesn't detect again. Tests pass a fake.
    """

    samples: SampleMedia
    output_dir: Path
    step_s: float = 0.5
    probe_video: Callable[[Path], bool] | None = None
    clock: Clock = _utc_now
    synchronous: bool = False
    export_region: tuple[float, float, float, float] | None = None
    export_facecam_region: tuple[float, float, float, float] | None = None
    channel_layouts: Mapping[str, StackedLayout] | None = None
    transcriber: Transcriber | None = None
    captions_supported: bool | None = None
    render: ClipRenderer = render_clip
    highlights_render: HighlightsRenderer = render_highlights
    job_runner: Literal["mock", "pipeline"] = "mock"
    data_dir: Path | None = None
    artifacts_dir: Path | None = None
    lexicon: Lexicon | None = None
    tools_for: ToolsFactory | None = None
    analyze: AnalyzeRunner = field(default=analyze_vod, kw_only=True)
    baseline: str | None = None
    segment_fetcher: SegmentFetcher | None = field(default=None, kw_only=True)
    # Set by `close()`: a failed chat or video download waiting to be tried again stops instead
    # (the pipeline's ingest tools get it; the CLI's segment fetcher shares it).
    download_stop: threading.Event = field(default_factory=threading.Event, kw_only=True)
    store_path: Path | None = field(default=None, kw_only=True)
    auto_export_top: int = field(default=AUTO_EXPORT_TOP, kw_only=True)
    max_queued_auto_exports: int = field(default=MAX_QUEUED_AUTO_EXPORTS, kw_only=True)
    render_workers: int = field(default=1, kw_only=True)
    analysis_workers: int = field(default=1, kw_only=True)
    # The clock pipeline jobs' progress estimates are timed with (#262); tests pass a fake.
    monotonic: Callable[[], float] = field(default=time.monotonic, kw_only=True)
    # Builds the mock timeline's filmstrip sprites (#259); None means FFmpeg via
    # `mock.build_filmstrip`.
    filmstrip_builder: FilmstripBuilder | None = field(default=None, kw_only=True)
    facecam_detector: FacecamDetector | None = field(default=None, kw_only=True)
    # Sample-set builds (#347): tie each render's saved caption lines to its exact file.
    record_rendered_captions: bool = field(default=False, kw_only=True)
    # Replaces the network for the AI helper's key check (#385); tests only.
    ai_transport: httpx.BaseTransport | None = field(default=None, kw_only=True)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False)
    _store: JobStore = field(init=False)
    _next_seq: int = field(default=0, init=False)
    _deleting: set[str] = field(default_factory=set, init=False)
    # Jobs whose settle pass is on the render queue (#313), so it's queued once.
    _settles_queued: set[str] = field(default_factory=set, init=False)
    _jobs: dict[str, _JobRecord] = field(default_factory=dict, init=False)
    _renders: dict[str, _RenderRecord] = field(default_factory=dict, init=False)
    _uploads: dict[str, Path] = field(default_factory=dict, init=False)
    _media: dict[str, Path] = field(default_factory=dict, init=False)
    _preview_media_id: str = field(default="", init=False)
    _sample_lock: threading.Lock = field(default_factory=threading.Lock, init=False)
    # Preview copies being prepared right now (their target paths), before they're registered in
    # `_media`; a prune must never remove one of these in-flight files.
    _media_preparing: set[Path] = field(default_factory=set, init=False)
    _file_media: dict[str, _FileMediaState] = field(default_factory=dict, init=False)
    _segments: dict[tuple[str, str], _SegmentState] = field(default_factory=dict, init=False)
    _filmstrips: dict[_FilmstripKey, _FilmstripState] = field(default_factory=dict, init=False)
    # Per (job ID, candidate ID): where the facecam is (§ 6.7, #260).
    _framings: dict[_FramingKey, _FramingState] = field(default_factory=dict, init=False)
    # Per render ID: held while its captions are read or transcribed (§ 6.9).
    _caption_locks: dict[str, threading.Lock] = field(default_factory=dict, init=False)
    # Pipeline timelines' sprites (#269), cached under `output_dir/media/filmstrips`.
    _timeline_filmstrips: TimelineFilmstrips = field(init=False)
    # Recent VOD lookups (#259), newest last, so a job created right after one knows its VOD.
    _vod_infos: dict[str, VodInfo] = field(default_factory=dict, init=False)
    _active_segment_paths: Counter[Path] = field(default_factory=Counter, init=False)
    _pending_invalidations: set[Path] = field(default_factory=set, init=False)
    _detached_segments: list[Path] = field(default_factory=list, init=False)
    _fetching: set[tuple[str, int, int]] = field(default_factory=set, init=False)
    _fetches_done: int = field(default=0, init=False)
    _fetch_done: threading.Condition = field(
        default_factory=lambda: threading.Condition(), init=False
    )
    # Queued analysis job IDs, oldest first, and the VODs workers have in hand (#262); both
    # guarded by `_lock`, which `_analysis_ready` (made in __post_init__) wraps.
    _analysis_pending: list[str] = field(default_factory=list, init=False)
    _analyzing: dict[str, str] = field(default_factory=dict, init=False)  # VOD ID -> job ID
    _analysis_ready: threading.Condition = field(init=False)
    _analysis_stopped: bool = field(default=False, init=False)
    # Running pipeline jobs' progress estimates (#262), guarded by `_lock`.
    _estimates: dict[str, JobEstimate] = field(default_factory=dict, init=False)
    # (priority, sequence, render ID): user work first, then first in, first out (#187).
    _render_queue: "queue.PriorityQueue[tuple[int, int, str | None]]" = field(
        default_factory=queue.PriorityQueue, init=False
    )
    _render_seq: "itertools.count[int]" = field(default_factory=itertools.count, init=False)
    _fetch_queue: "queue.Queue[_FetchWork | None]" = field(default_factory=queue.Queue, init=False)
    # Jobs whose waiting automatic clips get their footage early (`_fetch_ahead`).
    _ahead_queue: "queue.Queue[str | None]" = field(default_factory=queue.Queue, init=False)
    _copy_queue: "queue.Queue[tuple[str, Path] | None]" = field(
        default_factory=queue.Queue, init=False
    )
    _output_folder: Path | None = field(default=None, init=False)
    # Set by close(): a copy in progress stops at its next chunk and removes its partial file.
    _copy_stop: threading.Event = field(default_factory=threading.Event, init=False)
    _last_copy: OutputCopy | None = field(default=None, init=False)
    # The AI helper's settings file (#385), next to the library database, and what it holds.
    _ai_settings_path: Path = field(default=Path(ai_settings.FILE_NAME), init=False)
    _ai_saved: ai_settings.SavedAiHelper = field(
        default_factory=ai_settings.SavedAiHelper, init=False
    )
    _active_fetches: int = field(default=0, init=False)
    _active_copies: int = field(default=0, init=False)
    _threads: list[threading.Thread] = field(default_factory=list, init=False)
    # Set first by close(): the background read of saved results stops at the next file.
    _closing: threading.Event = field(default_factory=threading.Event, init=False)

    def __post_init__(self) -> None:
        if not 1 <= self.render_workers <= MAX_RENDER_WORKERS:
            raise ValueError(
                f"render_workers must be 1-{MAX_RENDER_WORKERS}, got {self.render_workers!r}"
            )
        if not 1 <= self.analysis_workers <= MAX_ANALYSIS_WORKERS:
            raise ValueError(
                f"analysis_workers must be 1-{MAX_ANALYSIS_WORKERS}, got {self.analysis_workers!r}"
            )
        self._analysis_ready = threading.Condition(self._lock)
        if self.job_runner == "pipeline":
            missing = [
                name
                for name, value in (
                    ("data_dir", self.data_dir),
                    ("artifacts_dir", self.artifacts_dir),
                    ("lexicon", self.lexicon),
                    ("tools_for", self.tools_for),
                    ("segment_fetcher", self.segment_fetcher),
                )
                if value is None
            ]
            if missing:
                raise ValueError(f"pipeline jobs need {', '.join(missing)}")
        self.output_dir = self.output_dir.resolve()
        self._timeline_filmstrips = TimelineFilmstrips(
            FilmstripCache(self.output_dir / "media" / "filmstrips"), self._register_media
        )
        default_name = DEFAULT_DB_NAME if self.job_runner == "pipeline" else DEFAULT_MOCK_DB_NAME
        db_path = (
            self.store_path.resolve()
            if self.store_path is not None
            else self.output_dir / default_name
        )
        self._store = JobStore(db_path)
        self._ai_settings_path = ai_settings.settings_path(db_path.parent)
        self._ai_saved = ai_settings.load(self._ai_settings_path)
        self._load_persisted()
        saved_folder = self._store.get_setting(_OUTPUT_FOLDER_KEY)
        # Not re-validated here: a folder on an unplugged drive stays set, and copies report it.
        self._output_folder = Path(saved_folder) if isinstance(saved_folder, str) else None
        self._preview_media_id = new_id("med")
        self._media[self._preview_media_id] = self.samples.preview
        self._prune_media_copies(grace_s=MEDIA_STARTUP_PRUNE_GRACE_S)
        if self.synchronous:
            self._resume_pending_copies()
            self._resume_settles()
            return
        renders = (
            [("render", self._run_renders)]
            if self.render_workers == 1
            else [(f"render-{n}", self._run_renders) for n in range(1, self.render_workers + 1)]
        )
        analyses = (
            [("analysis", self._run_jobs)]
            if self.analysis_workers == 1
            else [(f"analysis-{n}", self._run_jobs) for n in range(1, self.analysis_workers + 1)]
        )
        workers = (
            *analyses,
            *renders,
            ("fetch", self._run_fetches),
            # Its own worker, so a preview the user asks for never waits for these downloads.
            ("fetch-ahead", self._run_fetches_ahead),
            # Copies get their own worker so a long copy never holds up the next render.
            ("copy", self._run_copies),
            ("read-ahead", functools.partial(self._read_results_ahead, _READ_AHEAD_DELAY_S)),
        )
        for name, target in workers:
            thread = threading.Thread(target=target, name=f"autoclipper-{name}", daemon=True)
            thread.start()
            self._threads.append(thread)
        self._resume_pending_copies()
        self._resume_settles()

    def _resume_pending_copies(self) -> None:
        """Queue again the output-folder copies a stopped server left waiting (§ 9.9)."""
        folder = self._output_folder
        pending: list[str] = []
        with self._lock:
            for record in self._renders.values():
                if not record.copy_pending:
                    continue
                if (
                    folder is not None
                    and record.state == "done"
                    and record.file is not None
                    and record.superseded_by is None
                    and not record.copy_held
                ):
                    existing = self._existing_folder_copy_locked(record, folder)
                    if existing is not None:
                        self._mark_copied_locked(record, existing)
                        continue
                    pending.append(record.render_id)
                    continue
                self._clear_copy_pending_locked(record)
        if folder is not None:
            for render_id in pending:
                self._enqueue(self._copy_queue, (render_id, folder), self._run_copy_safely)

    def _clear_copy_pending_locked(self, record: _RenderRecord) -> None:
        """Clear a queued copy that won't run (call with the service lock held)."""
        if not record.copy_pending:
            return
        record.copy_pending = False
        try:
            self._persist_render(record)
        except (sqlite3.Error, OSError):
            log.exception("couldn't clear pending copy of render id=%s", record.render_id)

    def _existing_folder_copy_locked(self, record: _RenderRecord, folder: Path) -> Path | None:
        """A copy of `record` already in `folder` with the same size, left by a lost persist."""
        if record.file is None or not folder.is_dir():
            return None
        try:
            source_size = record.file.stat().st_size
            filename = self._render_filename(record)
        except OSError:
            return None
        candidates = [folder / filename]
        replaced = self._renders.get(record.supersedes) if record.supersedes else None
        if replaced is not None and replaced.copied_to is not None:
            candidates.append(replaced.copied_to)
        for candidate in candidates:
            try:
                if (
                    candidate.parent == folder
                    and candidate.is_file()
                    and candidate.stat().st_size == source_size
                ):
                    return candidate
            except OSError:
                continue
        return None

    def _mark_copied_locked(self, record: _RenderRecord, copied: Path) -> None:
        """Record a pending render as copied to `copied` without copying it again."""
        record.copy_pending = False
        record.copied_to = copied
        saved = [record]
        replaced = self._renders.get(record.supersedes) if record.supersedes else None
        if (
            replaced is not None
            and replaced.superseded_by == record.render_id
            and replaced.copied_to == copied
        ):
            replaced.copied_to = None
            saved.append(replaced)
        for each in saved:
            try:
                self._persist_render(each)
            except (sqlite3.Error, OSError):
                log.exception("couldn't persist the copy of render id=%s", each.render_id)

    def _resume_settles(self) -> None:
        """Queue the settle passes (#313) a stopped server left to run, once their clips are in.

        Clips whose copies a stopped server held for a pass that has run (or never will) are
        copied now (`_release_held_copies`).
        """
        with self._lock:
            pending = [job.job_id for job in self._jobs.values() if job.renders_settled is False]
            held = {r.job_id for r in self._renders.values() if r.copy_held} - set(pending)
        for job_id in pending:
            self._schedule_settle(job_id)
        for job_id in sorted(held):
            self._release_held_copies(job_id)

    def _load_persisted(self) -> None:
        """Restore saved jobs and renders on startup, marking in-flight work as interrupted."""
        jobs, renders = self._store.load_all()
        now = self.clock()
        max_seq = 0
        for stored in jobs:
            max_seq = max(max_seq, stored.seq)
            times = _Timestamps(
                created_at=stored.created_at,
                updated_at=stored.updated_at,
                started_at=stored.started_at,
                finished_at=stored.finished_at,
            )
            record = _JobRecord(
                job_id=stored.job_id,
                video_id=stored.video_id,
                video_path=stored.video_path,
                times=times,
                seq=stored.seq,
                runner=stored.runner,
                upload_id=stored.upload_id,
                state=stored.state,
                progress=stored.progress,
                warnings=stored.warnings,
                error=stored.error,
                title=stored.title,
                broadcaster_id=stored.broadcaster_id,
                broadcaster_display_name=stored.broadcaster_display_name,
                duration_s=stored.duration_s,
                thumbnail_url=stored.thumbnail_url,
                candidate_count=stored.candidate_count,
                result_path=stored.result_path,
                options=stored.options,
                broadcaster_login=stored.broadcaster_login,
                profile_image_url=stored.profile_image_url,
                renders_tracked=stored.renders_tracked,
                renders_settled=stored.renders_settled,
            )
            if record.state in ("queued", "running"):
                record.state = "failed"
                record.error = _JOB_INTERRUPTED
                record.times.updated_at = record.times.finished_at = now
                self._store.upsert_job(record.to_stored())
            # A done job's result file is read when it's first needed (`_result_available`) or by
            # `_read_results_ahead`: reading a big library's here would hold up the start.
            self._jobs[record.job_id] = record
            if record.upload_id is not None:
                self._resolve_upload_path(record.upload_id)  # warm the cache before workers start

        for stored_render in renders:
            if stored_render.job_id not in self._jobs:
                continue
            times = _Timestamps(
                created_at=stored_render.created_at,
                updated_at=stored_render.updated_at,
                started_at=stored_render.started_at,
                finished_at=stored_render.finished_at,
            )
            render = _RenderRecord(
                kind=stored_render.kind,
                render_id=stored_render.render_id,
                job_id=stored_render.job_id,
                video_id=stored_render.video_id,
                captions=stored_render.captions,
                times=times,
                request=stored_render.request,
                segments=stored_render.segments,
                order=stored_render.order,
                state=stored_render.state,
                progress=stored_render.progress,
                error=stored_render.error,
                file=stored_render.file,
                duration_s=stored_render.duration_s,
                filename=stored_render.filename,
                layout_key=stored_render.layout_key,
                effective_layout=stored_render.effective_layout,
                layout_note=stored_render.layout_note,
                caption_style=stored_render.caption_style,
                caption_options=stored_render.caption_options,
                automatic=stored_render.automatic,
                framing=stored_render.framing,
                supersedes=stored_render.supersedes,
                superseded_by=stored_render.superseded_by,
                copy_held=stored_render.copy_held,
                copy_pending=stored_render.copy_pending,
                copied_to=stored_render.copied_to,
            )
            if render.state in ("queued", "running"):
                render.state = "failed"
                render.error = (
                    _EXPORT_INTERRUPTED if render.kind == "export" else _HIGHLIGHTS_INTERRUPTED
                )
                render.times.updated_at = render.times.finished_at = now
                self._store.upsert_render(render.to_stored())
            self._renders[render.render_id] = render
        # A re-render the server stopped (or that failed) leaves the render it was replacing in
        # place; one that finished replaces it, also when the server stopped in between.
        for render in list(self._renders.values()):
            replaced = self._renders.get(render.supersedes) if render.supersedes else None
            if replaced is None or render.superseded_by is not None:
                continue
            if render.state == "failed":
                if replaced.file_available() or replaced.superseded_by is not None:
                    render.superseded_by = replaced.render_id
                    self._store.upsert_render(render.to_stored())
            elif render.state == "done" and replaced.superseded_by is None:
                self._supersede_locked(replaced, render)
        self._remove_replaced_files_locked()

        self._next_seq = max_seq

    def _read_results_ahead(self, delay_s: float = 0.0) -> None:
        """Read the saved results nothing has needed yet, newest first, in the background.

        Each file is read without the service lock, so requests never wait for this. A result
        that was loaded, replaced or deleted meanwhile is left alone.
        """
        if self._closing.wait(delay_s):
            return
        with self._lock:
            done = [rec for rec in self._jobs.values() if rec.state == "done"]
        for record in sorted(done, key=_job_sort_key, reverse=True):
            if self._closing.wait(_READ_AHEAD_PAUSE_S):  # requests go first
                return
            path = record.result_path
            if path is None or record.result is not None:
                continue
            loaded = read_result_json(path)
            if loaded is None:
                continue
            with self._lock:
                if (
                    not self._closing.is_set()
                    and self._jobs.get(record.job_id) is record
                    and record.result is None
                    and record.result_path == path
                    and path.is_file()
                ):
                    try:
                        self._attach_result_locked(record, loaded)
                    except (sqlite3.Error, OSError):
                        log.exception("couldn't save the warnings of job id=%s", record.job_id)

    def _persist_job(self, record: _JobRecord) -> None:
        """Persist `record` to the SQLite index (call with `self._lock` held)."""
        self._store.upsert_job(record.to_stored())

    def _persist_render(self, record: _RenderRecord) -> None:
        """Persist `record` to the SQLite index (call with `self._lock` held)."""
        self._store.upsert_render(record.to_stored())

    @property
    def captions_available(self) -> bool:
        """Whether this server can transcribe speech for burned-in captions (§ 9.5)."""
        if self.captions_supported is not None:
            return self.captions_supported
        return self.transcriber is not None or captions_available()

    @property
    def caption_styles(self) -> tuple[CaptionStyle, ...]:
        """The caption styles this server accepts and renders (§ 9.5): all of them (#261)."""
        return CAPTION_STYLES

    @property
    def caption_options_rendered(self) -> bool:
        """Whether this server's renders apply `caption_options` (§ 6.6a, `Health.caption_options`).

        Every server accepts, stores, echoes and compares them, and both runners render them in
        clip exports (`ClipSpec.caption_options`, #313) and highlights videos (#305).
        """
        return True

    def _check_caption_style(self, style: str | None, field: str = "caption_style") -> None:
        """`422 invalid_request` for a caption style this server doesn't render."""
        if style is not None and style not in self.caption_styles:
            raise ApiException(
                422,
                "invalid_request",
                f"The request is invalid: caption style {style} isn't available.",
                {"fields": [field]},
            )

    @property
    def layouts(self) -> tuple[str, ...]:
        """The layouts this server renders (§ 9.5, #259); every candidate's `export.layouts`.

        `stacked` and `screenshare` need no configuration: the facecam is detected in the clip,
        with the channel preset, or center_crop and fit, as fallbacks (#191, #260).
        """
        return available_layouts(self.export_region, facecam_detection=True)

    def _check_layout(self, layout: str | None, field: str = "layout") -> None:
        """`422 invalid_request` for a layout this server doesn't render (§ 3.1, § 9.10)."""
        if layout is not None and layout not in self.layouts:
            raise ApiException(
                422,
                "invalid_request",
                f"The request is invalid: layout {layout} isn't available.",
                {"fields": [field]},
            )

    def close(self) -> None:
        """Stop the workers: queued work is dropped, the work in hand finishes."""
        self._closing.set()
        self._copy_stop.set()
        self.download_stop.set()  # no download starts another try after this
        if not self.synchronous:
            with self._analysis_ready:  # queued jobs are dropped like any queued work
                self._analysis_pending.clear()
                self._analysis_stopped = True
                self._analysis_ready.notify_all()
            queues = (self._fetch_queue, self._ahead_queue, self._copy_queue)
            for work in (*queues, self._render_queue):
                while True:  # queued work is dropped; on next startup it becomes interrupted
                    try:
                        work.get_nowait()
                    except queue.Empty:
                        break
            for work in queues:
                work.put(None)
            for _ in range(self.render_workers):  # one stop per render worker
                self._render_queue.put(_RENDER_STOP)
            # One deadline for all of them: with eight render workers, joining each for 5 s in
            # turn could take 40 s.
            deadline = time.monotonic() + _CLOSE_TIMEOUT_S
            for thread in self._threads:
                thread.join(timeout=max(0.0, deadline - time.monotonic()))
        with self._lock:
            detached = list(self._detached_segments)
            self._detached_segments.clear()
        for path in detached:
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)
        self._store.close()

    # --- Storage (§ 9.13) ----------------------------------------------------------------------

    def _storage_artifacts_dir(self) -> Path:
        """The folder API renders and the library live in (``artifacts_dir`` or ``output_dir``)."""
        return self.artifacts_dir if self.artifacts_dir is not None else self.output_dir

    def _storage_busy_locked(self) -> bool:
        """Whether any job, render, copy or background fetch is in flight (lock held)."""
        if self._active_fetches or self._active_copies or self._deleting:
            return True
        # A waiting copy counts from the moment its render is done, before it's on the queue.
        if self._settles_queued or any(
            r.copy_held or r.copy_pending for r in self._renders.values()
        ):
            return True
        if not self._fetch_queue.empty() or not self._copy_queue.empty():
            return True
        if any(count > 0 for count in self._active_segment_paths.values()):
            return True
        # A job that just finished still counts until its automatic clips are queued.
        if any(
            job.state in ("queued", "running") or job.queuing_outputs for job in self._jobs.values()
        ):
            return True
        return any(render.state in ("queued", "running") for render in self._renders.values())

    def _video_job_ids_locked(self, video_id: str) -> set[str]:
        return {job.job_id for job in self._jobs.values() if job.video_id == video_id}

    def _video_in_use_locked(self, video_id: str) -> bool:
        """Whether `video_id` has active work or a preview/framing fetch of its files."""
        job_ids = self._video_job_ids_locked(video_id)
        if any(
            self._jobs[job_id].state in ("queued", "running")
            for job_id in job_ids
            if job_id in self._jobs
        ):
            return True
        if any(
            self._jobs[job_id].renders_settled is False
            for job_id in job_ids
            if job_id in self._jobs
        ):
            return True
        if any(
            member in self._jobs and self._jobs[member].video_id == video_id
            for member in self._deleting
        ):
            return True
        if any(
            render.video_id == video_id and render.state in ("queued", "running")
            for render in self._renders.values()
        ):
            return True
        if any(
            key[0] in job_ids and (state.status == "preparing" or state.preview_preparing)
            for key, state in self._segments.items()
        ):
            return True
        if any(
            key[0] in job_ids and state.status == "preparing"
            for key, state in self._framings.items()
        ):
            return True
        return any(
            job_id in job_ids and state.status == "preparing"
            for job_id, state in self._file_media.items()
        )

    def _own_videos_locked(self) -> frozenset[Path]:
        """The video files people gave their jobs, which cleanup never deletes (lock held)."""
        return frozenset(
            Path(job.video_path) for job in self._jobs.values() if job.video_path is not None
        )

    def _storage_usage(self) -> StorageUsage:
        """Scan disk use and build the contract's `StorageUsage`.

        The scan reads every file's size, so it runs outside the service lock.
        """
        artifacts_dir = self._storage_artifacts_dir()
        with self._lock:
            copied = [
                render.copied_to
                for render in self._renders.values()
                if render.copied_to is not None
            ]
            output_folder = self._output_folder
            own_videos = self._own_videos_locked()
        scan = storage.scan_storage(self.data_dir, artifacts_dir, output_folder, copied, own_videos)
        with self._lock:
            return self._storage_usage_locked(scan)

    def _storage_usage_locked(self, scan: storage.StorageScan) -> StorageUsage:
        """The contract's `StorageUsage` for a finished scan (lock held)."""
        artifacts_dir = self._storage_artifacts_dir()
        chosen: dict[str, _JobRecord] = {}
        for video_id in scan.vods:
            for job in self._jobs.values():
                if job.video_id != video_id:
                    continue
                if not (job.title or job.broadcaster_display_name or job.broadcaster_login):
                    continue
                best = chosen.get(video_id)
                if best is None or _job_sort_key(job) > _job_sort_key(best):
                    chosen[video_id] = job
        vods = tuple(
            StorageVod(
                video_id=video_id,
                title=meta.title if meta is not None else None,
                channel=(
                    (meta.broadcaster_display_name or meta.broadcaster_login)
                    if meta is not None
                    else None
                ),
                bytes=size,
                in_use=self._video_in_use_locked(video_id),
            )
            for video_id, size in sorted(scan.vods.items(), key=lambda item: (-item[1], item[0]))
            for meta in (chosen.get(video_id),)
        )
        groups = tuple(
            StorageGroup(
                id=group_id,
                bytes=scan.groups[group_id],
                deletable=group_id in storage.DELETABLE and self.job_runner == "pipeline",
            )
            for group_id in storage.GROUP_ORDER
        )
        return StorageUsage(
            groups=groups,
            vods=vods,
            free_bytes=storage.free_bytes(artifacts_dir),
            busy=self._storage_busy_locked(),
        )

    def get_storage(self) -> StorageUsage:
        """Disk use by group, per-VOD downloaded source media and free space (§ 9.13)."""
        return self._storage_usage()

    def cleanup_storage(self, request: StorageCleanupRequest) -> StorageCleanupResult:
        """Remove one safe group of app-owned files, or one VOD's source media (§ 9.13).

        The mock server refuses with `409 storage_read_only`: it shares its folders with the
        real one, so the downloads, clips and uploads in them aren't its own.
        Refuses with `409 storage_in_use` while any job, render, copy or fetch is active
        (global actions) or while that VOD is being analyzed/rendered/previewed (per-VOD).
        Deletion and the in-memory cleanup run under the service lock, so no work can start
        on a file midway. A file open elsewhere is counted as failed at once, not retried, so
        the lock is held only briefly. The returned usage is rescanned afterwards, unlocked.
        """
        video_id = request.video_id
        if video_id is not None:
            if request.target != "source_media":
                raise ApiException(
                    422,
                    "invalid_request",
                    "The request is invalid: video_id applies only to downloaded videos and audio.",
                    {"fields": ["video_id"]},
                )
            try:
                validate_video_id(video_id)
            except InvalidVideoIdError:
                raise ApiException(
                    422,
                    "invalid_request",
                    "The request is invalid: video_id has an invalid value.",
                    {"fields": ["video_id"]},
                ) from None
        if self.job_runner == "mock":
            raise ApiException(
                409,
                "storage_read_only",
                "This is the demo server, so it can't delete files. Start AutoClipper normally "
                "to free up space.",
            )
        with self._lock:
            if video_id is None:
                if self._storage_busy_locked():
                    raise ApiException(
                        409,
                        "storage_in_use",
                        "A job or clip render is still running. Wait for it to finish, then try "
                        "again.",
                    )
            elif self._video_in_use_locked(video_id):
                raise ApiException(
                    409,
                    "storage_in_use",
                    "This video is being analyzed or rendered. Wait for it to finish, then try "
                    "again.",
                )
            artifacts_dir = self._storage_artifacts_dir()
            output_folder = self._output_folder
            if request.target == "source_media":
                count = storage.cleanup_source_media(
                    self.data_dir,
                    output_folder,
                    video_id=video_id,
                    own_videos=self._own_videos_locked(),
                )
                self._after_source_cleanup_locked(video_id)
            elif request.target == "uploads":
                count = storage.cleanup_uploads(
                    artifacts_dir, output_folder, own_videos=self._own_videos_locked()
                )
                self._after_source_cleanup_locked(None)
            elif request.target == "renders":
                count = storage.cleanup_renders(artifacts_dir, output_folder)
            else:
                count = storage.cleanup_working(self.data_dir, artifacts_dir, output_folder)
                self._after_working_cleanup_locked()
        usage = self._storage_usage()
        log.info(
            "storage cleanup target=%s video_id=%s freed_bytes=%d deleted=%d failed=%d",
            request.target,
            video_id,
            count.freed_bytes,
            count.deleted_files,
            count.failed_files,
        )
        return StorageCleanupResult(
            target=request.target,
            video_id=video_id,
            freed_bytes=count.freed_bytes,
            deleted_files=count.deleted_files,
            failed_files=count.failed_files,
            usage=usage,
        )

    def _after_source_cleanup_locked(self, video_id: str | None) -> None:
        """Forget source files that were removed (lock held).

        A preview with a playable copy of its own keeps serving. One that was the downloaded
        segment itself (`_playable_copy`) went with it, so its moment is fetched again.
        """
        affected = {
            job.job_id
            for job in self._jobs.values()
            if video_id is None or job.video_id == video_id
        }
        for key, state in list(self._segments.items()):
            if (
                key[0] in affected
                and state.status == "ready"
                and (state.path is None or not state.path.is_file())
            ):
                preview = self._media.get(state.media_id) if state.media_id else None
                if preview is not None and preview.is_file():
                    self._segments[key] = replace(state, path=None)
                else:
                    del self._segments[key]
        for key, state in list(self._framings.items()):
            if key[0] in affected and not state.source.is_file():
                self._framings.pop(key, None)
        for job_id in affected:
            job = self._jobs.get(job_id)
            if job is None or job_id not in self._file_media:
                continue
            source = self._source_video_path_locked(job)
            if source is None or not source.is_file():
                self._file_media.pop(job_id, None)

    def _after_working_cleanup_locked(self) -> None:
        """Reset in-memory preview/filmstrip state after previews and caches were removed."""
        self._media = {self._preview_media_id: self.samples.preview}
        self._file_media.clear()
        self._filmstrips.clear()
        segments: dict[tuple[str, str], _SegmentState] = {}
        for key, state in self._segments.items():
            if state.status == "ready":
                if state.path is None or not state.path.is_file():
                    continue
                segments[key] = replace(
                    state,
                    media_id=None,
                    preview_coverage=None,
                    preview_preparing=False,
                    preview_failed=False,
                )
            else:
                segments[key] = state
        self._segments = segments
        self._timeline_filmstrips = TimelineFilmstrips(
            FilmstripCache(self.output_dir / "media" / "filmstrips"), self._register_media
        )

    # --- Uploads -------------------------------------------------------------------------------

    @property
    def uploads_dir(self) -> Path:
        """Directory under artifacts where uploaded VOD videos are stored."""
        return self.output_dir / "uploads"

    def register_upload(
        self,
        *,
        upload_id: str,
        filename: str,
        path: Path,
        size_bytes: int,
        duration_s: float | None,
    ) -> VideoUpload:
        """Persist upload metadata and return the `VideoUpload` response model."""
        if not UPLOAD_ID_PATTERN.fullmatch(upload_id):
            raise ValueError(f"invalid upload_id: {upload_id}")
        resolved = path.resolve()
        if not _is_within(resolved, self.uploads_dir):
            raise ValueError("uploaded file must live inside uploads_dir")
        meta_path = self.uploads_dir / f"{upload_id}.json"
        partial = meta_path.with_name(f".{upload_id}.{secrets.token_hex(4)}.json.part")
        payload = {
            "upload_id": upload_id,
            "filename": filename,
            "stored_name": resolved.name,
            "size_bytes": size_bytes,
            "duration_s": duration_s,
        }
        try:
            partial.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8", newline="\n")
            replace_with_retry(partial, meta_path)
        finally:
            partial.unlink(missing_ok=True)
        with self._lock:
            self._uploads[upload_id] = resolved
        return VideoUpload(
            upload_id=upload_id,
            filename=filename,
            size_bytes=size_bytes,
            duration_s=duration_s,
        )

    def _read_upload_path(self, upload_id: str) -> Path | None:
        """Read an upload's sidecar and return its stored file, or None (no lock held)."""
        if not UPLOAD_ID_PATTERN.fullmatch(upload_id):
            return None
        meta_path = self.uploads_dir / f"{upload_id}.json"
        try:
            data: object = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        stored_name = data.get("stored_name")
        if (
            not isinstance(stored_name, str)
            or not stored_name
            or Path(stored_name).name != stored_name
        ):
            return None
        candidate = (self.uploads_dir / stored_name).resolve()
        # Cached even when the file is gone: every caller checks `is_file()`, so a file put
        # back while the server runs is found again without a restart.
        return candidate if _is_within(candidate, self.uploads_dir) else None

    def _resolve_upload_path(self, upload_id: str) -> Path | None:
        """Resolve an opaque `upload_id` to its stored file path, or None if missing/invalid.

        The sidecar is read outside `self._lock`; only the cache lookup and update hold it.
        """
        with self._lock:
            cached = self._uploads.get(upload_id)
        if cached is None:
            cached = self._read_upload_path(upload_id)
            if cached is None:
                return None
            with self._lock:
                cached = self._uploads.setdefault(upload_id, cached)
        return cached if cached.is_file() else None

    def _has_local_source(self, job: _JobRecord) -> bool:
        """Whether the job's video is a whole file on this machine.

        The user's file, or (#376) the YouTube video its analysis downloaded.
        """
        return (
            job.video_path is not None
            or job.upload_id is not None
            or self._youtube_video_path(job) is not None
        )

    def _youtube_video_path(self, job: _JobRecord) -> Path | None:
        """Where a pipeline job's YouTube video is downloaded to (#376); None for any other job.

        The analysis downloads the whole video (`autoclipper.ingest.youtube`), so previews,
        exports and highlights read it like a file the user gave. Callers check it exists.
        """
        if job.runner != "pipeline" or self.data_dir is None:
            return None
        if job.video_path is not None or job.upload_id is not None:
            return None
        if not is_youtube_video_id(job.video_id):
            return None
        return youtube_video_path(self.data_dir, job.video_id)

    def _user_video_path_locked(self, job: _JobRecord) -> Path | None:
        """The video file the user gave the job (a path or an upload), if any."""
        if job.video_path is not None:
            return Path(job.video_path)
        if job.upload_id is not None:
            # Cache only: uploads are cached when registered, attached (`create_job`) or loaded
            # at startup, so callers holding the lock never read sidecars. Callers check the
            # file still exists.
            return self._uploads.get(job.upload_id)
        return None

    def _source_video_path_locked(self, job: _JobRecord) -> Path | None:
        user = self._user_video_path_locked(job)
        return user if user is not None else self._youtube_video_path(job)

    def _source_video_path(self, job: _JobRecord) -> Path | None:
        if job.video_path is not None:
            return Path(job.video_path)
        if job.upload_id is not None:
            return self._resolve_upload_path(job.upload_id)
        return self._youtube_video_path(job)

    # --- Settings ------------------------------------------------------------------------------

    def get_settings(self) -> AppSettings:
        """The app settings (§ 9.9)."""
        with self._lock:
            folder = self._output_folder
            return AppSettings(
                output_folder=str(folder) if folder is not None else None,
                last_copy=self._last_copy,
            )

    def update_settings(self, request: UpdateSettingsRequest) -> AppSettings:
        """Set or clear the output folder (`422 invalid_output_folder` if it can't be used)."""
        raw = (request.output_folder or "").strip()
        folder: Path | None = None
        if raw:
            try:
                folder = validate_output_folder(raw)
            except OutputFolderError as exc:
                # The message names no path (§ 1); the log keeps it for the user's own diagnosis.
                log.info("rejected output folder %r: %s", raw, exc.reason)
                raise ApiException(
                    422, "invalid_output_folder", exc.message, {"reason": exc.reason}
                ) from exc
        with self._lock:
            if folder != self._output_folder:
                # Copies queued for the old folder are dropped (§ 9.9), also across a restart.
                # Cleared before the setting changes, so a crash between the two writes can't
                # resume them into the new folder.
                for record in self._renders.values():
                    if record.copy_pending:
                        self._clear_copy_pending_locked(record)
            self._store.set_setting(_OUTPUT_FOLDER_KEY, str(folder) if folder else None)
            self._output_folder = folder
        log.info("output folder %s", f"set to {folder}" if folder else "cleared")
        return self.get_settings()

    def get_profiles(self) -> ProfileSettings:
        """The saved profiles, or the built-ins when none are saved (§ 9.10)."""
        with self._lock:
            raw = self._store.get_setting(_PROFILES_KEY)
        return _load_profiles(raw)

    def update_profiles(self, request: UpdateProfilesRequest) -> ProfileSettings:
        """Replace the saved profiles (`422 invalid_profiles` if the list breaks a rule)."""
        for index, profile in enumerate(request.profiles):
            self._check_layout(profile.layout, f"profiles.{index}.layout")
            self._check_caption_style(profile.caption_style, f"profiles.{index}.caption_style")
        settings = _checked_profiles(request)
        with self._lock:
            self._store.set_setting(_PROFILES_KEY, _profiles_json(settings))
        return settings

    # --- AI helper (#385) -----------------------------------------------------------------------

    def get_ai_helper(self) -> AiHelperSettings:
        """The AI helper's settings (§ 9.11), without the key."""
        with self._lock:
            saved = self._ai_saved
        return AiHelperSettings(
            enabled=saved.enabled,
            provider=cast("AiProviderId", saved.provider),
            key_saved=saved.api_key is not None,
            providers=tuple(
                AiProvider(
                    provider=cast("AiProviderId", p.provider_id),
                    label=p.label,
                    model_label=p.model_label,
                )
                for p in AI_PROVIDERS.values()
            ),
        )

    def update_ai_helper(self, request: UpdateAiHelperRequest) -> AiHelperSettings:
        """Turn the helper on or off, pick the provider and set, keep or remove the key.

        `422 invalid_api_key` for a key that can't be one (spaces, too short); `422
        ai_helper_key_missing` to turn it on with no key; neither message repeats the key.
        """
        new_key = self._checked_ai_key(request.api_key)
        with self._lock:
            current = self._ai_saved
            # Left out keeps the saved key; a blank one (new_key None) removes it.
            key = current.api_key if request.api_key is None else new_key
            if request.enabled and key is None:
                raise ApiException(
                    422,
                    "ai_helper_key_missing",
                    "Add an API key to turn the AI helper on.",
                )
            saved = ai_settings.SavedAiHelper(
                enabled=request.enabled, provider=request.provider, api_key=key
            )
            try:
                ai_settings.save(self._ai_settings_path, saved)
            except OSError as exc:
                log.warning("AI helper settings not saved (%s)", type(exc).__name__)
                raise ApiException(
                    500,
                    "internal_error",
                    "AutoClipper couldn't save the AI helper settings in its data folder.",
                ) from exc
            self._ai_saved = saved
        log.info("AI helper %s provider=%s", "on" if saved.enabled else "off", saved.provider)
        return self.get_ai_helper()

    def check_ai_key(self, request: CheckAiKeyRequest) -> AiKeyCheck:
        """Check the given key, or the saved one, with the provider; saves nothing."""
        key = self._checked_ai_key(request.api_key)
        if key is None:
            with self._lock:
                key = self._ai_saved.api_key
        if key is None:
            return AiKeyCheck(ok=False, message="Paste an API key first.")
        result = check_ai_key(AI_PROVIDERS[request.provider], key, transport=self.ai_transport)
        return AiKeyCheck(ok=result.ok, message=result.message)

    def ai_helper_config(self) -> AiHelperConfig | None:
        """What a pipeline job passes to the analysis: None when the helper is off."""
        with self._lock:
            config = self._ai_saved.config()
        if config is None or self.ai_transport is None:
            return config
        return replace(config, transport=self.ai_transport)

    @staticmethod
    def _checked_ai_key(raw: str | None) -> SecretStr | None:
        """`raw` as a key, None when absent or blank; `422 invalid_api_key` when malformed."""
        key = (raw or "").strip()
        if not key:
            return None
        if not ai_settings.KEY_PATTERN.fullmatch(key):
            raise ApiException(
                422,
                "invalid_api_key",
                "That doesn't look like an API key. Paste the whole key, with no spaces.",
            )
        return SecretStr(key)

    # --- VOD lookup ----------------------------------------------------------------------------

    def remember_vod_info(self, info: VodInfo) -> None:
        """Keep a looked-up VOD so a job created for it shows its title and channel at once.

        Jobs of the VOD that are missing any of those fields (from before lookups, or created
        without one) get them now too, so the Library and the start page's recent list show
        their thumbnail (#302).
        """
        with self._lock:
            self._vod_infos.pop(info.video_id, None)
            self._vod_infos[info.video_id] = info
            while len(self._vod_infos) > _MAX_VOD_INFOS:
                self._vod_infos.pop(next(iter(self._vod_infos)))
            for record in self._jobs.values():
                if record.video_id == info.video_id and _fill_vod_fields(
                    record, info, only_missing=True
                ):
                    record.times.updated_at = self.clock()
                    self._persist_job(record)

    def _prefill_vod_locked(self, record: "_JobRecord", *, only_missing: bool = False) -> bool:
        """Fill a job's VOD and channel fields from what the server already knows.

        The mock knows its scenarios' VODs; the pipeline knows VODs looked up recently and, for
        what a restart forgot, its earlier jobs of the VOD (a re-analysis looks nothing up). The
        worker overwrites them with the result's values when the job finishes. With
        `only_missing`, fields the job already has are kept. Returns whether anything changed.
        """
        if self.job_runner == "mock":
            info = mock.vod_lookup_for(record.video_id, existing_job_id=None).info
            earlier = []
        else:
            info = self._vod_infos.get(record.video_id)
            earlier = [
                job
                for job in sorted(self._jobs.values(), key=lambda j: j.seq, reverse=True)
                if job.video_id == record.video_id and job.runner == "pipeline"
            ]
        changed = info is not None and _fill_vod_fields(record, info, only_missing=only_missing)
        for job in earlier:
            changed |= _fill_vod_fields(record, job, only_missing=True)
        return changed

    def vod_lookup_jobs(self, video_id: str) -> dict[str, object]:
        """The `VodInfo` fields about earlier analyses of `video_id` (§ 3.10, #302).

        ``existing_job_id`` and ``existing_job_finished_at``: the newest job of the VOD that is
        done with its result on disk; ``active_job_id``: the newest queued or running one. Any
        video source or options.
        """
        with self._lock:
            done = self._newest_done_locked().get(video_id)
        active = self.active_jobs_by_video().get(video_id)
        return {
            "existing_job_id": None if done is None else done.job_id,
            "existing_job_finished_at": None
            if done is None
            else done.times.finished_at or done.times.updated_at,
            "active_job_id": active,
        }

    # --- Jobs ----------------------------------------------------------------------------------

    def create_job(self, request: CreateJobRequest) -> tuple[Job, bool]:
        """Create a job, or return the existing one for the same input (`created` False).

        With `reanalyze` only an in-progress job is reused (#350).
        """
        return self._create_job(request)

    def _create_job(
        self,
        request: CreateJobRequest,
        *,
        options: JobOptions | None = None,
    ) -> tuple[Job, bool]:
        """Find a reusable job or insert one under the service lock.

        Re-analysis by job ID supplies the original job's options.
        """
        video_id = parse_vod(request.vod)
        if video_id is None:
            raise ApiException(422, "invalid_vod_link", invalid_vod_message(request.vod))
        job_options = request.options() if options is None else options
        if options is None:  # a re-analysis keeps its job's options as they were
            _check_range(job_options)
            self._check_layout(job_options.layout)
            self._check_caption_style(job_options.caption_style)
        if request.video_path is not None and request.upload_id is not None:
            raise ApiException(
                422,
                "invalid_request",
                "The request is invalid: pass either video_path or upload_id, not both.",
                {"fields": ["video_path", "upload_id"]},
            )
        if request.video_path is not None and not self._valid_video(request.video_path):
            raise ApiException(
                422,
                "invalid_video_path",
                "That video file can't be opened. Check the path and that it's a complete video "
                "file.",
            )
        upload_path: Path | None = None
        missing_upload = ApiException(
            422,
            "invalid_video_upload",
            "The uploaded video file is missing or can't be opened. Upload the video again.",
        )
        if request.upload_id is not None:
            upload_path = self._resolve_upload_path(request.upload_id)
            if (
                upload_path is None
                or not validate_video_file(upload_path, probe_video=self.probe_video)[0]
            ):
                raise missing_upload
        with self._lock:
            if upload_path is not None and not upload_path.is_file():
                raise missing_upload  # freed in Settings → Storage since the check above (§ 9.13)
            key = _key_for(video_id, request.video_path, request.upload_id, job_options)
            reusable = self._active_job(key) if request.reanalyze else self._reusable_job(key)
            added: JobOutputs | None = None
            count_changed = False
            reused_done = False
            result_update: tuple[Path, AnalysisResult] | None = None
            if reusable is not None:
                # A job from before lookups, or made without one, gets what a lookup since knows.
                if self._prefill_vod_locked(reusable, only_missing=True):
                    reusable.times.updated_at = self.clock()
                    self._persist_job(reusable)
                asked = job_options
                if options is None and "clip_count" not in request.model_fields_set:
                    # Not chosen this time, so the job keeps the count it has (§ 3.1).
                    asked = job_options.model_copy(
                        update={"clip_count": reusable.options.clip_count}
                    )
                model, added, count_changed, result_update = self._merge_reuse_locked(
                    reusable, asked
                )
                reused_id = reusable.job_id
                reused_done = reusable.state == "done"
                created_id = None
            else:
                reused_id = None
                now = self.clock()
                next_seq = self._next_seq + 1
                record = _JobRecord(
                    new_id("job"),
                    video_id,
                    request.video_path,
                    _Timestamps(now, now),
                    seq=next_seq,
                    runner=self.job_runner,
                    upload_id=request.upload_id,
                    options=job_options,
                )
                self._prefill_vod_locked(record)
                self._persist_job(record)
                self._next_seq = next_seq
                self._jobs[record.job_id] = record
                model = self._job_model(record)
                created_id = record.job_id
        if created_id is not None:
            self._enqueue_job(created_id)
            return model, True
        if result_update is not None:
            try:
                write_result_json(result_update[0], result_update[1])
            except OSError:
                # The job and its loaded result already have the new count; only the saved copy
                # keeps the old one, and the new count's renders must still be queued.
                log.exception("couldn't save the new clip count path=%s", result_update[0])
        if reused_id is not None and reused_done and (added is not None or count_changed):
            # Outside the lock: renders take it. A newly chosen count on a finished job queues
            # the automatic renders the new count needs (existing matching renders are reused),
            # for the job's merged outputs (a request can drop an output the job keeps).
            merged_outputs = model.options.outputs
            clips = bool(added and added.clips) or (count_changed and merged_outputs.clips)
            highlights = bool(added and added.highlights) or (
                count_changed and merged_outputs.highlights
            )
            if clips or highlights:
                try:
                    self._queue_automatic_outputs(reused_id, clips=clips, highlights=highlights)
                finally:
                    self._outputs_queued(reused_id)
        return model, False

    def _merge_reuse_locked(
        self, record: _JobRecord, asked: JobOptions
    ) -> tuple[Job, JobOutputs | None, bool, tuple[Path, AnalysisResult] | None]:
        """Apply a reusing request's outputs and latest clip count to its job (§ 3.1).

        Outputs are merged (a request can add clips or a highlights video); `asked.clip_count`
        is the job's latest choice, including `None` for Auto. A finished job's
        saved result gets its resolved `clip_count` updated to match when it has one. Returns
        the job as the response shows it, the outputs gained (for the caller to queue when the
        job is done, else None), whether the clip count changed, and an updated result to write
        to disk outside the lock, if any. Call with the lock held.
        """
        outputs = record.options.outputs
        merged = JobOutputs(
            clips=outputs.clips or asked.outputs.clips,
            highlights=outputs.highlights or asked.outputs.highlights,
        )
        clip_changed = record.options.clip_count != asked.clip_count
        if merged == outputs and not clip_changed:
            return self._job_model(record), None, False, None
        record.options = record.options.model_copy(
            update={"outputs": merged, "clip_count": asked.clip_count}
        )
        record.times.updated_at = self.clock()
        added: JobOutputs | None = None
        if merged != outputs:
            added = JobOutputs(
                clips=merged.clips and not outputs.clips,
                highlights=merged.highlights and not outputs.highlights,
            )
        updated_result: tuple[Path, AnalysisResult] | None = None
        if record.state == "done":
            if added is not None:
                # The caller queues the new outputs now; until then the count isn't known (§ 3.4).
                record.queuing_outputs = self.auto_export_top > 0
                # A job finished before #302 starts counting here: the renders queued from now on
                # are marked as its own, so its `automatic_renders` say how far they've got.
                record.renders_tracked = True
            if clip_changed and (merged.clips or merged.highlights) and self.auto_export_top > 0:
                record.queuing_outputs = True
                record.renders_tracked = True
            if clip_changed:
                if record.result is None:
                    self._result_available(record)
                if record.result is not None and record.result.clip_count is not None:
                    updated = _result_with_clip_count(record.result, record.options.clip_count)
                    if updated is not record.result:
                        record.result = updated
                        if record.result_path is not None:
                            updated_result = (record.result_path, updated)
        self._persist_job(record)
        if record.state != "done":
            return self._job_model(record), None, clip_changed, None
        return self._job_model(record), added, clip_changed, updated_result

    def reanalyze_job(self, job_id: str) -> tuple[Job, bool]:
        """Analyze a job's VOD and video source again from scratch (#187).

        The new job reads the same source as `job_id`, including an upload the client can't
        name. If an analysis of that source is already queued or running, it is returned
        instead (`created` False), so a double click starts one re-analysis.
        """
        with self._lock:
            record = self._job(job_id)
            request = CreateJobRequest(
                vod=record.video_id,
                video_path=record.video_path,
                upload_id=record.upload_id,
                reanalyze=True,
            )
            options = record.options
        return self._create_job(request, options=options)

    def _job_model(self, record: _JobRecord) -> Job:
        """The job as the API shows it, with its queue position (call with the lock held)."""
        if record.state == "done" and record.result is None:
            self._result_available(record)  # its warnings are the result's (§ 4.5)
        self._current_progress_locked(record)
        return record.model(
            queue_position=self._queue_position(record),
            automatic_renders=self._automatic_renders_locked(record),
        )

    def _queue_position(self, record: _JobRecord) -> int | None:
        """1-based place of a queued job in the order the workers will start it, else None."""
        if record.state != "queued":
            return None
        return self._queue_positions_locked().get(record.job_id)

    def _queue_positions_locked(self) -> dict[str, int]:
        """Each queued job's place in the order the analysis workers will start them (#262).

        A free worker takes the oldest queued job whose VOD no other worker has in hand
        (`_take_job`), so the order is played out: the jobs in hand finish oldest first, each
        freeing its worker and its VOD for the next job that worker may take. A job waiting
        behind a running job of its VOD therefore comes after jobs for other VODs that free
        workers can start first. A job a worker has just taken comes first; a job just created
        and not yet in the queue, last.
        """
        queued = {job_id: rec for job_id, rec in self._jobs.items() if rec.state == "queued"}
        if not queued:
            return {}
        order = [job_id for job_id in self._analyzing.values() if job_id in queued]
        waiting = [job_id for job_id in self._analysis_pending if job_id in queued]
        placed = {*order, *waiting}
        waiting += sorted(
            (job_id for job_id in queued if job_id not in placed),
            key=lambda job_id: (queued[job_id].seq, job_id),
        )

        def began(item: tuple[str, str]) -> tuple[bool, datetime, int]:
            rec = self._jobs.get(item[1])
            if rec is None:
                return (True, datetime.max.replace(tzinfo=UTC), 0)
            started = rec.times.started_at
            return (started is None, started or rec.times.created_at, rec.seq)

        busy = deque(video_id for video_id, _ in sorted(self._analyzing.items(), key=began))
        held = set(busy)
        free = max(self.analysis_workers - len(busy), 0)
        while waiting:
            while free and (
                pick := next((j for j in waiting if queued[j].video_id not in held), None)
            ):
                waiting.remove(pick)
                order.append(pick)
                busy.append(queued[pick].video_id)
                held.add(queued[pick].video_id)
                free -= 1
            if not waiting:
                break
            if not busy:  # nothing in hand to wait for; can't happen, but never loop forever
                order += waiting
                break
            held.discard(busy.popleft())
            free += 1
        return {job_id: place for place, job_id in enumerate(order, start=1)}

    def _current_progress_locked(self, record: _JobRecord) -> Progress | None:
        """The job's progress, with a fresh estimate while a pipeline job runs (#262)."""
        if record.state == "running" and record.progress is not None:
            record.progress = self._estimated_progress_locked(record.job_id, record.progress)
        return record.progress

    def _estimated_progress_locked(self, job_id: str, progress: Progress) -> Progress:
        """`progress` with the job's `overall_fraction` and `eta_s` (call with the lock held)."""
        estimate = self._estimates.get(job_id)
        if estimate is None:
            return progress
        fraction, eta_s = estimate.estimate(self.monotonic())
        return progress.model_copy(update={"overall_fraction": fraction, "eta_s": eta_s})

    def _active_job(self, key: "_JobKey") -> _JobRecord | None:
        """The running job for `key`, or the newest queued one (with the lock held)."""
        active = [
            record
            for record in self._jobs.values()
            if _job_key(record) == key and record.state in ("queued", "running")
        ]
        return max(active, key=_running_job_first, default=None)

    def _reusable_job(self, key: "_JobKey") -> _JobRecord | None:
        """The job a new request for `key` should reuse, with the service lock held (#186).

        The newest job that is `queued`, `running`, or `done` with its result still on disk. A
        re-analysis (#187) is newer than the analysis it replaces, so it wins while it runs.
        Failed jobs and done jobs whose result file is gone are never reused, so posting again
        retries them. Nor is a done YouTube job whose downloaded video is gone (#377): its clips
        couldn't be previewed or exported, and a new analysis downloads the video again.
        """
        usable = [
            record
            for record in self._jobs.values()
            if _job_key(record) == key
            and record.job_id not in self._deleting
            and self._usable_job(record)
            and self._source_present(record)
        ]
        return max(usable, key=_job_sort_key) if usable else None

    def _source_present(self, record: _JobRecord) -> bool:
        """False for a finished YouTube job whose downloaded video is gone, else True."""
        if record.state != "done":
            return True
        source = self._youtube_video_path(record)
        return source is None or source.is_file()

    def _usable_job(self, record: _JobRecord) -> bool:
        """Whether a job is in progress or has a result to show (call with the lock held)."""
        if record.state in ("queued", "running"):
            return True
        return record.state == "done" and self._result_available(record)

    def _library_rows(self, jobs: Iterable[_JobRecord]) -> list[_JobRecord]:
        """One job per analysis key for the Library, with the service lock held (#186).

        Older libraries can hold several analyses of the same VOD from before job creation reused
        finished jobs, and a re-analysis (#187) adds a newer job next to the old one. They are
        collapsed here rather than deleted. The row prefers a running job (#350), then the
        newest usable job, then the newest job.
        Deleting the row deletes all of them (`delete_job`, #302).
        """
        groups: dict[_JobKey, list[_JobRecord]] = {}
        for record in jobs:
            groups.setdefault(_job_key(record), []).append(record)
        rows: list[_JobRecord] = []
        for members in groups.values():
            if len(members) == 1:
                rows.append(members[0])
                continue
            # Best first, so only the results that decide the row are checked (and read).
            members.sort(key=_running_job_first, reverse=True)
            rows.append(next((rec for rec in members if self._usable_job(rec)), members[0]))
        return rows

    def get_job(self, job_id: str) -> Job:
        """The job (`404 job_not_found` if unknown)."""
        with self._lock:
            return self._job_model(self._job(job_id))

    def get_result(self, job_id: str) -> AnalysisResult:
        """Result of a done job (`409 job_not_done` before, `404 result_file_missing` if gone)."""
        with self._lock:
            record = self._done_job(job_id)
            return self._job_result(record)

    def get_job_counts(self) -> JobCounts:
        """Count all running and queued analysis jobs in one snapshot."""
        running = queued = 0
        with self._lock:
            for record in self._jobs.values():
                if record.state == "running":
                    running += 1
                elif record.state == "queued":
                    queued += 1
        return JobCounts(running=running, queued=queued)

    def list_jobs(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        before: str | None = None,
        q: str | None = None,
        state: State | None = None,
        channel: str | None = None,
    ) -> JobListResponse:
        """Paginated list of jobs, newest first, with optional search, state and channel filters.

        `channel` names a channel as the Library's ``?channel=`` does (`_matches_channel`, #283).
        """
        boundary: tuple[datetime, int, str] | None = None
        if before is not None:
            try:
                timestamp, seq, job_id = before.split("|")
                created_at = datetime.fromisoformat(timestamp)
                if (
                    offset != 0
                    or created_at.utcoffset() != UTC.utcoffset(None)
                    or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", job_id)
                ):
                    raise ValueError
                boundary = (created_at, int(seq), job_id)
            except ValueError:
                raise ApiException(
                    422,
                    "invalid_request",
                    "Use a valid job cursor without a nonzero offset.",
                    {"fields": ["query.before"]},
                ) from None
        sort_key = _job_sort_key

        with self._lock:
            matched = self._matching_rows(q=q, state=state, channel=channel)
            total = len(matched)
            if boundary is not None:
                matched = [rec for rec in matched if sort_key(rec) < boundary]
            matched.sort(key=sort_key, reverse=True)
            page = matched[offset : offset + limit]
            items = self._job_summaries(page)
            has_more = offset + len(page) < len(matched)
            next_cursor = None
            if has_more and page:
                created_at, seq, job_id = sort_key(page[-1])
                next_cursor = f"{created_at.isoformat()}|{seq}|{job_id}"
        return JobListResponse(
            items=items,
            total=total,
            limit=limit,
            offset=offset,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    def list_job_channels(
        self,
        *,
        q: str | None = None,
        state: State | None = None,
        jobs_per_channel: int = 0,
    ) -> JobChannelsResponse:
        """The Library's channels, with how many rows each has and its newest rows (§ 3.7a, #283).

        Rows are counted after collapsing and the `q` and `state` filters, as `list_jobs` counts
        them. Channels are ordered by their newest row, newest first; jobs whose channel isn't
        known come last as one `NO_CHANNEL` entry.
        """
        with self._lock:
            all_rows = self._library_rows(self._jobs.values())
            # Keys come from every row, so a row's channel doesn't depend on the filters.
            keys = _channel_keys(all_rows)
            rows = self._filter_rows(all_rows, keys, q=q, state=state, channel=None)
            rows.sort(key=_job_sort_key, reverse=True)
            groups: dict[str, list[_JobRecord]] = {}
            for record in rows:
                groups.setdefault(keys[record.job_id], []).append(record)
            previews = {key: members[:jobs_per_channel] for key, members in groups.items()}
            summaries = iter(
                self._job_summaries([record for members in previews.values() for record in members])
            )
            channels: list[JobChannel] = []
            for key, members in groups.items():
                jobs = tuple(itertools.islice(summaries, len(previews[key])))
                channels.append(_job_channel(key, members, jobs))
        channels.sort(key=lambda item: item.key == NO_CHANNEL)  # Stable: newest first otherwise.
        return JobChannelsResponse(items=tuple(channels), total=len(rows))

    def _matching_rows(
        self, *, q: str | None, state: State | None, channel: str | None
    ) -> list[_JobRecord]:
        """The Library rows matching the filters (§ 3.7), unordered, with the lock held."""
        rows = self._library_rows(self._jobs.values())
        return self._filter_rows(rows, _channel_keys(rows), q=q, state=state, channel=channel)

    def _filter_rows(
        self,
        rows: Sequence[_JobRecord],
        keys: Mapping[str, str],
        *,
        q: str | None,
        state: State | None,
        channel: str | None,
    ) -> list[_JobRecord]:
        """`rows` matching the filters, given each row's channel key (`_channel_keys`).

        A `channel` value that is an exact `broadcaster_id` selects that ID's rows. Otherwise a
        login selects the channel of the newest row with that login (§ 3.7), and every row of
        that channel (§ 3.7a): a renamed channel's rows saved under an older login, or with only
        its ID, are listed with it, as its `vod_count` counts them. A Twitch login Twitch reused
        for a newer account therefore lists only that newer account.
        """
        needle = q.strip().lower() if q is not None else ""
        wanted = channel.strip() if channel is not None else ""
        wanted_keys: set[str] | None = None
        if wanted == NO_CHANNEL:
            wanted_keys = {NO_CHANNEL}
        elif wanted:
            if wanted.startswith((YOUTUBE_CHANNEL_PREFIX, LOGIN_CHANNEL_PREFIX)):
                wanted_keys = {
                    keys[record.job_id] for record in rows if _matches_channel(record, wanted)
                }
            else:
                id_rows = [
                    record
                    for record in rows
                    if record.broadcaster_id == wanted and not _is_youtube(record)
                ]
                if id_rows:
                    wanted_keys = {keys[record.job_id] for record in id_rows}
                else:
                    matches = [record for record in rows if _matches_channel(record, wanted)]
                    wanted_keys = (
                        {keys[max(matches, key=_job_sort_key).job_id]} if matches else set()
                    )
            wanted_keys.discard(NO_CHANNEL)
        matched: list[_JobRecord] = []
        for record in rows:
            if state is not None and record.state != state:
                continue
            if wanted_keys is not None and keys[record.job_id] not in wanted_keys:
                continue
            if needle:
                haystack = " ".join(
                    part
                    for part in (
                        record.title or "",
                        record.broadcaster_display_name or "",
                        record.video_id,
                    )
                    if part
                ).lower()
                if needle not in haystack:
                    continue
            matched.append(record)
        return matched

    def job_status(self, job_ids: Sequence[str]) -> tuple[JobSummary, ...]:
        """Return current summaries of the requested jobs that still exist."""
        with self._lock:
            jobs = [self._jobs[job_id] for job_id in dict.fromkeys(job_ids) if job_id in self._jobs]
            if not jobs:
                return ()
            keys = {_job_key(job) for job in jobs}
            rows = self._library_rows(job for job in self._jobs.values() if _job_key(job) in keys)
            row_ids = {_job_key(row): row.job_id for row in rows}
            return tuple(
                summary.model_copy(update={"library_row_job_id": row_id})
                if (row_id := row_ids[_job_key(job)]) != summary.job_id
                else summary
                for job, summary in zip(jobs, self._job_summaries(jobs), strict=True)
            )

    def _job_summaries(self, jobs: Sequence[_JobRecord]) -> tuple[JobSummary, ...]:
        """Summarize the selected jobs and their renders with the service lock held."""
        renders_by_job: dict[str, list[_RenderRecord]] = {}
        for render_id in self._store.render_ids_for_jobs([job.job_id for job in jobs]):
            render = self._renders.get(render_id)
            if render is not None:  # Invalid persisted rows are skipped on startup.
                renders_by_job.setdefault(render.job_id, []).append(render)
        # One play-out of the queue for the whole page, and none when nothing on it waits.
        positions = (
            self._queue_positions_locked() if any(job.state == "queued" for job in jobs) else {}
        )
        return tuple(
            self._job_summary(job, renders_by_job.get(job.job_id, ()), positions) for job in jobs
        )

    def _visible_renders_locked(
        self, record: _JobRecord, renders: Iterable[_RenderRecord] | None = None
    ) -> list[_RenderRecord]:
        """A job's current renders: not replaced, and automatic ones within its clip count.

        Extra automatic clips beyond the job's resolved clip count and older automatic
        highlights videos are hidden from lists and totals (they stay on disk and come back
        if the count rises again). Call with the lock held.
        """
        pool = self._renders.values() if renders is None else renders
        current = [r for r in pool if r.job_id == record.job_id and r.superseded_by is None]
        if not any(r.automatic for r in current):
            return current
        result = self._try_job_result(record)
        limit = _effective_clip_count(record.options, result, self.auto_export_top)
        active_ids = (
            {candidate.candidate_id for candidate in result.candidates[:limit]}
            if result is not None
            else None
        )
        auto_highlights = [r for r in current if r.kind == "highlights" and r.automatic]
        # Only a tie between two needs the renders' order: counting every one for each job of a
        # page made a big library's list slow.
        order = (
            {render_id: index for index, render_id in enumerate(self._renders)}
            if len(auto_highlights) > 1
            else {}
        )
        newest_highlight = max(
            auto_highlights,
            key=lambda r: (r.times.created_at, order.get(r.render_id, -1)),
            default=None,
        )
        visible: list[_RenderRecord] = []
        for render in current:
            if (
                render.automatic
                and render.kind == "export"
                and active_ids is not None
                and (render.request is None or render.request.candidate_id not in active_ids)
            ):
                continue
            if render.automatic and render.kind == "highlights" and render is not newest_highlight:
                continue
            visible.append(render)
        return visible

    def _hidden_automatic_locked(self, job: _JobRecord, render: _RenderRecord) -> bool:
        """Whether `render` is an automatic one the job's clip count hides (lock held)."""
        return render.automatic and all(r is not render for r in self._visible_renders_locked(job))

    def delete_job(self, job_id: str, *, delete_exports: bool = False) -> DeleteJobResponse:
        """Delete a finished job's Library row and optionally remove its rendered files (§ 3.8).

        The row is the job and every other analysis of the same VOD, video source and options
        (`_job_key`): older analyses a re-analysis hid (§ 3.7) go with it, so neither the
        Library nor a new ``POST /jobs`` brings one back, and analyzing the VOD again starts a
        new analysis. When no job of the VOD is left, the VOD's own saved analysis
        (``<artifacts_dir>/analysis/<video_id>.json``, which the channel list reads as
        "analyzed") goes too. The ingest cache in the data directory is kept, except a YouTube
        video's downloaded copy (#376): with `delete_exports`, it goes once no other job uses it
        (`_unused_youtube_source`), since it is the whole video and can be gigabytes.
        """
        with self._lock:
            record = self._job(job_id)
            key = _job_key(record)
            others = sorted(
                (r for r in self._jobs.values() if r.job_id != job_id and _job_key(r) == key),
                key=_job_sort_key,
                reverse=True,
            )
            members = [record, *others]
            member_ids = {member.job_id for member in members}
            child_renders = [r for r in self._renders.values() if r.job_id in member_ids]
            if (
                member_ids & self._deleting
                or any(member.state in ("queued", "running") for member in members)
                or any(r.state == "running" for r in child_renders)
            ):
                raise ApiException(
                    409,
                    "job_in_progress",
                    "This analysis or one of its renders is still running. Wait for it to finish "
                    "before deleting it.",
                )
            # Renders that haven't started (e.g. the automatic top 10, #187) are cancelled:
            # `_run_render` won't start them while the job is being deleted. They are removed
            # with the job only once the delete succeeds, so a failed delete keeps them intact.
            cancelled_renders = [r for r in child_renders if r.state == "queued"]
            child_renders = [r for r in child_renders if r.state != "queued"]
            self._deleting.update(member_ids)
            result_paths = [m.result_path for m in members if m.result_path is not None]
            render_files = [
                r.file for r in child_renders if r.file is not None and r.superseded_by is None
            ]
            # Files of replaced renders Windows couldn't remove then (`_supersede_locked`): no
            # one's exports, so they go whatever `delete_exports` says, and aren't counted.
            leftovers = [
                r.file for r in child_renders if r.file is not None and r.superseded_by is not None
            ]
            vod_result = self._vod_result_path(record.video_id)
            remove_source = delete_exports and self._unused_youtube_source(members) is not None

        for leftover in leftovers:
            if _is_within(leftover, self.output_dir):
                _remove_caption_lines(leftover)
                with contextlib.suppress(OSError):
                    leftover.unlink(missing_ok=True)
        deleted_files = 0
        failed_paths: list[Path] = []
        deleted = False
        try:
            if delete_exports:
                for file_path in render_files:
                    if not _is_within(file_path, self.output_dir):
                        continue
                    _remove_caption_lines(file_path)
                    try:
                        file_path.unlink()
                    except FileNotFoundError:
                        continue
                    except OSError as exc:
                        log.warning("couldn't remove render file path=%s: %s", file_path, exc)
                        failed_paths.append(file_path)
                    else:
                        deleted_files += 1

            analysis_root = self.output_dir / "analysis"
            results = [path for path in result_paths if _is_within(path, analysis_root)]
            for result_path in results if not failed_paths else ():
                try:
                    # `_read_results_ahead` can have it open for a moment.
                    retry_windows_lock(result_path.unlink)
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    log.warning("couldn't remove analysis result path=%s: %s", result_path, exc)
                    failed_paths.append(result_path)
            if vod_result is not None and not failed_paths:
                # Checked again under the lock that registers jobs, right before removing it: a
                # new analysis of the VOD started while cleanup ran keeps the VOD's copy (§ 3.8)
                # because it has rewritten the file and is not being deleted.
                with self._lock:
                    if self._vod_result_path(record.video_id) is not None:
                        try:
                            vod_result.unlink()
                        except FileNotFoundError:
                            pass
                        except OSError as exc:
                            log.warning(
                                "couldn't remove analysis result path=%s: %s", vod_result, exc
                            )
                            failed_paths.append(vod_result)

            if failed_paths:
                raise ApiException(500, "delete_failed", _DELETE_FAILED)
            if remove_source:
                # Checked again and removed in one step under the lock that registers jobs, so a
                # new analysis of the video either counts here, keeping the file, or starts after
                # it is gone and downloads it again (#377).
                with self._lock:
                    youtube_source = self._unused_youtube_source(members)
                    if youtube_source is not None:
                        _remove_youtube_source(youtube_source)

            with self._lock:
                for member in members:
                    self._store.delete_job(member.job_id)
                    self._jobs.pop(member.job_id, None)
                    file_state = self._file_media.pop(member.job_id, None)
                    if file_state is not None and file_state.media_id is not None:
                        self._media.pop(file_state.media_id, None)
                for render in child_renders:
                    self._renders.pop(render.render_id, None)
                for render in cancelled_renders:
                    self._renders.pop(render.render_id, None)
                for seg_key in [key for key in self._segments if key[0] in member_ids]:
                    seg_state = self._segments.get(seg_key)
                    self._segments.pop(seg_key, None)
                    if seg_state is not None and seg_state.media_id is not None:
                        self._media.pop(seg_state.media_id, None)
                for framing_key in [key for key in self._framings if key[0] in member_ids]:
                    self._framings.pop(framing_key, None)
                remaining_sources = self._mock_filmstrip_sources_locked(self._jobs.values())
                for filmstrip_key in [
                    key for key in self._filmstrips if key[0] not in remaining_sources
                ]:
                    state = self._filmstrips.pop(filmstrip_key, None)
                    if state is not None and state.media_id is not None:
                        self._media.pop(state.media_id, None)
            self._prune_media_copies(grace_s=MEDIA_PRUNE_GRACE_S)
            deleted = True
        finally:
            with self._lock:
                self._deleting.difference_update(member_ids)
            if not deleted:
                # Only now: a worker skips a render whose job is still being deleted.
                self._requeue_cancelled_renders(cancelled_renders)

        return DeleteJobResponse(
            job_id=job_id,
            deleted=True,
            deleted_files=deleted_files,
            deleted_job_ids=tuple(member.job_id for member in members),
        )

    def _requeue_cancelled_renders(self, renders: Sequence[_RenderRecord]) -> None:
        """Put queued renders skipped during a failed delete back on the render queue."""
        if self.synchronous:
            return
        for record in renders:
            with self._lock:
                if self._renders.get(record.render_id) is not record or record.state != "queued":
                    continue
            self._enqueue_render(record.render_id, auto=record.auto)

    def _unused_youtube_source(self, members: Sequence[_JobRecord]) -> Path | None:
        """The YouTube video `members` downloaded, if no other job reads it (call with the lock).

        None unless one of the jobs being deleted used the downloaded copy (`_youtube_video_path`)
        and every other job of the video is gone or being deleted (`_deleting`).
        """
        used = [path for m in members if (path := self._youtube_video_path(m)) is not None]
        if not used:
            return None
        video_id = members[0].video_id
        if any(
            r.video_id == video_id
            and r.job_id not in self._deleting
            and self._youtube_video_path(r) is not None
            for r in self._jobs.values()
        ):
            return None
        return used[0]

    def _vod_result_path(self, video_id: str) -> Path | None:
        """The VOD's own saved analysis, to delete with the jobs being deleted, else None.

        Pipeline mode only: ``analyze_vod`` writes ``<artifacts_dir>/analysis/<video_id>.json``
        next to each job's own copy. It goes once every job of the VOD is gone or being deleted
        (`_deleting`, which the caller has added its own jobs to), so two rows of one VOD deleted
        at the same time both try to remove it, and a missing file is ignored. Call with the
        lock held.
        """
        if self.job_runner != "pipeline" or self.artifacts_dir is None:
            return None
        if any(
            r.video_id == video_id and r.job_id not in self._deleting for r in self._jobs.values()
        ):
            return None
        try:
            path = analysis_result_path(self.artifacts_dir, video_id)
        except ValueError:
            return None
        return path if _is_within(path, self.artifacts_dir / "analysis") else None

    def _job_summary(
        self,
        record: _JobRecord,
        renders: Sequence[_RenderRecord],
        queue_positions: Mapping[str, int],
    ) -> JobSummary:
        """One job's summary; `queue_positions` is `_queue_positions_locked`'s answer."""
        renders = self._visible_renders_locked(record, renders)
        ordered = sorted(
            renders,
            key=lambda r: (r.times.created_at, r.render_id),
            reverse=True,
        )
        export_summaries: list[JobRenderSummary] = []
        highlights_summaries: list[JobRenderSummary] = []
        export_count = 0
        missing_export_count = 0
        highlights_count = 0
        missing_highlights_count = 0
        for render in ordered:
            summary = render.summary_model()
            if render.kind == "export":
                export_summaries.append(summary)
                if render.state == "done":
                    if summary.file_available:
                        export_count += 1
                    else:
                        missing_export_count += 1
            else:
                highlights_summaries.append(summary)
                if render.state == "done":
                    if summary.file_available:
                        highlights_count += 1
                    else:
                        missing_highlights_count += 1
        return JobSummary(
            job_id=record.job_id,
            video_id=record.video_id,
            video_path=record.video_path,
            state=record.state,
            progress=self._current_progress_locked(record),
            title=record.title,
            broadcaster_id=record.broadcaster_id,
            broadcaster_display_name=record.broadcaster_display_name,
            duration_s=record.duration_s,
            thumbnail_url=record.thumbnail_url,
            candidate_count=record.candidate_count,
            result_available=self._result_available(record),
            export_count=export_count,
            missing_export_count=missing_export_count,
            highlights_count=highlights_count,
            missing_highlights_count=missing_highlights_count,
            exports=tuple(export_summaries),
            highlights=tuple(highlights_summaries),
            warning_count=len(record.warnings),
            error=record.error,
            created_at=record.times.created_at,
            started_at=record.times.started_at,
            updated_at=record.times.updated_at,
            finished_at=record.times.finished_at,
            options=record.options,
            queue_position=queue_positions.get(record.job_id) if record.state == "queued" else None,
            broadcaster_login=record.broadcaster_login,
            profile_image_url=record.profile_image_url,
            automatic_renders=self._automatic_renders_locked(record, renders),
            video_source=record.video_source,
        )

    def _result_available(self, record: _JobRecord) -> bool:
        if record.state != "done":
            return False
        if record.result_path is not None:
            if not record.result_path.is_file():
                record.result = None
                return False
            if record.result is None:
                loaded = read_result_json(record.result_path)
                if loaded is not None:
                    self._attach_result_locked(record, loaded)
            return record.result is not None
        return record.result is not None

    def _attach_result_locked(self, record: _JobRecord, result: AnalysisResult) -> None:
        """Give a done job its loaded result, with the job's warnings equal to the result's.

        A saved result can gain a warning when it's read (`read_result_json` marks chat a
        download lost, #304), and a done job's `warnings` are its result's (§ 4.5), so the job
        record is updated and saved when they differ. Call with the lock held (or before the
        workers start).
        """
        record.result = result
        if record.warnings != result.warnings:
            record.warnings = result.warnings
            # `updated_at` stays: the warnings describe the saved result as read now, and
            # nothing about the job's work changed (contract § 3.2).
            self._store.upsert_job(record.to_stored())

    def _job_result(self, record: _JobRecord) -> AnalysisResult:
        if not self._result_available(record) or record.result is None:
            raise ApiException(404, "result_file_missing", _RESULT_FILE_MISSING)
        return record.result

    def active_jobs_by_video(self) -> dict[str, str]:
        """Map each video ID with a queued or running job to the newest such job (#259)."""
        with self._lock:
            newest: dict[str, _JobRecord] = {}
            for record in self._jobs.values():
                if record.state not in ("queued", "running"):
                    continue
                prev = newest.get(record.video_id)
                if prev is None or _job_sort_key(record) > _job_sort_key(prev):
                    newest[record.video_id] = record
            return {video_id: record.job_id for video_id, record in newest.items()}

    def done_jobs_by_video(self) -> dict[str, str]:
        """Map each video ID with a finished job whose result is available to its most recent ID."""
        with self._lock:
            return {
                video_id: record.job_id for video_id, record in self._newest_done_locked().items()
            }

    def _newest_done_locked(self) -> dict[str, _JobRecord]:
        """Each video ID's most recently finished job with its result available (lock held)."""
        latest: dict[str, _JobRecord] = {}
        for record in self._jobs.values():
            if record.job_id in self._deleting or not self._result_available(record):
                continue
            finished = record.times.finished_at or record.times.updated_at
            prev = latest.get(record.video_id)
            if prev is None or finished >= (prev.times.finished_at or prev.times.updated_at):
                latest[record.video_id] = record
        return latest

    def _automatic_renders_locked(
        self, record: _JobRecord, renders: Iterable[_RenderRecord] | None = None
    ) -> JobRenderProgress | None:
        """How far a done job's automatic renders have got (§ 3.4, § 6.1a); None until done.

        Also None for a job finished before #302 (`renders_tracked`): its renders weren't marked,
        so a count would wrongly say there's nothing to render. `renders` are the job's renders
        when the caller has them, else all of the service's. Call with the lock held.
        """
        if record.state != "done" or not record.renders_tracked:
            return None
        mine = [r for r in self._visible_renders_locked(record, renders) if r.automatic]
        return JobRenderProgress(
            total=len(mine),
            done=sum(r.state == "done" for r in mine),
            failed=sum(r.state == "failed" for r in mine),
            queuing=record.queuing_outputs,
        )

    def candidate_media(self, job_id: str, candidate_id: str) -> CandidateMedia:
        """Preview and export availability of one candidate (§ 5).

        A pipeline job without a `video_path` gets its video by downloading a segment around
        the candidate (#46). A job with a `video_path` prepares its browser-playable preview
        copy on the same background worker so HTTP requests never block on FFmpeg. The first
        request starts that work and reports `preparing`; poll (§ 9.1) until it is `available`
        or `unavailable`. Transient `fetch_failed` outcomes are evicted once reported so a
        later request retries instead of caching the failure.
        """
        with self._lock:
            record = self._done_job(job_id)
            work = self._start_media_work_locked(record, self._candidate(record, candidate_id))
        if work is not None:  # enqueued outside the lock, like every worker item
            self._enqueue(self._fetch_queue, work, self._run_fetch_item_safely)
        with self._lock:
            record = self._done_job(job_id)
            candidate = self._candidate(record, candidate_id)
            media = self._media_for(record, candidate)
            seg_key = (job_id, candidate_id)
            seg_state = self._segments.get(seg_key)
            if (
                seg_state is not None
                and seg_state.status == "failed"
                and seg_state.reason == "fetch_failed"
            ):
                self._segments.pop(seg_key, None)
            elif (
                seg_state is not None
                and seg_state.status == "ready"
                and seg_state.media_id is None
                and seg_state.preview_failed
            ):
                # Reported `fetch_failed` once for this segment's preview; clear the sticky
                # flag so the next media request retries preview preparation while keeping the
                # downloaded segment available for exports.
                self._segments[seg_key] = replace(seg_state, preview_failed=False)
            file_state = self._file_media.get(job_id)
            if file_state is not None and file_state.status == "failed":
                self._file_media.pop(job_id, None)
            return media

    def _start_media_work_locked(
        self, record: _JobRecord, candidate: Candidate, *, need_source: bool = False
    ) -> _FetchWork | None:
        """Claim the background work a candidate's preview media still needs, if any (#46).

        A job's own video file gets its playable copy prepared; a pipeline job without one gets
        the segment around the candidate downloaded, or its preview prepared again after a
        failure. The caller enqueues the returned item once it has released the lock.
        With `need_source`, a cached segment whose downloaded file was removed is fetched again
        even when its playable preview copy still serves (framing needs the video file).
        """
        job_id, candidate_id = record.job_id, candidate.candidate_id
        if self._has_local_source(record):
            source = self._source_video_path_locked(record)
            if source is not None and source.is_file() and job_id not in self._file_media:
                self._file_media[job_id] = _FileMediaState("preparing")
                return ("file", job_id)
        elif self._needs_segment(record) and self.segment_fetcher is not None:
            seg_key = (job_id, candidate_id)
            existing = self._segments.get(seg_key)
            if existing is None:
                span = self._segment_span(record, candidate.start_s, candidate.end_s)
                self._segments[seg_key] = _SegmentState("preparing", *span)
                return ("segment", job_id, candidate_id)
            if existing.status == "ready" and (
                existing.path is None or not existing.path.is_file()
            ):
                if need_source or existing.media_id is None:
                    span = self._segment_span(record, candidate.start_s, candidate.end_s)
                    self._segments[seg_key] = _SegmentState("preparing", *span)
                    return ("segment", job_id, candidate_id)
                return None  # its cached playable preview still serves results pages
            if (
                existing.status == "ready"
                and existing.media_id is None
                and not existing.preview_preparing
                and not existing.preview_failed
            ):
                self._segments[seg_key] = replace(existing, preview_preparing=True)
                return ("segment_preview", job_id, candidate_id)
        return None

    def _preview_file_locked(self, record: _JobRecord, candidate: Candidate) -> Path | None:
        """The file behind a candidate's prepared preview, or None before it's ready (§ 5)."""
        state: _FileMediaState | _SegmentState | None = (
            self._file_media.get(record.job_id)
            if self._has_local_source(record)
            else self._segments.get((record.job_id, candidate.candidate_id))
        )
        media_id = None if state is None else state.media_id
        return None if media_id is None else self._media.get(media_id)

    def _register_media(self, path: Path) -> str:
        """Serve `path` under a new media ID (§ 5.1)."""
        media_id = new_id("med")
        with self._lock:
            self._media[media_id] = path
        return media_id

    def _referenced_media_paths_locked(self) -> set[Path]:
        """Paths of live media this session serves or is preparing (call with the lock held)."""
        referenced = {path.resolve() for path in self._media.values()}
        referenced.update(path.resolve() for path in self._media_preparing)
        return referenced

    def _prune_media_copies(self, *, grace_s: float) -> None:
        """Remove old unreferenced preview media copies in `output_dir/media`.

        Enumeration, reference checks and unlinks run outside the service lock. Only app-made
        `med_*` files directly under the media folder are candidates: never `.part` files (a
        copy being written), never files still served or being prepared, never anything younger
        than `grace_s` by mtime (so a job delete can't drop another job's just-made copy before
        it registers, and a fresh instance can't drop a running instance's previews), never
        `media/filmstrips/` sprites and never non-`med_*` files.
        """
        media_root = self.output_dir / "media"
        cutoff = time.time() - grace_s
        try:
            entries = list(media_root.iterdir())
        except OSError:
            return
        candidates: list[tuple[Path, Path]] = []
        for path in entries:
            if not path.name.startswith("med_") or ".part" in path.name:
                continue
            try:
                if not path.is_file() or path.stat().st_mtime > cutoff:
                    continue
                resolved = path.resolve()
            except OSError:
                continue
            candidates.append((path, resolved))
        for path, resolved in candidates:
            with self._lock:
                if resolved in self._referenced_media_paths_locked():
                    continue
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                log.warning("couldn't remove unused preview media path=%s: %s", path, exc)

    def _prepare_file_media(self, job_id: str) -> None:
        """Prepare a browser-playable copy of the job's own video file in the background (#46)."""
        with self._lock:
            job = self._jobs.get(job_id)
            source = None if job is None else self._source_video_path_locked(job)
        if source is None or not source.is_file():
            with self._lock:
                self._file_media.pop(job_id, None)
            return  # _media_for reports local_file_missing
        self._sleep()
        media_id = new_id("med")
        target = self.output_dir / "media" / f"{media_id}.mp4"
        with self._lock:
            self._media_preparing.add(target)
        try:
            playable, coverage = _prepare_preview(source, target, origin_s=0.0)
        except Exception as exc:  # the preview can't be made; renders still cut the file
            log.warning("preview preparation failed job_id=%s: %s", job_id, exc)
            with self._lock:
                self._media_preparing.discard(target)
                current = self._file_media.get(job_id)
                if current is None or current.status != "ready":
                    self._file_media[job_id] = _FileMediaState("failed")
            return
        except BaseException:
            with self._lock:
                self._media_preparing.discard(target)
            raise
        with self._lock:
            self._media_preparing.discard(target)
            self._media[media_id] = playable
            self._file_media[job_id] = _FileMediaState("ready", media_id, coverage)

    def _needs_segment(self, job: _JobRecord) -> bool:
        """Whether this job's media comes from a downloaded segment (#46)."""
        return job.runner == "pipeline" and not self._has_local_source(job)

    def _segment_span(
        self, job: _JobRecord, begin_needed_s: float, end_needed_s: float
    ) -> tuple[float, float]:
        """The VOD-time span to fetch around `[begin_needed_s, end_needed_s)` (#46)."""
        duration_s = self._job_result(job).vod.duration_s
        begin = max(0.0, begin_needed_s - SEGMENT_MARGIN_S)
        end = min(duration_s, end_needed_s + SEGMENT_MARGIN_S)
        if not begin < end:  # the candidate hugged the VOD's end so closely the margin ate it
            end = min(duration_s, begin + 1.0)
        return begin, end

    def media_path(self, media_id: str) -> Path:
        """The file behind a media ID (`404 media_not_found`)."""
        with self._lock:
            path = self._media.get(media_id)
        if path is not None and media_id == self._preview_media_id:
            with contextlib.suppress(FFmpegError):
                path = self._sample_preview()
        if path is None or not path.is_file():
            raise ApiException(404, MEDIA_NOT_FOUND_ERROR.code, MEDIA_NOT_FOUND_ERROR.message)
        return path

    def _sample_preview(self) -> Path:
        """The sample video, generated now if the server started without it (#70).

        Raises:
            FFmpegError: FFmpeg is missing or failed.
        """
        path = self.samples.preview
        if not path.is_file():
            with self._sample_lock:
                if not path.is_file():
                    ensure_sample_media(path.parent)
        return path

    # --- Framing and clip timeline (#259) ------------------------------------------------------

    def candidate_framing(
        self,
        job_id: str,
        candidate_id: str,
        start_s: float | None = None,
        end_s: float | None = None,
    ) -> Framing:
        """Where the facecam is in a candidate's source frame (§ 6.7, #260).

        The mock scenarios report a detected bottom-left facecam. Pipeline jobs look for it in
        the video a render of the candidate would cut, the job's own file or the candidate's
        downloaded segment, with the facecam order `render_clip` uses: the configured region,
        then the facecam detected over the candidate (with `detect_facecam`'s cache, which the
        render shares), then the channel preset. The video's frame size and the detection come
        from the background fetch worker, so the first request answers ``preparing`` (and
        starts the segment's download if nothing else has); poll until it's ``ready`` or
        ``unavailable`` (no video, or one that can't be read). A candidate whose untrimmed
        ``stacked`` export has finished is framed from that render's saved framing instead
        (`_reuse_render_framing`, #356), so the editor shows the facecam the clip shows at once.
        `start_s`/`end_s` ask for the clip trimmed to them, as an export would frame it.
        """
        key = self._framing_key(job_id, candidate_id, start_s, end_s)
        self._reuse_render_framing(key)
        framing, work = self._framing_step(key)
        # A segment fetch, then the detection, and once more if the file moved meanwhile; work
        # a step returns is always queued, or its `preparing` state would never move on.
        for attempt in range(3):
            if work is None:
                break
            self._enqueue(self._fetch_queue, work, self._run_fetch_item_safely)
            if not self.synchronous or attempt == 2:
                break
            framing, work = self._framing_step(key)
        return framing

    def _framing_key(
        self, job_id: str, candidate_id: str, start_s: float | None, end_s: float | None
    ) -> _FramingKey:
        """The framing a request is for; a trim has to be one an export takes (§ 6.1)."""
        with self._lock:
            record = self._done_job(job_id)
            candidate = self._candidate(record, candidate_id)
            start = candidate.start_s if start_s is None else start_s
            end = candidate.end_s if end_s is None else end_s
            if (start, end) != (candidate.start_s, candidate.end_s):
                export = self._media_for(record, candidate).export
                self._require_available(export)
                _check_bounds(export, start, end)
            return job_id, candidate_id, start, end

    def _framing_step(self, key: _FramingKey) -> tuple[Framing, _FetchWork | None]:
        """The framing as it stands, and the fetch work that moves it on, if any."""
        job_id, candidate_id, start_s, end_s = key
        with self._lock:
            record = self._done_job(job_id)
            candidate = self._candidate(record, candidate_id)
            if self.job_runner == "mock" and not self._needs_segment(record):
                video = record.video_id != mock.NO_MEDIA_VIDEO_ID or self._has_local_source(record)
                return mock.mock_framing(video_available=video, interval=(start_s, end_s)), None
            located = self._framing_source_locked(record, candidate, start_s, end_s)
            if isinstance(located, str):
                return _framing_without("unavailable", located), None
            if located is None:  # the candidate's segment isn't downloaded yet
                # Claimed as a media request claims it, so its preview shares the download;
                # framing needs the downloaded file even when a cached preview still serves.
                work = self._start_media_work_locked(record, candidate, need_source=True)
                return _framing_without("preparing"), work
            source, interval, offset_s = located
            state = self._framings.get(key)
            if state is None or (state.source, state.interval) != (source, interval):
                # One trim is kept per candidate: the last one asked for.
                untrimmed = (job_id, candidate_id, candidate.start_s, candidate.end_s)
                for other in [k for k in self._framings if k[:2] == key[:2] and k != untrimmed]:
                    self._framings.pop(other)
                state = _FramingState("preparing", source, interval, offset_s)
                self._framings[key] = state
                return _framing_without("preparing"), ("framing", key)
            if state.retry or state.status == "failed":
                # Detection raised, or the file couldn't be read: this answer once, then look
                # again, as the media endpoint retries a failed preview (a file replaced in place
                # or a fixed codec is framed on the next request).
                self._framings.pop(key, None)
            return _framing_model(state), None

    def _reuse_render_framing(self, key: _FramingKey) -> None:
        """Frame a candidate from its finished render's saved framing, with no detection (#356).

        Detection over a clip takes seconds (more while renders run), and the candidate's
        automatic render has usually framed it already: its saved framing (`RenderFraming`)
        holds the facecam box, the face, the parts and where the box came from, the clip as
        it's shown. Only the frame's size is read here, with one FFprobe of the video the
        framing would look at, so the answer is ``ready`` on the first request once that video
        is at hand. Nothing changes when no such render exists, the configured facecam region
        is set (it wins), the candidate is already framed, or the render's layout key
        (`_render_key`) isn't what an export would get now (a newer detector or stacked planner,
        or a changed channel preset: that export would frame the clip again); detection answers
        as before.
        """
        job_id, candidate_id, start_s, end_s = key
        with self._lock:
            job = self._done_job(job_id)
            candidate = self._candidate(job, candidate_id)
            if self.export_facecam_region is not None or (
                self.job_runner == "mock" and not self._needs_segment(job)
            ):
                return
            located = self._framing_source_locked(job, candidate, start_s, end_s)
            if not isinstance(located, tuple):
                return
            source, interval, offset_s = located
            state = self._framings.get(key)
            if (
                state is not None
                and (state.source, state.interval) == (source, interval)
                and state.status != "preparing"
            ):
                return
            best = self._automatic_render_locked(key)
            # The newest render is what the clip shows: one without a facecam box is left to
            # detection rather than answered from an older render.
            if (
                best is None
                or best.framing is None
                or best.framing.facecam_source not in _FACECAM_SOURCES
                or (shown := _stacked_facecam(best.framing.layout)) is None
            ):
                return
            leased = None if self._has_local_source(job) else source
            if leased is not None:
                self._active_segment_paths[leased] += 1
        record, framing = best, best.framing
        facecam, face = shown
        assert record.request is not None
        try:
            # Read without the service lock (`_channel_login`), only once a render qualifies.
            login = self._channel_login(job)
            if record.layout_key != self._render_key(job, record.request, login):
                return
            video = probe(source).video_streams[0]
        except (FFmpegError, OSError, IndexError) as exc:
            log.info("framing probe failed source=%s: %s", source, exc)
            return  # detection's own probe reports it
        finally:
            self._release_segment_path(leased)
        ready = _FramingState(
            "ready",
            source,
            interval,
            offset_s,
            width=video.width,
            height=video.height,
            facecam=facecam,
            facecam_source=_FACECAM_SOURCES[framing.facecam_source or ""],
            face=face,
            parts=framing.parts,
            remembered=framing.remembered,
        )
        with self._lock:
            current = self._framings.get(key)
            if (
                current is None
                or current.status == "preparing"
                or (current.source, current.interval) != (source, interval)
            ):
                # A detection still queued or running for it finds the state replaced and
                # drops its answer (`_find_framing`).
                self._framings[key] = ready

    def _automatic_render_locked(self, key: _FramingKey) -> _RenderRecord | None:
        """The newest finished export of a clip that framed itself, with its framing saved.

        A current (not superseded) ``stacked`` export of exactly that trim, with no crop
        overrides, whose detection didn't fail.
        """
        job_id, candidate_id, start_s, end_s = key
        best: _RenderRecord | None = None
        for record in self._renders.values():
            request, framing = record.request, record.framing
            if (
                record.kind != "export"
                or record.job_id != job_id
                or record.state != "done"
                or record.superseded_by is not None
                or request is None
                or request.candidate_id != candidate_id
                or request.layout != "stacked"
                or request.crop is not None
                or request.facecam_crop is not None
                or not math.isclose(request.start_s, start_s, abs_tol=1e-6)
                or not math.isclose(request.end_s, end_s, abs_tol=1e-6)
                or (record.layout_key or "").endswith(":detect-error")
                or framing is None
            ):
                continue
            finished = record.times.finished_at or record.times.updated_at
            if best is None or finished > (best.times.finished_at or best.times.updated_at):
                best = record
        return best

    def _keeps_still(self, key: _FramingKey) -> bool:
        """Whether a clip was already rendered as a crop that doesn't follow the people in it.

        Clips made before following existed: another export of the same clip (with other
        captions, say) and the editor keep the framing it has.
        """
        with self._lock:
            record = self._automatic_render_locked(key)
        framing = None if record is None else record.framing
        return (
            framing is not None
            and framing.layout is not None
            and framing.followed is None
            and not _facecam_boxes(framing.layout)
        )

    def _framing_source_locked(
        self, job: _JobRecord, candidate: Candidate, start_s: float, end_s: float
    ) -> tuple[Path, Interval, float] | str | None:
        """What to frame: the file, the trim (file times) and the file's VOD offset.

        None while the candidate's segment is being fetched, or a message saying why not.
        """
        if self._has_local_source(job):
            source = self._source_video_path_locked(job)
            if source is None or not source.is_file():
                return _FRAMING_FILE_MISSING
            return source, Interval(start_s, end_s), 0.0
        if self.segment_fetcher is None:
            return _PIPELINE_MEDIA_IN_MOCK
        state = self._segments.get((job.job_id, candidate.candidate_id))
        if state is None or state.status == "preparing":
            return None
        if state.status == "failed":
            if state.reason == "source_unavailable":
                return mock.NO_FRAMING_MESSAGE
            return _FRAMING_FETCH_FAILED
        if state.path is None or not state.path.is_file():
            return None  # its downloaded file was removed; fetch it again
        assert state.begin_s is not None
        return (
            state.path,
            Interval(max(0.0, start_s - state.begin_s), end_s - state.begin_s),
            state.begin_s,
        )

    def _find_framing(self, key: _FramingKey) -> None:
        """Measure a candidate's frame and find its facecam, on the fetch worker (§ 6.7).

        A downloaded segment is reserved while FFprobe and detection read it, as renders and
        preview preparation reserve theirs, so invalidating a short segment waits until they
        finish instead of moving the file away mid-read.
        """
        with self._lock:
            state = self._framings.get(key)
            job = self._jobs.get(key[0])
            if state is None or state.status != "preparing" or job is None:
                return
            leased = None if self._has_local_source(job) else state.source
            if leased is not None:
                self._active_segment_paths[leased] += 1
        try:
            found = self._framing_found(job, state, self._keeps_still(key))
        finally:
            self._release_segment_path(leased)
        with self._lock:
            if self._framings.get(key) is state:  # not replaced or dropped meanwhile
                self._framings[key] = found

    def _framing_found(
        self, job: _JobRecord, state: _FramingState, keeps_still: bool
    ) -> _FramingState:
        """`state` once its frame is measured and its facecam looked for, or failed."""
        try:
            video = probe(state.source).video_streams[0]
        except (FFmpegError, OSError, IndexError) as exc:
            log.warning("framing probe failed source=%s: %s", state.source, exc)
            return replace(state, status="failed")
        size = (video.width, video.height)
        found = self._framing_facecam(job, state.source, state.interval, size)
        framing = found.framing
        moves = None
        if framing is not None and framing.follow is not None:
            moves = still_moves(framing.follow.base) if keeps_still else framing.follow.moves
        return replace(
            state,
            status="ready",
            width=video.width,
            height=video.height,
            facecam=found.region,
            facecam_source=found.source,
            face=found.face,
            retry=found.retry,
            parts=None if framing is None else _framed_parts(framing, state.offset_s),
            remembered=None if framing is None else framing.remembered,
            crop_path=None
            if moves is None
            else tuple(
                CropPathPoint(
                    at_s=round(state.offset_s + state.interval.start_s + move.at_s, 3),
                    x=move.x,
                    ease_s=move.ease_s,
                )
                for move in moves
            ),
        )

    def _framing_facecam(
        self, job: _JobRecord, source: Path, interval: Interval, size: tuple[int, int]
    ) -> _FoundFacecam:
        """The facecam a ``stacked`` render of `interval` would show, and how it frames it.

        The framing a render uses (`frame_clip`, #301, #313): detection with the VOD's and the
        channel's facecam memory, the channel preset, and the clip split into parts. `size` is
        the frame's, so a detection mostly outside it is dropped as a render drops it. The
        facecam is the box of the first part that shows it (each part's box is grown to hold
        the faces seen in it), with the face its pane is trimmed around; None when no part
        shows one (a full-screen camera, none found, or one on screen only for moments), since
        such a render shows none. The configured region wins over detection, as in renders. If
        detection raises, the preset (or no facecam) is reported once (`retry`).
        """
        if self.export_facecam_region is not None:  # wins over detection, as in renders
            return _FoundFacecam(self.export_facecam_region, "configured", None, False)
        preset = self._stacked_layout_for(job, self._channel_login(job))
        video_id, channel = self._memory_keys(job, source)
        try:
            framing = frame_clip(
                source,
                interval,
                preset=preset,
                video_id=video_id,
                channel=channel,
                frame_size=lambda: size,
                detector=self.facecam_detector,
                learn=False,  # a question about a render saves nothing (#313)
            )
        except Exception:  # best effort, as in renders: fall back to the preset
            log.warning("framing facecam detection failed source=%s", source, exc_info=True)
            layout, facecam_source = choose_facecam(None, preset)
            if layout is None:
                return _FoundFacecam(None, None, None, True)
            f = layout.facecam
            return _FoundFacecam((f.x, f.y, f.width, f.height), facecam_source, layout.face, True)
        shown = next(
            (
                part.layout
                for part in framing.parts
                if part.kind == "facecam" and isinstance(part.layout, StackedLayout)
            ),
            None,
        )
        if shown is None:
            return _FoundFacecam(None, None, None, False, framing)
        f = shown.facecam
        return _FoundFacecam(
            (f.x, f.y, f.width, f.height), framing.facecam_source, shown.face, False, framing
        )

    def candidate_timeline(
        self,
        job_id: str,
        candidate_id: str,
        start_s: float | None = None,
        end_s: float | None = None,
    ) -> ClipTimeline:
        """The clip editor's waveform, chat and filmstrip over a span of the VOD (§ 6.8).

        Without `start_s`/`end_s` the span is the candidate plus 30 s on each side, inside the
        VOD; either way the response covers at most 180 s of it inside the candidate's export
        bounds (`served_timeline_span`). A mock job's lanes are made up from the result's
        activity and its filmstrip comes from the sample video (or the job's own file). A
        pipeline job's lanes come from the VOD's WAV and chat table (#269) and its filmstrip
        from the candidate's preview media, whose download or preparation the request starts
        like a media request does. Sprites are built on the fetch worker, ``preparing`` until
        they're ready.
        """
        work: _FetchWork | None = None
        with self._lock:
            record = self._done_job(job_id)
            candidate = self._candidate(record, candidate_id)
            if record.runner == "pipeline":
                work = self._start_media_work_locked(record, candidate)
        if work is not None:  # enqueued outside the lock, like every worker item
            self._enqueue(self._fetch_queue, work, self._run_fetch_item_safely)
        with self._lock:
            record = self._done_job(job_id)
            candidate = self._candidate(record, candidate_id)
            result = self._job_result(record)
            media = self._media_for(record, candidate)
            preview_file = (
                self._preview_file_locked(record, candidate)
                if record.runner == "pipeline"
                else None
            )
        duration_s = result.vod.duration_s
        start, end = _timeline_span(candidate, duration_s, media.export, start_s, end_s)
        step = timeline_step_s(end - start)
        if record.runner == "pipeline":
            filmstrip = self._clip_filmstrip(media.preview, preview_file, start, end)
            waveform, chat = (
                (None, None)
                if self.data_dir is None
                else timeline_media.lanes(
                    self.data_dir, record.video_id, start, end, step, duration_s=duration_s
                )
            )
        else:
            filmstrip = self._mock_filmstrip(record, media.preview, start, end)
            waveform, chat = mock.mock_timeline_series(
                result, start, step, timeline_points(end - start, step)
            )
        return ClipTimeline(
            status="ready",
            message=None,
            start_s=start,
            end_s=end,
            step_s=step,
            waveform=waveform,
            chat=chat,
            filmstrip=filmstrip,
        )

    def _clip_filmstrip(
        self, preview: PreviewMedia, preview_file: Path | None, start_s: float, end_s: float
    ) -> Filmstrip:
        """A pipeline job's filmstrip, from the candidate's preview media once it's ready (#269).

        ``preparing`` while the preview is (or its file was moved aside since it was read), and
        ``unavailable`` with the preview's reason when there is none. A sprite is built on the
        fetch worker (`_build_clip_filmstrip`), at most once per media and span.
        """
        times = filmstrip_frame_times(start_s, end_s)
        if preview.status == "preparing":
            return _preparing_filmstrip(times)
        if preview.status != "available":
            return _no_filmstrip(preview)
        if preview_file is None:  # the prepared file was registered, then lost
            return _FILMSTRIP_FAILED
        origin_s = preview.media_start_s or 0.0
        try:
            state, key = self._timeline_filmstrips.get(
                preview_file, start_s, end_s, len(times), FILMSTRIP_TILE_HEIGHT, origin_s=origin_s
            )
            if key is not None:
                self._enqueue(
                    self._fetch_queue, ("clip_filmstrip", key), self._run_fetch_item_safely
                )
                if self.synchronous:  # built inside this request: report how it went
                    state, _ = self._timeline_filmstrips.get(
                        preview_file,
                        start_s,
                        end_s,
                        len(times),
                        FILMSTRIP_TILE_HEIGHT,
                        origin_s=origin_s,
                    )
        except OSError as exc:
            with self._lock:
                moved = preview_file not in self._media.values()
            if moved:  # moved aside since it was read (`_invalidate_short_segment`): poll again
                log.info("filmstrip source moved source=%s: %s", preview_file, exc)
                return _preparing_filmstrip(times)
            log.warning("filmstrip unavailable source=%s: %s", preview_file, exc)
            return _FILMSTRIP_FAILED
        except ValueError as exc:  # a span bug
            log.warning("filmstrip unavailable source=%s: %s", preview_file, exc)
            return _FILMSTRIP_FAILED
        if state.status == "failed":
            return _FILMSTRIP_FAILED
        ready = state.status == "ready" and state.media_id is not None
        return Filmstrip(
            status="ready" if ready else "preparing",
            url=f"/api/v1/media/{state.media_id}" if ready else None,
            frame_count=len(state.frame_times_s),
            frame_times_s=state.frame_times_s,
            tile_width=state.tile_width,
            tile_height=state.tile_height,
        )

    def _mock_filmstrip_sources_locked(self, jobs: Iterable[_JobRecord]) -> set[str]:
        """The file paths mock filmstrips of `jobs` read (call with the service lock held)."""
        sources: set[str] = set()
        for job in jobs:
            source = self._source_video_path_locked(job)
            if source is None and job.video_id != mock.NO_MEDIA_VIDEO_ID:
                source = self.samples.preview
            if source is not None:
                sources.add(str(source))
        return sources

    def _remember_filmstrip_locked(self, key: _FilmstripKey, state: _FilmstripState) -> None:
        """Remember a mock filmstrip state, bounded like `TimelineFilmstrips`."""
        self._filmstrips.pop(key, None)  # newest last, so the oldest are dropped first
        self._filmstrips[key] = state
        if state.status == "preparing":
            preparing = [
                old
                for old, other in self._filmstrips.items()
                if other.status == "preparing" and old != key
            ]
            drop = max(0, len(preparing) + 1 - timeline_media.MAX_PENDING_FILMSTRIPS)
            for old in preparing[:drop]:
                del self._filmstrips[old]
        excess = len(self._filmstrips) - timeline_media.MAX_TRACKED_FILMSTRIPS
        if excess > 0:
            for old in [k for k in self._filmstrips if k != key][:excess]:
                del self._filmstrips[old]

    def _mock_filmstrip(
        self, record: _JobRecord, preview: PreviewMedia, start_s: float, end_s: float
    ) -> Filmstrip:
        """A mock job's filmstrip, from its own file or the sample video (§ 11)."""
        work: _FetchWork | None = None
        with self._lock:
            source = self._source_video_path_locked(record)
            if source is None and record.video_id != mock.NO_MEDIA_VIDEO_ID:
                source = self.samples.preview
            if source is None or not source.is_file():
                return _no_filmstrip(preview)
            key = (str(source), start_s, end_s)
            state = self._filmstrips.get(key)
            if state is None:
                tile_height = FILMSTRIP_TILE_HEIGHT
                state = _FilmstripState(
                    "preparing",
                    filmstrip_frame_times(start_s, end_s),
                    tile_width=round(tile_height * 16 / 9),
                    tile_height=tile_height,
                )
                self._remember_filmstrip_locked(key, state)
                work = ("filmstrip", *key)
        if work is not None:  # enqueued outside the lock, like every worker item
            self._enqueue(self._fetch_queue, work, self._run_fetch_item_safely)
            if self.synchronous:
                with self._lock:
                    state = self._filmstrips.get(key, state)
        return _filmstrip_model(state)

    def _build_filmstrip(self, key: _FilmstripKey) -> None:
        """Build one mock filmstrip sprite on the fetch worker and register its media ID."""
        with self._lock:
            state = self._filmstrips.get(key)
        if state is None or state.status != "preparing":
            return
        media_id = new_id("med")
        target = self.output_dir / "media" / f"{media_id}.jpg"
        builder = self.filmstrip_builder or mock.build_filmstrip
        with self._lock:
            self._media_preparing.add(target)
        try:
            builder(
                Path(key[0]),
                state.frame_times_s,
                target,
                tile_width=state.tile_width,
                tile_height=state.tile_height,
            )
        except (FFmpegError, OSError) as exc:
            log.warning("filmstrip failed source=%s: %s", key[0], exc)
            with self._lock:
                self._media_preparing.discard(target)
                if self._filmstrips.get(key) is state:
                    self._remember_filmstrip_locked(key, replace(state, status="failed"))
            return
        except BaseException:
            with self._lock:
                self._media_preparing.discard(target)
            raise
        with self._lock:
            self._media_preparing.discard(target)
            if self._filmstrips.get(key) is not state:
                return
            self._media[media_id] = target
            self._remember_filmstrip_locked(key, replace(state, status="ready", media_id=media_id))

    # --- Exports -------------------------------------------------------------------------------

    def create_export(
        self,
        request: CreateExportRequest,
        *,
        auto: bool = False,
        layout_note: str | None = None,
    ) -> tuple[Export, bool]:
        """Create an export, or return an identical queued/running one (`created` False).

        `auto` marks the exports queued when a job finishes (#187): they render after user
        work. A user request that matches a queued automatic export moves it up to user priority.
        `layout_note` is saved on a new render (with its layout as `effective_layout`) when an
        automatic export's job layout or caption style fell back (§ 6.1a, #268).

        A finished ``stacked`` or ``screenshare`` render whose facecam comes from detection is
        reused only while the layout the request would get now has the render's fingerprint
        (#313): the facecam memory moves as renders learn, so a clip framed before it knew the
        facecam renders once more. That check (`_framing_check`) runs outside the service lock,
        and the reuse is decided again under it.
        """
        promote: str | None = None
        # Stored, echoed, rendered and compared at 4 decimals, so a box that moved by a
        # fraction of a pixel reuses the render (§ 6.1).
        request = _with_quantised_crops(request)
        # A stacked preset may need the channel's login from the shared broadcasters table, which
        # waits for the shared-tables lock (and Windows retries): read it before the service lock.
        with self._lock:
            known = self._jobs.get(request.job_id)
            if known is not None:
                self._result_available(known)  # the login is looked up from the result's channel
        # A job finishing between the two lock sections builds the key with login=None (harmless).
        login = (
            self._channel_login(known)
            if known is not None and request.layout in FACECAM_LAYOUTS
            else None
        )
        check: _FramingCheck | None = None
        reused: Export | None = None
        created: Export | None = None
        while reused is None and created is None:
            with self._lock:
                # Checked, looked up and decided in one lock section, so two identical requests
                # racing each other render once. A finished render whose framing may have moved
                # is checked outside it (below), then everything is decided again.
                job, candidate = self._export_target_locked(request)
                layout_key = self._render_key(job, request, login)
                found = self._reusable_export_locked(request, layout_key, check)
                if isinstance(found, _RenderRecord):
                    existing = found
                    done = existing.state == "done"
                    filename = self._render_filename(existing) if done else None
                    if existing.auto and not auto and existing.state == "queued":
                        existing.auto = False  # someone is waiting for it now
                        promote = existing.render_id
                    if auto and not existing.automatic:
                        # One of the job's own outputs now, so its `automatic_renders` count it.
                        existing.automatic = True
                        self._persist_render(existing)
                    elif not auto and self._hidden_automatic_locked(job, existing):
                        existing.automatic = False  # asked for by hand, so it's listed again
                        self._persist_render(existing)
                    reused = existing.export_model(filename=filename)
                elif not isinstance(found, _CheckFraming):
                    # A finished render whose framing moved (#313) or whose file was deleted is
                    # replaced by this one.
                    replaced = found.render if isinstance(found, _Replace) else None
                    now = self.clock()
                    record = _RenderRecord(
                        "export",
                        new_id("exp"),
                        job.job_id,
                        job.video_id,
                        request.captions,
                        _Timestamps(now, now),
                        request=request,
                        layout_key=layout_key,
                        effective_layout=request.layout if layout_note is not None else None,
                        layout_note=layout_note,
                        auto=auto,
                        automatic=auto
                        or (
                            replaced is not None
                            and replaced.automatic
                            and not self._hidden_automatic_locked(job, replaced)
                        ),
                        supersedes=None if replaced is None else replaced.render_id,
                    )
                    self._persist_render(record)
                    self._renders[record.render_id] = record
                    created = record.export_model()
            if reused is None and created is None:
                # See what the request would get now, without the lock: detection can take a
                # second or two when the facecam memory has learned since the render.
                check = self._framing_check(job, candidate, request)
        if created is None:
            assert reused is not None
            if promote is not None:
                self._enqueue_render(promote)
            return reused, False
        self._enqueue_render(created.export_id, auto=auto)
        return created, True

    def _export_target_locked(self, request: CreateExportRequest) -> tuple[_JobRecord, Candidate]:
        """The job and candidate of an export request, checked in the contract's order (§ 6.1).

        Call with the service lock held. Raises `ApiException` with the first failure.
        """
        job = self._done_job(request.job_id)
        if job.job_id in self._deleting:
            raise ApiException(
                409,
                "job_in_progress",
                "This analysis is being deleted. Try again once it finishes.",
            )
        candidate = self._candidate(job, request.candidate_id)
        export = self._media_for(job, candidate).export
        self._require_available(export)
        if request.layout not in export.layouts:
            raise ApiException(
                422,
                "invalid_request",
                f"The request is invalid: layout {request.layout} isn't available.",
                {"fields": ["layout"]},
            )
        if request.crop is not None and request.layout == "fit":
            raise ApiException(
                422,
                "invalid_request",
                "The request is invalid: the fit layout shows the whole frame, so it takes "
                "no crop.",
                {"fields": ["crop"]},
            )
        if request.facecam_crop is not None and request.layout not in FACECAM_LAYOUTS:
            raise ApiException(
                422,
                "invalid_request",
                "The request is invalid: facecam_crop applies only to the stacked and "
                "screenshare layouts.",
                {"fields": ["facecam_crop"]},
            )
        self._check_caption_style(request.caption_style)
        _check_bounds(export, request.start_s, request.end_s)
        return job, candidate

    def _reusable_export_locked(
        self, request: CreateExportRequest, render_key: str, check: "_FramingCheck | None"
    ) -> "_RenderRecord | _CheckFraming | _Replace | None":
        """The render an identical export request gets back; else what to make instead.

        Identical requests reuse the queued, running or finished render (#186), so a page that
        asks for its top clips again doesn't render them twice. A finished render whose file was
        removed (Settings > Storage) is replaced by the new one (`_Replace`), which also saves
        its copy over the old one in the output folder. A failed render is retried with a new
        export (None), and so is one whose layout region (#191) or caption rendering (#313,
        `_render_key`) changed, or one made with the ``bottom`` placement dropped in #353
        (`LEGACY_PLACEMENT_MARK` ends its layout key, so `_same_layout` never matches it). A
        queued or running one is always reused: it renders with what the memory knows when it
        starts. A finished one whose framing reads the facecam memory (`_reads_framing`) is
        reused only while the layout the request would get now is close to its own (`check`,
        `_framing_matches`, #313); without a check yet, the answer is `_CHECK_FRAMING`, and when
        the framing has moved, `_Replace`: a new render that replaces the newest finished one.
        When the check can't tell, the newest such render stands. A render a re-render replaced
        is never reused. One made with another version of the facecam detector is reused only
        when a new render would encode exactly the same layout; otherwise a new one is made
        beside it. Call with the service lock held.
        """
        framed = self._reads_framing(request)
        finished: list[_RenderRecord] = []
        other_version: list[_RenderRecord] = []
        deleted: _RenderRecord | None = None
        for existing in self._renders.values():
            if not (
                existing.kind == "export"
                and existing.superseded_by is None
                and existing.request is not None
                and _reuse_form(existing.request) == _reuse_form(request)
            ):
                continue
            if not _same_layout(existing.layout_key, render_key, request.layout):
                if (
                    framed
                    and existing.state == "done"
                    and _same_but_detector(existing.layout_key, render_key)
                    and existing.file_available()
                ):
                    other_version.append(existing)
                continue
            if existing.state in ("queued", "running"):
                return existing
            if existing.state != "done":
                continue
            if not existing.file_available():
                deleted = existing
                continue
            if not framed:
                return existing
            finished.append(existing)
        if not finished and other_version:
            if check is None:
                return _CHECK_FRAMING
            for existing in reversed(other_version):
                if existing.framing is not None and (
                    check.fingerprint is not None
                    and existing.framing.fingerprint == check.fingerprint
                ):
                    return existing
        if not finished:
            return None if deleted is None else _Replace(deleted)
        if check is None:
            return _CHECK_FRAMING
        if check.fingerprint is None:
            return finished[-1]
        matching = [record for record in finished if _framing_matches(record.framing, check)]
        return matching[-1] if matching else _Replace(finished[-1])

    def _reads_framing(self, request: CreateExportRequest) -> bool:
        """Whether a render of `request` frames its facecam by detection with the facecam memory.

        True for ``stacked`` and ``screenshare`` without a `facecam_crop` or a configured facecam
        region, rendered by `render_clip`: what detection and the memory answer moves as
        renders learn (#301), so a finished render is reused only after `_framing_check`
        (#313). A custom `render` (tests) frames its own way; its renders are reused by key.
        """
        return (
            self.render is render_clip
            and request.layout in FACECAM_LAYOUTS
            and request.facecam_crop is None
            and self.export_facecam_region is None
        )

    def _framing_check(
        self, job: _JobRecord, candidate: Candidate, request: CreateExportRequest
    ) -> "_FramingCheck":
        """The layout a render of `request` would encode now, if it can tell (#313).

        Resolved from the video a render would cut (`_source_at_hand`), with the render's own
        spec (`_clip_spec`), detection cache and facecam memory, without rendering: from the
        cache it's instant, and after the memory has learned since, detection runs again (a
        second or two). It only reads the memory (`learn=False`): a question about a render
        must not change what renders are framed with. A clip that follows the people in it is
        compared by the framing under that (`FollowLayout.base`), which clips made before
        following existed have too. The answer is None when the video isn't
        at hand without a download (a segment not fetched since the server started) or
        detection fails: a finished render then stands. Call without the service lock.
        """
        at_hand = self._source_at_hand(job, candidate, request)
        if at_hand is None:
            return _FramingCheck(None)
        source, offset_s, leased = at_hand
        failed: list[bool] = []
        framings: list[ClipFraming] = []
        try:
            spec = self._clip_spec(
                job, request, source, offset_s, self.output_dir / "exports" / "framing-check.mp4"
            )
            layout = resolve_layout(
                replace(spec, follow_people=False),
                region=self.export_region,
                facecam_detector=self.facecam_detector,
                on_warning=lambda warning: failed.append(warning.detection_failed),
                on_framing=framings.append,
                learn=False,
            )
        except Exception:  # a check that can't run leaves the finished render in place
            log.warning(
                "export framing check failed job_id=%s candidate_id=%s",
                job.job_id,
                candidate.candidate_id,
                exc_info=True,
            )
            return _FramingCheck(None)
        finally:
            self._release_segment_path(leased)
        if any(failed):
            return _FramingCheck(None)
        framing = framings[-1] if framings else None
        return _FramingCheck(
            layout_fingerprint(layout),
            layout_signature(layout),
            facecam_source=None if framing is None else framing.facecam_source,
            remembered=None if framing is None else framing.remembered,
            camera_spans=() if framing is None else _camera_spans(framing),
            duration_s=(
                framing.parts[-1].end_s - framing.parts[0].start_s
                if framing is not None and framing.parts
                else None
            ),
        )

    def _source_at_hand(
        self, job: _JobRecord, candidate: Candidate, request: CreateExportRequest
    ) -> tuple[Path, float, Path | None] | None:
        """The file a render of `request` would cut now, if no download is needed.

        The job's own file, the mock's sample, or the candidate's downloaded segment when it
        covers the trim (as `_segment_for_render` would use it), with its VOD time at file time
        0 and the leased path to release (`_release_segment_path`); None otherwise.
        """
        with self._lock:
            if self._has_local_source(job):
                source = self._source_video_path_locked(job)
                return None if source is None or not source.is_file() else (source, 0.0, None)
            if not self._needs_segment(job):
                sample = self.samples.preview
                return (sample, 0.0, None) if sample.is_file() else None
            state = self._segments.get((job.job_id, candidate.candidate_id))
            if (
                state is None
                or state.status != "ready"
                or state.path is None
                or state.begin_s is None
                or state.end_s is None
                or not state.begin_s <= request.start_s
                or not request.end_s <= state.end_s + _RENDER_END_TOLERANCE_S
                or not state.path.is_file()
            ):
                return None
            self._active_segment_paths[state.path] += 1
            return state.path, state.begin_s, state.path

    def _clip_spec(
        self,
        job: _JobRecord,
        request: CreateExportRequest,
        source: Path,
        offset_s: float,
        target: Path,
    ) -> ClipSpec:
        """The `ClipSpec` an export of `request` renders from `source` into `target`.

        A downloaded segment starts at VOD time `offset_s`; the trim is VOD time, so the cut's
        interval is the trim shifted into the file (#46). Crop overrides are fractions of the
        frame, the same in a segment as in the whole VOD (#260). The facecam layouts get the
        facecam memory's keys (`_memory_keys`, #301, #313), and captions their options (§ 6.6a).
        Call without the service lock: the channel's login may be read from the shared tables.
        """
        facecam_layout = request.layout in FACECAM_LAYOUTS
        video_id, channel = self._memory_keys(job, source) if facecam_layout else (None, None)
        return ClipSpec(
            source=source,
            interval=Interval(request.start_s - offset_s, request.end_s - offset_s),
            output=target,
            layout=request.layout,
            captions=request.captions,
            caption_style=caption_style_named(request.caption_style),
            # A facecam crop wins, then an explicit facecam region; otherwise the facecam is
            # detected in the clip and the channel preset is the fallback (#191).
            stacked_layout=(
                stacked_layout_from_region(self.export_facecam_region)
                if facecam_layout and self.export_facecam_region is not None
                else None
            ),
            stacked_fallback=(
                self._stacked_layout_for(job, self._channel_login(job)) if facecam_layout else None
            ),
            crop=_rect_tuple(request.crop),
            facecam_crop=_rect_tuple(request.facecam_crop),
            video_id=video_id,
            channel=channel,
            caption_options=(
                _render_caption_options(request.caption_options) if request.captions else None
            ),
        )

    def _memory_keys(self, job: _JobRecord, source: Path) -> tuple[str | None, str | None]:
        """The VOD and channel the facecam memory keeps `source`'s facecam under (#301, #313).

        Renders of the VOD's own video (a downloaded segment, or the job's file or upload) are
        remembered under the job's VOD and, when known, its channel's login. A mock job is
        remembered under neither, whatever its source: the mock's sample video stands in for
        every mock VOD, a mock VOD's ID may be a real VOD's, and the mock's channel is made up,
        so a mock job must never read or change a real facecam memory. Its VOD is then an empty
        string, not None, so detection doesn't read one from a segment-like file name either
        (`ClipSpec.video_id`). Call without the service lock: the login may be read from the
        shared tables.
        """
        if job.runner == "mock" or source == self.samples.preview:
            return "", None
        login = job.broadcaster_login
        if not login and job.result is not None:
            login = self._broadcaster_login(job.result.vod.broadcaster_id)
        channel = login.strip().lower() if login and login.strip() else None
        return job.video_id or None, channel

    def get_export(self, export_id: str) -> Export:
        """The export (`404 export_not_found` if unknown, `export_file_missing` if deleted)."""
        with self._lock:
            record = self._render(export_id, "export")
            if record.state == "done":
                self._finished_file(record)  # a deleted clip isn't "done": the page makes it again
            filename = self._render_filename(record) if record.state == "done" else None
            return record.export_model(filename=filename)

    def export_file(self, export_id: str) -> tuple[Path, str]:
        """The finished export's file and suggested download name."""
        with self._lock:
            record = self._render(export_id, "export")
            path = self._finished_file(record)
            return path, self._render_filename(record)

    # --- Clip captions (§ 6.9) -----------------------------------------------------------------

    def candidate_captions(self, job_id: str, candidate_id: str) -> ClipCaptions:
        """The words burned into a candidate's newest finished captioned export (§ 6.9).

        A render saves the lines it burns in beside its file (#349), and those are returned.
        A render saved before that has none, so the first request for one transcribes its
        finished file's audio (the clip's own audio, so the same words its captions were made
        from) and caches the lines under ``output_dir/cache/captions``, keyed on the file's size
        and modification time; later requests read the cache. ``preparing`` while the candidate
        has no finished captioned export but one is queued or running; ``none`` when it has
        neither, or its words can't be read.
        """
        with self._lock:
            job = self._done_job(job_id)
            self._candidate(job, candidate_id)
            record = self._captioned_export_locked(job_id, candidate_id)
            if record is None or record.request is None or record.file is None:
                if self._captioned_export_pending_locked(job_id, candidate_id):
                    return ClipCaptions(status="preparing")
                return ClipCaptions(status="none")
            render_id, file = record.render_id, record.file
            start_s, end_s = record.request.start_s, record.request.end_s
            lock = self._caption_locks.setdefault(render_id, threading.Lock())
        with lock:  # two requests for one render transcribe it once
            lines = self._clip_caption_lines(render_id, file, end_s - start_s)
        if lines is None:
            return ClipCaptions(status="none")
        return ClipCaptions(
            status="ready",
            export_id=render_id,
            start_s=start_s,
            end_s=end_s,
            lines=tuple(_caption_line_model(line, start_s) for line in lines),
        )

    def _captioned_export_locked(self, job_id: str, candidate_id: str) -> _RenderRecord | None:
        """The candidate's newest finished, captioned, current export with its file on disk."""
        best: _RenderRecord | None = None
        for record in self._renders.values():
            if (
                record.kind != "export"
                or record.job_id != job_id
                or record.request is None
                or record.request.candidate_id != candidate_id
                or not record.captions
                or record.state != "done"
                or record.superseded_by is not None
                or record.file is None
            ):
                continue
            finished = record.times.finished_at or record.times.updated_at
            # `_renders` is in the order they were asked for: of two that finished in the same
            # moment, the later one is the newer.
            if best is not None and finished < (best.times.finished_at or best.times.updated_at):
                continue
            if record.file.is_file():
                best = record
        return best

    def _covering_caption_export_locked(
        self, job_id: str, candidate_id: str, start_s: float, end_s: float
    ) -> tuple[Path, float] | None:
        """The file and start offset of a covering finished captioned export.

        Call with the lock held. Picks the newest finished, captioned, current export of the
        candidate that covers ``[start_s, end_s]`` (#349); the lines saved beside its file are
        read without the lock by `_export_caption_words`.
        """
        best: _RenderRecord | None = None
        for record in self._renders.values():
            if (
                record.kind != "export"
                or record.job_id != job_id
                or record.request is None
                or record.request.candidate_id != candidate_id
                or not record.captions
                or record.state != "done"
                or record.superseded_by is not None
                or record.file is None
                or not record.file.is_file()
                or not (
                    record.request.start_s <= start_s + 0.05
                    and end_s - 0.05 <= record.request.end_s
                )
            ):
                continue
            finished = record.times.finished_at or record.times.updated_at
            if best is not None and finished < (best.times.finished_at or best.times.updated_at):
                continue
            best = record
        if best is None or best.request is None or best.file is None:
            return None
        return best.file, best.request.start_s

    def _captioned_export_pending_locked(self, job_id: str, candidate_id: str) -> bool:
        """Whether a current captioned export of the candidate is queued or running."""
        return any(
            record.kind == "export"
            and record.job_id == job_id
            and record.request is not None
            and record.request.candidate_id == candidate_id
            and record.captions
            and record.state in ("queued", "running")
            and record.superseded_by is None
            for record in self._renders.values()
        )

    def _clip_caption_lines(
        self, render_id: str, file: Path, duration_s: float
    ) -> list[CaptionLine] | None:
        """`file`'s caption lines in clip time; None on failure.

        The lines its render saved (#349), else the transcription cache, else transcribed now.
        """
        cache = self.output_dir / "cache" / "captions" / f"{render_id}.json"
        stamp = _file_stamp(file)
        if stamp is None:
            return None
        saved = _read_caption_cache(_caption_lines_path(file), stamp)
        if saved is not None:
            return saved
        cached = _read_caption_cache(cache, stamp)
        if cached is not None:
            return cached
        transcriber = (
            self.transcriber
            if self.transcriber is not None
            else transcriber_for(app_settings().whisper_model)
        )
        try:
            with tempfile.TemporaryDirectory(prefix="autoclipper-clip-captions-") as temp:
                lines = caption_lines_for(
                    file,
                    Interval(0.0, max(duration_s, MIN_CLIP_DURATION_S)),
                    transcriber,
                    Path(temp),
                    transcript_cache=_NO_TRANSCRIPT_CACHE,
                )
        except (ExportError, FFmpegError, OSError) as exc:  # CaptioningError is an ExportError
            log.warning("clip captions failed id=%s: %s", render_id, exc)
            return None
        _write_caption_cache(cache, stamp, lines)
        log.info("clip captions transcribed id=%s lines=%d", render_id, len(lines))
        return lines

    # --- Highlights ----------------------------------------------------------------------------

    def create_highlights(
        self, request: CreateHighlightsRequest, *, auto: bool = False
    ) -> tuple[HighlightsVideo, bool]:
        """Create a highlights video, or return an identical queued, running or finished one.

        `auto` marks the highlights video a job asked for when it finished (§ 6.1a, #268): like
        the automatic exports, it renders after user work, and a user request that matches it
        while it waits moves it up to user priority.
        """
        promote: str | None = None
        with self._lock:
            job = self._done_job(request.job_id)
            if job.job_id in self._deleting:
                raise ApiException(
                    409,
                    "job_in_progress",
                    "This analysis is being deleted. Try again once it finishes.",
                )
            result = self._job_result(job)
            candidates = {c.candidate_id: c for c in result.candidates}
            if request.segments is None:
                limit = (
                    request.count
                    if request.count is not None
                    else _effective_clip_count(job.options, result, DEFAULT_CLIP_COUNT)
                )
                top = result.candidates[:limit]
                if request.count is None:
                    # The implicit default is capped like the automatic highlights path: skip
                    # moments that would take the video past 15 minutes or 20 segments.
                    segments: list[HighlightsSegment] = []
                    total_s = 0.0
                    for candidate in top:
                        duration_s = candidate.end_s - candidate.start_s
                        if (
                            total_s + duration_s > MAX_HIGHLIGHTS_DURATION_S
                            or len(segments) == MAX_HIGHLIGHTS_SEGMENTS
                        ):
                            continue
                        total_s += duration_s
                        segments.append(
                            HighlightsSegment(
                                candidate_id=candidate.candidate_id,
                                start_s=candidate.start_s,
                                end_s=candidate.end_s,
                            )
                        )
                else:
                    segments = [
                        HighlightsSegment(
                            candidate_id=c.candidate_id, start_s=c.start_s, end_s=c.end_s
                        )
                        for c in top
                    ]
            else:
                segments = list(request.segments)
                for segment in segments:
                    self._candidate(job, segment.candidate_id)
            for segment in segments:
                self._require_available(
                    self._media_for(job, candidates[segment.candidate_id]).export
                )
            self._check_caption_style(request.caption_style)
            ordered = _ordered(segments, candidates, request.order)
            limits = {
                "max_duration_s": MAX_EXPORT_DURATION_S,
                "max_total_duration_s": MAX_HIGHLIGHTS_DURATION_S,
            }
            if not ordered:
                raise ApiException(
                    422,
                    "invalid_highlights_bounds",
                    "This analysis has no moments to put in a highlights video.",
                    {"segment_index": None, **limits},
                )
            for index, segment in enumerate(ordered):
                export = self._media_for(job, candidates[segment.candidate_id]).export
                if not _within(export, segment.start_s, segment.end_s):
                    raise ApiException(
                        422,
                        "invalid_highlights_bounds",
                        _bounds_message(export, segment.start_s, segment.end_s, "Each moment"),
                        {"segment_index": index, **limits},
                    )
            total = sum(s.end_s - s.start_s for s in ordered)
            if total > MAX_HIGHLIGHTS_DURATION_S:
                raise ApiException(
                    422,
                    "invalid_highlights_bounds",
                    "A highlights video can be at most 15 minutes long. Remove or shorten some "
                    "moments and try again.",
                    {"segment_index": None, **limits},
                )
            resolved = tuple(ordered)
            # Like exports (§ 6.1, #186), an identical request reuses the queued, running or
            # finished render, so pressing "Make highlights video" again renders nothing new
            # (#230). A failed render renders again, and so does a finished one whose file was
            # removed: the new one replaces it, so its copy is saved over the old one.
            deleted: _RenderRecord | None = None
            for existing in self._renders.values():
                if (
                    existing.kind == "highlights"
                    and existing.superseded_by is None
                    and existing.state != "failed"
                    and existing.job_id == job.job_id
                    and existing.segments == resolved
                    and existing.order == request.order
                    and existing.captions == request.captions
                    # A captioned render with the default caption height made before the
                    # highlights video put its captions near the bottom is not the look asked
                    # for; a placed one (top, center or placement_y) renders the same.
                    and (
                        not request.captions
                        or (
                            request.caption_options is not None
                            and (
                                request.caption_options.placement is not None
                                or request.caption_options.placement_y is not None
                            )
                        )
                        or existing.layout_key == HIGHLIGHTS_CAPTION_POSITION_KEY
                    )
                    # Made with the `bottom` placement dropped in #353: not the look asked for.
                    and not (existing.layout_key or "").endswith(LEGACY_PLACEMENT_MARK)
                    # The style only matters with captions on, and null is classic (§ 6.6).
                    and (
                        not request.captions
                        or (
                            caption_style_named(existing.caption_style)
                            == caption_style_named(request.caption_style)
                            and existing.caption_options == request.caption_options
                        )
                    )
                ):
                    done = existing.state == "done"
                    if done and not existing.file_available():
                        deleted = existing
                        continue
                    filename = self._render_filename(existing) if done else None
                    if existing.auto and not auto and existing.state == "queued":
                        existing.auto = False  # someone is waiting for it now
                        promote = existing.render_id
                    if auto and not existing.automatic:
                        existing.automatic = True
                        self._persist_render(existing)
                    reused = existing.highlights_model(filename=filename)
                    break
            else:
                reused = None
            if reused is None:
                now = self.clock()
                record = _RenderRecord(
                    "highlights",
                    new_id("hl"),
                    job.job_id,
                    job.video_id,
                    request.captions,
                    _Timestamps(now, now),
                    segments=resolved,
                    order=request.order,
                    duration_s=total,
                    caption_style=request.caption_style,
                    caption_options=request.caption_options,
                    layout_key=HIGHLIGHTS_CAPTION_POSITION_KEY,
                    auto=auto,
                    automatic=auto or (deleted is not None and deleted.automatic),
                    supersedes=None if deleted is None else deleted.render_id,
                )
                self._persist_render(record)
                self._renders[record.render_id] = record
                created = record.highlights_model()
            else:
                created = None
        if created is None:
            assert reused is not None
            if promote is not None:
                self._enqueue_render(promote)
            return reused, False
        self._enqueue_render(created.highlights_id, auto=auto)
        return created, True

    def get_highlights(self, highlights_id: str) -> HighlightsVideo:
        """The highlights video.

        `404 highlights_not_found` if unknown, `highlights_file_missing` if its file was deleted.
        """
        with self._lock:
            record = self._render(highlights_id, "highlights")
            if record.state == "done":
                self._finished_file(record)
            filename = self._render_filename(record) if record.state == "done" else None
            return record.highlights_model(filename=filename)

    def highlights_file(self, highlights_id: str) -> tuple[Path, str]:
        """The finished highlights file and suggested download name."""
        with self._lock:
            record = self._render(highlights_id, "highlights")
            return self._finished_file(record), self._render_filename(record)

    def export_archive(self, job_id: str, kind: ArchiveKind) -> ArchivePlan:
        """Snapshot the job's finished files for a ZIP download (§ 7.6).

        Clips take each candidate's newest finished export (the newest one when none has
        finished), the one the results screen shows; an older trim of the same moment, and a
        render replaced by a re-render (#313), are left out, and a clip being rendered again
        keeps its finished file in the ZIP until then. Highlights take every reel requested for
        the job. Renders that aren't finished or whose file is gone are listed as omitted.
        """
        with self._lock:
            job = self._job(job_id)
            channel, created_at, candidates = self._naming_context(job, job.times.created_at)
            render_kind = "export" if kind == "clips" else "highlights"
            records = [r for r in self._visible_renders_locked(job) if r.kind == render_kind]
            if kind == "clips":

                def finished(record: _RenderRecord) -> bool:
                    return (
                        record.state == "done" and record.file is not None and record.file.is_file()
                    )

                newest: dict[str, _RenderRecord] = {}
                for record in records:  # insertion order breaks timestamp ties
                    assert record.request is not None
                    current = newest.get(record.request.candidate_id)
                    if current is None or (finished(record), record.times.created_at) >= (
                        finished(current),
                        current.times.created_at,
                    ):
                        newest[record.request.candidate_id] = record
                rank_of = {cid: c.rank for cid, c in candidates.items()}
                records = sorted(
                    newest.values(),
                    key=lambda r: rank_of.get(r.request.candidate_id, 1 << 30) if r.request else 0,
                )
            else:
                records.sort(key=lambda r: r.times.created_at)

            members: list[ArchiveMember] = []
            omitted: list[ArchiveOmission] = []
            notes: list[str] = []
            for record in records:
                candidate_id = record.request.candidate_id if record.request else None
                candidate = candidates.get(candidate_id) if candidate_id else None
                rank = candidate.rank if candidate is not None else None
                label = (
                    f"Clip {rank}"
                    if rank is not None
                    else (f"Clip {candidate_id}" if candidate_id else "Highlights video")
                )
                note = f"{label} ({record.render_id}): {{}}"
                if record.state == "done" and record.file is not None and record.file.is_file():
                    filename = self._render_filename(record)
                    members.append(
                        ArchiveMember(
                            record.file, filename, note.format(_OMISSION_TEXT["file_missing"])
                        )
                    )
                    continue
                reason = "file_missing" if record.state == "done" else record.state
                omitted.append(
                    ArchiveOmission(
                        render_id=record.render_id,
                        candidate_id=candidate_id,
                        rank=rank,
                        reason=reason,
                    )
                )
                notes.append(note.format(_OMISSION_TEXT[reason]))
            filename = build_archive_filename(
                channel=channel, created_at=created_at, fallback_id=job.video_id, kind=kind
            )
            return ArchivePlan(filename, tuple(members), tuple(omitted), tuple(notes))

    def _naming_context(
        self, job: _JobRecord | None, fallback_created_at: datetime
    ) -> tuple[str | None, datetime, dict[str, Candidate]]:
        """Channel, VOD date and candidates used to name a job's downloads (lock held)."""
        result = self._try_job_result(job)
        if result is not None:
            candidates = {c.candidate_id: c for c in result.candidates}
            return result.vod.broadcaster_display_name, result.vod.created_at, candidates
        if job is not None:
            return job.broadcaster_display_name, job.times.created_at, {}
        return None, fallback_created_at, {}

    def _try_job_result(self, job: _JobRecord | None) -> AnalysisResult | None:
        if job is None:
            return None
        if job.result is not None:
            return job.result
        if job.result_path is not None:
            loaded = read_result_json(job.result_path)
            if loaded is not None and job.state == "done":
                self._attach_result_locked(job, loaded)
            else:
                job.result = loaded
            return job.result
        return None

    def _base_render_filename(
        self,
        render: _RenderRecord,
        *,
        channel: str | None,
        created_at: datetime | None,
        candidates: Mapping[str, Candidate],
    ) -> str:
        if render.kind == "export":
            req = render.request
            cand = candidates.get(req.candidate_id) if req is not None else None
            return build_clip_filename(
                channel=channel,
                created_at=created_at,
                title=cand.title if cand is not None else None,
                rank=cand.rank if cand is not None else None,
                start_s=req.start_s if req is not None else 0.0,
                fallback_id=render.video_id,
            )
        return build_highlights_filename(
            channel=channel,
            created_at=created_at,
            fallback_id=render.video_id,
        )

    def _assign_render_filename(self, record: _RenderRecord) -> str:
        """Assign and return a stable, unique filename for `record` (call with `_lock` held)."""
        if record.filename is not None:
            return record.filename
        channel, created_at, candidates = self._naming_context(
            self._jobs.get(record.job_id), record.times.created_at
        )
        used: set[str] = {
            collision_key(peer.filename)
            for peer in self._renders.values()
            if peer.job_id == record.job_id
            and peer.kind == record.kind
            and peer.render_id != record.render_id
            and peer.state == "done"
            and peer.filename is not None
        }
        base = self._base_render_filename(
            record, channel=channel, created_at=created_at, candidates=candidates
        )
        assigned = deduplicate_filename(base, used)
        record.filename = assigned
        return assigned

    def _render_filename(self, record: _RenderRecord) -> str:
        """Return the assigned filename for `record`, lazily assigning legacy rows without one."""
        if record.filename is not None:
            return record.filename
        filename = self._assign_render_filename(record)
        try:
            self._persist_render(record)
        except (sqlite3.Error, OSError):
            log.exception("couldn't persist download filename id=%s", record.render_id)
        return filename

    # --- Lookups (call with the lock held) -----------------------------------------------------

    def _job(self, job_id: str) -> _JobRecord:
        record = self._jobs.get(job_id)
        if record is None:
            raise ApiException(
                404,
                "job_not_found",
                "This analysis no longer exists. The server may have restarted; analyze the VOD "
                "again.",
            )
        return record

    def _done_job(self, job_id: str) -> _JobRecord:
        record = self._job(job_id)
        if record.state != "done":
            raise ApiException(
                409, "job_not_done", "This analysis hasn't finished yet.", {"state": record.state}
            )
        return record

    def _candidate(self, job: _JobRecord, candidate_id: str) -> Candidate:
        result = self._job_result(job)
        for candidate in result.candidates:
            if candidate.candidate_id == candidate_id:
                return candidate
        raise ApiException(404, "candidate_not_found", "This moment isn't part of the analysis.")

    def _render(self, render_id: str, kind: Literal["export", "highlights"]) -> _RenderRecord:
        """The render with `render_id`, or the one that replaced it (#313); `404` if unknown."""
        record = self._renders.get(render_id)
        seen: set[str] = set()
        while record is not None and record.superseded_by is not None:
            seen.add(record.render_id)
            successor = self._renders.get(record.superseded_by)
            if successor is None or successor.render_id in seen:
                break
            record = successor
        if record is None or record.kind != kind:
            if kind == "export":
                raise ApiException(
                    404,
                    "export_not_found",
                    "This export no longer exists. The server may have restarted; export the "
                    "clip again.",
                )
            raise ApiException(
                404,
                "highlights_not_found",
                "This highlights video no longer exists. The server may have restarted; make it "
                "again.",
            )
        return record

    def _finished_file(self, record: _RenderRecord) -> Path:
        export = record.kind == "export"
        if record.state != "done":
            what = "export" if export else "highlights video"
            raise ApiException(
                409,
                "export_not_done" if export else "highlights_not_done",
                f"This {what} hasn't finished yet.",
                {"state": record.state},
            )
        if record.file is None or not record.file.is_file():
            missing = EXPORT_FILE_MISSING_ERROR if export else HIGHLIGHTS_FILE_MISSING_ERROR
            raise ApiException(404, missing.code, missing.message)
        return record.file

    def _media_for(self, job: _JobRecord, candidate: Candidate) -> CandidateMedia:
        result = self._job_result(job)
        duration_s = result.vod.duration_s
        # The VOD's video can't be downloaded, but a local file works (§ 5 source_unavailable).
        source_path = self._source_video_path_locked(job)
        if self._has_local_source(job) and (source_path is None or not source_path.is_file()):
            preview = PreviewMedia(
                status="unavailable",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason="local_file_missing",
                message=_LOCAL_FILE_MISSING,
            )
            export = ExportAvailability(
                status="unavailable",
                reason="local_file_missing",
                message=_LOCAL_FILE_MISSING,
                min_start_s=None,
                max_end_s=None,
                max_duration_s=None,
                layouts=(),
            )
        elif self._has_local_source(job):
            # The server reads the user's file and downloads no video (§ 5); it is the whole
            # VOD (checked against the VOD's length at ingest), so its time 0 is VOD time 0.
            # The preview serves a playable copy prepared in the background (#46, § 5.1).
            file_state = self._file_media.get(job.job_id)
            preview_end_s = (
                None
                if file_state is None
                else _covered_preview_end(file_state.coverage, candidate, duration_s)
            )
            if file_state is not None and preview_end_s is not None:
                preview = PreviewMedia(
                    status="available",
                    kind="video_file",
                    url=f"/api/v1/media/{file_state.media_id}",
                    media_start_s=0.0,
                    media_end_s=preview_end_s,
                    reason=None,
                    message=None,
                )
            elif file_state is not None and file_state.status != "preparing":
                preview = PreviewMedia(
                    status="unavailable",
                    kind=None,
                    url=None,
                    media_start_s=None,
                    media_end_s=None,
                    reason="fetch_failed",
                    message=(
                        _LOCAL_PREVIEW_FAILED
                        if file_state.status == "failed"
                        else _LOCAL_PREVIEW_UNCOVERED
                    ),
                )
            else:
                preview = PreviewMedia(
                    status="preparing",
                    kind=None,
                    url=None,
                    media_start_s=None,
                    media_end_s=None,
                    reason=None,
                    message=_PREPARING_LOCAL_MESSAGE,
                )
            export = self._whole_vod_export(job, duration_s)
        elif self._needs_segment(job):
            return self._segment_media(job, candidate)
        elif job.video_id == mock.NO_MEDIA_VIDEO_ID:
            preview = PreviewMedia(
                status="unavailable",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason="source_unavailable",
                message=_SOURCE_PREVIEW_UNAVAILABLE,
            )
            export = ExportAvailability(
                status="unavailable",
                reason="source_unavailable",
                message=_SOURCE_EXPORT_UNAVAILABLE,
                min_start_s=None,
                max_end_s=None,
                max_duration_s=None,
                layouts=(),
            )
        else:
            # The mock scenarios serve their sample video (§ 11).
            preview = PreviewMedia(
                status="available",
                kind="video_file",
                url=f"/api/v1/media/{self._preview_media_id}",
                media_start_s=0.0,
                media_end_s=duration_s,
                reason=None,
                message=None,
            )
            export = self._whole_vod_export(job, duration_s)
        return CandidateMedia(
            job_id=job.job_id,
            candidate_id=candidate.candidate_id,
            video_id=job.video_id,
            preview=preview,
            export=export,
        )

    def _stacked_layout_for(self, job: _JobRecord, login: str | None) -> StackedLayout | None:
        """The channel's stacked_layout preset for `job`, if any (#68).

        It is the fallback when no facecam is detected in the clip (#191). `login` is the
        channel's canonical login (`_channel_login`).
        """
        if self.channel_layouts and job.result is not None:
            vod = job.result.vod
            layouts = {k.strip().lower(): v for k, v in self.channel_layouts.items()}
            # Prefer canonical broadcaster_id or login (from processed/broadcasters.parquet
            # when present) before falling back to display name.
            keys: list[str] = [vod.broadcaster_id.strip().lower()]
            if login is not None:
                keys.append(login)
            display_name = vod.broadcaster_display_name.strip().lower()
            if display_name:
                keys.append(display_name)
            for key in keys:
                preset = layouts.get(key)
                if preset is not None:
                    return preset
        return None

    def _channel_login(self, job: _JobRecord) -> str | None:
        """`job`'s canonical channel login, when a stacked preset might be keyed by it (#68).

        It is read from processed/broadcasters.parquet, which waits for the shared-tables lock
        (and on Windows retries a brief lock, #262), so call this without the service lock.
        """
        if not self.channel_layouts or job.result is None:
            return None
        return self._broadcaster_login(job.result.vod.broadcaster_id)

    def _broadcaster_login(self, broadcaster_id: str) -> str | None:
        """Resolve canonical Twitch login for `broadcaster_id` from processed data, if present."""
        if self.data_dir is None:
            return None
        try:
            from autoclipper.ingest.vod import read_broadcaster_login

            return read_broadcaster_login(self.data_dir, broadcaster_id)
        except Exception:
            return None

    def _layout_key(self, job: _JobRecord, request: CreateExportRequest, login: str | None) -> str:
        """What a request's layout resolves from at render time, so a changed one isn't reused.

        Only what the layout reads counts. ``stacked`` and ``screenshare`` resolve from the env
        facecam region, the facecam detected in the clip (the same for the same media and
        detector version) and the channel preset (#191, found with the channel's `login`),
        unless a `facecam_crop` replaces all three (#260), and from their planner versions
        (#229, #260). ``stacked`` reads the whole preset; ``screenshare`` only its facecam
        region and face, so a changed gameplay region or split doesn't re-render it.
        ``configured_region`` resolves from the env region unless a `crop` replaces it, and
        ``fit`` from its planner version. With an override the crop planner's version counts
        too. The overrides themselves (the top pane's `crop` for ``screenshare``) are compared
        with the rest of the request (`_reuse_form`); ones a layout doesn't use are refused
        (§ 6.1). Requests without overrides keep the keys
        renders saved before #260 have.
        """
        layout = request.layout
        overrides = request.crop is not None or request.facecam_crop is not None
        if layout == "stacked":
            plan = f"plan{STACKED_PLAN_VERSION}"
            if request.facecam_crop is not None:
                key = f"stacked:{plan}"
            else:
                preset = _preset_key(self._stacked_layout_for(job, login))
                key = f"stacked:v{DETECTOR_VERSION}:{plan}:{self.export_facecam_region!r}:{preset}"
        elif layout == "screenshare":
            plan = f"plan{STACKED_PLAN_VERSION}.{WHOLE_FRAME_PLAN_VERSION}"
            if request.facecam_crop is not None:
                key = f"screenshare:{plan}"
            else:
                facecam = _preset_facecam_key(self._stacked_layout_for(job, login))
                key = (
                    f"screenshare:v{DETECTOR_VERSION}:{plan}:"
                    f"{self.export_facecam_region!r}:{facecam}"
                )
        elif layout == "configured_region" and request.crop is None:
            key = f"configured_region:{self.export_region!r}"
        elif layout == "fit":
            key = f"fit:plan{WHOLE_FRAME_PLAN_VERSION}"
        else:
            key = layout
        return f"{key}:crop{CROP_OVERRIDE_VERSION}" if overrides else key

    def _render_key(self, job: _JobRecord, request: CreateExportRequest, login: str | None) -> str:
        """`_layout_key`, plus the caption rendering's version when the request has options.

        Exports requested with caption options before #313 were saved with them but rendered
        without them; `CAPTION_OPTIONS_VERSION` in the key keeps them from being reused as if
        they were styled (§ 6.6a). Requests without options keep their keys, and their renders.
        """
        key = self._layout_key(job, request, login)
        if request.captions and request.caption_options is not None:
            key = f"{key}:captions{CAPTION_OPTIONS_VERSION}"
        return key

    def _layouts_for(self, job: _JobRecord) -> tuple[str, ...]:
        return self.layouts

    def _whole_vod_export(self, job: _JobRecord, duration_s: float) -> ExportAvailability:
        """Export availability over a source that covers the whole VOD."""
        return ExportAvailability(
            status="available",
            reason=None,
            message=None,
            min_start_s=0.0,
            max_end_s=duration_s,
            max_duration_s=MAX_EXPORT_DURATION_S,
            layouts=self._layouts_for(job),
        )

    def _segment_media(self, job: _JobRecord, candidate: Candidate) -> CandidateMedia:
        """Preview and export availability from a candidate's downloaded segment (#46).

        The segment state is created by `candidate_media`; this builds the response from
        whatever snapshot exists (`preparing`, `ready` or `failed`). A preview may be
        `preparing` while an export is already available (§ 5): a render fetches its own
        media in its first stage.
        """
        if self.segment_fetcher is None:
            return CandidateMedia(
                job_id=job.job_id,
                candidate_id=candidate.candidate_id,
                video_id=job.video_id,
                preview=PreviewMedia(
                    status="unavailable",
                    kind=None,
                    url=None,
                    media_start_s=None,
                    media_end_s=None,
                    reason="fetch_failed",
                    message=_PIPELINE_MEDIA_IN_MOCK,
                ),
                export=ExportAvailability(
                    status="unavailable",
                    reason="fetch_failed",
                    message=_PIPELINE_MEDIA_IN_MOCK,
                    min_start_s=None,
                    max_end_s=None,
                    max_duration_s=None,
                    layouts=(),
                ),
            )
        state = self._segments.get((job.job_id, candidate.candidate_id))
        if state is None:
            span = self._segment_span(job, candidate.start_s, candidate.end_s)
            state = _SegmentState("preparing", *span)
        if state.status == "failed":
            assert state.reason is not None
            if state.reason == "source_unavailable":
                preview = PreviewMedia(
                    status="unavailable",
                    kind=None,
                    url=None,
                    media_start_s=None,
                    media_end_s=None,
                    reason=state.reason,
                    message=_SOURCE_PREVIEW_UNAVAILABLE,
                )
                export = ExportAvailability(
                    status="unavailable",
                    reason=state.reason,
                    message=_SOURCE_EXPORT_UNAVAILABLE,
                    min_start_s=None,
                    max_end_s=None,
                    max_duration_s=None,
                    layouts=(),
                )
                return CandidateMedia(
                    job_id=job.job_id,
                    candidate_id=candidate.candidate_id,
                    video_id=job.video_id,
                    preview=preview,
                    export=export,
                )
            # Transient download failures remain retryable: preview reports `fetch_failed` once
            # (evicted after reporting), while exports keep the planned bounds so retrying an
            # export fetches fresh media instead of failing from cached state.
            preview = PreviewMedia(
                status="unavailable",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason=state.reason,
                message=state.message or _FETCH_FAILED_PREVIEW,
            )
            export = ExportAvailability(
                status="available",
                reason=None,
                message=None,
                min_start_s=state.planned_begin_s,
                max_end_s=state.planned_end_s,
                max_duration_s=MAX_EXPORT_DURATION_S,
                layouts=self._layouts_for(job),
            )
            return CandidateMedia(
                job_id=job.job_id,
                candidate_id=candidate.candidate_id,
                video_id=job.video_id,
                preview=preview,
                export=export,
            )
        preview_end_s = _covered_preview_end(
            state.preview_coverage, candidate, self._job_result(job).vod.duration_s
        )
        if state.status == "ready" and state.media_id is None and state.preview_preparing:
            preview = PreviewMedia(
                status="preparing",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason=None,
                message=_PREPARING_LOCAL_MESSAGE,
            )
        elif state.status == "ready" and (state.media_id is None or preview_end_s is None):
            # The segment exists for cuts, but no playable preview could be prepared from it
            # (#46), or the prepared file's measured coverage misses the candidate: report that
            # instead of serving unverified bytes (§ 5.1). Only a failed preparation is retried.
            preview = PreviewMedia(
                status="unavailable",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason="fetch_failed",
                message=(
                    _SEGMENT_PREVIEW_FAILED
                    if state.media_id is None
                    else _SEGMENT_PREVIEW_UNCOVERED
                ),
            )
        elif state.status == "ready":
            preview = PreviewMedia(
                status="available",
                kind="video_file",
                url=f"/api/v1/media/{state.media_id}",
                media_start_s=state.begin_s,
                media_end_s=preview_end_s,
                reason=None,
                message=None,
            )
        else:
            preview = PreviewMedia(
                status="preparing",
                kind=None,
                url=None,
                media_start_s=None,
                media_end_s=None,
                reason=None,
                message=_PREPARING_MESSAGE,
            )
        # While preparing the bounds are the planned span; once ready, the probed coverage.
        begin = state.planned_begin_s if state.status == "preparing" else state.begin_s
        end = state.planned_end_s if state.status == "preparing" else state.end_s
        assert begin is not None
        assert end is not None
        export = ExportAvailability(
            status="available",
            reason=None,
            message=None,
            min_start_s=begin,
            max_end_s=end,
            max_duration_s=MAX_EXPORT_DURATION_S,
            layouts=self._layouts_for(job),
        )
        return CandidateMedia(
            job_id=job.job_id,
            candidate_id=candidate.candidate_id,
            video_id=job.video_id,
            preview=preview,
            export=export,
        )

    def _require_available(self, export: ExportAvailability) -> None:
        if export.status != "available":
            raise ApiException(
                409, "media_unavailable", export.message or "", {"reason": export.reason}
            )

    def _valid_video(self, video_path: str) -> bool:
        path = Path(video_path)
        if not path.is_absolute():
            return False
        valid, _ = validate_video_file(path, probe_video=self.probe_video)
        return valid

    # --- Workers -------------------------------------------------------------------------------

    def _sleep(self) -> None:
        """Wait one mock step (`step_s`)."""
        if self.step_s > 0:
            time.sleep(self.step_s)

    def _sleep_part(self, share: float) -> None:
        """Wait `share` of a mock step: the parts of a stage that reports its fraction."""
        if self.step_s > 0:
            time.sleep(self.step_s * share)

    def _enqueue(self, work: "queue.Queue[_W | None]", item: _W, run: Callable[[_W], None]) -> None:
        if self.synchronous:
            run(item)
        else:
            work.put(item)

    def _enqueue_job(self, job_id: str) -> None:
        """Queue an analysis job behind the ones already waiting (#262)."""
        if self.synchronous:
            self._run_job_safely(job_id)
            return
        with self._analysis_ready:
            self._analysis_pending.append(job_id)
            self._analysis_ready.notify_all()

    def _run_jobs(self) -> None:
        """One analysis worker: run jobs until `close()` stops the workers."""
        while (taken := self._take_job()) is not None:
            job_id, video_id = taken
            try:
                self._run_job_safely(job_id)
            finally:
                with self._analysis_ready:
                    self._analyzing.pop(video_id, None)
                    self._analysis_ready.notify_all()  # a job for this VOD may be waiting

    def _take_job(self) -> tuple[str, str] | None:
        """The oldest queued job whose VOD no worker has in hand, and its VOD; None once stopped.

        Waits while every queued job's VOD is being analyzed, or nothing is queued. Two jobs
        for one VOD (a local file and a download, say) would write the same ingest files, so
        they run one after the other; jobs queued behind them for other VODs go first (#262).
        """
        with self._analysis_ready:
            while not self._analysis_stopped:
                # Every queued job stays in `_jobs` (deleting one is refused), but be safe.
                self._analysis_pending[:] = [
                    job_id for job_id in self._analysis_pending if job_id in self._jobs
                ]
                for index, job_id in enumerate(self._analysis_pending):
                    video_id = self._jobs[job_id].video_id
                    if video_id not in self._analyzing:
                        del self._analysis_pending[index]
                        self._analyzing[video_id] = job_id
                        return job_id, video_id
                self._analysis_ready.wait()
            return None

    def _run_job_safely(self, job_id: str) -> None:
        try:
            self._run_job(job_id)
        except Exception:  # a bug: fail the job, keep the worker alive
            log.exception("job failed job_id=%s", job_id)
            self._fail_job(job_id, ApiError(code="internal_error", message=_INTERNAL))
        finally:
            with self._lock:  # a failed job keeps its last progress (§ 3.4)
                self._estimates.pop(job_id, None)

    def _run_job(self, job_id: str) -> None:
        if self.job_runner == "pipeline":
            self._run_pipeline_job(job_id)
            return
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return
            scenario = mock.scenario_for(record.video_id)
            # A job with its own video file converts its audio rather than downloading it.
            local_audio = self._has_local_source(record)
            range_error = mock.range_failure(record.video_id, record.options)
            if range_error is not None:  # the worker's check of § 3.5, which the mock can make
                scenario = mock.Scenario(error=range_error, fail_at_stage=1)
            now = self.clock()
            record.state = "running"
            # Never running without progress (§ 3.4); the mock estimates the rest (#259).
            record.progress = mock.mock_stage_progress(1, self.step_s)
            record.times.started_at = record.times.updated_at = now
            self._persist_job(record)
        for index in range(1, len(mock.JOB_STAGES) + 1):
            # The audio stage reports a made-up measured fraction as it goes (§ 3.4, #302),
            # unless the scenario fails there (`9000000005`, whose progress has none, § 11) or
            # the job converts its own file's audio, which pipeline mode doesn't measure.
            fractions: tuple[float | None, ...] = (
                mock.MOCK_AUDIO_FRACTIONS
                if index == mock.AUDIO_STAGE_INDEX
                and scenario.fail_at_stage != index
                and not local_audio
                else (None,)
            )
            for part, fraction in enumerate(fractions):
                if index > 1 or part > 0:
                    with self._lock:
                        record = self._jobs.get(job_id)
                        if record is None:
                            return
                        record.progress = mock.mock_stage_progress(
                            index, self.step_s, fraction, local_audio=local_audio
                        )
                        record.times.updated_at = self.clock()
                        self._persist_job(record)
                if len(fractions) == 1:
                    self._sleep()
                else:
                    self._sleep_part(1.0 / len(fractions))
            if scenario.error is not None and index == scenario.fail_at_stage:
                with self._lock:
                    record = self._jobs.get(job_id)
                    if record is None:
                        return
                    record.warnings = scenario.warnings
                self._fail_job(job_id, scenario.error)
                return
        assert scenario.result is not None
        now = self.clock()
        final_result = scenario.result.model_copy(update={"generated_at": now})
        result_file = self.output_dir / "analysis" / f"{job_id}.json"
        write_result_json(result_file, final_result)
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return
            record.result = final_result
            record.result_path = result_file
            record.title = final_result.vod.title
            record.broadcaster_id = final_result.vod.broadcaster_id
            record.broadcaster_display_name = final_result.vod.broadcaster_display_name
            record.duration_s = final_result.vod.duration_s
            record.candidate_count = len(final_result.candidates)
            record.warnings = scenario.warnings
            record.state = "done"
            record.progress = None
            record.queuing_outputs = self._queues_outputs(record)
            record.renders_tracked = True
            record.times.updated_at = record.times.finished_at = now
            self._persist_job(record)
        self._queue_top_exports(job_id)

    def _run_pipeline_job(self, job_id: str) -> None:
        """Run one job through the real analysis, reporting progress as stages begin."""
        assert self.data_dir is not None
        assert self.artifacts_dir is not None
        assert self.lexicon is not None
        assert self.tools_for is not None  # checked in __post_init__ for pipeline mode
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return
            now = self.clock()
            video_id = record.video_id
            options = record.options  # the range and clip length to analyze (#265)
            # Only the user's own file replaces the download (a YouTube video is downloaded by
            # the analysis itself, #376).
            source_file = self._user_video_path_locked(record)
            youtube = is_youtube_video_id(video_id)
            missing_upload = record.upload_id is not None and (
                source_file is None or not source_file.is_file()
            )
            self._estimates[job_id] = JobEstimate(
                started=self.monotonic(),
                vod_s=record.duration_s,
                range_start_s=options.range_start_s,
                range_end_s=options.range_end_s,
                local_audio=source_file is not None,
                youtube=youtube,
            )
            record.state = "running"
            # Never running without progress (§ 3.4).
            record.progress = self._estimated_progress_locked(
                job_id, mock.stage_progress(1, youtube=youtube)
            )
            record.times.started_at = record.times.updated_at = now
            self._persist_job(record)
        if missing_upload:
            self._fail_job(
                job_id,
                ApiError(
                    code="vod_unavailable",
                    message=(
                        "The uploaded video file is missing or can't be opened. Upload the video "
                        "again."
                    ),
                ),
            )
            return

        self._update_estimate_inputs(job_id, video_id, catalog=True)

        def stage(name: str) -> None:
            index = _STAGE_INDEX[name]
            if name == "fetching_clips":  # the VOD's metadata is saved: its length is known
                self._update_estimate_inputs(job_id, video_id, catalog=False)
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None:
                    return
                estimate = self._estimates.get(job_id)
                if estimate is not None:
                    estimate.stage_began(name, self.monotonic())
                # A job with its own video file converts its audio rather than downloading it.
                progress = mock.stage_progress(
                    index, local_audio=source_file is not None, youtube=youtube
                )
                rec.progress = self._estimated_progress_locked(job_id, progress)
                rec.times.updated_at = self.clock()
                self._persist_job(rec)

        persisted_fraction_at = [0.0]

        def stage_fraction(name: str, fraction: float) -> None:
            # A measured share of the current stage: the audio download's (#287) or the chat
            # download's (#333), as it goes.
            now = self.monotonic()
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None or rec.progress is None or rec.progress.stage != name:
                    return
                estimate = self._estimates.get(job_id)
                if estimate is not None:
                    estimate.stage_progress(name, fraction, now)
                progress = rec.progress.model_copy(
                    update={"stage_fraction": min(max(fraction, 0.0), 1.0)}
                )
                rec.progress = self._estimated_progress_locked(job_id, progress)
                rec.times.updated_at = self.clock()
                # Reads come from memory; the database only needs it now and then (a restart
                # fails a running job anyway).
                if now - persisted_fraction_at[0] >= _PERSIST_FRACTION_EVERY_S:
                    persisted_fraction_at[0] = now
                    self._persist_job(rec)

        def warnings(found: Sequence[AnalysisWarning]) -> None:
            with self._lock:  # the job's warnings mean "degradations found so far" (§ 3.5)
                rec = self._jobs.get(job_id)
                if rec is None:
                    return
                rec.warnings = tuple(found)
                rec.times.updated_at = self.clock()
                self._persist_job(rec)

        def broadcaster(channel: Broadcaster) -> None:
            # The Library's channel fields (§ 3.7), where a VOD lookup didn't already fill them.
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None:
                    return
                login = channel.login.strip().lower() or None
                changed = False
                if rec.broadcaster_login is None and login is not None:
                    rec.broadcaster_login = login
                    changed = True
                if rec.profile_image_url is None and channel.profile_image_url:
                    rec.profile_image_url = channel.profile_image_url
                    changed = True
                if changed:
                    rec.times.updated_at = self.clock()
                    self._persist_job(rec)

        tools = self.tools_for()
        if tools.stop is None:
            tools = replace(tools, stop=self.download_stop)
        log.info("pipeline job start job_id=%s video_id=%s", job_id, video_id)
        try:
            if not is_youtube_video_id(video_id):
                self._fill_vod_from_twitch(job_id, video_id, tools.helix)
            ai_helper = self.ai_helper_config()
            # Passed only when on, so an analysis without it is called exactly as before.
            extra: dict[str, Any] = {} if ai_helper is None else {"ai_helper": ai_helper}
            result = self.analyze(
                video_id,
                data_dir=self.data_dir,
                artifacts_dir=self.artifacts_dir,
                tools=tools,
                lexicon=self.lexicon,
                video_file=source_file,
                baseline=self.baseline,
                clock=self.clock,
                on_stage=stage,
                on_warnings=warnings,
                range_start_s=options.range_start_s,
                range_end_s=options.range_end_s,
                clip_length=options.clip_length,
                clip_count=options.clip_count,
                on_broadcaster=broadcaster,
                on_stage_fraction=stage_fraction,
                **extra,
            )
        except AnalyzeError as exc:  # the analysis failed with a § 3.5 code
            self._fail_job(job_id, ApiError(code=exc.code, message=exc.message))
            return
        finally:
            if tools.helix is not None:
                tools.helix.close()
        result_file = self.output_dir / "analysis" / f"{job_id}.json"
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            result = _result_with_clip_count(result, rec.options.clip_count)
            write_result_json(result_file, result)
            now = self.clock()
            rec.result = result
            rec.result_path = result_file
            rec.title = result.vod.title
            rec.broadcaster_id = result.vod.broadcaster_id
            rec.broadcaster_display_name = result.vod.broadcaster_display_name
            rec.duration_s = result.vod.duration_s
            rec.candidate_count = len(result.candidates)
            rec.warnings = result.warnings
            rec.state = "done"
            rec.progress = None
            rec.queuing_outputs = self._queues_outputs(rec)
            rec.renders_tracked = True
            rec.times.updated_at = rec.times.finished_at = now
            self._persist_job(rec)
        log.info(
            "pipeline job done job_id=%s video_id=%s candidates=%d warnings=%d",
            job_id,
            video_id,
            len(result.candidates),
            len(result.warnings),
        )
        self._queue_top_exports(job_id)

    def _fill_vod_from_twitch(self, job_id: str, video_id: str, helix: HelixClient | None) -> None:
        """Give a job that started without a VOD lookup its title, length and thumbnail (#302).

        A job created right after a lookup or a channel listing already has them (§ 3.10);
        one created from a bare link (an API client, a reload after a restart) doesn't, and the
        VOD's saved metadata has no thumbnail. One Get Videos call fills what's missing, and the
        VOD's length starts the progress estimate. Best effort: a failure is logged, and the
        analysis reports a VOD Twitch doesn't have by itself (§ 3.5).
        """
        if helix is None:
            return
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None or record.thumbnail_url is not None:
                return
        try:
            (vod,) = helix.get_videos([video_id])
        except Exception as exc:  # the analysis makes the same call and reports what it means
            log.info("vod details for the library unavailable job_id=%s error=%r", job_id, exc)
            return
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return
            changed = False
            for name, value in (
                ("title", vod.title),
                ("broadcaster_id", vod.broadcaster_id),
                ("duration_s", vod.duration_s if vod.duration_s > 0 else None),
                ("thumbnail_url", resolve_thumbnail_url(vod.thumbnail_url)),
            ):
                if value is not None and getattr(record, name) is None:
                    setattr(record, name, value)
                    changed = True
            estimate = self._estimates.get(job_id)
            if estimate is not None and estimate.vod_s is None and vod.duration_s > 0:
                estimate.vod_s = vod.duration_s
            if changed:
                record.times.updated_at = self.clock()
                self._persist_job(record)

    def _update_estimate_inputs(self, job_id: str, video_id: str, *, catalog: bool) -> None:
        """Tell a running job's estimate what the data directory knows about its VOD (#262).

        The VOD's length, from its saved metadata, unless a recent lookup already gave it; and
        with `catalog`, the stages ingest will pass over because they're done. Read outside the
        service lock (the tables have their own); a table that can't be read only costs the
        estimate.
        """
        assert self.data_dir is not None
        with self._lock:
            estimate = self._estimates.get(job_id)
            if estimate is None:
                return
            need_length = estimate.vod_s is None
            local_audio = estimate.local_audio
        vod_s: float | None = None
        cached: frozenset[str] | None = None
        try:
            if need_length:
                vod = read_vod(self.data_dir, video_id)
                if vod is not None and vod.duration_s > 0:
                    vod_s = vod.duration_s
            if catalog:
                entries = read_catalog(self.data_dir)
                cached = cached_stages(entries, video_id, local_audio=local_audio)
        except Exception as exc:  # the estimate is a nicety; the analysis reads them again
            log.warning("progress estimate inputs unreadable job_id=%s error=%r", job_id, exc)
        with self._lock:
            estimate = self._estimates.get(job_id)
            if estimate is None:
                return
            if vod_s is not None and estimate.vod_s is None:
                estimate.vod_s = vod_s
            if cached is not None:
                estimate.cached = cached

    def _queue_top_exports(self, job_id: str) -> None:
        """Queue a finished job's automatic outputs on the render workers (§ 6.1a, #187, #268)."""
        try:
            self._queue_automatic_outputs(job_id)
        finally:
            self._outputs_queued(job_id)

    def _queues_outputs(self, record: _JobRecord) -> bool:
        """Whether a job turning done will queue automatic renders (its `queuing_outputs`)."""
        outputs = record.options.outputs
        return self.auto_export_top > 0 and (outputs.clips or outputs.highlights)

    def _outputs_queued(self, job_id: str) -> None:
        """A job's automatic renders are queued: its `automatic_renders.total` is known now."""
        with self._lock:
            record = self._jobs.get(job_id)
            if record is not None:
                record.queuing_outputs = False
        self._schedule_settle(job_id)  # at once, when they all finished while being queued

    def _queue_automatic_outputs(
        self, job_id: str, *, clips: bool | None = None, highlights: bool | None = None
    ) -> None:
        """Render a finished job's automatic outputs: its top clips and its highlights video.

        `clips` and `highlights` default to the job's `options.outputs`; a reuse that adds an
        output to a finished job (§ 3.1) passes only the one it added. Each request is exactly
        the one the results page sends by default (`_default_export_requests`,
        `_default_highlights_request`), so when the page opens, `create_export` and
        `create_highlights` return these renders instead of starting new ones (§ 6.1, § 7.1).
        The highlights video is queued after the clips, so it renders after them. Never
        raises: the job is done whatever happens here.
        """
        if self.auto_export_top <= 0:
            return
        try:
            with self._lock:
                record = self._jobs.get(job_id)
                if record is None:
                    return
                outputs = record.options.outputs
                if (outputs.clips if clips is None else clips) and not record.renders_settled:
                    # Its clips are settled once they've all finished (#313).
                    record.renders_settled = False
                    self._persist_job(record)
            if outputs.clips if clips is None else clips:
                for request, note in self._default_export_requests(job_id):
                    try:
                        self.create_export(request, auto=True, layout_note=note)
                    except ApiException as exc:
                        log.info(
                            "auto export skipped job_id=%s candidate_id=%s code=%s",
                            job_id,
                            request.candidate_id,
                            exc.error.code,
                        )
            if outputs.highlights if highlights is None else highlights:
                reel = self._default_highlights_request(job_id)
                if reel is not None:
                    try:
                        self.create_highlights(reel, auto=True)
                    except ApiException as exc:
                        log.info(
                            "auto highlights skipped job_id=%s code=%s", job_id, exc.error.code
                        )
            self._drop_waiting_auto_renders(job_id)
            if not self.synchronous:
                self._ahead_queue.put(job_id)
        except Exception:  # a bug here must not fail the finished job
            log.exception("auto outputs failed job_id=%s", job_id)

    def _drop_waiting_auto_renders(self, job_id: str) -> None:
        """Drop the waiting automatic renders nobody needs (#187, #268).

        Those are the ones `job_id`'s clip count hides now (it was lowered while they waited)
        and the oldest beyond `max_queued_auto_exports`, so a bulk channel queue renders the
        jobs that finished last instead of scheduling hundreds of clips. Exports and highlights
        videos count alike. A dropped render never started: its record is removed, and the
        results page renders it again when it's opened (the highlights dialog when it's asked
        for).
        """
        with self._lock:
            waiting = [r for r in self._renders.values() if r.auto and r.state == "queued"]
            job = self._jobs.get(job_id)
            shown = (
                {r.render_id for r in self._visible_renders_locked(job)} if job is not None else ()
            )
            hidden = [r for r in waiting if r.job_id == job_id and r.render_id not in shown]
            kept = [r for r in waiting if r not in hidden]  # creation order
            excess = max(len(kept) - max(self.max_queued_auto_exports, 0), 0)
            removed = [*hidden, *kept[:excess]]
            if not removed:
                return
            dropped = [record.render_id for record in removed]
            jobs = sorted({record.job_id for record in removed})
            for render_id in dropped:
                self._renders.pop(render_id, None)
            self._store.delete_renders(dropped)
        log.info("dropped %d waiting auto renders", len(dropped))
        for job_id in jobs:
            # A job whose last waiting clips were dropped settles now (#313), and a clip whose
            # replacement was dropped stands: its copy is held no longer.
            self._schedule_settle(job_id)
            self._release_held_copies(job_id)

    def _automatic_captions(self, options: JobOptions) -> "_AutoCaptions":
        """A job's automatic captions, caption style and options (§ 6.1a).

        Captions are on unless the job turned them off, when the server can caption (`null` and
        `true` both mean "on when available"). The style and the caption options count only with
        captions on; a style this server no longer lists falls back to the default (classic,
        sent as `null`), which the result says.
        """
        captions = options.captions is not False and self.captions_available
        if not captions:
            return _AutoCaptions(False, None, False, None)
        style = options.caption_style
        if style is not None and style not in self.caption_styles:
            return _AutoCaptions(True, None, True, options.caption_options)
        return _AutoCaptions(True, style, False, options.caption_options)

    def _default_export_requests(self, job_id: str) -> list[tuple[CreateExportRequest, str | None]]:
        """The results page's default export request for each of a job's top candidates (§ 6.1a).

        The job's `layout` when the candidate's export offers it, else `center_crop` (or
        `configured_region` if `center_crop` isn't offered); its captions and caption style as
        `_automatic_captions` says; the candidate's own `start_s` and `end_s`. Candidates the
        page wouldn't export (media unavailable, too long, no layout) are skipped. Each request
        comes with the `layout_note` to save on its render when the job's layout or caption
        style fell back, else None.
        """
        requests: list[tuple[CreateExportRequest, str | None]] = []
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None or not self._result_available(record) or record.result is None:
                return requests
            options = record.options
            limit = _effective_clip_count(options, record.result, self.auto_export_top)
        auto_captions = self._automatic_captions(options)
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None or record.result is None:
                return requests
            for candidate in record.result.candidates[:limit]:
                export = self._media_for(record, candidate).export
                if export.status != "available":
                    continue
                layout = _automatic_layout(options.layout, export.layouts)
                if layout is None:
                    continue
                duration_s = candidate.end_s - candidate.start_s
                if export.max_duration_s is not None and duration_s > export.max_duration_s:
                    continue
                layout_fell_back = options.layout is not None and layout != options.layout
                requests.append(
                    (
                        CreateExportRequest(
                            job_id=job_id,
                            candidate_id=candidate.candidate_id,
                            start_s=candidate.start_s,
                            end_s=candidate.end_s,
                            layout=layout,
                            captions=auto_captions.captions,
                            caption_style=auto_captions.style,
                            caption_options=auto_captions.options,
                        ),
                        _fallback_note(
                            layout=layout_fell_back, caption_style=auto_captions.style_fell_back
                        ),
                    )
                )
        return requests

    def _default_highlights_request(self, job_id: str) -> CreateHighlightsRequest | None:
        """The highlights dialog's default request for a job (§ 6.1a, § 7.1); None if empty.

        The top candidates the clips use (the job's resolved clip count, falling back to
        `auto_export_top`, skipping any whose export isn't available or whose own bounds aren't
        exportable), each with its own `start_s` and `end_s`, in stream order, with the job's
        captions and caption style; moments that would take it past the 15-minute limit are left
        out, lowest ranked first.
        """
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None or not self._result_available(record) or record.result is None:
                return None
            options = record.options
            limit = _effective_clip_count(options, record.result, self.auto_export_top)
        auto_captions = self._automatic_captions(options)
        segments: list[HighlightsSegment] = []
        total_s = 0.0
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None or record.result is None:
                return None
            for candidate in record.result.candidates[:limit]:
                export = self._media_for(record, candidate).export
                if export.status != "available" or not _within(
                    export, candidate.start_s, candidate.end_s
                ):
                    continue
                duration_s = candidate.end_s - candidate.start_s
                if (
                    total_s + duration_s > MAX_HIGHLIGHTS_DURATION_S
                    or len(segments) == MAX_HIGHLIGHTS_SEGMENTS
                ):
                    continue
                total_s += duration_s
                segments.append(
                    HighlightsSegment(
                        candidate_id=candidate.candidate_id,
                        start_s=candidate.start_s,
                        end_s=candidate.end_s,
                    )
                )
        if not segments:
            return None
        return CreateHighlightsRequest(
            job_id=job_id,
            segments=segments,
            order="chronological",
            captions=auto_captions.captions,
            caption_style=auto_captions.style,
            caption_options=auto_captions.options,
        )

    def _fail_job(self, job_id: str, error: ApiError) -> None:
        with self._lock:
            record = self._jobs.get(job_id)
            if record is None:
                return
            now = self.clock()
            record.state = "failed"
            record.error = error
            record.times.updated_at = record.times.finished_at = now
            try:
                self._persist_job(record)
            except (sqlite3.Error, OSError):
                log.exception("couldn't persist failed job state job_id=%s", job_id)

    def _enqueue_render(self, render_id: str, *, auto: bool = False) -> None:
        """Queue a render: user work before automatic exports, else first in, first out."""
        priority = _AUTO_PRIORITY if auto else _USER_PRIORITY
        if self.synchronous:
            self._run_render_safely(render_id)
        else:
            self._render_queue.put((priority, next(self._render_seq), render_id))

    def _run_renders(self) -> None:
        while (render_id := self._render_queue.get()[2]) is not None:
            self._run_render_safely(render_id)

    def _run_copies(self) -> None:
        with self._lock:
            folder = self._output_folder
        if folder is not None:  # partial copies a crash or power loss left behind
            remove_stale_partials(folder)
        while (item := self._copy_queue.get()) is not None:
            self._run_copy_safely(item)

    def _run_copy_safely(self, item: tuple[str, Path]) -> None:
        """Copy a finished render into the output folder it finished under; never raises."""
        with self._lock:
            self._active_copies += 1
        try:
            self._copy_render(item)
        finally:
            with self._lock:
                self._active_copies -= 1

    def _copy_render(self, item: tuple[str, Path]) -> None:
        """Copy a finished render into the output folder it finished under; never raises."""
        render_id, folder = item
        with self._lock:
            record = self._renders.get(render_id)
            if self._output_folder != folder:
                if record is not None:
                    self._clear_copy_pending_locked(record)
                return  # cleared or changed since the render finished: the copy is dropped
            if (
                record is None
                or record.state != "done"
                or record.file is None
                or record.superseded_by is not None
            ):
                if record is not None:
                    self._clear_copy_pending_locked(record)
                return  # deleted, replaced or unfinished before the copy started
            source, kind = record.file, record.kind
            filename = self._render_filename(record)
            replaced = self._renders.get(record.supersedes) if record.supersedes else None
            if replaced is not None and replaced.superseded_by != record.render_id:
                replaced = None
            # A clip rendered again (#313) saves its copy over the clip's earlier one.
            replacing = None if replaced is None else replaced.copied_to
        copied: Path | None = None
        message: str | None = None
        try:
            copied = copy_into_folder(
                source, folder, filename, stop=self._copy_stop, replacing=replacing
            )
            log.info("copied render id=%s to %s", render_id, copied)
        except CopyCancelled:
            log.info("stopped copying render id=%s: the server is shutting down", render_id)
            return
        except OutputFolderError as exc:
            log.warning("couldn't copy render id=%s into %s: %s", render_id, folder, exc.reason)
            message = _COPY_FOLDER_GONE if exc.reason == "not_creatable" else exc.message
        except FileNotFoundError:  # the folder was checked first, so this is the render's file
            log.warning("couldn't copy render id=%s: its file %s is gone", render_id, source)
            message = _COPY_SOURCE_GONE
        except OSError as exc:
            log.warning("couldn't copy render id=%s into %s: %s", render_id, folder, exc)
            message = _COPY_FAILED
        except Exception:  # a bug: report it, keep the worker alive
            log.exception("copying render id=%s failed", render_id)
            message = _COPY_FAILED
        with self._lock:
            if self._renders.get(render_id) is record:
                record.copy_pending = False
                saved = [record]
                if copied is not None:
                    record.copied_to = copied
                    if replaced is not None and replaced.copied_to == copied:
                        replaced.copied_to = None  # that file is this render's copy now
                        saved.append(replaced)
                for each in saved:
                    try:
                        self._persist_render(each)
                    except (sqlite3.Error, OSError):
                        log.exception("couldn't persist the copy of render id=%s", each.render_id)
            self._last_copy = OutputCopy(
                render_id=render_id,
                kind=kind,
                state="copied" if copied is not None else "failed",
                filename=copied.name if copied is not None else None,
                message=message,
                finished_at=self.clock(),
            )

    def _run_fetches(self) -> None:
        while (item := self._fetch_queue.get()) is not None:
            self._run_fetch_item_safely(item)

    def _run_fetches_ahead(self) -> None:
        while (job_id := self._ahead_queue.get()) is not None:
            try:
                self._fetch_ahead(job_id)
            except Exception:  # a bug: the renders download what they need themselves
                log.exception("fetching footage ahead failed job_id=%s", job_id)

    def _fetch_ahead(self, job_id: str) -> None:
        """Download the footage of a job's waiting automatic clips while earlier ones render.

        A render without it downloads its own first, with the CPU idle meanwhile. One clip at a
        time, in render order, and only while its render still waits, so a dropped clip or a
        deleted job downloads nothing more. The segment is the one the render would fetch and is
        recorded as if the clip's preview had asked for it (`_run_fetch`); a render that comes to
        a clip being fetched waits for it (`_fetch_coordinated`), and one whose fetch failed
        tries again itself. That failure is forgotten: nobody asked for the preview yet, so the
        page that opens it fetches it instead of saying it failed.

        It waits while the renders themselves download as many segments as there are render
        workers: on a slow connection, one more at once would push them all past their time limit.
        """
        tried: set[str] = set()
        while not self.download_stop.wait(_FETCH_AHEAD_PAUSE_S):
            with self._lock:
                record = self._jobs.get(job_id)
                if (
                    record is None
                    or job_id in self._deleting
                    or self.segment_fetcher is None
                    or not self._needs_segment(record)
                ):
                    return
                renders = [r for r in self._renders.values() if r.auto and r.kind == "export"]
                running = sum(r.state == "running" for r in self._renders.values())
                waiting = [r for r in renders if r.state == "queued"]
                # Free render workers are about to take the first ones and fetch those.
                free = max(self.render_workers - running, 0)
                ahead = [
                    r.request.candidate_id
                    for r in waiting[free:]
                    if r.job_id == job_id and r.request is not None
                ]
                missing = next(
                    (c for c in ahead if c not in tried and (job_id, c) not in self._segments), None
                )
                if missing is None:
                    return
                if free + len(self._fetching) >= self.render_workers:
                    continue
                work = self._start_media_work_locked(record, self._candidate(record, missing))
            if work is None:
                return
            self._run_fetch_item_safely(work)
            tried.add(missing)
            with self._lock:
                state = self._segments.get((job_id, missing))
                if state is not None and (state.status, state.reason) == ("failed", "fetch_failed"):
                    del self._segments[(job_id, missing)]

    def _run_fetch_item_safely(self, item: _FetchWork) -> None:
        with self._lock:
            self._active_fetches += 1
        try:
            self._run_fetch_item(item)
        finally:
            with self._lock:
                self._active_fetches -= 1

    def _run_fetch_item(self, item: _FetchWork) -> None:
        if item[0] == "framing":
            key = item[1]
            try:
                self._find_framing(key)
            except Exception:  # a bug: fail the framing, keep the worker alive
                log.exception("framing failed job_id=%s candidate_id=%s", *key[:2])
                with self._lock:
                    state = self._framings.get(key)
                    if state is not None and state.status == "preparing":
                        self._framings[key] = replace(state, status="failed")
            return
        if item[0] == "clip_filmstrip":
            self._build_clip_filmstrip(item[1])
            return
        if item[0] == "filmstrip":
            key = (item[1], item[2], item[3])
            try:
                self._build_filmstrip(key)
            except Exception:  # a bug: fail the filmstrip, keep the worker alive
                log.exception("filmstrip failed source=%s", key[0])
                with self._lock:
                    state = self._filmstrips.get(key)
                    if state is not None and state.status != "ready":
                        self._remember_filmstrip_locked(key, replace(state, status="failed"))
            return
        if item[0] == "file":
            job_id = item[1]
            try:
                self._prepare_file_media(job_id)
            except Exception:  # a bug: fail preview preparation, keep the worker alive
                log.exception("preview preparation failed job_id=%s", job_id)
                with self._lock:
                    current = self._file_media.get(job_id)
                    if current is None or current.status != "ready":
                        self._file_media[job_id] = _FileMediaState("failed")
            return
        if item[0] == "segment_preview":
            key = (item[1], item[2])
            try:
                self._retry_segment_preview(*key)
            except Exception:
                log.exception("segment preview retry failed job_id=%s", key[0])
                with self._lock:
                    state = self._segments.get(key)
                    if state is not None and state.media_id is None:
                        self._segments[key] = replace(
                            state, preview_preparing=False, preview_failed=True
                        )
            return
        key = (item[1], item[2])
        try:
            self._run_fetch(*key)
        except Exception:  # a bug: fail the segment's fetch, keep the worker alive
            log.exception("segment fetch failed job_id=%s", key[0])
            with self._lock:
                state = self._segments.get(key)
                if state is not None and state.status != "ready":
                    self._segments[key] = replace(state, status="failed", reason="fetch_failed")

    def _build_clip_filmstrip(self, key: str) -> None:
        """Build one clip timeline sprite on the fetch worker (#269).

        The sprite is read from the preview file, which for a downloaded segment is usually the
        segment itself, so the file is leased like a render's input: a short-segment
        invalidation (`_invalidate_short_segment`) waits until FFmpeg is done with it.
        """
        source = self._timeline_filmstrips.source(key)
        if source is None:
            return
        with self._lock:
            self._active_segment_paths[source] += 1
        try:
            self._timeline_filmstrips.build(key)
        except Exception:  # a bug: fail the filmstrip, keep the worker alive
            log.exception("filmstrip failed key=%s", key)
            self._timeline_filmstrips.fail(key)
        finally:
            self._release_segment_path(source)

    def _retry_segment_preview(self, job_id: str, candidate_id: str) -> None:
        """Retry preparing a browser-playable preview from an already downloaded segment."""
        key = (job_id, candidate_id)
        with self._lock:
            state = self._segments.get(key)
            if (
                state is None
                or state.status != "ready"
                or state.media_id is not None
                or state.path is None
                or not state.path.is_file()
                or state.begin_s is None
                or state.end_s is None
            ):
                return
            segment = VideoSegment(state.path, state.begin_s, state.end_s)
            self._active_segment_paths[segment.path] += 1
        try:
            self._sleep()
            media_id, coverage = self._register_segment_media(segment)
            with self._lock:
                current = self._segments.get(key)
                if current is None or current.status != "ready" or current.media_id is not None:
                    return
                self._segments[key] = replace(
                    current,
                    media_id=media_id,
                    preview_coverage=coverage,
                    preview_preparing=False,
                    preview_failed=media_id is None,
                )
        finally:
            self._release_segment_path(segment.path)

    def _run_fetch(self, job_id: str, candidate_id: str) -> None:
        """Download one candidate's video segment in the background and record it (#46)."""
        assert self.segment_fetcher is not None  # pipeline mode validates it
        with self._lock:
            job = self._jobs[job_id]
            candidate = self._candidate(job, candidate_id)
            state = self._segments[(job_id, candidate_id)]
            video_id, begin, end = job.video_id, state.planned_begin_s, state.planned_end_s
        self._sleep()
        log.info(
            "fetching video segment job_id=%s video_id=%s range=%.0f-%.0f",
            job_id,
            video_id,
            begin,
            end,
        )
        try:
            segment = self._fetch_coordinated(
                video_id,
                begin,
                end,
                need_begin_s=candidate.start_s,
                need_end_s=candidate.end_s,
                lease_path=True,
            )
        except InsufficientDiskSpaceError as exc:
            log.warning("video segment failed job_id=%s: %s", job_id, exc.message)
            self._store_segment(
                job,
                candidate,
                replace(state, status="failed", reason="fetch_failed", message=exc.message),
            )
            with self._lock:
                self._fetches_done += 1
            return
        except Exception as exc:  # the downloader's typed errors (§ 5.2 reasons)
            reason, preview_message, _ = self._segment_failure(video_id, exc)
            log.warning("video segment failed job_id=%s reason=%s: %s", job_id, reason, exc)
            self._store_segment(
                job,
                candidate,
                replace(
                    state,
                    status="failed",
                    reason=reason,
                    message=preview_message if reason == "fetch_failed" else None,
                ),
            )
            with self._lock:
                self._fetches_done += 1
            return
        try:
            media_id, coverage = self._register_segment_media(segment)
            self._store_segment(
                job,
                candidate,
                _SegmentState(
                    "ready",
                    planned_begin_s=state.planned_begin_s,
                    planned_end_s=state.planned_end_s,
                    path=segment.path,
                    begin_s=segment.begin_s,
                    end_s=segment.end_s,
                    media_id=media_id,
                    preview_coverage=coverage,
                    preview_failed=media_id is None,
                ),
                fail_if_short=True,
            )
        finally:
            self._release_segment_path(segment.path)
        with self._lock:
            self._fetches_done += 1
        log.info(
            "video segment ready job_id=%s video_id=%s range=%.0f-%.0f path=%s",
            job_id,
            video_id,
            begin,
            end,
            segment.path,
        )

    def _invalidate_short_segment(self, path: Path) -> None:
        """Remove a short downloaded segment from the cache slot so retries fetch fresh.

        If an active render or preview preparation is currently reading `path`, defer
        invalidation until it finishes so FFmpeg never loses its input file mid-operation. If
        another candidate's ready preview still points at `path`, relocate it to a detached
        sibling (ignored by `download_video_segment`'s cache lookup) and update both ready
        segment records and published `_media` URLs atomically so existing previews and exports
        keep working while retries download fresh footage. Detached files are reclaimed on
        `close()`.
        """
        with self._lock:
            if self._active_segment_paths.get(path, 0) > 0:
                self._pending_invalidations.add(path)
                return
            ready_keys = [
                key
                for key, state in self._segments.items()
                if state.status == "ready" and state.path == path
            ]
            media_ids = [mid for mid, media_path in self._media.items() if media_path == path]
            if ready_keys or media_ids:
                if path.exists():
                    detached = path.with_name(
                        f"{path.stem}.pinned-{secrets.token_hex(4)}{path.suffix}"
                    )
                    try:
                        # Not retried (fsutil, #246): it runs under the service lock, and a
                        # refused detach is logged and leaves the segment where it is.
                        path.replace(detached)
                    except OSError as exc:
                        log.warning(
                            "couldn't detach short video segment path=%s: %s",
                            path,
                            exc,
                        )
                    else:
                        self._detached_segments.append(detached)
                        for key in ready_keys:
                            self._segments[key] = replace(self._segments[key], path=detached)
                        for mid in media_ids:
                            self._media[mid] = detached
                return
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                log.warning("couldn't remove short video segment path=%s: %s", path, exc)

    def _release_segment_path(self, path: Path | None) -> None:
        """Release a lease on a downloaded segment and run any deferred invalidation."""
        if path is None:
            return
        with self._lock:
            remaining = self._active_segment_paths.get(path, 0) - 1
            if remaining > 0:
                self._active_segment_paths[path] = remaining
                return
            self._active_segment_paths.pop(path, None)
            should_invalidate = path in self._pending_invalidations
            self._pending_invalidations.discard(path)
        if should_invalidate:
            self._invalidate_short_segment(path)

    def _fetch_coordinated(
        self,
        video_id: str,
        begin_s: float,
        end_s: float,
        *,
        need_begin_s: float | None = None,
        need_end_s: float | None = None,
        end_tolerance_s: float = 0.0,
        lease_path: bool = False,
    ) -> VideoSegment:
        """One fetch per (VOD, range) at a time.

        A caller for a range already in flight waits for it (bounded) and then fetches again,
        which the segment cache serves at once. When `need_begin_s`/`need_end_s` are given, a
        returned file that doesn't cover that interval (within `end_tolerance_s` at the end)
        is invalidated from the cache slot before releasing the range key so waiting or
        retrying callers fetch fresh footage. When `lease_path` is True, a lease is acquired on
        the returned path before releasing the range key so a concurrent fetch cannot remove or
        rename it while the caller prepares previews or renders.

        Raises:
            TimeoutError: A fetch of the same range is taking longer than `FETCH_WAIT_S`.
            DownloadIntegrityError: The returned segment doesn't cover the needed interval.
        """
        assert self.segment_fetcher is not None  # pipeline mode validates it
        # The downloader rounds ranges to whole seconds, and ranges that round together write
        # the same files: coordinate on the rounded key (#46).
        key = (video_id, round(begin_s), round(end_s))
        with self._fetch_done:
            while key in self._fetching:
                if not self._fetch_done.wait(timeout=FETCH_WAIT_S):
                    raise TimeoutError(f"still fetching {video_id} {begin_s:g}-{end_s:g} s")
            self._fetching.add(key)
        try:
            segment = self.segment_fetcher(video_id, begin_s, end_s)
            if (
                need_begin_s is not None
                and need_end_s is not None
                and not (
                    segment.begin_s <= need_begin_s
                    and need_end_s <= segment.end_s + end_tolerance_s
                )
            ):
                self._invalidate_short_segment(segment.path)
                raise DownloadIntegrityError(
                    video_id,
                    f"segment {segment.begin_s:.2f}-{segment.end_s:.2f} s doesn't cover "
                    f"{need_begin_s:.2f}-{need_end_s:.2f} s",
                )
            if lease_path:
                with self._lock:
                    self._active_segment_paths[segment.path] += 1
            return segment
        finally:
            with self._fetch_done:
                self._fetching.discard(key)
                self._fetch_done.notify_all()

    def _fetch_segment(
        self,
        job: _JobRecord,
        begin_s: float,
        end_s: float,
        *,
        lease_path: bool = False,
    ) -> VideoSegment:
        """Fetch a video segment inline, a render's first stage (#46, § 6.3 and § 7.3).

        Raises:
            _MediaUnavailable: The segment couldn't be downloaded, or a fetch of the same range
                is taking longer than `FETCH_WAIT_S`; the reason is the contract's (§ 5.2).
        """
        assert self.segment_fetcher is not None  # pipeline mode validates it
        span = self._segment_span(job, begin_s, end_s)
        try:
            return self._fetch_coordinated(
                job.video_id,
                *span,
                need_begin_s=begin_s,
                need_end_s=end_s,
                end_tolerance_s=_RENDER_END_TOLERANCE_S,
                lease_path=lease_path,
            )
        except InsufficientDiskSpaceError:
            raise
        except Exception as exc:
            reason, _, export_message = self._segment_failure(job.video_id, exc)
            if reason != "source_unavailable":
                log.warning("video segment fetch failed video_id=%s: %s", job.video_id, exc)
            raise _MediaUnavailable(reason, export_message) from None

    def _segment_failure(self, video_id: str, exc: Exception) -> tuple[str, str, str]:
        """`_classify_segment_error`, with the downloader's "Invalid VOD" guess checked.

        TwitchDownloaderCLI says "Invalid VOD, deleted/expired VOD possibly?" whenever Twitch
        answers its video query with empty data, which it did for a while for VODs that exist
        (`VodNotFoundByToolError`). Only Helix saying the VOD is gone makes that
        `source_unavailable`, which the service remembers; anything else is `fetch_failed`, so
        the next preview or "Try again" fetches anew. Call without the service lock.
        """
        if isinstance(exc, VodNotFoundByToolError) and self._vod_gone(video_id):
            return ("source_unavailable", _SOURCE_PREVIEW_UNAVAILABLE, _SOURCE_EXPORT_UNAVAILABLE)
        return _classify_segment_error(exc)

    def _vod_gone(self, video_id: str) -> bool:
        """Whether Helix says `video_id` doesn't exist (one Get Videos call); False if unsure.

        Without Twitch credentials, or when the call fails, the job's own metadata (the VOD was
        a public archive when it was analyzed) is the best evidence there is: not gone.
        """
        if self.tools_for is None:
            return False
        helix: HelixClient | None = None
        try:
            helix = self.tools_for().helix
            if helix is None:
                return False
            helix.get_videos([video_id])
        except TwitchNotFoundError:
            log.warning("helix confirms the vod is gone video_id=%s", video_id)
            return True
        except Exception as exc:  # unsure: treat the download as failed, not the VOD as gone
            log.info("helix check of a failed video download failed video_id=%s: %r", video_id, exc)
            return False
        finally:
            if helix is not None:
                helix.close()
        log.info("helix still lists the vod after a failed video download video_id=%s", video_id)
        return False

    def _store_segment(
        self,
        job: _JobRecord,
        candidate: Candidate,
        new: _SegmentState,
        *,
        fail_if_short: bool = False,
    ) -> None:
        """Record a candidate's segment state, never letting it regress (#46).

        A `failed` fetch never overwrites usable media (a render may have installed a segment
        while the preview's own fetch failed), a `ready` segment never replaces one that
        already covers the candidate as well or better, and a segment that doesn't cover the
        candidate's own bounds never becomes its preview at all. When `fail_if_short` is set,
        a short `ready` segment turns into a retryable `fetch_failed` state (unless usable
        media is already present) and its file is invalidated rather than leaving `preparing`
        stuck forever.
        """
        key = (job.job_id, candidate.candidate_id)
        short_path: Path | None = None
        stale_playable: Path | None = None
        with self._lock:
            current = self._segments.get(key)
            if new.status == "ready":
                if (
                    new.begin_s is None
                    or new.end_s is None
                    or not new.begin_s <= candidate.start_s
                    or not candidate.end_s <= new.end_s
                ):
                    if not fail_if_short:
                        return  # the render's narrow span: keep the preview's own coverage
                    short_path = new.path
                    if new.media_id is not None:
                        stale_playable = self._media.pop(new.media_id, None)
                    if current is None or current.status != "ready":
                        self._segments[key] = _SegmentState(
                            "failed",
                            planned_begin_s=new.planned_begin_s,
                            planned_end_s=new.planned_end_s,
                            reason="fetch_failed",
                        )
                elif (
                    current is not None
                    and current.status == "ready"
                    and current.path is not None
                    and current.path.is_file()
                    and current.begin_s is not None
                    and current.end_s is not None
                    and current.begin_s <= new.begin_s
                    and new.end_s <= current.end_s
                ):
                    return  # no better than what is already served
                else:
                    self._segments[key] = new
            elif (
                new.status == "failed"
                and current is not None
                and (
                    current.status == "ready"
                    or (
                        current.status == "failed"
                        and current.reason == "source_unavailable"
                        and new.reason != "source_unavailable"
                    )
                )
            ):
                return  # usable media beats a late failure; permanent refusals beat retryable ones
            else:
                self._segments[key] = new
        if short_path is not None:
            self._invalidate_short_segment(short_path)
        if stale_playable is not None and stale_playable != short_path:
            with contextlib.suppress(OSError):
                stale_playable.unlink(missing_ok=True)

    def _register_segment_media(self, segment: VideoSegment) -> tuple[str | None, Interval | None]:
        """Return the playable media ID and usable VOD coverage, or two Nones on failure.

        When preparation fails the preview reports unavailable instead of serving unverified
        bytes, while exports keep cutting the original segment.
        """
        media_id = new_id("med")
        target = self.output_dir / "media" / f"{media_id}.mp4"
        with self._lock:
            self._media_preparing.add(target)
        try:
            playable, coverage = _prepare_preview(
                segment.path, target, origin_s=segment.begin_s, max_end_s=segment.end_s
            )
        except Exception as exc:
            log.warning("segment preview preparation failed: %s", exc)
            with self._lock:
                self._media_preparing.discard(target)
            return None, None
        except BaseException:
            with self._lock:
                self._media_preparing.discard(target)
            raise
        with self._lock:
            self._media_preparing.discard(target)
            self._media[media_id] = playable
        return media_id, coverage

    def _segment_for_render(
        self,
        job: _JobRecord,
        candidate: Candidate,
        begin_needed_s: float,
        end_needed_s: float,
        *,
        lease_path: bool = False,
    ) -> VideoSegment:
        """The segment a render cuts from.

        The candidate's own segment if it covers the trim; else a fresh fetch. A fetched span
        that covers the candidate also becomes its preview segment (#46); a narrower one (a
        trim far inside the candidate) never shrinks the preview's coverage.
        """
        key = (job.job_id, candidate.candidate_id)
        with self._lock:
            state = self._segments.get(key)
            if (
                state is not None
                and state.status == "ready"
                and state.path is not None
                and state.path.is_file()
                and state.begin_s is not None
                and state.end_s is not None
                and state.begin_s <= begin_needed_s
                and end_needed_s <= state.end_s + _RENDER_END_TOLERANCE_S
            ):
                if lease_path:
                    self._active_segment_paths[state.path] += 1
                return VideoSegment(state.path, state.begin_s, state.end_s)
        if state is not None and state.status == "failed" and state.reason == "source_unavailable":
            raise _MediaUnavailable(state.reason, _SOURCE_EXPORT_UNAVAILABLE)
        try:
            segment = self._fetch_segment(job, begin_needed_s, end_needed_s, lease_path=lease_path)
        except _MediaUnavailable as exc:
            if exc.reason == "source_unavailable":
                span = self._segment_span(job, candidate.start_s, candidate.end_s)
                self._store_segment(
                    job,
                    candidate,
                    _SegmentState("failed", *span, reason="source_unavailable"),
                )
            raise
        try:
            if segment.begin_s <= candidate.start_s and candidate.end_s <= segment.end_s:
                media_id, coverage = self._register_segment_media(segment)
                self._store_segment(
                    job,
                    candidate,
                    _SegmentState(
                        "ready",
                        planned_begin_s=segment.begin_s,
                        planned_end_s=segment.end_s,
                        path=segment.path,
                        begin_s=segment.begin_s,
                        end_s=segment.end_s,
                        media_id=media_id,
                        preview_coverage=coverage,
                        preview_failed=media_id is None,
                    ),
                )
        except Exception:
            if lease_path:
                self._release_segment_path(segment.path)
            raise
        return segment

    def _render_source(
        self, job: _JobRecord, candidate: Candidate, begin_needed_s: float, end_needed_s: float
    ) -> tuple[Path, float, Path | None]:
        """The file a render cuts from, its VOD time at file time 0, and any leased path (#46).

        The job's `video_path` is read directly; a mock-scenario job serves the sample; a
        pipeline job without a file gets a downloaded segment around the needed span with a
        lease that the caller must release via `_release_segment_path`.
        """
        if self._has_local_source(job):
            source = self._source_video_path(job)
            if source is None or not source.is_file():
                raise _MediaUnavailable("local_file_missing", _LOCAL_FILE_MISSING)
            return source, 0.0, None
        if not self._needs_segment(job):
            try:
                return self._sample_preview(), 0.0, None
            except FFmpegError as exc:
                log.warning("sample video unavailable job_id=%s: %s", job.job_id, exc)
                raise _MediaUnavailable("source_unavailable", _SOURCE_EXPORT_UNAVAILABLE) from exc
        segment = self._segment_for_render(
            job, candidate, begin_needed_s, end_needed_s, lease_path=True
        )
        return segment.path, segment.begin_s, segment.path

    def _run_render_safely(self, render_id: str) -> None:
        if render_id.startswith(_SETTLE_PREFIX):
            self._settle_job_safely(render_id.removeprefix(_SETTLE_PREFIX))
            return
        try:
            self._run_render(render_id)
        except Exception:  # a bug: fail the render, keep the worker alive
            log.exception("mock render failed id=%s", render_id)
            with self._lock:
                record = self._renders.get(render_id)
            if record is None:
                return
            # Through `_finish_render`, so a failed replacement still answers with the render
            # it replaces (§ 6.1) and its job's settle pass / held copies are released (#313).
            self._finish_render(record, error=ApiError(code="internal_error", message=_INTERNAL))

    def _run_render(self, render_id: str) -> None:
        with self._lock:
            record = self._renders.get(render_id)
            # Gone (dropped or its job deleted), already run (a promoted render has a second
            # queue entry, #187), or its job is being deleted: its queued renders never start.
            if record is None or record.state != "queued" or record.job_id in self._deleting:
                return
            # Claim it in the same step: once running, a drop or a job delete leaves it alone.
            self._set_render_stage_locked(record, "obtaining_media")
        if record.kind == "export":
            self._run_export(record)
            return
        self._run_highlights(record)

    def _cached_segment_covers(
        self,
        path: Path,
        begin_s: float,
        end_s: float,
        need_start_s: float,
        need_end_s: float,
    ) -> bool:
        """Whether a cached segment file still exists and its shared A/V span covers the trim."""
        if not path.is_file():
            return False
        try:
            info = probe(path)
        except FFmpegError:
            return False
        if not info.video_streams:
            return False
        # Fake-fetcher tests supply a short dummy file with a longer synthetic span; only
        # check stream packet ends when the file's probed duration matches the recorded span.
        if abs(info.duration_s - (end_s - begin_s)) > 1.0:
            return True
        video = info.video_streams[0]
        audio = info.audio_streams[0] if info.audio_streams else None
        used_streams = [video.index] if audio is None else [video.index, audio.index]
        try:
            source_times = probe_stream_times(path)
            stream_ends_s = probe_stream_ends(
                path,
                used_streams,
                container_start_s=source_times.container_start_s,
                duration_hint_s=info.duration_s,
            )
        except FFmpegError:
            return False
        media_start_s, media_end_s = covered_span(
            source_times, used_streams, info.duration_s, stream_ends_s
        )
        local_start_s = need_start_s - begin_s
        local_end_s = need_end_s - begin_s
        return (
            media_start_s <= local_start_s + _RENDER_END_TOLERANCE_S
            and local_end_s <= media_end_s + _RENDER_END_TOLERANCE_S
        )

    def _highlights_segments(
        self, job: _JobRecord, requested: Sequence[HighlightsSegment]
    ) -> tuple[Path, list[Segment], list[Path]]:
        """Resolve per-moment downloaded segments for a highlights video.

        Reuses already-ready segments that exist on disk and cover a moment's shared A/V
        span, then merges overlapping padded fetch spans for the remaining moments so distant
        moments download only their own footage instead of the whole span between the first
        and last moment. Acquires a lease on every segment path returned; releases all leases
        if any fetch fails.
        """
        leased_paths: list[Path] = []
        resolved: list[Segment | None] = [None] * len(requested)
        pending: list[tuple[int, HighlightsSegment, float, float]] = []
        tentative: list[tuple[int, HighlightsSegment, Path, float, float]] = []
        try:
            with self._lock:
                ready_for_job = [
                    state
                    for (seg_job_id, _), state in self._segments.items()
                    if seg_job_id == job.job_id
                    and state.status == "ready"
                    and state.path is not None
                    and state.begin_s is not None
                    and state.end_s is not None
                ]
                for index, seg in enumerate(requested):
                    own = self._segments.get((job.job_id, seg.candidate_id))
                    if (
                        own is not None
                        and own.status == "failed"
                        and own.reason == "source_unavailable"
                    ):
                        raise _MediaUnavailable(own.reason, _SOURCE_EXPORT_UNAVAILABLE)
                    candidates = [own, *ready_for_job] if own is not None else ready_for_job
                    match = next(
                        (
                            state
                            for state in candidates
                            if state.status == "ready"
                            and state.path is not None
                            and state.begin_s is not None
                            and state.end_s is not None
                            and state.begin_s <= seg.start_s
                            and seg.end_s <= state.end_s + _RENDER_END_TOLERANCE_S
                            and state.path.is_file()
                        ),
                        None,
                    )
                    if match is not None:
                        assert match.path is not None
                        assert match.begin_s is not None
                        assert match.end_s is not None
                        self._active_segment_paths[match.path] += 1
                        leased_paths.append(match.path)
                        tentative.append((index, seg, match.path, match.begin_s, match.end_s))
                    else:
                        plan_begin, plan_end = self._segment_span(job, seg.start_s, seg.end_s)
                        pending.append((index, seg, plan_begin, plan_end))

            # Verify shared audio/video coverage outside the lock; fall back to fetching a
            # fresh padded span if a cached file's audio ends before the trim.
            for index, seg, path, begin_s, end_s in tentative:
                if self._cached_segment_covers(path, begin_s, end_s, seg.start_s, seg.end_s):
                    resolved[index] = Segment(
                        seg.candidate_id,
                        seg.start_s - begin_s,
                        seg.end_s - begin_s,
                        source=path,
                    )
                else:
                    leased_paths.remove(path)
                    self._release_segment_path(path)
                    plan_begin, plan_end = self._segment_span(job, seg.start_s, seg.end_s)
                    pending.append((index, seg, plan_begin, plan_end))

            # Merge overlapping (or touching on the whole-second download grid) planned fetch
            # spans so nearby moments share one download while distant moments each fetch only
            # their own footage.
            pending.sort(key=lambda item: (item[2], item[3], item[0]))
            groups: list[
                tuple[float, float, float, float, list[tuple[int, HighlightsSegment]]]
            ] = []
            for index, seg, plan_begin, plan_end in pending:
                if groups and round(plan_begin) <= round(groups[-1][1]):
                    g_begin, g_end, g_need_begin, g_need_end, members = groups[-1]
                    members.append((index, seg))
                    groups[-1] = (
                        g_begin,
                        max(g_end, plan_end),
                        min(g_need_begin, seg.start_s),
                        max(g_need_end, seg.end_s),
                        members,
                    )
                else:
                    groups.append((plan_begin, plan_end, seg.start_s, seg.end_s, [(index, seg)]))

            for plan_begin, plan_end, need_begin, need_end, members in groups:
                try:
                    video = self._fetch_coordinated(
                        job.video_id,
                        plan_begin,
                        plan_end,
                        need_begin_s=need_begin,
                        need_end_s=need_end,
                        end_tolerance_s=_RENDER_END_TOLERANCE_S,
                        lease_path=True,
                    )
                except InsufficientDiskSpaceError:
                    raise
                except Exception as exc:
                    reason, _, export_message = self._segment_failure(job.video_id, exc)
                    if reason == "source_unavailable":
                        with self._lock:
                            candidates_to_mark = [
                                self._candidate(job, member_seg.candidate_id)
                                for _, member_seg in members
                            ]
                        for cand in candidates_to_mark:
                            span = self._segment_span(job, cand.start_s, cand.end_s)
                            self._store_segment(
                                job,
                                cand,
                                _SegmentState("failed", *span, reason="source_unavailable"),
                            )
                    else:
                        log.warning("video segment fetch failed video_id=%s: %s", job.video_id, exc)
                    raise _MediaUnavailable(reason, export_message) from None
                leased_paths.append(video.path)
                for index, seg in members:
                    resolved[index] = Segment(
                        seg.candidate_id,
                        seg.start_s - video.begin_s,
                        seg.end_s - video.begin_s,
                        source=video.path,
                    )
        except Exception:
            for path in leased_paths:
                self._release_segment_path(path)
            raise

        segments = [seg for seg in resolved if seg is not None]
        assert len(segments) == len(requested)
        assert segments[0].source is not None
        return segments[0].source, segments, leased_paths

    def _run_highlights(self, record: _RenderRecord) -> None:
        """Render one highlights video for real (§ 7.3): obtain the media, transcribe, join."""
        self._set_render_stage(record, "obtaining_media")
        with self._lock:
            job = self._jobs[record.job_id]
        leased_paths: list[Path] = []
        try:
            if self._needs_segment(job):
                source, segments, leased_paths = self._highlights_segments(job, record.segments)
            else:
                # No per-candidate span here: the job's file or the sample.
                first = self._candidate(job, record.segments[0].candidate_id)
                source, offset_s, leased = self._render_source(job, first, 0.0, 0.0)
                if leased is not None:
                    leased_paths.append(leased)
                segments = [
                    Segment(
                        segment.candidate_id,
                        segment.start_s - offset_s,
                        segment.end_s - offset_s,
                    )
                    for segment in record.segments
                ]
        except _MediaUnavailable as exc:
            self._finish_render(
                record,
                error=ApiError(
                    code="media_unavailable",
                    message=exc.message,
                    details={"reason": exc.reason},
                ),
            )
            return
        except InsufficientDiskSpaceError as exc:
            log.warning(
                "highlights render stopped: not enough disk space id=%s: %s",
                record.render_id,
                exc.message,
            )
            self._finish_render(
                record,
                error=ApiError(code="insufficient_disk_space", message=exc.message),
            )
            return
        if record.captions:
            with self._lock:
                picks = [
                    self._covering_caption_export_locked(
                        record.job_id, s.candidate_id, s.start_s, s.end_s
                    )
                    for s in record.segments
                ]
            words = [
                None if p is None else _export_caption_words(p[0], p[1], s.start_s, s.end_s)
                for p, s in zip(picks, record.segments, strict=True)
            ]
            segments = [
                replace(seg, caption_words=w) for seg, w in zip(segments, words, strict=True)
            ]
            log.info(
                "highlights captions reused id=%s segments=%d/%d",
                record.render_id,
                sum(1 for w in words if w is not None),
                len(words),
            )
        try:
            folder = self.output_dir / "highlights"
            target = folder / f"{record.render_id}.mp4"
            request = HighlightsRequest(
                source=source,
                segments=segments,
                output=target,
                order=record.order,
                captions=record.captions,
                overwrite=True,
                caption_style=caption_style_named(record.caption_style),
                caption_options=_render_caption_options(record.caption_options),
            )
            render = self.highlights_render
            if render is render_highlights:
                render = functools.partial(
                    render_highlights,
                    on_fraction=functools.partial(self._set_render_fraction, record),
                )
            try:
                result = render(
                    request,
                    transcriber=self.transcriber,
                    on_stage=lambda stage: self._set_render_stage(record, stage),
                )
            except CaptioningError as exc:
                log.warning("highlights captions failed id=%s: %s", record.render_id, exc)
                self._finish_render(record, error=_CAPTIONING_FAILED)
                return
            except InsufficientDiskSpaceError as exc:
                log.warning(
                    "highlights render stopped: not enough disk space id=%s: %s",
                    record.render_id,
                    exc.message,
                )
                self._finish_render(
                    record,
                    error=ApiError(code="insufficient_disk_space", message=exc.message),
                )
                return
            except (SourceMissingError, FileNotFoundError):
                self._finish_render(
                    record,
                    error=ApiError(
                        code="media_unavailable",
                        message=_LOCAL_FILE_MISSING,
                        details={"reason": "local_file_missing"},
                    ),
                )
                return
            except (ExportError, FFmpegError, OSError) as exc:
                log.warning("highlights render failed id=%s: %s", record.render_id, exc)
                self._finish_render(record, error=_RENDER_FAILED)
                return
        finally:
            for path in leased_paths:
                self._release_segment_path(path)
        # The finished file's probed duration replaces the planned total, published together
        # with the done state (§ 7.2).
        self._finish_render(record, file=result.output, duration_s=result.duration_s)

    def _set_render_stage(self, record: _RenderRecord, stage: str) -> None:
        with self._lock:
            self._set_render_stage_locked(record, stage)

    def _set_render_stage_locked(self, record: _RenderRecord, stage: str) -> None:
        """Report `stage` (and enter `running` with it); call with the service lock held."""
        index = RENDER_STAGES.index(stage) + 1
        final = (
            "Rendering the clip" if record.kind == "export" else "Rendering the highlights video"
        )
        message = _RENDER_MESSAGES.get(stage, final)
        if record.render_id not in self._renders:
            return
        now = self.clock()
        if record.state == "queued":  # running and its first progress together (§ 3.4)
            record.state = "running"
            record.times.started_at = now
        # The mock estimates renders by stage (#259) so progress pills work against it.
        estimate = (index - 1) / len(RENDER_STAGES) if self.job_runner == "mock" else None
        record.progress = Progress(
            stage=stage,
            stage_index=index,
            stage_count=len(RENDER_STAGES),
            stage_fraction=None,
            message=message,
            overall_fraction=None if estimate is None else round(estimate, 3),
        )
        record.times.updated_at = now
        self._persist_render(record)

    def _set_render_fraction(self, record: _RenderRecord, fraction: float) -> None:
        """Report how much of the current stage is done (§ 3.4), as FFmpeg encodes."""
        with self._lock:
            if record.render_id not in self._renders or record.progress is None:
                return
            # In memory only: a restart starts the render over anyway.
            record.progress = record.progress.model_copy(
                update={"stage_fraction": round(min(max(fraction, 0.0), 1.0), 4)}
            )
            record.times.updated_at = self.clock()

    def _finish_render(
        self,
        record: _RenderRecord,
        *,
        file: Path | None = None,
        error: ApiError | None = None,
        duration_s: float | None = None,
    ) -> None:
        copy_to: Path | None = None
        with self._lock:
            if record.render_id not in self._renders:
                return
            now = self.clock()
            record.state = "done" if error is None else "failed"
            record.file = file
            record.error = error
            replaced = self._renders.get(record.supersedes) if record.supersedes else None
            if replaced is not None and replaced.superseded_by is not None:
                replaced = None  # already replaced by another re-render
            if error is None:
                record.progress = None
                if replaced is not None and replaced.filename is not None:
                    record.filename = replaced.filename  # the clip keeps its download name
                self._assign_render_filename(record)
                # Published with the state, so a status read never sees done with the
                # planned duration still in place (§ 7.2; the highlights probed it).
                if duration_s is not None:
                    record.duration_s = duration_s
            record.times.updated_at = record.times.finished_at = now
            job = self._jobs.get(record.job_id)
            # One of a job's automatic clips the settle pass may still render again (#313): its
            # copy waits for the pass, so the folder only ever gets the clip as it stands.
            record.copy_held = (
                error is None
                and file is not None
                and self._output_folder is not None
                and record.kind == "export"
                and record.automatic
                and record.supersedes is None
                and job is not None
                and job.renders_settled is False
            )
            copy_to = (
                self._output_folder
                if error is None and file is not None and not record.copy_held
                else None
            )
            record.copy_pending = copy_to is not None
            try:
                self._persist_render(record)
            except (sqlite3.Error, OSError):
                if error is not None:
                    log.exception("couldn't persist failed render state id=%s", record.render_id)
                else:
                    raise
            if replaced is not None:
                if error is None:
                    self._supersede_locked(replaced, record)
                elif replaced.file_available():  # the render it was replacing stands
                    record.superseded_by = replaced.render_id
                    try:
                        self._persist_render(record)
                    except (sqlite3.Error, OSError):
                        log.exception(
                            "couldn't persist failed render state id=%s", record.render_id
                        )
        if copy_to is not None:
            self._enqueue(self._copy_queue, (record.render_id, copy_to), self._run_copy_safely)
        if record.supersedes is not None:
            self._release_held_copies(record.job_id)  # the clip it replaced, if that stands
        if record.kind == "export" and record.automatic:
            self._schedule_settle(record.job_id)

    def _supersede_locked(self, replaced: _RenderRecord, by: _RenderRecord) -> None:
        """`by` replaces `replaced` (#313): its ID answers with `by`, and its file is removed.

        Call with the lock held (or before the workers start).
        """
        replaced.superseded_by = by.render_id
        replaced.copy_pending = False
        old = replaced.file
        replaced.file = None
        if old is not None and old != by.file and _is_within(old, self.output_dir):
            _remove_caption_lines(old)
            try:
                old.unlink(missing_ok=True)
            except OSError as exc:  # Windows: a player or the copy worker still has it open
                # Kept on the record (a replaced render's file is never served), so the next
                # start (`_remove_replaced_files_locked`) or deleting the job removes it.
                log.warning("couldn't remove a replaced render's file yet path=%s: %s", old, exc)
                replaced.file = old
        self._persist_render(replaced)
        log.info("render id=%s replaced by id=%s", replaced.render_id, by.render_id)

    def _remove_replaced_files_locked(self) -> None:
        """Remove the files of replaced renders that couldn't be removed when they were replaced.

        A replaced render keeps its file on its record only while the file is still there to
        remove (`_supersede_locked`). Call with the lock held (or before the workers start).
        """
        for record in self._renders.values():
            old = record.file
            if record.superseded_by is None or old is None:
                continue
            if _is_within(old, self.output_dir):
                _remove_caption_lines(old)
                try:
                    old.unlink(missing_ok=True)
                except OSError as exc:
                    log.warning("couldn't remove a replaced render's file path=%s: %s", old, exc)
                    continue
            record.file = None
            self._persist_render(record)

    # --- Settling a job's automatic clips (#313) -----------------------------------------------

    def _settle_due_locked(self, job_id: str) -> bool:
        """Whether a job's settle pass can run now.

        It can once it's still to run, the job's automatic clips are all queued and none of
        them is queued or running. Call with the lock held.
        """
        job = self._jobs.get(job_id)
        if (
            job is None
            or job.renders_settled is not False
            or job.queuing_outputs
            or job.state != "done"
            or job_id in self._deleting
        ):
            return False
        return not any(
            r.job_id == job_id
            and r.kind == "export"
            and r.automatic
            and r.superseded_by is None
            and r.state in ("queued", "running")
            for r in self._renders.values()
        )

    def _schedule_settle(self, job_id: str) -> None:
        """Queue a job's settle pass once its automatic clips have all finished (#313).

        It goes on the render queue at automatic priority, after everything a user asked for
        and the renders already waiting.
        """
        with self._lock:
            if job_id in self._settles_queued or not self._settle_due_locked(job_id):
                return
            self._settles_queued.add(job_id)
        self._enqueue_render(f"{_SETTLE_PREFIX}{job_id}", auto=True)

    def _settle_job_safely(self, job_id: str) -> None:
        try:
            self._settle_job(job_id)
        except Exception:  # a bug: the clips stay as they are
            log.exception("settling job_id=%s failed", job_id)
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None and job.renders_settled is False:
                    job.renders_settled = True  # not tried again, so its copies aren't held
                    with contextlib.suppress(sqlite3.Error, OSError):
                        self._persist_job(job)
        finally:
            with self._lock:
                self._settles_queued.discard(job_id)
            self._release_held_copies(job_id)

    def _release_held_copies(self, job_id: str) -> None:
        """Copy into the output folder the job's held clips that stand (#313).

        A job's automatic clip that finishes before its settle pass holds its copy
        (`_finish_render`). Once the pass is over (or won't run: it failed, or the job was
        settled before a restart), each held clip is copied into the folder set now, unless it
        was replaced (its replacement copies itself) or its replacement is still queued or
        running (then this runs again when that one finishes: if it failed, the clip stands
        and is copied). Nothing is copied for a job being deleted.
        """
        copies: list[str] = []
        with self._lock:
            job = self._jobs.get(job_id)
            if (
                job is None
                or job.renders_settled is False
                or job_id in self._settles_queued  # the pass is queued or running
                or job_id in self._deleting
            ):
                return
            folder = self._output_folder
            renders = list(self._renders.values())
            for record in renders:
                if record.job_id != job_id or not record.copy_held:
                    continue
                if record.superseded_by is None and any(
                    other.supersedes == record.render_id
                    and other.superseded_by is None
                    and other.state in ("queued", "running")
                    for other in renders
                ):
                    continue  # its replacement copies when it finishes
                record.copy_held = False
                record.copy_pending = (
                    folder is not None
                    and record.superseded_by is None
                    and record.state == "done"
                    and record.file is not None
                )
                try:
                    self._persist_render(record)
                except (sqlite3.Error, OSError):
                    log.exception("couldn't persist render id=%s", record.render_id)
                if record.copy_pending:
                    copies.append(record.render_id)
        if folder is not None:
            for render_id in copies:
                self._enqueue(self._copy_queue, (render_id, folder), self._run_copy_safely)

    def _settle_job(self, job_id: str) -> None:
        """Re-render, once, the automatic clips whose framing has moved since (#313).

        A job's first clips are rendered before the facecam memory has seen the VOD's other
        clips, so the facecam box they used can differ from the one the memory settles on. Once
        all of the job's automatic clips have finished, each one framed with the memory is
        checked (`_framing_check`, reading the memory only) and the ones whose layout moved
        beyond `layouts_close`'s tolerance are rendered again as automatic renders that replace
        them, without adding to the memory (`ClipSpec.remember_facecam`), so the memory stays as
        the checks saw it and the results page's own requests find nothing to change. It runs
        at most once per job (`renders_settled`, persisted) and its re-renders don't start
        another pass.
        """
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.renders_settled is not False or job_id in self._deleting:
                return
            job.renders_settled = True
            self._persist_job(job)
            visible = {r.render_id for r in self._visible_renders_locked(job)}
            targets = [
                r
                for r in self._renders.values()
                if r.job_id == job_id
                and r.kind == "export"
                and r.automatic
                and r.state == "done"
                and r.superseded_by is None
                and r.supersedes is None
                and r.render_id in visible
                and r.request is not None
                and r.file is not None
                and r.file.is_file()
                and self._reads_framing(r.request)
            ]
        redone = 0
        for target in targets:
            request = target.request
            assert request is not None
            try:
                with self._lock:
                    candidate = self._candidate(job, request.candidate_id)
            except ApiException:
                continue  # the result is gone
            check = self._framing_check(job, candidate, request)
            if check.fingerprint is None or _framing_matches(target.framing, check):
                continue
            with self._lock:
                if job_id in self._deleting or self._jobs.get(job_id) is not job:
                    break  # the job is being deleted (or is gone): nothing more for it
                if target.superseded_by is not None or target.render_id not in self._renders:
                    continue
                if any(
                    other is not target
                    and other.kind == "export"
                    and other.superseded_by is None
                    and other.request is not None
                    and _reuse_form(other.request) == _reuse_form(request)
                    and other.times.created_at >= target.times.created_at
                    and other.state in ("queued", "running", "done")
                    for other in self._renders.values()
                ):
                    continue  # a newer render of the same clip is already on its way
                note = _automatic_note(job.options, request)
                now = self.clock()
                record = _RenderRecord(
                    "export",
                    new_id("exp"),
                    job.job_id,
                    job.video_id,
                    request.captions,
                    _Timestamps(now, now),
                    request=request,
                    layout_key=(target.layout_key or "")
                    .removesuffix(LEGACY_PLACEMENT_MARK)
                    .removesuffix(":detect-error")
                    or None,
                    effective_layout=request.layout if note is not None else None,
                    layout_note=note,
                    auto=True,
                    automatic=True,
                    supersedes=target.render_id,
                )
                self._persist_render(record)
                self._renders[record.render_id] = record
            self._enqueue_render(record.render_id, auto=True)
            redone += 1
        log.info("settled job_id=%s checked=%d rendering_again=%d", job_id, len(targets), redone)

    def _run_export(self, record: _RenderRecord) -> None:
        """Render one export for real (§ 6.3): obtain the media, transcribe, render."""
        request = record.request
        assert request is not None
        self._set_render_stage(record, "obtaining_media")
        with self._lock:
            job = self._jobs[record.job_id]
            candidate = self._candidate(job, request.candidate_id)
        try:
            source, offset_s, leased_path = self._render_source(
                job, candidate, request.start_s, request.end_s
            )
        except _MediaUnavailable as exc:
            self._finish_render(
                record,
                error=ApiError(
                    code="media_unavailable",
                    message=exc.message,
                    details={"reason": exc.reason},
                ),
            )
            return
        except InsufficientDiskSpaceError as exc:
            log.warning(
                "export stopped: not enough disk space id=%s: %s", record.render_id, exc.message
            )
            self._finish_render(
                record,
                error=ApiError(code="insufficient_disk_space", message=exc.message),
            )
            return
        try:
            folder = self.output_dir / "exports"
            target = folder / f"{record.render_id}.mp4"
            spec = self._clip_spec(job, request, source, offset_s, target)
            if record.supersedes is not None:
                # It re-frames a clip whose sighting the memory already holds (#313).
                spec = replace(spec, remember_facecam=False)
            clip = (job.job_id, request.candidate_id, request.start_s, request.end_s)
            if request.layout == "stacked" and self._keeps_still(clip):
                spec = replace(spec, follow_people=False)
            warnings: list[LayoutWarning] = []
            framings: list[ClipFraming] = []
            caption_lines: list[Sequence[CaptionLine]] = []
            render = self.render
            if render is render_clip:
                render = functools.partial(
                    render_clip,
                    on_fraction=functools.partial(self._set_render_fraction, record),
                    # The framing's detector finds the facecam for renders too, so both agree.
                    facecam_detector=self.facecam_detector,
                )
            try:
                result = render(
                    spec,
                    region=self.export_region,
                    transcriber=self.transcriber,
                    on_stage=lambda stage: self._set_render_stage(record, stage),
                    on_warning=warnings.append,
                    on_framing=framings.append,
                    on_caption_lines=caption_lines.append,
                )
            except CaptioningError as exc:
                log.warning("export captions failed id=%s: %s", record.render_id, exc)
                self._finish_render(record, error=_CAPTIONING_FAILED)
                return
            except InsufficientDiskSpaceError as exc:
                log.warning(
                    "export stopped: not enough disk space id=%s: %s", record.render_id, exc.message
                )
                self._finish_render(
                    record,
                    error=ApiError(code="insufficient_disk_space", message=exc.message),
                )
                return
            except SourceMissingError:
                self._finish_render(
                    record,
                    error=ApiError(
                        code="media_unavailable",
                        message=_LOCAL_FILE_MISSING,
                        details={"reason": "local_file_missing"},
                    ),
                )
                return
            except (IntervalOutsideMediaError, IntervalTooShortError) as exc:
                log.warning("export outside the media id=%s: %s", record.render_id, exc)
                self._finish_render(record, error=_OUTSIDE_MEDIA)
                return
            except (ExportError, FFmpegError, OSError) as exc:  # OSError: e.g. the disk is full
                log.warning("export render failed id=%s: %s", record.render_id, exc)
                self._finish_render(record, error=_RENDER_FAILED)
                return
        finally:
            self._release_segment_path(leased_path)
        if not target.is_file():  # a renderer that returned without writing is a bug
            raise RuntimeError(f"the renderer wrote no file for {record.render_id}")
        if caption_lines:
            # Saved before the render reads as done, so the editor's first ask gets them.
            _save_caption_lines(
                target,
                caption_lines[-1],
                render_id=record.render_id if self.record_rendered_captions else None,
            )
        framing = framings[-1] if framings else None
        with self._lock:
            if any(warning.detection_failed for warning in warnings):
                # Facecam detection errored, so this render isn't what an identical request
                # would get next time; don't reuse it (#191).
                record.layout_key = f"{record.layout_key}:detect-error"
            # A note saved when the render was made: a job option that fell back (§ 6.1a).
            job_note = record.layout_note
            note: str | None = None
            note_kind: str | None = None
            if warnings:
                # Tell the user a facecam layout fell back, and why (#218); the last word wins.
                last = warnings[-1]
                record.effective_layout = last.effective_layout
                note = last.note or last.message
                note_kind = _note_kind(last)
            elif (
                framing is not None
                and framing.per_part
                and "facecam" in framing.kinds
                and framing.notice
            ):
                # Rendered as asked, the facecam shown while it's on screen; the rest of the
                # clip is framed on the camera or the gameplay, which is said in plain words.
                record.effective_layout = request.layout
                note = framing.notice
                note_kind = "facecam_part"
            if note is not None:
                # Both are said; a note of two things has no one kind, so clients show it whole.
                record.layout_note = f"{note} {job_note}" if job_note else note
                note_kind = None if job_note else note_kind
            # The layout the render encoded (`ExportResult.layout`), for reuse; a stand-in
            # renderer that returns none leaves its render without a fingerprint.
            encoded = getattr(result, "layout", None)
            followed = isinstance(encoded, FollowLayout) if spec.follow_people else None
            if isinstance(encoded, FollowLayout):
                encoded = encoded.base
            record.framing = RenderFraming(
                layout=None if encoded is None else layout_signature(encoded),
                fingerprint=None if encoded is None else layout_fingerprint(encoded),
                note_kind=note_kind if record.layout_note else None,
                parts=None
                if framing is None
                else _framed_parts(framing, offset_s, crops_known=request.crop is None),
                remembered=None if framing is None else framing.remembered,
                facecam_source=None if framing is None else framing.facecam_source,
                followed=followed,
            )
        self._finish_render(record, file=target)


_INTERNAL: Final = "Something went wrong on the server. Try again."
MEDIA_PRUNE_GRACE_S: Final = 10 * 60.0
"""Preview copies younger than this (by mtime) are never pruned by a job delete."""
MEDIA_STARTUP_PRUNE_GRACE_S: Final = 60 * 60.0
"""Preview copies younger than this (by mtime) are kept at startup (a second instance's)."""
_PERSIST_FRACTION_EVERY_S: Final = 5.0
"""A running job's measured stage fraction is saved at most this often (reads use memory)."""
_PROFILES_KEY: Final = "profiles"
_MAX_VOD_INFOS: Final = 256
_FRAMING_FILE_MISSING: Final = (
    "The framing can't be shown: this analysis's video file is missing or can't be read. Put "
    "it back and try again."
)
_FRAMING_FETCH_FAILED: Final = (
    "The framing can't be shown: the video for this moment couldn't be fetched. Try again later."
)
_FRAMING_UNREADABLE: Final = "The framing can't be shown: this moment's video couldn't be read."
_RESULT_FILE_MISSING: Final = "This analysis result is no longer on disk. Analyze the VOD again."
_DELETE_FAILED: Final = (
    "Some files for this job couldn't be removed from disk. Let any download of them finish, "
    "close programs using them, and try deleting again."
)
_PIPELINE_MEDIA_IN_MOCK: Final = (
    "This VOD was analyzed with the real pipeline. Restart the server in pipeline mode to "
    "preview or export it."
)
_JOB_INTERRUPTED: Final = ApiError(
    code="interrupted",
    message="The server stopped while this analysis was running. Analyze the VOD again.",
)
_EXPORT_INTERRUPTED: Final = ApiError(
    code="interrupted",
    message="The server stopped while this export was running. Export the clip again.",
)
_HIGHLIGHTS_INTERRUPTED: Final = ApiError(
    code="interrupted",
    message="The server stopped while this highlights video was rendering. Make it again.",
)
MEDIA_NOT_FOUND_ERROR: Final = ApiError(
    code="media_not_found",
    message="This video is no longer available. Reload the moment to get a new link.",
)
EXPORT_FILE_MISSING_ERROR: Final = ApiError(
    code="export_file_missing",
    message="This exported file is no longer on disk. Export the clip again.",
)
HIGHLIGHTS_FILE_MISSING_ERROR: Final = ApiError(
    code="highlights_file_missing",
    message="This highlights video is no longer on disk. Make it again.",
)


class _NoTranscriptCache:
    """A transcript cache that never has the words, so a finished clip is always transcribed.

    `caption_lines_for` otherwise looks for a VOD's transcript cache under the data folder,
    which a finished clip's file never matches.
    """

    def get_clip_words(self, start_s: float, end_s: float) -> Sequence[Word] | None:
        del start_s, end_s
        return None


_NO_TRANSCRIPT_CACHE: Final = _NoTranscriptCache()
_CAPTION_CACHE_VERSION: Final = 1


def _caption_line_model(line: CaptionLine, offset_s: float) -> CaptionLineModel:
    """A clip-time caption line as the API's, in VOD seconds (`offset_s` is the clip's start)."""
    return CaptionLineModel(
        text=line.text,
        start_s=round(offset_s + line.start_s, 3),
        end_s=round(offset_s + line.end_s, 3),
        words=tuple(
            CaptionWord(
                text=word.text,
                start_s=round(offset_s + word.start_s, 3),
                end_s=round(offset_s + word.end_s, 3),
            )
            for word in line.words
        ),
    )


def _file_stamp(file: Path) -> dict[str, int] | None:
    """A file's size and modification time, which caption lines saved for it are keyed on."""
    try:
        stat = file.stat()
    except OSError:
        return None
    return {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns}


def _caption_lines_path(file: Path) -> Path:
    """Where a render's burned-in caption lines are saved: beside its file (#349)."""
    return file.with_name(f"{file.stem}.captions.json")


def _save_caption_lines(
    file: Path, lines: Sequence[CaptionLine], *, render_id: str | None = None
) -> None:
    """Save the caption lines burned into `file` beside it, keyed on the finished file.

    With `render_id` (``AUTOCLIPPER_RECORD_RENDERED_CAPTIONS``, sample-set builds, #347) the
    record also names the render and the file's SHA-256, so `scripts/export_sample.py` can tie
    the lines to the exact MP4 it ships. Best effort: without them the captions endpoint
    transcribes the file instead.
    """
    stamp = _file_stamp(file)
    if stamp is None:
        return
    tie: dict[str, str] | None = None
    if render_id is not None:
        try:
            digest = hashlib.sha256()
            with file.open("rb") as handle:
                for chunk in iter(lambda: handle.read(1 << 20), b""):
                    digest.update(chunk)
        except OSError as exc:
            log.warning("couldn't hash %s for its caption lines: %s", file, exc)
        else:
            tie = {"source": "rendered", "render_id": render_id, "mp4_sha256": digest.hexdigest()}
    _write_caption_cache(_caption_lines_path(file), stamp, lines, extra=tie)


def _export_caption_words(
    file: Path, export_start_s: float, start_s: float, end_s: float
) -> tuple[Word, ...] | None:
    """The words of a covering finished captioned export, from its saved lines.

    Reads the lines saved beside `file` (#349); never transcribes and never reads the
    ``cache/captions`` folder. Returns the words shifted to the segment's start (0 s =
    `start_s`), None when the export's lines aren't readable or have no word timings. An empty
    tuple is a segment with no words to caption. Call without the service lock held.
    """
    stamp = _file_stamp(file)
    if stamp is None:
        return None
    lines = _read_caption_cache(_caption_lines_path(file), stamp)
    if lines is None:
        return None
    if lines and not any(line.words for line in lines):
        return None
    offset_s = export_start_s
    words: list[Word] = []
    for line in lines:
        for word in line.words:
            vod_start = offset_s + word.start_s
            vod_end = offset_s + word.end_s
            if start_s - 0.05 <= vod_start < end_s:
                words.append(Word(word.text, vod_start - start_s, vod_end - start_s))
    return tuple(words)


def _remove_youtube_source(path: Path) -> None:
    """Delete a downloaded YouTube video and its folder's leftovers; a failure is only logged.

    The ingest catalog keeps its ``video`` row, and the next analysis downloads it again (its
    output is gone, `ingest_vod`).
    """
    folder = path.parent
    for item in [path, *folder.glob("video.download.*"), folder / "full.part.mp4"]:
        try:
            item.unlink(missing_ok=True)
        except OSError as exc:
            log.warning("couldn't remove downloaded video path=%s: %s", item, exc)
    with contextlib.suppress(OSError):
        folder.rmdir()  # only when empty
    log.info("removed downloaded youtube video path=%s", path)


def _remove_caption_lines(file: Path) -> None:
    """Remove the caption lines saved beside a render's file, if any."""
    with contextlib.suppress(OSError):
        _caption_lines_path(file).unlink(missing_ok=True)


def _read_caption_cache(path: Path, stamp: Mapping[str, int]) -> list[CaptionLine] | None:
    """The lines cached at `path` for a file with this size and mtime, or None."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("version") != _CAPTION_CACHE_VERSION or data.get("file") != dict(stamp):
            return None
        return [
            CaptionLine(
                str(line["text"]),
                float(line["start_s"]),
                float(line["end_s"]),
                tuple(Word(str(w[0]), float(w[1]), float(w[2])) for w in line["words"]),
            )
            for line in data["lines"]
        ]
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
        return None


def _write_caption_cache(
    path: Path,
    stamp: Mapping[str, int],
    lines: Sequence[CaptionLine],
    *,
    extra: Mapping[str, str] | None = None,
) -> None:
    """Cache `lines` at `path` (best effort: a failure only means transcribing again).

    `extra` adds fields that readers of the cache ignore (`_save_caption_lines`).
    """
    data = {
        **(extra or {}),
        "version": _CAPTION_CACHE_VERSION,
        "file": dict(stamp),
        "lines": [
            {
                "text": line.text,
                "start_s": line.start_s,
                "end_s": line.end_s,
                "words": [[w.text, w.start_s, w.end_s] for w in line.words],
            }
            for line in lines
        ],
    }
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        partial = path.with_suffix(".json.partial")
        partial.write_text(json.dumps(data), encoding="utf-8")
        replace_with_retry(partial, path)
    except OSError as exc:
        log.warning("couldn't save clip captions at %s: %s", path, exc)


type _JobKey = tuple[str, str | None, str | None, float | None, float | None, str]
"""What makes two analyses the same (`_job_key`)."""


class _AutoCaptions(NamedTuple):
    """The captions of a job's automatic renders (`MockService._automatic_captions`)."""

    captions: bool
    style: CaptionStyle | None
    style_fell_back: bool
    options: CaptionOptions | None


_VOD_FIELDS: Final = (
    "title",
    "broadcaster_id",
    "broadcaster_display_name",
    "duration_s",
    "thumbnail_url",
    "broadcaster_login",
    "profile_image_url",
)
"""The job fields a VOD lookup fills (`_fill_vod_fields`), named as on `VodInfo`."""


def _fill_vod_fields(record: _JobRecord, info: VodInfo | _JobRecord, *, only_missing: bool) -> bool:
    """Copy `info`'s VOD and channel fields onto `record`; returns whether any changed.

    With `only_missing`, a field the job already has is kept. A null in `info` never clears one.
    """
    changed = False
    for name in _VOD_FIELDS:
        value = getattr(info, name)
        if value is None or (only_missing and getattr(record, name) is not None):
            continue
        if getattr(record, name) != value:
            setattr(record, name, value)
            changed = True
    return changed


def _automatic_layout(wanted: Layout | None, offered: Sequence[str]) -> Layout | None:
    """The layout of a job's automatic export of a candidate whose export offers `offered`.

    The job's layout when it's offered, else the server's default: `center_crop`, or
    `configured_region` when `center_crop` isn't offered (§ 6.1a). None when neither is.
    """
    if wanted is not None and wanted in offered:
        return wanted
    if "center_crop" in offered:
        return "center_crop"
    if "configured_region" in offered:
        return "configured_region"
    return None


_LAYOUT_FALLBACK_NOTE: Final = (
    "The layout this analysis asked for isn't available on this server now, so this clip uses "
    "the default layout."
)
_CAPTION_STYLE_FALLBACK_NOTE: Final = (
    "The caption style this analysis asked for isn't available on this server now, so this "
    "clip's captions use the classic style."
)


class _FramingCheck(NamedTuple):
    """What `MockService._framing_check` found.

    `fingerprint` is the layout fingerprint a render would encode now, or None when it couldn't
    tell; `layout` is that layout's `layout_signature`; `facecam_source` and `remembered` say
    where its facecam would come from (`ClipFraming`); `camera_spans` are its parts that show
    the streamer's camera filling the frame (``full_camera``), in seconds from the clip's start,
    and `duration_s` the clip's length, when the framing was planned part by part.
    """

    fingerprint: str | None
    layout: object = None
    facecam_source: str | None = None
    remembered: str | None = None
    camera_spans: tuple[tuple[float, float], ...] = ()
    duration_s: float | None = None


class _Replace(NamedTuple):
    """A finished render's framing moved (#313) or its file is gone: a new render replaces it.

    `MockService._reusable_export_locked`'s answer then.
    """

    render: "_RenderRecord"


def _framing_matches(framing: RenderFraming | None, check: _FramingCheck) -> bool:
    """Whether a finished render's framing stands against what a new render would get (#313).

    It stands when the layouts are the same (the fingerprint) or close enough that a viewer
    would see the same clip (`layouts_close`: every region within a hundredth of the frame,
    every part boundary within half a second). A new framing that only refines the clip's own
    webcam (its box moved or grew, the parts changed) or finds a facecam the render didn't have
    is a reason to render again. One that would drop the render's facecam, or show a facecam in
    another place (every one of the render's boxes elsewhere: the memory's place for the VOD's
    other scenes, which another face in this clip can confirm), isn't: the render's own framing
    of its clip stands, unless its box was only a guess (estimated around a face, or the channel
    preset): a facecam detected in the clip or remembered for the VOD replaces that even in
    another place. A render saved without a layout renders again. The one exception to keeping
    a dropped facecam: the new framing sees the streamer's camera filling the frame for most of
    the time the render showed a facecam (`_SHOWN_AS_CAMERA`), so that split was the camera
    misread as a facecam (a shoulder in the top pane); without that evidence (no face found, a
    gameplay crop) the render stands.
    """
    if framing is None or check.fingerprint is None:
        return False
    if framing.fingerprint is not None and framing.fingerprint == check.fingerprint:
        return True
    if framing.layout is None or check.layout is None:
        return False
    if layouts_close(framing.layout, check.layout):
        return True
    rendered, now = _facecam_boxes(framing.layout), _facecam_boxes(check.layout)
    if rendered and not now:
        # Never drop a facecam the clip showed, unless it was the camera filling the frame.
        if not check.camera_spans or check.duration_s is None:
            return True
        shown = _facecam_spans(framing.layout, check.duration_s)
        total = sum(end - start for start, end in shown)
        camera = sum(
            max(0.0, min(end, c_end) - max(start, c_start))
            for start, end in shown
            for c_start, c_end in check.camera_spans
        )
        return not (total > 0 and camera >= _SHOWN_AS_CAMERA * total)
    elsewhere = bool(rendered) and not any(
        same_place(box, other) for box in now for other in rendered
    )
    if elsewhere and _guessed(framing) and (check.facecam_source == "detected" or check.remembered):
        # The render's box was only estimated around a face or the channel preset: a facecam
        # found in the clip, or the one remembered for the VOD, is better evidence wherever it
        # is. Renders saved before the source was kept (None) stand, as before.
        return False
    return elsewhere


# A finished render's facecam gives way to a framing without one when the new framing sees the
# streamer's camera filling the frame for at least this share of the time it showed the facecam.
_SHOWN_AS_CAMERA: Final = 0.5


def _camera_spans(framing: ClipFraming) -> tuple[tuple[float, float], ...]:
    """The parts of `framing` that show the camera filling the frame, from the clip's start."""
    if not framing.parts:
        return ()
    start = framing.parts[0].start_s
    return tuple(
        (part.start_s - start, part.end_s - start)
        for part in framing.parts
        if part.kind == "full_camera"
    )


def _facecam_spans(signature: object, duration_s: float) -> list[tuple[float, float]]:
    """When a `layout_signature` shows a facecam, in seconds from the clip's start.

    A `TimedLayout`'s parts with a facecam box (its last part runs to the clip's end), or the
    whole clip for a single layout that has one.
    """
    if isinstance(signature, dict):
        parts = signature.get("parts")
        if isinstance(parts, list):
            spans: list[tuple[float, float]] = []
            for index, part in enumerate(parts):
                if not isinstance(part, dict) or not _facecam_boxes(part.get("layout")):
                    continue
                start, end = part.get("start_s"), part.get("end_s")
                if not isinstance(start, int | float) or not isinstance(end, int | float):
                    continue
                last = index == len(parts) - 1
                spans.append((float(start), duration_s if last else min(float(end), duration_s)))
            return spans
    return [(0.0, duration_s)] if _facecam_boxes(signature) else []


_FACECAM_SOURCES: Final[Mapping[str, FacecamSource]] = {
    "detected": "detected",
    "estimated": "estimated",
    "preset": "preset",
    "configured": "configured",
}
"""A saved render's `RenderFraming.facecam_source`, as the `FacecamSource` it names."""


def _stacked_facecam(signature: object) -> tuple[Region, Region | None] | None:
    """The facecam box and face a render's encoded layout shows first (#356).

    `signature` is a `layout_signature`: a ``StackedLayout``, or a ``TimedLayout`` whose first
    ``StackedLayout`` part is taken (the box a framing reports for a clip framed part by part,
    § 6.7). None when it shows no facecam or can't be read.
    """
    layouts: list[object] = [signature]
    if isinstance(signature, dict) and signature.get("type") == "TimedLayout":
        parts = signature.get("parts")
        parts = parts if isinstance(parts, list) else []
        layouts = [part.get("layout") for part in parts if isinstance(part, dict)]
    for layout in layouts:
        if not isinstance(layout, dict) or layout.get("type") != "StackedLayout":
            continue
        boxes = _facecam_boxes({"facecam": layout.get("facecam")})
        if not boxes:
            return None
        face = layout.get("face")
        if (
            isinstance(face, list)
            and len(face) == 4
            and all(isinstance(v, int | float) and not isinstance(v, bool) for v in face)
        ):
            x, y, w, h = (float(v) for v in face)
            return boxes[0], (x, y, w, h)
        return boxes[0], None
    return None


def _guessed(framing: RenderFraming) -> bool:
    """Whether a render's facecam box was a guess: estimated or the preset, not remembered."""
    return framing.facecam_source in ("estimated", "preset") and framing.remembered is None


def _facecam_boxes(signature: object) -> list[tuple[float, float, float, float]]:
    """The facecam boxes a `layout_signature` shows (each split part's), in order."""
    boxes: list[tuple[float, float, float, float]] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            facecam = node.get("facecam")
            if isinstance(facecam, dict) and all(
                k in facecam for k in ("x", "y", "width", "height")
            ):
                boxes.append(
                    (
                        float(facecam["x"]),
                        float(facecam["y"]),
                        float(facecam["width"]),
                        float(facecam["height"]),
                    )
                )
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(signature)
    return boxes


def _automatic_note(options: JobOptions, request: CreateExportRequest) -> str | None:
    """The `layout_note` the job's automatic export of `request` was made with (§ 6.1a).

    Its layout or caption style fell back when the job asked for one the request doesn't use.
    """
    return _fallback_note(
        layout=options.layout is not None and request.layout != options.layout,
        caption_style=(
            request.captions and options.caption_style is not None and request.caption_style is None
        ),
    )


# A settle pass's place on the render queue (`MockService._schedule_settle`).
_SETTLE_PREFIX: Final = "settle:"


class _CheckFraming:
    """`MockService._reusable_export_locked`'s answer when a finished render needs a check."""


_CHECK_FRAMING: Final = _CheckFraming()


def _note_kind(warning: LayoutWarning) -> str | None:
    """What a render's `LayoutWarning` note is about (§ 6.2 `layout_note_kind`, #313).

    ``detection_failed`` when detection raised, ``full_camera`` when the streamer's camera fills
    the frame, ``no_facecam`` when the render shows no facecam for another reason; None for a
    channel preset or an estimated box (the clip shows a facecam, from a guess).
    """
    if warning.detection_failed:
        return "detection_failed"
    if warning.kind == "full_camera":
        return "full_camera"
    if warning.effective_layout in ("center_crop", "fit"):
        return "no_facecam"
    return None


def _render_caption_options(options: CaptionOptions | None) -> RenderCaptionOptions | None:
    """A render's caption options (§ 6.6a) as the caption renderer takes them; None for none.

    Clip exports (`ClipSpec.caption_options`, #313) and highlights videos render them.
    """
    if options is None:
        return None
    return RenderCaptionOptions(
        text_color=options.text_color,
        stroke_color=options.stroke_color,
        highlight_color=options.highlight_color,
        placement=options.placement,
        placement_y=options.placement_y,
    )


def _fallback_note(*, layout: bool, caption_style: bool) -> str | None:
    """The `layout_note` of an automatic export whose job's layout or caption style fell back."""
    notes = [
        note
        for fell_back, note in (
            (layout, _LAYOUT_FALLBACK_NOTE),
            (caption_style, _CAPTION_STYLE_FALLBACK_NOTE),
        )
        if fell_back
    ]
    return " ".join(notes) or None


def _reuse_form(request: CreateExportRequest) -> CreateExportRequest:
    """An export request as reuse compares it (§ 6.1, § 6.6, § 6.6a).

    The caption style and caption options count only with captions on, and a `null` style
    counts as `classic`, so a captioned render saved before #261 (with no style) is reused for
    either. Crops count at 4 decimals (`_quantised_rect`).
    """
    style = caption_style_named(request.caption_style) if request.captions else None
    options = request.caption_options if request.captions else None
    return _with_quantised_crops(request).model_copy(
        update={"caption_style": style, "caption_options": options}
    )


# Crop overrides are kept to this many decimals: 1e-4 of a 1920 px frame is 0.19 px.
_RECT_DECIMALS: Final = 4
_RECT_SCALE: Final = 10**_RECT_DECIMALS


def _quantised(value: float) -> float:
    """`value` to `_RECT_DECIMALS` decimals, halves up.

    Written with the same float operations as the in-browser mock's, so both round alike.
    """
    return math.floor(value * _RECT_SCALE + 0.5) / _RECT_SCALE


def _quantised_rect(rect: Rect | None) -> Rect | None:
    """`rect` with every value at `_RECT_DECIMALS` decimals, still inside the frame (§ 6.1)."""
    if rect is None:
        return None
    w, h = _quantised(rect.w), _quantised(rect.h)
    # Rounding x and w up together could reach 1e-4 past the edge; keep the size, move it in.
    x, y = min(_quantised(rect.x), _quantised(1 - w)), min(_quantised(rect.y), _quantised(1 - h))
    return Rect(x=x, y=y, w=w, h=h)


def _with_quantised_crops(request: CreateExportRequest) -> CreateExportRequest:
    """`request` with its `crop` and `facecam_crop` at `_RECT_DECIMALS` decimals."""
    crop, facecam_crop = _quantised_rect(request.crop), _quantised_rect(request.facecam_crop)
    if (crop, facecam_crop) == (request.crop, request.facecam_crop):
        return request
    return request.model_copy(update={"crop": crop, "facecam_crop": facecam_crop})


def _analyzed_duration_s(result: AnalysisResult) -> float:
    """The analyzed span's length in seconds: its range when present, else the VOD's."""
    span = result.analysis_range
    return span.end_s - span.start_s if span is not None else result.vod.duration_s


def _result_with_clip_count(result: AnalysisResult, requested: int | None) -> AnalysisResult:
    """`result` with its resolved `clip_count` matching `requested` (None = Auto).

    Older results without a `clip_count` are left untouched.
    """
    if result.clip_count is None:
        return result
    resolved = resolve_clip_count(requested, _analyzed_duration_s(result))
    if result.clip_count == resolved:
        return result
    return result.model_copy(update={"clip_count": resolved})


def _effective_clip_count(options: JobOptions, result: AnalysisResult | None, fallback: int) -> int:
    """How many clips a job shows and renders: its latest choice, else its result, else fallback."""
    if options.clip_count is not None:
        return options.clip_count
    if result is not None and result.clip_count is not None:
        return result.clip_count
    return fallback


def _key_for(
    video_id: str, video_path: str | None, upload_id: str | None, options: JobOptions
) -> _JobKey:
    return (
        video_id,
        video_path,
        upload_id,
        options.range_start_s,
        options.range_end_s,
        options.clip_length,
    )


def _job_key(record: _JobRecord) -> _JobKey:
    """What makes two analyses the same.

    The VOD, the video source it reads (#186), and the range and clip length it analyzes
    (#259). Output options don't change the analysis.
    """
    return _key_for(record.video_id, record.video_path, record.upload_id, record.options)


def _check_range(options: JobOptions) -> None:
    """`422 invalid_range` unless the requested range is at least a minute of the VOD (§ 3.1)."""
    start, end = options.range_start_s, options.range_end_s
    message: str | None = None
    if start is not None and start < 0:
        message = "The range can't start before the beginning of the VOD."
    elif start is not None and end is not None and end <= start:
        message = "The range has to end after it starts."
    elif end is not None and end - (start or 0.0) < MIN_RANGE_S:
        message = "Pick a range of at least one minute."
    if message is not None:
        raise ApiException(422, "invalid_range", message, {"min_range_s": MIN_RANGE_S})


def _checked_profiles(request: UpdateProfilesRequest) -> ProfileSettings:
    """The profiles to save, or `422 invalid_profiles` naming the rule they break (§ 9.10)."""
    ids = [profile.profile_id for profile in request.profiles]
    problem: tuple[str, str] | None = None
    if len(set(ids)) != len(ids):
        problem = ("duplicate_profile_id", "Two profiles have the same ID.")
    elif any((p.profile_id in BUILTIN_PROFILE_IDS) != p.builtin for p in request.profiles):
        problem = (
            "builtin_mismatch",
            "Only the Clips, Clips + highlights and Highlights profiles are built in.",
        )
    elif any(builtin not in ids for builtin in BUILTIN_PROFILE_IDS):
        problem = ("builtin_profile_missing", "Built-in profiles can be edited but not deleted.")
    elif request.default_profile_id not in ids:
        problem = ("unknown_default_profile", "The default profile isn't in the list.")
    if problem is not None:
        reason, message = problem
        raise ApiException(422, "invalid_profiles", message, {"reason": reason})
    return ProfileSettings(
        profiles=tuple(request.profiles), default_profile_id=request.default_profile_id
    )


def _profiles_json(settings: ProfileSettings) -> dict[str, object]:
    """Profiles as saved: a profile's null `caption_options` is left out.

    Builds from before #302 reject an unknown key and fall back to the built-ins, so leaving the
    null field out keeps the saved profiles readable by them.
    """
    return {
        "profiles": [
            profile.model_dump(
                mode="json",
                exclude={"caption_options"} if profile.caption_options is None else None,
            )
            for profile in settings.profiles
        ],
        "default_profile_id": settings.default_profile_id,
    }


def _load_profiles(raw: object) -> ProfileSettings:
    """Saved profiles, falling back to the built-ins when unset or unreadable."""
    if raw is not None:
        try:
            return _checked_profiles(UpdateProfilesRequest.model_validate_json(json.dumps(raw)))
        except (ValidationError, ApiException, TypeError, ValueError) as exc:
            log.warning("ignoring unreadable saved profiles: %s", exc)
    return ProfileSettings(profiles=BUILTIN_PROFILES, default_profile_id=DEFAULT_PROFILE_ID)


NO_CHANNEL: Final = "none"
"""The `channel` value of jobs whose channel isn't known yet (§ 3.7, #283)."""

LOGIN_CHANNEL_PREFIX: Final = "login:"
"""What starts the key of a Twitch row known only by the login `NO_CHANNEL` (§ 3.7a)."""

_YOUTUBE_VIDEO_ID: Final = re.compile(r"yt-[A-Za-z0-9_-]{11}")


def _is_youtube(record: _JobRecord) -> bool:
    """Whether the job analyzes a YouTube video (``yt-<id>``, #376) rather than a Twitch VOD."""
    return _YOUTUBE_VIDEO_ID.fullmatch(record.video_id) is not None


def _channel_key(record: _JobRecord) -> str:
    """The channel a Library row belongs to (§ 3.7a).

    Its broadcaster ID, else its login, else `NO_CHANNEL`; a YouTube channel's is ``yt:`` and its
    ID, so it never equals a Twitch one; a Twitch row known only by the login `NO_CHANNEL` is
    ``login:`` and that login, so it doesn't join the unknown-channel group.
    """
    ident = record.broadcaster_id or record.broadcaster_login
    if not ident:
        return NO_CHANNEL
    if _is_youtube(record):
        return f"{YOUTUBE_CHANNEL_PREFIX}{ident}"
    if not record.broadcaster_id and ident.lower() == NO_CHANNEL:
        return f"{LOGIN_CHANNEL_PREFIX}{ident}"
    return ident


def _channel_keys(rows: Iterable[_JobRecord]) -> dict[str, str]:
    """Each Library row's channel key (§ 3.7a), by job ID.

    `_channel_key`, except that a Twitch row known only by its login joins the channel of an ID
    another row has next to that login: a job can know its login before its ID.
    """
    rows = list(rows)
    ids_by_login: dict[str, str] = {}
    for record in sorted(rows, key=_job_sort_key, reverse=True):  # the newest row's ID wins
        if record.broadcaster_id and record.broadcaster_login and not _is_youtube(record):
            ids_by_login.setdefault(record.broadcaster_login.lower(), record.broadcaster_id)
    keys: dict[str, str] = {}
    for record in rows:
        key = _channel_key(record)
        if not record.broadcaster_id and record.broadcaster_login and not _is_youtube(record):
            key = ids_by_login.get(record.broadcaster_login.lower(), key)
        keys[record.job_id] = key
    return keys


def _matches_channel(record: _JobRecord, value: str) -> bool:
    """Whether a job is of the channel a `channel` value names (§ 3.7, #283).

    The value is a Twitch channel's broadcaster ID or login (any case), a YouTube channel's
    ``yt:`` key, a login-only row's ``login:`` key, or `NO_CHANNEL` for jobs whose channel isn't
    known.
    """
    if value == NO_CHANNEL:
        return _channel_key(record) == NO_CHANNEL
    if _is_youtube(record) or value.startswith(LOGIN_CHANNEL_PREFIX):
        return _channel_key(record) == value
    return record.broadcaster_id == value or (
        record.broadcaster_login is not None and record.broadcaster_login.lower() == value.lower()
    )


def _job_channel(
    key: str, members: Sequence[_JobRecord], jobs: tuple[JobSummary, ...]
) -> JobChannel:
    """A channel's entry (§ 3.7a) from its rows, newest first.

    Each name comes from the newest row that has one; its `channel` value is the Twitch login
    when known, else its key. A login that reads `NO_CHANNEL` would name the unknown channel,
    so that channel's value is its key (its ID, or ``login:none``).
    """

    def newest(field: Callable[[_JobRecord], str | None]) -> str | None:
        return next((value for record in members if (value := field(record))), None)

    youtube = key.startswith(YOUTUBE_CHANNEL_PREFIX)
    login = newest(lambda record: record.broadcaster_login)
    plain = youtube or key == NO_CHANNEL or login is None or login.lower() == NO_CHANNEL
    return JobChannel(
        key=key,
        channel=key if plain or login is None else login,
        broadcaster_id=newest(lambda record: record.broadcaster_id),
        broadcaster_login=login,
        broadcaster_display_name=newest(lambda record: record.broadcaster_display_name),
        profile_image_url=newest(lambda record: record.profile_image_url),
        vod_count=len(members),
        latest_created_at=members[0].times.created_at,
        jobs=jobs,
    )


def _job_sort_key(record: _JobRecord) -> tuple[datetime, int, str]:
    """Library order key: `created_at`, creation sequence, then `job_id` (§ 3.7)."""
    return record.times.created_at, record.seq, record.job_id


def _running_job_first(record: _JobRecord) -> tuple[bool, datetime, int, str]:
    return (record.state == "running", *_job_sort_key(record))


def _same_layout(recorded: str | None, current: str, layout: str) -> bool:
    """Whether a render's layout matches a new request's (`MockService._layout_key`).

    A render saved before #191 has no key; only ``center_crop``, which reads no configuration,
    can be reused then.
    """
    return recorded == current or (recorded is None and layout == "center_crop")


_KEY_DETECTOR: Final = re.compile(r"^(stacked|screenshare):v\d+:")


def _same_but_detector(recorded: str | None, current: str) -> bool:
    """Whether two layout keys differ only in the facecam detector's version."""
    return recorded is not None and (
        _KEY_DETECTOR.sub(r"\1:", recorded) == _KEY_DETECTOR.sub(r"\1:", current)
    )


def _rect_tuple(rect: Rect | None) -> tuple[float, float, float, float] | None:
    """A request's `Rect` as the renderer's normalized ``(x, y, width, height)``."""
    return None if rect is None else (rect.x, rect.y, rect.w, rect.h)


def _preset_key(preset: StackedLayout | None) -> str:
    """A channel preset in a layout key, written as renders saved before #260 have it.

    `StackedLayout` gained `avoid_facecam` in #260, which every preset leaves on; spelling the
    other fields out keeps the key, and so the reuse of those renders, unchanged.
    """
    if preset is None:
        return "None"
    return (
        f"StackedLayout(facecam={preset.facecam!r}, gameplay={preset.gameplay!r}, "
        f"facecam_fraction={preset.facecam_fraction!r}, face={preset.face!r})"
    )


def _preset_facecam_key(preset: StackedLayout | None) -> str:
    """What ``screenshare`` reads of a channel preset, in its layout key: the facecam and face.

    Its gameplay region and split are never shown, so they don't count.
    """
    if preset is None:
        return "None"
    return f"facecam={preset.facecam!r}, face={preset.face!r}"


def _framed_parts(
    framing: ClipFraming, offset_s: float, *, crops_known: bool = True
) -> tuple[FramedPart, ...]:
    """A framing's parts in VOD seconds: file seconds plus the file's VOD `offset_s`.

    Each with the crops its render cuts, unless the clip follows people (``crop_path``) or the
    request has a `crop` of its own (`crops_known` false), which the framing doesn't include.
    """

    def framed(part: ClipPart) -> FramedPart:
        crops = (
            None
            if not crops_known or framing.follow is not None or framing.frame_size is None
            else part_crops(part, framing.frame_size)
        )
        return FramedPart(
            start_s=round(part.start_s + offset_s, 3),
            end_s=round(part.end_s + offset_s, 3),
            kind=part.kind,
            crop=None if crops is None else FrameRegion.clamped(*crops.main),
            facecam_crop=None
            if crops is None or crops.facecam is None
            else FrameRegion.clamped(*crops.facecam),
            facecam_fraction=None if crops is None else crops.facecam_fraction,
        )

    return tuple(framed(part) for part in framing.parts)


def _framing_without(
    status: Literal["preparing", "unavailable"], message: str | None = None
) -> Framing:
    """A framing with no frame yet (``preparing``) or none at all (``unavailable``, why)."""
    return Framing(
        status=status,
        source_width=None,
        source_height=None,
        facecam=None,
        facecam_source=None,
        default_layout="center_crop",
        stacked_facecam_fraction=DEFAULT_FACECAM_FRACTION,
        message=message if status == "unavailable" else None,
    )


def _visible_region(region: Region | None) -> FrameRegion | None:
    """The part of a detected `region` inside the frame, or None if none of it is."""
    if region is None:
        return None
    clamped = FrameRegion.clamped(*region)
    return None if clamped.w == 0 or clamped.h == 0 else clamped


def _framing_model(state: _FramingState) -> Framing:
    """The § 6.7 response for a framing the fetch worker has looked at (or still is)."""
    if state.status == "preparing":
        return _framing_without("preparing")
    if state.status == "failed":
        return _framing_without("unavailable", _FRAMING_UNREADABLE)
    # A detected box may reach a little past an edge, or be smaller than a request's `Rect`.
    facecam = _visible_region(state.facecam)
    face = None if facecam is None else _visible_region(state.face)
    return Framing(
        status="ready",
        source_width=state.width,
        source_height=state.height,
        facecam=facecam,
        facecam_source=None if facecam is None else state.facecam_source,
        face=face,
        default_layout="stacked" if facecam is not None else "center_crop",
        stacked_facecam_fraction=DEFAULT_FACECAM_FRACTION,
        message=None,
        parts=state.parts,
        facecam_remembered=state.remembered,
        crop_path=state.crop_path,
    )


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return False
    return True


_LOCAL_FILE_MISSING: Final = (
    "The video file for this analysis is missing or can't be read. Check that it's still there, "
    "or analyze the video again."
)
_SOURCE_PREVIEW_UNAVAILABLE: Final = (
    "Preview isn't available: Twitch doesn't offer this VOD's video for download. "
    "It may have been deleted or be subscriber-only."
)
_SOURCE_EXPORT_UNAVAILABLE: Final = (
    "Export isn't available: Twitch doesn't offer this VOD's video for download. "
    "If you have the video file, analyze the VOD again with it."
)
_CAPTIONING_FAILED: Final = ApiError(
    code="captioning_failed",
    message="Captions couldn't be generated for this clip. Try again, or export without captions.",
)
_RENDER_FAILED: Final = ApiError(
    code="render_failed",
    message="The clip couldn't be rendered. Try again, or pick another layout.",
)
_OUTSIDE_MEDIA: Final = ApiError(
    code="render_failed",
    message=(
        "The video file doesn't cover this whole clip. Trim the clip to fit inside the video and "
        "try again."
    ),
)


def _within(
    export: ExportAvailability,
    start_s: float,
    end_s: float,
    *,
    min_duration_s: float = 0.0,
) -> bool:
    assert export.min_start_s is not None
    assert export.max_end_s is not None
    assert export.max_duration_s is not None
    if not (export.min_start_s <= start_s < end_s <= export.max_end_s):
        return False
    duration_s = end_s - start_s
    if duration_s > export.max_duration_s:
        return False
    return not (min_duration_s > 0.0 and duration_s < min_duration_s - DURATION_EPSILON_S)


def _check_bounds(export: ExportAvailability, start_s: float, end_s: float) -> None:
    """Raise `422 invalid_export_bounds` for a trim that can't be exported (§ 6.1)."""
    if not _within(export, start_s, end_s, min_duration_s=MIN_CLIP_DURATION_S):
        raise ApiException(
            422,
            "invalid_export_bounds",
            _bounds_message(export, start_s, end_s, "Clips", min_duration_s=MIN_CLIP_DURATION_S),
            {
                "min_start_s": export.min_start_s,
                "max_end_s": export.max_end_s,
                "max_duration_s": export.max_duration_s,
            },
        )


# How long a render waits for a fetch of the same range that is already running (#46):
# far more than a segment download needs, bounded so a render never hangs forever.
FETCH_WAIT_S: Final = 600.0


def _covered_preview_end(
    coverage: Interval | None, candidate: Candidate, duration_s: float
) -> float | None:
    """The `media_end_s` to advertise, or None when the preview doesn't cover the candidate.

    `coverage` is the prepared file's measured usable span in VOD time (`_prepare_preview`); its
    end is capped by the VOD duration, and the capped span must contain the candidate's own
    ``[start_s, end_s)`` (§ 5.3 guarantee).
    """
    if coverage is None:
        return None
    end_s = min(coverage.end_s, duration_s)
    if candidate.start_s < coverage.start_s or end_s < candidate.end_s:
        return None
    return end_s


def _prepare_preview(
    source: Path, target: Path, *, origin_s: float, max_end_s: float | None = None
) -> tuple[Path, Interval]:
    """Prepare a playable file and measure its usable VOD span from headers and tail packets."""
    playable = _playable_copy(source, target)
    try:
        info, times = probe_media_and_times(playable)
        used_streams = [info.video_streams[0].index]
        if info.audio_streams:
            used_streams.append(info.audio_streams[0].index)
        stream_ends_s = probe_stream_ends(
            playable,
            used_streams,
            container_start_s=times.container_start_s,
            duration_hint_s=info.duration_s,
        )
        start_s, end_s = covered_span(times, used_streams, info.duration_s, stream_ends_s)
        end_s = origin_s + min(end_s, info.duration_s)
        if max_end_s is not None:
            end_s = min(end_s, max_end_s)
        return playable, Interval(origin_s + start_s, end_s)
    except Exception:
        if playable == target:
            with contextlib.suppress(OSError):
                playable.unlink(missing_ok=True)
        raise


def _playable_copy(source: Path, target: Path) -> Path:
    """An H.264/AAC MP4 a browser can play, from `source` (#46, § 5.1).

    The preview URL feeds an HTML ``<video>`` element. The source itself is returned when it
    already is playable; the same codecs in another container (MPEG-TS, AVI) are remuxed,
    which only rewrites the container; anything else is transcoded once into `target` (named
    for its media ID, so it is made at most once per media). Reads `source` with
    `TIMELINE_OPTIONS` (and `TIMELINE_AUDIO_FILTER` when transcoding audio) so the
    preview stays on the same timeline as analysis and exports. The original is kept for
    rendering.

    Raises:
        FFmpegError: FFmpeg or FFprobe failed (not installed, timed out); nothing is written.
    """
    info = probe(source)
    if not info.video_streams:
        raise FFmpegError(f"preview source {source} has no video stream")
    video = info.video_streams[0]
    audio = info.audio_streams[0] if info.audio_streams else None
    # 8-bit yuv420p is what browsers reliably decode; 4:4:4 and 10-bit H.264 may be
    # technically playable by some, but a preview must just work everywhere (#46).
    browser_video = video.codec_name == OUTPUT_PLAYABLE_VIDEO and (
        video.pix_fmt in OUTPUT_PLAYABLE_PIX_FMTS
    )
    browser_audio = audio is None or audio.codec_name == OUTPUT_PLAYABLE_AUDIO
    if browser_video and browser_audio and "mp4" in info.format_name.split(","):
        return source

    video_options: tuple[str, ...] = ("-map", f"0:{video.index}", "-c:v", "copy")
    if not browser_video:
        video_options = (
            "-map",
            f"0:{video.index}",
            "-c:v",
            OUTPUT_PLAYABLE_VIDEO_LIB,
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-fps_mode",
            "passthrough",
        )
    audio_options: tuple[str, ...] = ()
    if audio is not None:
        audio_options = ("-map", f"0:{audio.index}", "-c:a", "copy")
        if not browser_audio:
            audio_options = (
                "-map",
                f"0:{audio.index}",
                "-c:a",
                OUTPUT_PLAYABLE_AUDIO,
                "-af",
                TIMELINE_AUDIO_FILTER,
            )
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(f"{target.stem}.part.mp4")
    try:
        run_command(
            ffmpeg_command(
                "-y",
                *TIMELINE_OPTIONS,
                "-i",
                source,
                *video_options,
                *audio_options,
                "-movflags",
                "+faststart",
                partial,
            ),
            timeout_s=encode_timeout_s(info.duration_s),
        )
        replace_with_retry(partial, target)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    return target


def _bounds_message(
    export: ExportAvailability,
    start_s: float,
    end_s: float,
    what: str,
    *,
    min_duration_s: float = 0.0,
) -> str:
    if end_s <= start_s:
        return "The end must come after the start. Adjust the selection and try again."
    if end_s - start_s > (export.max_duration_s or 0):
        seconds = f"{export.max_duration_s:g}"
        tail = (
            "Shorten the selection and try again."
            if what == "Clips"
            else "Shorten it and try again."
        )
        return f"{what} can be at most {seconds} seconds long. {tail}"
    if (
        export.min_start_s is not None
        and export.max_end_s is not None
        and (start_s < export.min_start_s or end_s > export.max_end_s)
    ):
        return "The selection goes past the start or end of the video. Adjust it and try again."
    if min_duration_s > 0.0 and end_s - start_s < min_duration_s - DURATION_EPSILON_S:
        return (
            f"{what} must be at least {min_duration_s:g} seconds long. "
            "Widen the selection and try again."
        )
    return "The selection goes past the start or end of the video. Adjust it and try again."


def _ordered(
    segments: list[HighlightsSegment],
    candidates: dict[str, Candidate],
    order: Literal["chronological", "rank", "custom"],
) -> list[HighlightsSegment]:
    if order == "custom":
        return list(segments)
    if order == "chronological":
        return sorted(segments, key=lambda s: (s.start_s, s.end_s, candidates[s.candidate_id].rank))
    return sorted(segments, key=lambda s: (candidates[s.candidate_id].rank, s.start_s))


_FILMSTRIP_FAILED: Final = Filmstrip(
    status="unavailable",
    url=None,
    frame_count=0,
    frame_times_s=(),
    tile_width=None,
    tile_height=None,
    reason="fetch_failed",
    message="The frame thumbnails couldn't be made from this video.",
)


def _no_filmstrip(preview: PreviewMedia) -> Filmstrip:
    """No filmstrip, for the reason the candidate has no preview video (§ 5.2)."""
    if preview.status != "unavailable" or preview.reason is None:
        return _FILMSTRIP_FAILED
    return _FILMSTRIP_FAILED.model_copy(
        update={"reason": preview.reason, "message": preview.message}
    )


def _preparing_filmstrip(frame_times_s: tuple[float, ...]) -> Filmstrip:
    """A filmstrip waiting for its video: the tiles are known, their size assumed 16:9."""
    return Filmstrip(
        status="preparing",
        url=None,
        frame_count=len(frame_times_s),
        frame_times_s=frame_times_s,
        tile_width=round(FILMSTRIP_TILE_HEIGHT * 16 / 9),
        tile_height=FILMSTRIP_TILE_HEIGHT,
    )


def _filmstrip_model(state: _FilmstripState) -> Filmstrip:
    """The API's view of a mock filmstrip being built (`preparing`), built or failed."""
    if state.status == "failed":
        return _FILMSTRIP_FAILED
    ready = state.status == "ready" and state.media_id is not None
    return Filmstrip(
        status="ready" if ready else "preparing",
        url=f"/api/v1/media/{state.media_id}" if ready else None,
        frame_count=len(state.frame_times_s),
        frame_times_s=state.frame_times_s,
        tile_width=state.tile_width,
        tile_height=state.tile_height,
    )


def _timeline_span(
    candidate: Candidate,
    duration_s: float,
    export: ExportAvailability,
    start_s: float | None,
    end_s: float | None,
) -> tuple[float, float]:
    """The span a timeline response covers, or `422 invalid_timeline_bounds` (§ 6.8).

    The request (or the candidate plus its margins) is checked against the VOD, then cut to
    the candidate's export bounds and to at most 180 s around the clip.
    """
    start = max(0.0, candidate.start_s - TIMELINE_DEFAULT_MARGIN_S) if start_s is None else start_s
    end = min(duration_s, candidate.end_s + TIMELINE_DEFAULT_MARGIN_S) if end_s is None else end_s
    if not (0.0 <= start < end <= duration_s) or end - start > MAX_TIMELINE_SPAN_S:
        raise ApiException(
            422,
            "invalid_timeline_bounds",
            "The timeline has to stay inside the VOD and cover at most 10 minutes.",
            {"duration_s": duration_s, "max_span_s": MAX_TIMELINE_SPAN_S},
        )
    bounds = (
        (export.min_start_s, export.max_end_s)
        if export.min_start_s is not None and export.max_end_s is not None
        else None
    )
    served = served_timeline_span(
        start, end, clip_start_s=candidate.start_s, clip_end_s=candidate.end_s, bounds=bounds
    )
    if served is None:
        assert bounds is not None  # only bounds can leave nothing
        raise ApiException(
            422,
            "invalid_timeline_bounds",
            "The timeline has to overlap the part of the VOD this clip can be trimmed in.",
            {
                "duration_s": duration_s,
                "max_span_s": MAX_TIMELINE_SPAN_S,
                "min_start_s": bounds[0],
                "max_end_s": bounds[1],
            },
        )
    return served
