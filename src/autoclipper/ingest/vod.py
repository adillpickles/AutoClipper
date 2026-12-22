"""Gather everything one VOD needs, in one go: metadata, viewer clips, chat and audio.

`ingest_vod` runs four steps for one VOD (docs/data/collection-plan.md § Ingest) and records each
in the catalog (`autoclipper.ingest.catalog`):

1. ``vod_meta``: Get Videos (`HelixClient.get_videos`); the row goes into
   ``<data_dir>/processed/vods.parquet`` (one row per VOD, replaced on re-fetch).
2. ``clips``: the viewer-clip snapshot (`fetch_vod_clips`), written once as
   ``processed/clips/<snapshot_id>.parquet`` with a manifest ``<snapshot_id>.json`` next to it:
   capture times, the creation-time span searched, coverage, and whether the VOD was at least
   7 days old at capture (docs/data/labeling.md § 7). A snapshot is immutable: once taken, a
   re-run never takes another, unless it can no longer be read (`_snapshot_exists`).
3. ``chat``: the chat replay (`download_chat`), saved pseudonymized as
   ``interim/chat/<video_id>.parquet``. The raw file with usernames is deleted after parsing,
   and also when the download or the parse fails, so no username stays on disk.
4. ``audio``: the audio (`prepare_vod_audio`), or a video or audio file the user already has
   (`normalize_audio`), as ``interim/audio/<video_id>.wav``.

The audio of a Twitch VOD downloads while the chat does, when the drive has room for both: the
chat takes minutes, mostly spent waiting for Twitch. The steps are still recorded and reported in
order, the audio step once the chat step has ended.

A step whose catalog row is ``ok`` (and whose output is still there) or ``unavailable`` is
skipped, so running again picks up only what failed. A failing step is recorded as ``failed``
with its reason and the other steps still run; the clip snapshot needs the metadata, so it is
recorded as failed (or unavailable) when the metadata is.

**YouTube** (#376): a ``yt-<id>`` video takes its metadata from yt-dlp
(`autoclipper.ingest.youtube.fetch_youtube_video`; its "Most replayed" curve is saved as
``processed/youtube/<key>.json``). The clip step doesn't apply: it is reported as ``skipped``
and gets no catalog row. The chat step reads a live-stream replay's chat when YouTube has one
(`autoclipper.ingest.youtube_chat.download_youtube_live_chat`; ``unavailable`` when the video
has no chat replay); its raw JSON-lines file is deleted after parsing and on failure. The audio
step downloads as for Twitch, and a fifth step, ``video``, downloads the picture and joins it
with that audio into ``raw/video/<key>/full.mp4`` (`download_youtube_video`), unless the user
gave a file.

Different VODs can be ingested at once from several threads (#262): the tables they share
(the catalog, ``processed/vods.parquet`` and ``processed/broadcasters.parquet``) are read and
rewritten under `autoclipper.ingest.catalog.SHARED_TABLES_LOCK`, and every other file is the
VOD's own. Two runs for the same VOD at once aren't supported; the API runs them one after
another. On Windows, reads and atomic writes of these tables wait out a file another process
holds open for a moment (`autoclipper.ingest.catalog.read_table`, #246).
"""

import contextlib
import dataclasses
import hashlib
import json
import logging
import threading
from collections.abc import Callable
from concurrent.futures import Future
from concurrent.futures import wait as futures_wait
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from operator import attrgetter
from pathlib import Path
from typing import Final, Literal

import pyarrow as pa
import pyarrow.parquet as pq
from pydantic import SecretStr

from autoclipper import tables
from autoclipper.disk_space import (
    InsufficientDiskSpaceError,
    check_free_space,
    disk_filled_up,
    is_disk_full,
)
from autoclipper.ffmpeg import FFmpegError, Runner, probe, says_file_is_bad
from autoclipper.fsutil import replace_with_retry
from autoclipper.ingest import chat as chat_module
from autoclipper.ingest.catalog import (
    SHARED_TABLES_LOCK,
    CatalogEntry,
    Status,
    read_catalog,
    read_table,
    record,
)
from autoclipper.ingest.catalog import write_table_atomically as _write_table
from autoclipper.ingest.chat_coverage import ChatCoverage, chat_coverage
from autoclipper.ingest.clips import VodClips, fetch_vod_clips
from autoclipper.ingest.media import (
    Downloader,
    NormalizedAudio,
    VodAccessRestrictedError,
    VodUnavailableError,
    audio_download_estimate_bytes,
    check_audio_conversion_space,
    check_audio_download_space,
    download_audio,
    normalize_audio,
    normalized_audio_path,
    prepare_vod_audio,
    raw_audio_dir,
    validate_video_id,
    video_path_key,
)
from autoclipper.ingest.twitch_api import (
    Broadcaster,
    HelixClient,
    MutedSegment,
    TwitchNotFoundError,
    Vod,
)
from autoclipper.ingest.youtube import (
    UNSUPPORTED_PREFIX,
    InfoFetcher,
    YouTubeLookupError,
    YouTubeVideo,
    curve_recheck_due,
    download_youtube_video,
    fetch_youtube_video,
    to_broadcaster,
    to_vod,
    write_youtube_meta,
    youtube_meta_exists,
    youtube_video_path,
)
from autoclipper.ingest.youtube_chat import (
    LiveChatFetcher,
    chat_recheck_due,
    download_youtube_live_chat,
    probe_youtube_live_chat,
    remove_youtube_live_chat_files,
    youtube_live_chat_raw_path,
)
from autoclipper.schemas import is_youtube_video_id

log = logging.getLogger(__name__)

STAGE_VERSION: Final = "1"
"""Bump when a step's output changes for the same input."""

CHAT_STAGE_VERSION: Final = "2"
"""The chat step's catalog ``stage_version``. ``"2"`` (#240): downloaded with ``--threads 1``
and coverage-checked, so a partly missing replay was already retried; ``"1"`` rows predate
that, and a partly missing replay saved under one is downloaded again once."""

STEPS: Final = ("vod_meta", "clips", "chat", "audio")
# Pilot VODs must be at least this old when their clips are captured (labeling.md § 7).
MIN_VOD_AGE: Final = timedelta(days=7)

type StepName = Literal["vod_meta", "clips", "chat", "audio", "video"]
type Outcome = Literal["ok", "skipped", "failed", "unavailable"]


@dataclass(frozen=True, slots=True)
class StepResult:
    """How one step went in this run.

    Attributes:
        step: The catalog ``object_type``.
        outcome: ``skipped`` when an earlier run finished it (or found it unavailable).
        detail: What was written, or why it failed.
    """

    step: StepName
    outcome: Outcome
    detail: str


@dataclass(frozen=True, slots=True)
class IngestReport:
    """The steps of one `ingest_vod` run, in order."""

    video_id: str
    steps: tuple[StepResult, ...]

    @property
    def failed(self) -> bool:
        """True when any step failed in this run."""
        return any(step.outcome == "failed" for step in self.steps)


@dataclass(frozen=True, slots=True)
class IngestTools:
    """What the steps call; tests pass fakes.

    Attributes:
        helix: The Twitch API client, or None when no credentials are configured (the metadata
            and clip steps then fail with `missing_helix`).
        salt: The chat hash salt, or None when it isn't configured (clips and chat fail).
        chat_runner: Runs TwitchDownloaderCLI; the default ends the tool after its per-run
            timeout (`chat_download_timeout_s`, #89).
        chat_binary: The TwitchDownloaderCLI executable (default: looked up on PATH).
        downloader: Downloads the audio (default yt-dlp).
        runner: Executes FFmpeg and FFprobe.
        clock: The current time, timezone-aware.
        missing_helix: Why `helix` is None, shown in the catalog.
        missing_salt: Why `salt` is None, shown in the catalog.
        stop: Set when the caller is shutting down: a failed chat download isn't tried again
            (`autoclipper.ingest.chat.download_chat`'s `stop`).
        chat_progress: Whether the chat download reports its progress to `ingest_vod`'s
            `on_chat_progress` (#333). False runs the tool as before #333, with no progress
            (``AUTOCLIPPER_CHAT_PROGRESS=0``, the kill switch).
        youtube_info: Reads a YouTube page's yt-dlp info (default: yt-dlp itself, #376).
        youtube_live_chat: Downloads a YouTube video's live chat replay to the given path and
            returns False when the video has none (default: yt-dlp itself, #376).
    """

    helix: HelixClient | None = None
    salt: SecretStr | None = None
    chat_runner: chat_module.CommandRunner = chat_module.run_command
    chat_binary: str | Path | None = None
    downloader: Downloader | None = None
    runner: Runner | None = None
    clock: Callable[[], datetime] = lambda: datetime.now(tz=UTC)
    missing_helix: str = "Twitch API credentials are not configured"
    missing_salt: str = "AUTOCLIPPER_CHAT_HASH_SALT is not configured"
    stop: threading.Event | None = None
    chat_progress: bool = True
    youtube_info: InfoFetcher | None = None
    youtube_live_chat: LiveChatFetcher | None = None


# --- Paths -------------------------------------------------------------------------------------


def vods_path(data_dir: Path) -> Path:
    """``<data_dir>/processed/vods.parquet``."""
    return data_dir / "processed" / "vods.parquet"


def broadcasters_path(data_dir: Path) -> Path:
    """``<data_dir>/processed/broadcasters.parquet``."""
    return data_dir / "processed" / "broadcasters.parquet"


def clips_dir(data_dir: Path) -> Path:
    """``<data_dir>/processed/clips/``: one snapshot Parquet and manifest JSON per capture."""
    return data_dir / "processed" / "clips"


def chat_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/interim/chat/<video_id>.parquet``."""
    return data_dir / "interim" / "chat" / f"{video_path_key(video_id)}.parquet"


def raw_chat_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/raw/chat/<video_id>.json``, deleted after parsing."""
    return data_dir / "raw" / "chat" / f"{video_path_key(video_id)}.json"


def audio_source_path(data_dir: Path, video_id: str) -> Path:
    """``<data_dir>/interim/audio/<video_id>.source.json``: identity of a local-file WAV."""
    return normalized_audio_path(data_dir, video_id).with_suffix(".source.json")


def snapshot_id_for(video_id: str, captured_at: datetime) -> str:
    """``<video_id>-<capture start as YYYYMMDDTHHMMSSZ>``, unique per capture."""
    return f"{video_id}-{captured_at.astimezone(UTC):%Y%m%dT%H%M%SZ}"


# --- The run -----------------------------------------------------------------------------------


def ingest_vod(
    video_id: str,
    *,
    data_dir: Path,
    tools: IngestTools,
    media_file: Path | None = None,
    after_vod_meta: Callable[[Vod | None], None] | None = None,
    on_step: Callable[[StepResult], None] | None = None,
    on_audio_progress: Callable[[float], None] | None = None,
    on_chat_progress: Callable[[float], None] | None = None,
    on_video_progress: Callable[[float], None] | None = None,
) -> IngestReport:
    """Run the four ingest steps for one VOD, skipping the ones already done.

    A YouTube video (``yt-<id>``, #376) skips the clip and chat steps (reported, not recorded)
    and adds the ``video`` step (see the module docstring).

    Args:
        video_id: The Twitch video ID, or ``yt-<YouTube ID>``.
        data_dir: The data directory (``get_settings().data_dir``).
        tools: The API client, salt and downloaders.
        media_file: A video or audio file of this VOD the user already has; the audio step then
            converts it instead of downloading. It must start at the VOD's start.
        after_vod_meta: Called right after the metadata step, with the resolved VOD (or None
            when it couldn't be resolved), before anything is downloaded. An exception it
            raises propagates and the remaining steps are skipped without catalog rows, so a
            later run picks them up. `analyze_vod` uses it to reject unresolved metadata, a
            non-archive video or a mismatched ``--video`` file before fetching anything
            (api-contract.md § 3.5).
        on_step: Called with each step's result as the step completes, in step order (a
            skipped step completes too); the metadata step's result is reported only after
            ``after_vod_meta`` passes, so a VOD rejected there never reads as completed. The
            API worker uses it to report job progress (api-contract.md § 3.4); an exception it
            raises propagates like ``after_vod_meta``'s.
        on_audio_progress: Called with the fraction of the audio download done while it runs
            (#287), throttled; not while a file the user has is converted. An exception it
            raises is logged and stops the reports, never the download.
        on_chat_progress: Called with the fraction of the chat replay's comments downloaded
            while the tool runs (#333), unless `IngestTools.chat_progress` is off. Each try
            and a second download of a gappy replay start again from 0. An exception it raises
            is logged and stops the reports, never the download.
        on_video_progress: Called with the fraction of a YouTube video's picture downloaded
            while it runs, like `on_audio_progress`.

    Raises:
        InvalidVideoIdError: `video_id` isn't a Twitch video ID.
        InsufficientDiskSpaceError: A download's free-space check failed and it didn't start, or
            the drive was full when the video's details were saved.
        FileNotFoundError: `media_file` doesn't exist.
    """
    ahead = _AudioAhead(on_audio_progress)
    try:
        return _ingest_steps(
            video_id,
            data_dir=data_dir,
            tools=tools,
            media_file=media_file,
            after_vod_meta=after_vod_meta,
            on_step=on_step,
            on_audio_progress=on_audio_progress,
            on_chat_progress=on_chat_progress,
            on_video_progress=on_video_progress,
            ahead=ahead,
        )
    except Exception:
        # The caller may try again at once: never leave a download writing the same files.
        ahead.wait()
        raise


class _AudioAhead:
    """The audio step's download, running while the chat still downloads.

    The chat's tool spends minutes waiting for Twitch's answers, and the audio comes from other
    servers. The thread is a daemon, so an interrupt (Ctrl+C) doesn't wait for the download; the
    next run resumes it. Progress is held back until the audio step begins (`result`), so the
    steps are still reported one after another.
    """

    def __init__(self, on_progress: Callable[[float], None] | None) -> None:
        self._on_progress = on_progress
        self._outcome: Future[NormalizedAudio] | None = None
        self._reporting = False
        self._fraction: float | None = None
        self._lock = threading.Lock()

    @property
    def started(self) -> bool:
        return self._outcome is not None

    def start(self, work: Callable[[], NormalizedAudio]) -> None:
        """Run `work` in the background."""
        outcome = self._outcome = Future[NormalizedAudio]()

        def run() -> None:
            try:
                outcome.set_result(work())
            except BaseException as exc:
                outcome.set_exception(exc)

        threading.Thread(target=run, name="audio-ahead", daemon=True).start()

    def progress(self, fraction: float) -> None:
        """Take the download's progress, and report it once the audio step has begun."""
        with self._lock:
            self._fraction = fraction
            if self._reporting and self._on_progress is not None:
                self._on_progress(fraction)

    def result(self) -> NormalizedAudio:
        """The audio, waiting for it; raises what the download raised."""
        assert self._outcome is not None
        with self._lock:
            self._reporting = True
            if self._fraction is not None and self._on_progress is not None:
                try:
                    self._on_progress(self._fraction)
                except Exception:
                    log.warning("audio progress report failed; no further reports", exc_info=True)
                    self._on_progress = None
        self.wait()
        return self._outcome.result()

    def wait(self) -> None:
        """Wait for the download to end, if it was started."""
        # In short waits: on Windows, Ctrl+C can't end a long one.
        while self._outcome is not None and not self._outcome.done():
            futures_wait([self._outcome], timeout=0.5)


def _ingest_steps(
    video_id: str,
    *,
    data_dir: Path,
    tools: IngestTools,
    media_file: Path | None,
    after_vod_meta: Callable[[Vod | None], None] | None,
    on_step: Callable[[StepResult], None] | None,
    on_audio_progress: Callable[[float], None] | None,
    on_chat_progress: Callable[[float], None] | None,
    on_video_progress: Callable[[float], None] | None,
    ahead: _AudioAhead,
) -> IngestReport:
    """`ingest_vod`'s steps; `ahead` runs the audio download while the chat downloads."""
    validate_video_id(video_id)
    youtube = is_youtube_video_id(video_id)
    if media_file is not None and not media_file.is_file():
        raise FileNotFoundError(f"media file not found: {media_file}")
    # A raw replay left by an interrupted run holds usernames: remove it before any early exit.
    raw_chat = raw_chat_path(data_dir, video_id)
    chat_module.remove_raw_chat(raw_chat)
    raw_live_chat = youtube_live_chat_raw_path(data_dir, video_id)
    remove_youtube_live_chat_files(raw_live_chat)
    catalog = read_catalog(data_dir)
    results: list[StepResult] = []

    def done_before(step: StepName, output_exists: bool) -> CatalogEntry | None:
        entry = catalog.get((step, video_id))
        if entry is None or entry.status == "failed":
            return None
        if entry.status == "ok" and not output_exists:
            return None  # the output was removed: do it again
        return entry

    def finish(
        step: StepName, status: Status, tool: str, detail: str, *, fire: bool = True
    ) -> StepResult:
        error = None if status == "ok" else detail
        version = CHAT_STAGE_VERSION if step == "chat" else STAGE_VERSION
        entry = CatalogEntry(step, video_id, status, tool, version, tools.clock(), error)
        try:
            record(data_dir, entry)
        except OSError as exc:
            # The video step runs last and often fails on a full drive, which can stop the
            # catalog write too (#377). The step's outcome still goes back in the report; the
            # next run doesn't see it, so it checks the file again or retries.
            if step != "video":
                _raise_if_disk_full(exc, data_dir)
                raise
            log.warning(
                "ingest catalog not written step=video video_id=%s", video_id, exc_info=True
            )
        catalog[(step, video_id)] = entry
        log.info("ingest step=%s video_id=%s status=%s", step, video_id, status)
        result = StepResult(step, status, detail)
        results.append(result)
        if fire and on_step is not None:
            on_step(result)
        return result

    def not_applicable(step: StepName, detail: str) -> None:
        result = StepResult(step, "skipped", detail)
        results.append(result)
        if on_step is not None:
            on_step(result)

    def skip(step: StepName, entry: CatalogEntry, *, fire: bool = True) -> None:
        detail = "done in an earlier run" if entry.status == "ok" else f"unavailable: {entry.error}"
        result = StepResult(step, "skipped", detail)
        results.append(result)
        if fire and on_step is not None:
            on_step(result)

    # 1. Metadata. Its completion is reported only after the caller's checks pass, so a VOD
    # rejected in `after_vod_meta` fails the run at `resolving_vod` (api-contract.md § 3.4).
    vod: Vod | None = None
    meta_entry = done_before(
        "vod_meta",
        read_vod(data_dir, video_id) is not None
        and (not youtube or youtube_meta_exists(data_dir, video_id)),
    )
    # A YouTube video saved without a "Most replayed" curve may have one by now (#376).
    rechecked = (
        _recheck_youtube_curve(data_dir, video_id, tools, finish)
        if meta_entry is not None
        and youtube
        and curve_recheck_due(data_dir, video_id, tools.clock())
        else None
    )
    if rechecked is not None:
        vod = rechecked
    elif meta_entry is not None:
        skip("vod_meta", meta_entry, fire=False)
        vod = read_vod(data_dir, video_id)
    elif youtube:
        vod = _youtube_meta(data_dir, video_id, tools, finish)
    elif tools.helix is None:
        finish("vod_meta", "failed", "helix", tools.missing_helix, fire=False)
    else:
        try:
            (vod,) = tools.helix.get_videos([video_id])
        except TwitchNotFoundError:
            finish(
                "vod_meta",
                "unavailable",
                "helix",
                "Twitch has no published video with this ID",
                fire=False,
            )
        except Exception as exc:  # recorded, not fatal
            finish("vod_meta", "failed", "helix", _describe(exc), fire=False)
        else:
            try:
                _write_vod(data_dir, vod)
            except OSError as exc:
                finish("vod_meta", "failed", "helix", _not_saved(exc, data_dir), fire=False)
                vod = None
            else:
                finish("vod_meta", "ok", "helix", f"wrote {vods_path(data_dir)}", fire=False)

    if after_vod_meta is not None:
        # The one point where the resolved VOD is known before anything is downloaded.
        meta_ok = catalog[("vod_meta", video_id)].status == "ok"
        after_vod_meta(vod if meta_ok else None)
    if on_step is not None:
        on_step(results[-1])  # the metadata step's result, reported once its checks passed

    # 2. Viewer clips (needs the metadata). YouTube has none: reported, never recorded.
    clips_entry = None if youtube else done_before("clips", _snapshot_exists(data_dir, video_id))
    if youtube:
        not_applicable("clips", "YouTube videos have no viewer clips")
    elif clips_entry is not None:
        skip("clips", clips_entry)
    elif vod is None:
        meta_status = catalog[("vod_meta", video_id)].status
        status: Status = "unavailable" if meta_status == "unavailable" else "failed"
        finish("clips", status, "helix", "needs the VOD's metadata, which isn't available")
    elif tools.helix is None:
        finish("clips", "failed", "helix", tools.missing_helix)
    elif tools.salt is None:
        finish("clips", "failed", "helix", tools.missing_salt)
    else:
        try:
            manifest = _take_snapshot(data_dir, vod, tools.helix, tools.salt, tools.clock)
        except Exception as exc:  # recorded, not fatal
            finish("clips", "failed", "helix", _describe(exc))
        else:
            flag = "" if manifest["mature"] else "; the VOD was under 7 days old (flagged)"
            finish(
                "clips",
                "ok",
                "helix",
                f"{manifest['n_clips']} clips in snapshot {manifest['snapshot_id']}{flag}",
            )

    # A VOD Twitch doesn't have (deleted, expired, unpublished) has no chat or audio either.
    vod_gone = catalog[("vod_meta", video_id)].status == "unavailable"
    gone = (
        "the video is unavailable (YouTube won't show it here)"
        if youtube
        else "the VOD is unavailable (Twitch has no published video with this ID)"
    )

    duration_s = None if vod is None or vod.duration_s <= 0 else vod.duration_s
    wav = normalized_audio_path(data_dir, video_id)
    source_file = audio_source_path(data_dir, video_id)

    def audio_tool() -> str:
        return LOCAL_FILE_TOOL if media_file is not None else _ytdlp_tool()

    def audio_done(local_identity: dict[str, object] | None = None) -> CatalogEntry | None:
        """The audio step's row, when an earlier run got it from the same source as this one."""
        entry = done_before("audio", wav.is_file())
        if entry is None or _audio_cache_matches(entry, source_file, media_file, local_identity):
            return entry
        return None  # source changed (downloaded <-> local file, or local file changed)

    def invalidate_audio() -> None:
        # Invalidate any earlier `ok` audio cache before replacing the WAV, so an
        # interruption between replacing the WAV and writing its new source metadata never
        # lets a later run skip normalization against stale source metadata.
        prior_audio = catalog.get(("audio", video_id))
        if prior_audio is not None and prior_audio.status == "ok":
            invalidated = CatalogEntry(
                "audio",
                video_id,
                "failed",
                audio_tool(),
                STAGE_VERSION,
                tools.clock(),
                "audio source changed; rebuilding",
            )
            record(data_dir, invalidated)
            catalog[("audio", video_id)] = invalidated
        _unlink_quietly(source_file)

    def download_vod_audio(on_progress: Callable[[float], None] | None) -> NormalizedAudio:
        invalidate_audio()
        # Remove any stale WAV (e.g. from a previous local file) so prepare_vod_audio's
        # normalize_audio call never reuses it by duration alone.
        _unlink_quietly(wav)
        return prepare_vod_audio(
            video_id,
            data_dir=data_dir,
            downloader=tools.downloader,
            runner=tools.runner,
            on_progress=on_progress,
            duration_s=duration_s,
        )

    # 3. Chat. A Twitch VOD's audio downloads meanwhile (`_AudioAhead`).
    chat_file = chat_path(data_dir, video_id)
    chat_entry = done_before("chat", chat_file.is_file())
    # A replay saved by an older chat stage (before #240's --threads 1) that is partly missing
    # is downloaded again, once: whatever happens, the step's new row carries the current
    # `CHAT_STAGE_VERSION`, so a replay that is gappy on Twitch's side isn't fetched forever.
    # The saved file stays in place unless the new download covers more of the VOD. (YouTube
    # live chat replays come from yt-dlp, not TwitchDownloader, so this is Twitch-only.)
    redo_from: ChatCoverage | None = None
    can_download = tools.salt is not None and not vod_gone
    if (
        not youtube
        and chat_entry is not None
        and chat_entry.status == "ok"
        and chat_entry.stage_version != CHAT_STAGE_VERSION
        and duration_s
        and can_download
    ):
        saved = _saved_chat_coverage(chat_file, duration_s)
        if saved is not None and saved.partly_missing:
            _log_partly_missing(video_id, saved, "saved by an older stage; downloading it again")
            redo_from, chat_entry = saved, None
    # YouTube had no chat replay for this video a while ago; it may have one by now. The saved
    # answer stands unless YouTube gives a new one.
    no_chat_before: CatalogEntry | None = None
    if (
        youtube
        and chat_entry is not None
        and chat_entry.status == "unavailable"
        and not vod_gone
        and chat_recheck_due(
            data_dir, video_id, answered_at=chat_entry.created_at, now=tools.clock()
        )
    ):
        no_chat_before, chat_entry = chat_entry, None
    tool = (
        _ytdlp_tool() if youtube else f"{chat_module.TOOL_NAME}@{chat_module.PINNED_TOOL_VERSION}"
    )
    if chat_entry is not None:
        skip("chat", chat_entry)
    elif vod_gone:
        finish("chat", "unavailable", tool, gone)
    elif tools.salt is None and not youtube:
        finish("chat", "failed", tool, tools.missing_salt)
    elif tools.salt is None:
        # Without a salt a live chat replay can't be pseudonymized; still skip cleanly when
        # the video has no replay (the common YouTube case).
        try:
            has_replay = probe_youtube_live_chat(
                video_id, raw_live_chat, fetcher=tools.youtube_live_chat
            )
        except Exception as exc:  # recorded, not fatal
            if no_chat_before is not None:
                log.warning("youtube chat recheck failed video_id=%s error=%s", video_id, exc)
                skip("chat", no_chat_before)
            else:
                finish("chat", "failed", tool, _describe(exc))
        else:
            if has_replay:
                finish("chat", "failed", tool, tools.missing_salt)
            else:
                finish("chat", "unavailable", tool, _NO_YOUTUBE_CHAT)
    else:
        salt = tools.salt
        if (
            not youtube
            and media_file is None
            and audio_done() is None
            and _room_for_chat_and_audio(data_dir, duration_s)
        ):
            ahead.start(lambda: download_vod_audio(ahead.progress))

        def download_twitch() -> chat_module.ChatReplay:
            try:
                return chat_module.download_chat(
                    video_id,
                    raw_chat,
                    salt=salt,
                    binary=tools.chat_binary,
                    runner=tools.chat_runner,
                    # A stalled tool fails the step instead of hanging the run (#89).
                    timeout_s=chat_module.chat_download_timeout_s(duration_s),
                    stop=tools.stop,
                    on_progress=on_chat_progress if tools.chat_progress else None,
                    duration_s=duration_s,
                )
            finally:
                # The raw replay holds usernames: never leave it behind, not after a failure
                # and not after an interrupt (Ctrl+C) either.
                chat_module.remove_raw_chat(raw_chat)

        def download() -> chat_module.ChatReplay | None:
            if youtube:
                return download_youtube_live_chat(
                    video_id,
                    raw_live_chat,
                    salt=salt,
                    fetcher=tools.youtube_live_chat,
                )
            return download_twitch()

        replay: chat_module.ChatReplay | None = None
        try:
            replay = download()
            if replay is None:
                # YouTube videos without a live chat replay: nothing to read, nothing to warn.
                finish("chat", "unavailable", tool, _NO_YOUTUBE_CHAT)
            else:
                coverage = None
                if not youtube and duration_s is not None:
                    coverage = _replay_coverage(replay, duration_s)
                    if coverage.partly_missing:
                        replay, coverage = _retry_partly_missing(
                            video_id, replay, coverage, download_twitch
                        )
                if (
                    redo_from is not None
                    and coverage is not None
                    and not _covers_more(coverage, redo_from)
                ):
                    raise _KeepSavedChat(coverage)
                _write_chat(chat_file, replay)
                if youtube:
                    finish(
                        "chat",
                        "ok",
                        tool,
                        f"{len(replay.messages)} messages in {chat_file}",
                    )
                else:
                    version = replay.tool_version or chat_module.PINNED_TOOL_VERSION
                    detail = f"{len(replay.messages)} messages in {chat_file}"
                    if redo_from is not None:
                        detail = (
                            f"downloaded again (the saved replay had chat in "
                            f"{redo_from.n_covered} of {redo_from.n_stretches} stretches): "
                            f"{detail}"
                        )
                    if coverage is not None:
                        detail += _chat_coverage_note(video_id, coverage)
                    finish("chat", "ok", f"{chat_module.TOOL_NAME}@{version}", detail)
        except InsufficientDiskSpaceError:
            # A precondition failure, not a missing input: fail the run before downloading.
            raise
        except Exception as exc:  # recorded, not fatal
            if (
                no_chat_before is not None
                and replay is None
                and not isinstance(exc, chat_module.ChatDownloadError)  # a replay it can't read
            ):
                log.warning("youtube chat recheck failed video_id=%s error=%s", video_id, exc)
                skip("chat", no_chat_before)
            elif redo_from is None:
                finish("chat", "failed", tool, _describe(exc))
            else:  # the saved replay is still the best chat there is; never redo it again
                why = (
                    f"downloading it again found no more chat (chat in {exc.coverage.n_covered} "
                    f"of {exc.coverage.n_stretches} stretches)"
                    if isinstance(exc, _KeepSavedChat)
                    else f"downloading it again failed ({type(exc).__name__})"
                )
                log.warning("kept the saved chat replay video_id=%s reason=%s", video_id, why)
                finish(
                    "chat",
                    "ok",
                    tool,
                    f"kept the saved replay in {chat_file}: {why}"
                    + _chat_coverage_note(video_id, redo_from),
                )

    # 4. Audio.
    aliases_wav = media_file is not None and _paths_match(media_file, wav)
    local_identity: dict[str, object] | None = None
    if media_file is not None:
        try:
            local_identity = _local_file_identity(media_file)
        except OSError as exc:
            if not aliases_wav:
                _unlink_quietly(wav)
            _unlink_quietly(source_file)
            finish("audio", "failed", audio_tool(), _describe(exc))
            return IngestReport(video_id, tuple(results))
    audio_entry = None if ahead.started else audio_done(local_identity)
    if audio_entry is not None:
        if audio_entry.status == "ok" and audio_entry.tool == LOCAL_FILE_TOOL and vod is not None:
            # Audio from a local file is checked against the VOD's length, which an earlier run
            # may not have known (its metadata step failed). Check the cached audio now, as a
            # first run would, instead of keeping audio that may not be this VOD's.
            try:
                _check_media_length(
                    probe(wav, runner=tools.runner).duration_s, vod.duration_s, media_file or wav
                )
            except Exception as exc:  # the wrong length, or unreadable: recorded, not fatal
                if isinstance(exc, FFmpegError) and not says_file_is_bad(exc):
                    # The check didn't run, so it says nothing about the audio: keep it.
                    log.warning("cached audio not checked video_id=%s error=%s", video_id, exc)
                    skip("audio", audio_entry)
                else:
                    if not aliases_wav:
                        _unlink_quietly(wav)
                    _unlink_quietly(source_file)
                    finish("audio", "failed", LOCAL_FILE_TOOL, _describe(exc))
            else:
                skip("audio", audio_entry)
        else:
            skip("audio", audio_entry)
    elif vod_gone and media_file is None:
        _unlink_quietly(wav)
        _unlink_quietly(source_file)
        finish("audio", "unavailable", audio_tool(), gone)
    else:
        prior_audio = catalog.get(("audio", video_id))
        # Anything already on disk or in the catalog could be written or removed before
        # `normalize_audio` reaches its own space check; check first so a refusal leaves it all.
        has_prior_cache = (
            (prior_audio is not None and prior_audio.status == "ok")
            or source_file.exists()
            or (not aliases_wav and wav.exists())
        )
        try:
            if ahead.started:
                audio = ahead.result()
            elif media_file is not None:
                if has_prior_cache:
                    check_audio_conversion_space(
                        media_file, video_id, data_dir=data_dir, runner=tools.runner
                    )
                invalidate_audio()
                audio = normalize_audio(
                    media_file,
                    video_id,
                    data_dir=data_dir,
                    runner=tools.runner,
                    force=not aliases_wav,
                )
            else:
                check_audio_download_space(data_dir, duration_s)
                audio = download_vod_audio(on_audio_progress)
            if media_file is not None and vod is not None:
                _check_media_length(audio.duration_s, vod.duration_s, media_file)
            if media_file is not None:
                identity = _local_file_identity(media_file) if aliases_wav else local_identity
                assert identity is not None
                _write_audio_source(source_file, identity)
        except (VodUnavailableError, VodAccessRestrictedError) as exc:
            if not aliases_wav:
                _unlink_quietly(wav)
            _unlink_quietly(source_file)
            finish("audio", "unavailable", audio_tool(), _describe(exc))
        except MediaLengthError as exc:
            if not aliases_wav:
                _unlink_quietly(wav)  # its timeline doesn't match the VOD's
            _unlink_quietly(source_file)
            finish("audio", "failed", audio_tool(), _describe(exc))
        except InsufficientDiskSpaceError:
            # A precondition failure: the check runs before any write or delete, so the
            # earlier audio cache (if any) is left as it was.
            raise
        except Exception as exc:  # recorded, not fatal
            if not aliases_wav:
                _unlink_quietly(wav)
            _unlink_quietly(source_file)
            finish("audio", "failed", audio_tool(), _describe(exc))
        else:
            finish("audio", "ok", audio_tool(), f"{audio.duration_s:.1f} s in {audio.path}")

    # 5. A YouTube video's picture, joined with its audio, unless the user gave a file.
    if youtube and media_file is None:
        video_out = youtube_video_path(data_dir, video_id)
        video_entry = done_before("video", video_out.is_file())
        audio_status = catalog[("audio", video_id)].status
        if video_entry is not None:
            skip("video", video_entry)
        elif audio_status != "ok":
            status_v: Status = "unavailable" if audio_status == "unavailable" else "failed"
            finish("video", status_v, _ytdlp_tool(), "needs the video's audio, which isn't here")
        else:
            try:
                # Returns the audio downloaded above at once (it is kept next to the WAV).
                audio_source = download_audio(
                    video_id, data_dir=data_dir, downloader=tools.downloader, runner=tools.runner
                )
                joined = download_youtube_video(
                    video_id,
                    data_dir=data_dir,
                    audio_file=audio_source,
                    duration_s=None if vod is None else vod.duration_s,
                    downloader=tools.downloader,
                    runner=tools.runner,
                    on_progress=on_video_progress,
                )
            except (VodUnavailableError, VodAccessRestrictedError) as exc:
                finish("video", "unavailable", _ytdlp_tool(), _describe(exc))
            except InsufficientDiskSpaceError:
                raise
            except Exception as exc:  # recorded, not fatal: the ranking needs only the audio
                finish("video", "failed", _ytdlp_tool(), _describe(exc))
            else:
                finish("video", "ok", _ytdlp_tool(), f"wrote {joined}")

    return IngestReport(video_id, tuple(results))


def _recheck_youtube_curve(
    data_dir: Path,
    video_id: str,
    tools: IngestTools,
    finish: Callable[..., StepResult],
) -> Vod | None:
    """Read a YouTube video's details again for its "Most replayed" curve (`curve_recheck_due`).

    Returns the refreshed `Vod` (the metadata step recorded ok again), or None when the lookup
    failed: the saved details stand, and nothing is recorded.
    """
    try:
        video = fetch_youtube_video(video_id, fetch_info=tools.youtube_info, clock=tools.clock)
        vod, meta = _save_youtube_details(data_dir, video)
    except Exception as exc:  # the saved details are still good
        log.warning("youtube curve recheck failed video_id=%s error=%s", video_id, exc)
        return None
    curve = "still no Most replayed curve" if video.heatmap is None else "a Most replayed curve"
    log.info("youtube curve recheck video_id=%s found=%s", video_id, video.heatmap is not None)
    finish("vod_meta", "ok", _ytdlp_tool(), f"read again: {meta} ({curve})", fire=False)
    return vod


def _save_youtube_details(data_dir: Path, video: YouTubeVideo) -> tuple[Vod, Path]:
    """Save a video's ``vods`` and channel rows and its details file; the row and the file."""
    vod = to_vod(video)
    _write_vod(data_dir, vod)
    write_broadcaster(data_dir, to_broadcaster(video))
    return vod, write_youtube_meta(data_dir, video)


def _raise_if_disk_full(exc: OSError, data_dir: Path) -> None:
    """Raise the app's disk-space error when `exc`, from saving a small file, is a full drive."""
    if is_disk_full(exc):
        raise disk_filled_up(data_dir, 0, what="save this video's details") from exc


def _not_saved(exc: OSError, data_dir: Path) -> str:
    """The metadata step's error when the details arrived but couldn't be written.

    Raises:
        InsufficientDiskSpaceError: The drive is full.
    """
    _raise_if_disk_full(exc, data_dir)
    log.warning("video details not saved", exc_info=exc)
    return DETAILS_NOT_SAVED


def _youtube_meta(
    data_dir: Path,
    video_id: str,
    tools: IngestTools,
    finish: Callable[..., StepResult],
) -> Vod | None:
    """The metadata step for a YouTube video: yt-dlp's details as ``vods`` and channel rows.

    A video YouTube won't show (private, removed) is ``unavailable``; one that is still live or
    has no length is ``failed`` with an error starting `UNSUPPORTED_PREFIX`, so a later run tries
    again (the stream may have ended) and analyze reports ``vod_unsupported``.
    """
    tool = _ytdlp_tool()
    try:
        video = fetch_youtube_video(video_id, fetch_info=tools.youtube_info, clock=tools.clock)
    except YouTubeLookupError as exc:
        log.warning("youtube lookup failed video_id=%s problem=%s: %s", video_id, exc.problem, exc)
        if exc.problem == "unavailable":
            finish("vod_meta", "unavailable", tool, exc.message, fire=False)
        elif exc.problem == "unsupported":
            finish("vod_meta", "failed", tool, f"{UNSUPPORTED_PREFIX}{exc.message}", fire=False)
        else:
            finish("vod_meta", "failed", tool, exc.message, fire=False)
        return None
    except Exception as exc:  # recorded, not fatal
        finish("vod_meta", "failed", tool, _describe(exc), fire=False)
        return None
    try:
        vod, meta = _save_youtube_details(data_dir, video)
    except OSError as exc:
        finish("vod_meta", "failed", tool, _not_saved(exc, data_dir), fire=False)
        return None
    curve = "no Most replayed curve" if video.heatmap is None else "a Most replayed curve"
    finish("vod_meta", "ok", tool, f"wrote {vods_path(data_dir)} and {meta} ({curve})", fire=False)
    return vod


# --- Steps -------------------------------------------------------------------------------------

# The catalog's `tool` for audio converted from a file the user gave (`--media`).
LOCAL_FILE_TOOL: Final = "local-file"

_NO_YOUTUBE_CHAT: Final = "YouTube has no chat replay for this video"
"""The chat step's detail when a YouTube video has no live chat replay to read."""

DETAILS_NOT_SAVED: Final = (
    "the video's details couldn't be saved: another program may have the file open, or the "
    "data folder can't be written to"
)
"""The ``vod_meta`` error when the details arrived but couldn't be written."""

# Bytes hashed from the start, middle and end of a local media file to detect in-place edits
# without reading multi-gigabyte VODs in full on every cached re-run.
_AUDIO_FINGERPRINT_CHUNK_BYTES: Final = 64 * 1024


def _local_file_identity(path: Path) -> dict[str, object]:
    """Identify a local media file by resolved path, stat metadata and sampled content hash."""
    resolved = path.resolve()
    stat = resolved.stat()
    size = stat.st_size
    digest = hashlib.sha256()
    with resolved.open("rb") as handle:
        if size <= 3 * _AUDIO_FINGERPRINT_CHUNK_BYTES:
            digest.update(handle.read())
        else:
            digest.update(handle.read(_AUDIO_FINGERPRINT_CHUNK_BYTES))
            handle.seek((size - _AUDIO_FINGERPRINT_CHUNK_BYTES) // 2)
            digest.update(handle.read(_AUDIO_FINGERPRINT_CHUNK_BYTES))
            handle.seek(size - _AUDIO_FINGERPRINT_CHUNK_BYTES)
            digest.update(handle.read(_AUDIO_FINGERPRINT_CHUNK_BYTES))
    return {
        "kind": "local_file",
        "path": str(resolved),
        "size": size,
        "mtime_ns": stat.st_mtime_ns,
        "sample_sha256": digest.hexdigest(),
    }


def _read_audio_source(path: Path) -> dict[str, object] | None:
    if not path.is_file():
        return None
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _room_for_chat_and_audio(data_dir: Path, duration_s: float | None) -> bool:
    """Whether the drive has room for both downloads at once; else they run one by one.

    Each download still makes its own check, whose failure is the one the user sees.
    """
    needed = audio_download_estimate_bytes(duration_s) + chat_module.chat_download_estimate_bytes(
        duration_s
    )
    try:
        check_free_space(raw_audio_dir(data_dir), needed, what="download the chat and audio")
    except InsufficientDiskSpaceError:
        return False
    return True


def _unlink_quietly(path: Path) -> None:
    """Remove `path` if present, ignoring OS errors (e.g. a locked file on Windows)."""
    with contextlib.suppress(OSError):
        path.unlink(missing_ok=True)


def _paths_match(a: Path, b: Path) -> bool:
    """True when `a` and `b` refer to the same file path (including symlinks/hardlinks)."""
    try:
        if a.exists() and b.exists():
            return a.samefile(b)
    except OSError:
        pass
    return a.resolve() == b.resolve()


def _write_audio_source(path: Path, identity: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(f".{path.name}.part")
    try:
        part.write_text(
            json.dumps(identity, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n"
        )
        replace_with_retry(part, path)
    except BaseException:
        _unlink_quietly(part)
        raise


def _audio_cache_matches(
    entry: CatalogEntry,
    source_file: Path,
    media_file: Path | None,
    local_identity: dict[str, object] | None,
) -> bool:
    """True when the cached audio entry was produced from the same source as this run."""
    if entry.status == "unavailable":
        return media_file is None
    if media_file is not None:
        return entry.tool == LOCAL_FILE_TOOL and _read_audio_source(source_file) == local_identity
    return entry.tool != LOCAL_FILE_TOOL and not source_file.exists()


# A local file may differ from Twitch's duration by this much (whichever is larger).
MEDIA_LENGTH_TOLERANCE_S: Final = 5.0
MEDIA_LENGTH_TOLERANCE_FRACTION: Final = 0.01


class MediaLengthError(Exception):
    """A ``--media`` file's length doesn't match the VOD's, so it isn't the whole VOD."""


def _check_media_length(media_s: float, vod_s: float, media_file: Path) -> None:
    tolerance = max(MEDIA_LENGTH_TOLERANCE_S, MEDIA_LENGTH_TOLERANCE_FRACTION * vod_s)
    if abs(media_s - vod_s) > tolerance:
        raise MediaLengthError(
            f"{media_file.name} is {media_s:.1f} s long but the VOD is {vod_s:.1f} s; pass a "
            "file of the whole VOD, starting at its start"
        )


def _describe(exc: BaseException) -> str:
    log.warning("ingest step failed: %s: %s", type(exc).__name__, exc)
    message = str(exc).strip() or "no details"
    return f"{type(exc).__name__}: {message}"[:1000]


def _ytdlp_tool() -> str:
    try:
        from yt_dlp import version
    except ImportError:  # pragma: no cover - yt-dlp is a dependency
        return "yt-dlp"
    return f"yt-dlp@{version.__version__}"


def _vod_row(vod: Vod) -> dict[str, object]:
    row = dataclasses.asdict(vod)
    row["muted_segments"] = [dataclasses.asdict(s) for s in vod.muted_segments]
    row["game_ids"] = None if vod.game_ids is None else list(vod.game_ids)
    return row


def _write_vod(data_dir: Path, vod: Vod) -> None:
    """Upsert `vod` into ``processed/vods.parquet`` (under `SHARED_TABLES_LOCK`, #262)."""
    path = vods_path(data_dir)
    with SHARED_TABLES_LOCK:
        rows = [] if not path.is_file() else read_table(path, schema=tables.VODS).to_pylist()
        rows = [row for row in rows if row["video_id"] != vod.video_id] + [_vod_row(vod)]
        rows.sort(key=lambda row: str(row["video_id"]))
        _write_table(pa.Table.from_pylist(rows, schema=tables.VODS), path)


def read_vod(data_dir: Path, video_id: str) -> Vod | None:
    """The VOD's row from ``processed/vods.parquet``, or None when it isn't there."""
    path = vods_path(data_dir)
    with SHARED_TABLES_LOCK:
        if not path.is_file():
            return None
        rows = read_table(path, schema=tables.VODS).to_pylist()
    for row in rows:
        if row["video_id"] == video_id:
            segments = tuple(MutedSegment(**s) for s in row["muted_segments"])
            game_ids = None if row["game_ids"] is None else tuple(row["game_ids"])
            return Vod(**{**row, "muted_segments": segments, "game_ids": game_ids})
    return None


def write_broadcaster(data_dir: Path, broadcaster: Broadcaster) -> None:
    """Upsert `broadcaster` into ``processed/broadcasters.parquet`` by ``broadcaster_id``."""
    path = broadcasters_path(data_dir)
    with SHARED_TABLES_LOCK:
        rows = (
            [] if not path.is_file() else read_table(path, schema=tables.BROADCASTERS).to_pylist()
        )
        rows = [row for row in rows if row["broadcaster_id"] != broadcaster.broadcaster_id] + [
            dataclasses.asdict(broadcaster)
        ]
        rows.sort(key=lambda row: str(row["broadcaster_id"]))
        _write_table(pa.Table.from_pylist(rows, schema=tables.BROADCASTERS), path)


def read_broadcaster(data_dir: Path, broadcaster_id: str) -> Broadcaster | None:
    """The broadcaster's row from ``processed/broadcasters.parquet``, or None when absent."""
    path = broadcasters_path(data_dir)
    with SHARED_TABLES_LOCK:
        if not path.is_file():
            return None
        for row in read_table(path, schema=tables.BROADCASTERS).to_pylist():
            if row["broadcaster_id"] == broadcaster_id:
                return Broadcaster(**row)
    return None


def read_broadcaster_login(data_dir: Path, broadcaster_id: str) -> str | None:
    """The canonical lowercased login for `broadcaster_id` from ``broadcasters.parquet``, if any."""
    path = broadcasters_path(data_dir)
    with SHARED_TABLES_LOCK:
        if not path.is_file():
            return None
        table = read_table(path, columns=["broadcaster_id", "login"])
        for row in table.to_pylist():
            if row["broadcaster_id"] == broadcaster_id:
                raw = row["login"]
                if isinstance(raw, str):
                    login = raw.strip().lower()
                    return login or None
                return None
    return None


def _snapshot_exists(data_dir: Path, video_id: str) -> bool:
    """A snapshot counts only with both its Parquet file and its manifest, and both readable.

    A damaged snapshot (a file cut short or overwritten) can't give any moment, so the next run
    takes a new one instead of keeping it forever; the damaged files stay, and readers take the
    newest readable snapshot.
    """
    directory = clips_dir(data_dir)
    return any(
        _readable_snapshot(manifest, manifest.with_suffix(".parquet"))
        for manifest in directory.glob(f"{validate_video_id(video_id)}-*.json")
    )


def _readable_snapshot(manifest: Path, parquet: Path) -> bool:
    if not parquet.is_file():
        return False
    try:
        data: object = json.loads(manifest.read_text(encoding="utf-8"))
        pq.read_metadata(parquet)
    except Exception as exc:  # unreadable JSON or Parquet, whatever the library raises
        log.warning("clip snapshot unreadable path=%s error=%s", manifest, type(exc).__name__)
        return False
    return isinstance(data, dict)


def _take_snapshot(
    data_dir: Path,
    vod: Vod,
    helix: HelixClient,
    salt: SecretStr,
    clock: Callable[[], datetime],
) -> dict[str, object]:
    started = clock()
    found: VodClips = fetch_vod_clips(helix, vod, salt=salt, captured_at=started, clock=clock)
    ended = clock()
    snapshot_id = snapshot_id_for(vod.video_id, started)
    rows = [dataclasses.asdict(clip) for clip in found.clips]
    parquet = clips_dir(data_dir) / f"{snapshot_id}.parquet"
    _write_table(pa.Table.from_pylist(rows, schema=tables.CLIPS), parquet)
    summary = found.summary
    age = started - vod.created_at
    manifest: dict[str, object] = {
        "snapshot_id": snapshot_id,
        "video_id": vod.video_id,
        "broadcaster_id": vod.broadcaster_id,
        "file": parquet.name,
        "capture_started_at": _iso(started),
        "capture_ended_at": _iso(ended),
        "search_started_at": _iso(summary.search_range.started_at),
        "search_ended_at": _iso(summary.search_range.ended_at),
        "n_ranges_queried": len(summary.ranges_queried),
        "saturated_ranges": [
            [_iso(r.started_at), _iso(r.ended_at)] for r in summary.saturated_ranges
        ],
        "complete": summary.complete,
        "n_clips": summary.n_clips,
        "n_without_vod_offset": summary.n_without_vod_offset,
        "vod_created_at": _iso(vod.created_at),
        "vod_age_days": round(age.total_seconds() / 86400, 3),
        "mature": age >= MIN_VOD_AGE,
        "stage_version": STAGE_VERSION,
    }
    text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    manifest_path = parquet.with_suffix(".json")
    temp = manifest_path.with_name(f".{manifest_path.name}.part")
    try:
        temp.write_text(text, encoding="utf-8", newline="\n")
        replace_with_retry(temp, manifest_path)
    except BaseException:
        # A snapshot without its manifest isn't pinned: remove it, so a retry leaves one.
        temp.unlink(missing_ok=True)
        parquet.unlink(missing_ok=True)
        raise
    return manifest


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


class _KeepSavedChat(Exception):
    """A fresh download of a partly missing saved replay covered no more of the VOD."""

    def __init__(self, coverage: ChatCoverage) -> None:
        super().__init__("the new download covers no more of the VOD")
        self.coverage = coverage


def _covers_more(new: ChatCoverage, old: ChatCoverage) -> bool:
    """Whether `new` covers more stretches than `old` (more messages breaks a tie)."""
    return (new.n_covered, new.n_messages) > (old.n_covered, old.n_messages)


def _replay_coverage(replay: chat_module.ChatReplay, duration_s: float) -> ChatCoverage:
    return chat_coverage((m.offset_s for m in replay.messages), duration_s)


def _saved_chat_coverage(path: Path, duration_s: float) -> ChatCoverage | None:
    """The coverage of a saved chat table, or None when it can't be read (left to analyze)."""
    try:
        offsets = pq.read_table(path, columns=["offset_s"], memory_map=False)["offset_s"]
    except Exception as exc:  # an unreadable file is analyze's to report, not a reason to refetch
        log.warning("saved chat unreadable path=%s error=%s", path, type(exc).__name__)
        return None
    return chat_coverage((o for o in offsets.to_pylist() if o is not None), duration_s)


def _log_partly_missing(video_id: str, coverage: ChatCoverage, what: str) -> None:
    """Log a partly missing replay (#240) by counts only, as ``key=value`` pairs and a note."""
    log.warning(
        "chat replay partly missing video_id=%s messages=%d covered=%d stretches=%d "
        "gaps_min=%s missing_s=%.0f (%s)",
        video_id,
        coverage.n_messages,
        coverage.n_covered,
        coverage.n_stretches,
        coverage.describe_gaps(compact=True),
        coverage.missing_s,
        what,
    )


def _retry_partly_missing(
    video_id: str,
    replay: chat_module.ChatReplay,
    coverage: ChatCoverage,
    download: Callable[[], chat_module.ChatReplay],
) -> tuple[chat_module.ChatReplay, ChatCoverage]:
    """Download a partly missing replay once more; keep whichever covers more of the VOD."""
    _log_partly_missing(video_id, coverage, "the download; trying once more")
    try:
        second = download()
    except InsufficientDiskSpaceError:
        raise
    except Exception as exc:  # the first download still counts
        log.warning(
            "chat retry failed video_id=%s error=%s; keeping the first download",
            video_id,
            type(exc).__name__,
        )
        return replay, coverage
    second_coverage = _replay_coverage(second, coverage.duration_s)
    better = _covers_more(second_coverage, coverage)
    log.info(
        "chat retry done video_id=%s messages=%d covered=%d kept=%s",
        video_id,
        second_coverage.n_messages,
        second_coverage.n_covered,
        "retry" if better else "first",
    )
    return (second, second_coverage) if better else (replay, coverage)


def _chat_coverage_note(video_id: str, coverage: ChatCoverage) -> str:
    """The chat step's coverage note; logs a warning when the replay is still partly missing."""
    note = f"; chat in {coverage.n_covered} of {coverage.n_stretches} five-minute stretches"
    if coverage.partly_missing:
        _log_partly_missing(video_id, coverage, "saved anyway; analyze warns chat_partly_missing")
        note += f", none in {coverage.describe_gaps()}"
    return note


def _write_chat(path: Path, replay: chat_module.ChatReplay) -> None:
    # Built column by column from the message attributes (#115): no per-row dicts, and the
    # schema fixes the column order and types. Arrow reads each emote_ids tuple as a list.
    messages = replay.messages
    columns = {name: list(map(attrgetter(name), messages)) for name in tables.CHAT_MESSAGES.names}
    _write_table(pa.Table.from_pydict(columns, schema=tables.CHAT_MESSAGES), path)
