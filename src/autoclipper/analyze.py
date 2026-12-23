"""The analyze pipeline: one VOD in, ranked candidate moments out (#44).

`analyze_vod` runs everything for one VOD and returns — and writes — the contract's
`AnalysisResult` (docs/architecture/api-contract.md § 4), the same JSON ``autoclipper
analyze`` writes and the API will return (#45):

1. **Ingest** (`ingest_vod`): metadata, the viewer-clip snapshot, chat and audio; resumable,
   recorded in the catalog. A video file the user already has (`video_file`) replaces the
   audio download. The chosen scorer is validated first, and unresolved metadata
   (`vod_unavailable` / `upstream_unavailable`), the VOD's type, and the file's length against
   the VOD's (the contract's ``video_mismatch``, 2 s, § 3.1) are checked in ``ingest_vod``'s
   ``after_vod_meta`` hook, at the ``resolving_vod`` stage — before anything is downloaded, so
   a failed lookup or rejected video or scorer costs nothing and leaves nothing.
2. **Inputs as warnings** (§ 3.5): a signal that couldn't be obtained degrades the result
   with `chat_missing`, `audio_missing` or `viewer_clips_missing` (the clip list being
   incomplete adds `viewer_clips_incomplete`), and Twitch having muted part of the audio
   adds `audio_partly_muted`. The analysis carries on with what arrived. The VOD itself
   being unresolvable or not a past broadcast fails with the contract's codes, and so does
   media Twitch refuses to serve without a user-provided file (deleted, expired or
   subscriber-only: `vod_unavailable`); nothing to rank fails with `no_usable_signals`, or
   `upstream_unavailable` when an input the ranking needs failed transiently.
3. **Features**: the VOD's windows, then its chat and audio features per window (and the
   reaction features, `compute_reaction_features`, when a trained model reads them).
4. **Scoring**: the default ranking uses the app's trained model (`app_model`, the bundle of
   `autoclipper.models.app_model`) when it can be had and both chat and audio
   arrived; otherwise, or when it can't score, it runs ``chat_loudness`` as below and logs one
   ``scorer fallback`` WARNING line with the reason. A baseline by name (`baseline`) or a saved
   model run (`model_dir`, `load_scorer`) is used strictly as named. The composite default
   degrades to whatever families
   arrived — ``loudness`` without chat, ``chat_spike`` without audio — and with neither,
   only viewer-clip moments rank, recorded as the ``no_signals`` scorer. A named
   single-signal baseline or a trained model that can't run fails with the § 3.5 codes
   (`upstream_unavailable` when an input it needs failed transiently, else
   `no_usable_signals`).
   With neither family and no viewer-clip moment, no scorer — ``random`` included — has
   anything to rank, and the § 3.5 precedence decides the code.
5. **Ranking rules** (`apply_ranking_rules`, #192), for the default ranking only: on
   ``chat_loudness`` (and what it degrades to) always, and on the app's model when its bundle
   says so (the shipped one doesn't). Windows at
   the stream's start and end, with silent audio or
   greeting/farewell waves (and, once enabled, answer spam) are down-weighted, never dropped.
   Each lowered candidate's reason says why, and a VOD with a long silent stretch gets the
   ``audio_partly_silent`` warning (whatever the scorer). Named baselines and ``--model`` runs
   rank unchanged.
6. **Viewer clips** (`apply_clip_boost`), for the default ranking of a Twitch VOD only: the
   windows viewers clipped score higher, by how many different people clipped them. A VOD
   without viewer clips ranks exactly as it would without this step.
7. **Candidates** (`generate_candidates`): ranked, merged with the snapshot's moments, each as
   long as the user's clip length allows (`clip_length`, `candidate_params_for`). The result
   keeps the whole ranked list (at most `MAX_CANDIDATES`) and records the resolved
   `clip_count` (the requested count or the automatic count for the analyzed length), which
   decides how many clips are shown and auto-rendered.

**YouTube** (#376): a ``yt-<id>`` video has no viewer clips (``n_viewer_clips_total`` is 0,
and ``viewer_clips_missing`` is not warned about). A live-stream replay may have a chat replay
(``autoclipper.ingest.youtube_chat``), read like a Twitch VOD's chat and warned about only when
its fetch fails. With the default scorer, a video with a "Most replayed" curve is ranked by it
(`heatmap_window_scores`, scorer ``most_replayed``) even when chat arrived; chat still feeds
the Chat grade, explanations, the timeline and the AI helper. A video without the curve is
ranked by ``chat_loudness`` plus the ranking rules when chat arrived, else by ``loudness``,
with the ``most_replayed_missing`` warning either way. The app's model (trained on Twitch
chat) is never used for a YouTube video, and it is not measured on YouTube yet.

**Part of a VOD** (`range_start_s`, `range_end_s`, #265). Ingest and the features stay
whole-VOD (cached and reused; the z-scores and the timeline's `activity` describe the whole
stream), and only the windows that lie inside the range are scored, ranked and turned into
candidates, which stay inside it. Viewer-clip moments that don't overlap the range's ranked
windows are dropped, as are the muted segments, silent audio and chat gaps outside it from the
warnings. The range's own edges count as the stream's start and end for the ranking rules
(`apply_ranking_rules`). The result records the range as `analysis_range`; a range covering the
whole VOD is the whole VOD, with exactly the result of a call without one.

How long each stage took is logged. The result JSON is written atomically to
``<artifacts_dir>/analysis/<video_id>.json`` (or `out_path`), where ``autoclipper
highlights`` (#71) and the frontend fixtures read it.
"""

import io
import json
import logging
import math
import re
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Final, Literal

import polars as pl

from autoclipper.analysis import (
    MAX_CANDIDATES,
    AiHelperInfo,
    AnalysisRange,
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    RuleAdjustment,
    ScorerInfo,
    ViewerMoment,
    VodSummary,
    WindowScores,
    WindowSignals,
)
from autoclipper.clip_count import resolve_clip_count, validate_clip_count
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.export.captions import DEFAULT_MODEL as DEFAULT_WHISPER_MODEL
from autoclipper.export.captions import Transcriber
from autoclipper.export.seek import covered_span, probe_media_and_times, probe_stream_ends
from autoclipper.export.timeline import corrected_duration_s
from autoclipper.features.activity import timeline_activity
from autoclipper.features.audio import FEATURE_COLUMNS as AUDIO_FEATURE_COLUMNS
from autoclipper.features.audio import STD_FLOOR_RMS, compute_audio_features
from autoclipper.features.chat import FEATURE_COLUMNS as CHAT_FEATURE_COLUMNS
from autoclipper.features.chat import Lexicon, compute_chat_features
from autoclipper.features.reactions import FEATURE_COLUMNS as REACTION_FEATURE_COLUMNS
from autoclipper.features.reactions import compute_reaction_features
from autoclipper.features.speech import (
    DEFAULT_SPEECH_PAD_S,
    DEFAULT_SPEECH_TOP_N,
    SpeechKeywords,
    extract_speech_features,
)
from autoclipper.features.transcript_cache import TranscriptCache
from autoclipper.ffmpeg import FFmpegError, MediaInfo, Runner, probe
from autoclipper.fsutil import replace_with_retry, retry_windows_lock
from autoclipper.ingest.catalog import CatalogEntry, read_catalog
from autoclipper.ingest.chat_coverage import binned_chat_coverage, lost_chat_message
from autoclipper.ingest.media import normalized_audio_path, validate_video_id, video_path_key
from autoclipper.ingest.twitch_api import Broadcaster, Vod
from autoclipper.ingest.vod import (
    DETAILS_NOT_SAVED,
    IngestTools,
    StepResult,
    chat_path,
    clips_dir,
    ingest_vod,
    read_broadcaster,
    read_vod,
    write_broadcaster,
)
from autoclipper.ingest.youtube import (
    AUDIO_SHARE as YOUTUBE_AUDIO_SHARE,
)
from autoclipper.ingest.youtube import (
    UNSUPPORTED_PREFIX,
    HeatmapPoint,
    heatmap_covers,
    heatmap_window_scores,
    read_youtube_heatmap,
    replay_peak,
    youtube_video_path,
)
from autoclipper.labels.moments import merge_clips_into_moments
from autoclipper.labels.windows import make_windows
from autoclipper.models.ai_helper import (
    AiHelperConfig,
    MomentText,
    chat_lines,
    clean_transcript,
    helped_count,
    run_ai_helper,
)
from autoclipper.models.app_model import AppModel, AppModelError, within_vod_scale
from autoclipper.models.base import Scorer, ScorerError, load_scorer, make_scorer
from autoclipper.models.baselines import ChatLoudness, ChatSpike, Loudness
from autoclipper.models.candidates import (
    MomentInput,
    candidate_params_for,
    generate_candidates_with_trace,
)
from autoclipper.models.clip_boost import apply_clip_boost
from autoclipper.models.explain import candidate_stats, explain_candidates
from autoclipper.models.ranking_rules import (
    RankingRules,
    RuledScores,
    apply_ranking_rules,
    candidate_flags,
    silent_seconds,
)
from autoclipper.models.title_polish import TitlePolisherConfig, polish_titles
from autoclipper.schemas import MIN_RANGE_S, ClipLength, is_youtube_video_id

log = logging.getLogger(__name__)

DEFAULT_SCORER: Final = "chat_loudness"
"""The baseline used without --scorer or --model (the issue's chat + loudness default)."""

MOST_REPLAYED_SCORER: Final = "most_replayed"
"""The scorer recorded for a YouTube video ranked by its "Most replayed" curve (#376)."""

MOST_REPLAYED_MISSING: Final = (
    "YouTube has no Most replayed data for this video (it appears once a video has enough "
    "views), so moments were ranked by loudness instead."
)

MOST_REPLAYED_MISSING_CHAT: Final = (
    "YouTube has no Most replayed data for this video (it appears once a video has enough "
    "views), so moments were ranked by chat and loudness instead."
)

MOST_REPLAYED_NOT_IN_RANGE: Final = (
    "YouTube's Most replayed data doesn't reach the part of the video you chose, so moments "
    "were ranked by loudness instead."
)

MOST_REPLAYED_NOT_IN_RANGE_CHAT: Final = (
    "YouTube's Most replayed data doesn't reach the part of the video you chose, so moments "
    "were ranked by chat and loudness instead."
)

YOUTUBE_VIDEO_MISSING: Final = (
    "The video couldn't be downloaded, so its clips can't be made. Try again; what was "
    "already downloaded is kept."
)

VIDEO_MISMATCH_TOLERANCE_S: Final = 2.0
"""How far a --video file's duration may be from the VOD's (api-contract.md § 3.1)."""

AUDIO_CHECK_PER_HOUR_S: Final = 10.0
"""Seconds per VOD-hour to check the downloaded audio and convert it to WAV.

The pilot ingest timed the conversion alone at 5.2 s per VOD-hour, and the check reads the file
once more. #302's real-run check measured 35 s, on a machine running other work, and the second
pass's QA saw the estimate stay about 100 s high at the end of a long VOD's audio stage with
that figure: the conversion finished well inside it. 10 s holds both passes over the file on
an ordinary machine."""

AUDIO_DOWNLOAD_PER_HOUR_S: Final = 15.0
"""Seconds per VOD-hour to download a Twitch VOD's audio.

Fetching eight fragments at once (`autoclipper.ingest.media.TWITCH_CONCURRENT_FRAGMENTS`), the
demo VOD 2941757172 took 8 to 12 s per VOD-hour and parts of a VOD nobody had fetched lately
11 s. One at a time took 33 to 70 s on the same connection, and 152 s on a slow day. 15 s is a
little more than measured, and the measured download speed (`stage_fraction`) takes over as the
download goes."""

AUDIO_DOWNLOAD_SHARE: Final = AUDIO_DOWNLOAD_PER_HOUR_S / (
    AUDIO_DOWNLOAD_PER_HOUR_S + AUDIO_CHECK_PER_HOUR_S
)
"""The download's share of the ``downloading_audio`` stage (#287), 60 %.

The download takes `AUDIO_DOWNLOAD_PER_HOUR_S`, checking and converting the file
`AUDIO_CHECK_PER_HOUR_S`. The stage's ``stage_fraction`` is the download's fraction times
this, and holds there while the file is checked and converted.
`autoclipper.api.estimate.STAGE_COSTS` uses the same figures."""

YOUTUBE_DOWNLOAD_SHARE: Final = 0.83
"""The downloads' share of the ``downloading_audio`` stage of a YouTube video (#376): its audio
and its picture, before they are joined. The picture is most of it, so it doesn't follow the
Twitch audio's figures."""

CHAT_DOWNLOAD_SHARE: Final = 0.93
"""The comment download's share of the ``downloading_chat`` stage (#333).

TwitchDownloaderCLI 1.56.6 reports ``Downloading N%`` while it fetches the comments, then
looks up the commenters (``Backfilling Commenter Info``) and writes the file. Two runs on the
demo VOD 2941757172 took 173-174 s from its first percentage to 100 %, then 13-14 s more: the
download is about 93 % of the measured part. The stage's ``stage_fraction`` is the
download's fraction times this, and holds there while the tool finishes.
`autoclipper.api.estimate.MEASURED_SHARES` uses the same figure."""

type FailureCode = Literal[
    "insufficient_disk_space",
    "invalid_range",
    "invalid_video_path",
    "vod_unavailable",
    "vod_unsupported",
    "video_mismatch",
    "no_usable_signals",
    "upstream_unavailable",
]
"""The failure codes of api-contract.md § 3.5 the CLI maps to exit codes (§ 4.6)."""

# The steps whose failure means an input was fetched but broke (§ 3.5: tool and network
# errors count as transient, so their failure makes a rankless result upstream_unavailable).
INPUT_STEPS: Final = ("clips", "chat", "audio")

# An ingest step's completion is the next analysis stage's beginning (api-contract.md § 3.4);
# a skipped step completes too, so cached stages are passed over. The audio step is absent:
# the inputs are classified between it and the features (an expired VOD fails the run before
# anything is computed), so `computing_features` begins at its explicit call below instead.
_STEP_TO_STAGE: Final = {
    "vod_meta": "fetching_clips",
    "clips": "downloading_chat",
    "chat": "downloading_audio",
}
"""The stage that begins when each ingest step completes (`on_step` in `ingest_vod`)."""


class AnalyzeError(Exception):
    """The analysis can't produce a meaningful result (api-contract.md § 3.5).

    Attributes:
        code: The contract's failure code; § 4.6 maps it to a CLI exit code (1 or 2).
        message: Short English message safe to show in the API/UI (no secrets or file paths).
        detail: Optional diagnostic message (e.g. with local file paths) for CLI stderr and
            server logs; defaults to `message`.
    """

    def __init__(self, code: FailureCode, message: str, *, detail: str | None = None) -> None:
        self.code = code
        self.message = message
        self.detail = detail if detail is not None else message
        super().__init__(f"{code}: {self.detail}")


def analyze_vod(
    video_id: str,
    *,
    data_dir: Path,
    artifacts_dir: Path,
    tools: IngestTools,
    lexicon: Lexicon,
    video_file: Path | None = None,
    baseline: str | None = None,
    model_dir: Path | None = None,
    app_model: Callable[[], AppModel] | None = None,
    out_path: Path | None = None,
    clock: Callable[[], datetime] = lambda: datetime.now(tz=UTC),
    on_stage: Callable[[str], None] | None = None,
    on_warnings: Callable[[Sequence[AnalysisWarning]], None] | None = None,
    include_speech_features: bool = False,
    speech_top_n: int = DEFAULT_SPEECH_TOP_N,
    speech_pad_s: float = DEFAULT_SPEECH_PAD_S,
    speech_model: str = DEFAULT_WHISPER_MODEL,
    speech_keywords: SpeechKeywords | None = None,
    speech_transcriber: Transcriber | None = None,
    title_polisher: TitlePolisherConfig | None = None,
    ai_helper: AiHelperConfig | None = None,
    ranking_rules: RankingRules | None = None,
    range_start_s: float | None = None,
    range_end_s: float | None = None,
    clip_length: ClipLength = "auto",
    clip_count: int | None = None,
    on_broadcaster: Callable[[Broadcaster], None] | None = None,
    on_stage_fraction: Callable[[str, float], None] | None = None,
) -> AnalysisResult:
    """Run the whole pipeline for one VOD and write its ranked candidates.

    Args:
        video_id: The Twitch video ID.
        data_dir: The data directory the ingest steps read and write (``Settings.data_dir``).
        artifacts_dir: Where the result JSON goes (``analysis/<video_id>.json``).
        tools: The API client, salt and downloaders for the ingest steps (`IngestTools`).
        lexicon: From `load_lexicon`, for the chat features.
        video_file: A video file of this VOD the user already has; its audio is used instead
            of downloading, and it is checked like the API's ``video_path`` (§ 3.1).
        baseline: A scorer name from `BASELINES`, or None (the default) for the default
            ranking. A named scorer runs exactly as named; the default degrades to the
            families that arrived.
        model_dir: A saved model run (``artifacts/models/<run_id>``); overrides `baseline`.
            Strict: a model that can't load or run fails the analysis.
        app_model: The app's model for the default ranking (#47, `AppModelResolver`): used
            when `baseline` is the default and no `model_dir` is given, and both chat and audio
            arrived. When it can't be had (it raises `AppModelError`), lacks a signal or can't
            score, the default ``chat_loudness`` ranking runs instead and one WARNING line says
            why. Its bundle decides whether the ranking rules apply on top and how the 0-100
            ``display_score`` is made. None ranks with ``chat_loudness`` as before.
        out_path: Where to write the result JSON instead of the default under `artifacts_dir`.
        clock: Returns the current time as an aware UTC datetime (``generated_at``).
        on_stage: Called with each of the six analysis stage names of api-contract.md § 3.4
            as the stage begins, including stages the ingest skips over. An exception it
            raises propagates and fails the run. The API worker uses it for job progress.
        on_warnings: Called with the warnings found so far (§ 3.5), each time a new one is
            known: an input step that failed or was refused (while the next download still
            runs), then the full set once the inputs are classified. The API worker uses it
            so a running job's ``warnings`` field means "degradations found so far".
        include_speech_features: Opt-in Phase 2 Whisper speech features on the top
            `speech_top_n` shortlisted candidates (#64). Off by default so default analysis is
            unaffected. When enabled without the ``captions`` extra, adds a
            ``speech_unavailable`` warning and skips speech features without failing.
        speech_top_n: Maximum shortlisted candidates to transcribe when
            `include_speech_features` is True (default 50).
        speech_pad_s: Padding seconds around each candidate span when transcribing (default 2 s).
        speech_model: faster-whisper model name used for speech features (default ``base``).
        speech_keywords: Compiled spoken reaction keywords (defaults to built-in v1 list).
        speech_transcriber: Optional `Transcriber` override (tests pass a fake).
        title_polisher: Optional LLM title polisher configuration
            (`autoclipper.models.title_polish.title_polisher_config`). None, the default, keeps
            the deterministic titles and makes no network call; when set, one request rewords
            the top titles and any failure falls back to the deterministic ones.
        ai_helper: The optional AI helper (#385, `autoclipper.models.ai_helper`), from the
            user's saved settings. None, the default, makes no call and leaves the result as
            it was; when set, the top candidates' chat (and any cached transcript) text is
            sent for summaries and a small score nudge, recorded in ``ai_helper``. A failure
            keeps the deterministic result.
        ranking_rules: The default ranking's rules (`load_ranking_rules`,
            ``configs/ranking.yaml``); None uses the built-in defaults, which equal that file.
            They apply when `baseline` is the default and no `model_dir` is given.
        range_start_s: Analyze only the VOD from here on (seconds; None is the start, #265).
        range_end_s: Analyze only the VOD up to here (seconds; None, or past the VOD's end, is
            its end).
        clip_length: The candidates' length bounds (`autoclipper.schemas.CLIP_LENGTHS_S`);
            ``auto`` is 20-45 s.
        clip_count: How many clips to show and render (`1..20`), or None for the automatic
            count for the analyzed length (`autoclipper.clip_count.resolve_clip_count`). The
            result keeps every ranked candidate (at most `analysis.MAX_CANDIDATES`), and
            records the resolved count as `AnalysisResult.clip_count`.
        on_broadcaster: Called with the channel (login, display name and, from Get Users, the
            avatar) once it's known, just before the result is written: from the Get Users call,
            else from the channel's row cached on disk (no avatar). Not called when neither has
            it. An exception it raises propagates and fails the run. The API worker uses it for
            the job's ``broadcaster_login`` and ``profile_image_url`` (#265).
        on_stage_fraction: Called with a stage name and the fraction of it done (0-1) while
            the stage measures one (#287): ``downloading_audio`` while the audio downloads (the
            download's fraction times `AUDIO_DOWNLOAD_SHARE`, for a YouTube video
            `YOUTUBE_DOWNLOAD_SHARE`), throttled to about once a second,
            and ``downloading_chat`` while the chat replay downloads (#333: the tool's
            percentage times `CHAT_DOWNLOAD_SHARE`, once per new percent, never lower than the
            last report even when a try starts again; off with `IngestTools.chat_progress`).
            Never called for a stage that doesn't measure its progress, nor while a file the
            user has is converted, nor when the chat tool prints no percentage. An exception
            it raises is logged and stops the reports. The API worker uses it for the job's
            ``stage_fraction`` and estimate (§ 3.4).

    Returns:
        The written `AnalysisResult`, ranked candidates first.

    Raises:
        ValueError: `video_id` isn't a Twitch video ID, or `clip_length` isn't a clip length.
        AnalyzeError: The analysis failed with a contract code (§ 3.5); nothing is written.
            A range that isn't a span from 0 on is ``invalid_range``, and so is one that leaves
            less than `MIN_RANGE_S` of the VOD once its end is clamped to the VOD's (§ 3.5; at
            ``resolving_vod``, before anything is downloaded). A free-space check that fails
            before a download is ``insufficient_disk_space``.
        ScorerError: `baseline` isn't a known scorer name, or `model_dir` isn't a saved run.
    """
    validate_video_id(video_id)
    youtube = is_youtube_video_id(video_id)
    _check_range(range_start_s, range_end_s)
    if clip_count is not None:
        validate_clip_count(clip_count)
    candidate_params = candidate_params_for(clip_length)
    # The chosen scorer is validated before anything is downloaded: a bad name or model
    # directory is an input error, not something minutes of fetching should precede.
    effective_baseline = DEFAULT_SCORER if baseline is None else baseline
    chosen = load_scorer(model_dir) if model_dir is not None else make_scorer(effective_baseline)
    del chosen  # _score_windows builds the scorer it runs; here it only had to be validated
    video_info = _probe_video_file(video_file, tools.runner)

    def stage(name: str) -> None:
        if on_stage is not None:
            on_stage(name)

    stage("resolving_vod")

    def check_vod(vod: Vod | None) -> None:
        """§ 3.5's `resolving_vod` checks, before any other step downloads anything."""
        if vod is None:
            _require_vod_meta(read_catalog(data_dir), video_id)
            raise AnalyzeError(
                "upstream_unavailable",
                "the VOD's metadata couldn't be read from the local data directory",
            )
        if vod.type != "archive":
            raise AnalyzeError(
                "vod_unsupported", f"the video is a {vod.type}, not a past broadcast"
            )
        _check_range_fits(vod.duration_s, range_start_s, range_end_s)
        if video_info is not None:
            assert video_file is not None
            # ffprobe's container duration spans the first to the last raw timestamp, so a
            # source whose timestamps restart reports only its first span; re-measure on the
            # analysis timeline only when the cheap ffprobe duration disagrees (#95).
            duration_s = video_info.duration_s
            if abs(duration_s - vod.duration_s) > VIDEO_MISMATCH_TOLERANCE_S:
                try:
                    duration_s = corrected_duration_s(video_file, runner=tools.runner)
                except FFmpegError as exc:
                    log.warning(
                        "local video unreadable video_id=%s path=%s error=%r",
                        video_id,
                        video_file,
                        str(exc),
                    )
                    raise AnalyzeError(
                        "invalid_video_path",
                        "the video file is not a readable video file",
                        detail=f"{video_file} is not a readable video file: {exc}",
                    ) from None
            if abs(duration_s - vod.duration_s) > VIDEO_MISMATCH_TOLERANCE_S:
                log.warning(
                    "video duration mismatch video_id=%s path=%s file_s=%.1f vod_s=%.1f",
                    video_id,
                    video_file,
                    duration_s,
                    vod.duration_s,
                )
                suffix = (
                    f"is {duration_s:.1f} s long but the VOD is {vod.duration_s:.1f} s; "
                    "pass a file of the whole VOD, starting at its start"
                )
                raise AnalyzeError(
                    "video_mismatch",
                    f"the video file {suffix}",
                    detail=f"{video_file} {suffix}",
                )

    # Warnings are published as they are found (§ 3.5's "found so far"), starting with the
    # input steps: a failed download is known while the next one still runs.
    warnings: list[AnalysisWarning] = []

    def publish_warnings() -> None:
        if on_warnings is not None:
            on_warnings(tuple(warnings))

    def add_warning(code: str, message: str, reason: str | None = None) -> None:
        if all(warning.code != code for warning in warnings):
            if code == "audio_missing" and video_file is not None:
                # Ingest logs the original failure, which can contain a filesystem path.
                message = (
                    "Audio couldn't be read from the supplied video file. Check that the file "
                    "has a playable audio track before trying again."
                )
                reason = None  # nothing was downloaded
            elif youtube:
                message = _youtube_words(message)
            warnings.append(AnalysisWarning(code=code, message=message, reason=reason))
            publish_warnings()

    def step_stage(step: StepResult) -> None:
        # The next analysis stage begins when an ingest step completes (a skipped step
        # completes too, so cached stages are passed over, § 3.4).
        if step.step in _STEP_TO_STAGE:
            stage(_STEP_TO_STAGE[step.step])
        # An input that didn't arrive is a degradation the job can already report (§ 3.5),
        # published before the next download runs. A skipped step never publishes: it stands
        # for an earlier ok (nothing to report) or an earlier unavailable (the classification
        # follows in moments, with no long download left to hide behind).
        if (
            step.step in ("chat", "audio")
            and step.outcome in ("failed", "unavailable")
            and not (youtube and step.step == "chat" and step.outcome == "unavailable")
        ):
            add_warning(f"{step.step}_missing", *_missing_message(step.step, step.outcome))

    chat_reported = [0.0]

    def chat_progress(fraction: float) -> None:
        # The comment download is most of the chat stage (#333). A new try, or a second
        # download of a gappy replay, starts from 0 again: the stage's share holds instead.
        share = round(fraction * CHAT_DOWNLOAD_SHARE, 4)
        if on_stage_fraction is not None and share > chat_reported[0]:
            chat_reported[0] = share
            on_stage_fraction("downloading_chat", share)

    # A YouTube video's audio is a small part of its download stage, its picture the rest.
    audio_share = YOUTUBE_AUDIO_SHARE if youtube else 1.0
    download_share = YOUTUBE_DOWNLOAD_SHARE if youtube else AUDIO_DOWNLOAD_SHARE

    def audio_progress(fraction: float) -> None:
        # The download is most of the audio stage; the WAV conversion is the rest (#287).
        if on_stage_fraction is not None:
            share = fraction * download_share * audio_share
            on_stage_fraction("downloading_audio", round(share, 4))

    def video_progress(fraction: float) -> None:
        # The picture follows the audio inside the same download share, so the stage rises
        # without a jump and ends where the estimate's measured share ends.
        if on_stage_fraction is not None:
            share = (audio_share + fraction * (1.0 - audio_share)) * download_share
            on_stage_fraction("downloading_audio", round(share, 4))

    try:
        report = _timed(
            "ingest",
            lambda: ingest_vod(
                video_id,
                data_dir=data_dir,
                tools=tools,
                media_file=video_file,
                after_vod_meta=check_vod,
                on_step=None if (on_stage is None and on_warnings is None) else step_stage,
                on_audio_progress=None if on_stage_fraction is None else audio_progress,
                on_chat_progress=None if on_stage_fraction is None else chat_progress,
                on_video_progress=None if on_stage_fraction is None else video_progress,
            ),
        )
    except InsufficientDiskSpaceError as exc:
        log.warning(
            "disk space check failed video_id=%s what=%s needed_bytes=%d free_bytes=%d",
            video_id,
            exc.what,
            exc.needed_bytes,
            exc.free_bytes,
        )
        raise AnalyzeError("insufficient_disk_space", exc.message) from None
    catalog = read_catalog(data_dir)
    started = time.monotonic()

    # --- The VOD itself (§ 3.5: resolving it is required; checked in `check_vod` before
    # downloads, and verified again here as a guard against catalog/table corruption) -----------
    _require_vod_meta(catalog, video_id)
    vod = read_vod(data_dir, video_id)
    if vod is None:  # the catalog says ok, so this row exists; a guard against corruption
        log.warning("vod metadata row missing video_id=%s dir=%s", video_id, data_dir / "processed")
        raise AnalyzeError(
            "upstream_unavailable",
            "the VOD's cached metadata row is missing from the local data directory",
            detail=f"the VOD's row is missing from {data_dir / 'processed'}",
        )
    if youtube:
        # Moments stay inside what the file plays, the downloaded one or the user's (#376).
        played = video_file if video_file is not None else youtube_video_path(data_dir, video_id)
        vod = _youtube_playable_length(vod, played, tools.runner)

    # --- Warnings: which inputs arrived (§ 3.5, published before the classification can raise,
    # so a job that fails on a fresh or a cached catalog carries what was already found) --------
    chat_entry = catalog.get(("chat", video_id))
    messages: pl.DataFrame | None = None
    if chat_entry is not None and chat_entry.status == "ok":
        try:
            messages = _read_chat(chat_path(data_dir, video_id))
        except OSError as exc:
            # Another program still has the file open. This run goes on as if the chat hadn't
            # arrived; the file and its catalog row stay, so the next one reads it.
            log.warning("saved chat not readable video_id=%s error=%s", video_id, exc)
            chat_entry = replace(chat_entry, status="failed", error="the saved chat is in use")
            catalog[("chat", video_id)] = chat_entry
    chat_ok = messages is not None
    if not chat_ok:
        if not youtube:
            add_warning("chat_missing", *_missing_reason("chat", chat_entry))
        elif chat_entry is not None and chat_entry.status == "failed":
            # A YouTube video without a live chat replay skips cleanly; a failed fetch warns.
            add_warning("chat_missing", *_missing_reason("chat", chat_entry))
    audio_entry = catalog.get(("audio", video_id))
    audio_ok = audio_entry is not None and audio_entry.status == "ok"
    if not audio_ok:
        add_warning("audio_missing", *_missing_reason("audio", audio_entry))
        # The audio step is `unavailable` only when the download tool was refused the media
        # (deleted, expired or subscriber-only; `VodUnavailableError`, `VodAccessRestrictedError`),
        # so without a user-provided file the VOD itself isn't accessible (§ 3.5).
        if audio_entry is not None and audio_entry.status == "unavailable" and video_file is None:
            raise AnalyzeError(
                "vod_unavailable",
                "YouTube won't let this video be downloaded: it's private, removed, "
                "members-only or age-restricted; pass a file of the video you already have "
                "with --video to analyze it anyway"
                if youtube
                else "Twitch has no accessible video with this ID: its media is deleted, expired "
                "or not publicly viewable (e.g. subscriber-only); pass a file of the VOD you "
                "already have with --video to analyze it anyway",
            )
    if youtube and video_file is None:
        # Without the downloaded video no clip can be cut: the job fails rather than finish with
        # moments that can't be previewed or exported (#376).
        video_step = next((s for s in report.steps if s.step == "video"), None)
        _require_youtube_video(catalog, data_dir, video_id, video_step)

    # The part of the VOD to rank (None: all of it); checked against the VOD in `check_vod`.
    span = _analysis_span(vod.duration_s, range_start_s, range_end_s)
    analyzed_duration_s = (span[1] - span[0]) if span is not None else vod.duration_s
    resolved_clip_count = resolve_clip_count(clip_count, analyzed_duration_s)
    muted_segments = [
        segment
        for segment in vod.muted_segments
        if span is None
        or (segment.offset_s < span[1] and segment.offset_s + segment.duration_s > span[0])
    ]
    if muted_segments:
        log.info(
            "muted segments video_id=%s spans=%s",
            video_id,
            ",".join(f"{s.offset_s:.0f}+{s.duration_s:.0f}" for s in muted_segments),
        )
        warnings.append(
            AnalysisWarning(
                code="audio_partly_muted",
                message=_muted_message(
                    [(s.offset_s, s.offset_s + s.duration_s) for s in muted_segments], span
                ),
            )
        )

    snapshot = None if youtube else _read_snapshot(data_dir, video_id)
    clips_entry = catalog.get(("clips", video_id))
    clips_ok = clips_entry is not None and clips_entry.status == "ok" and snapshot is not None
    moments: list[MomentInput] = []
    viewer_moments: tuple[ViewerMoment, ...] | None = None
    viewer_clips: pl.DataFrame | None = None  # this VOD's clips, for the default ranking
    n_viewer_clips_total: int | None = None
    # A YouTube video ranked by its "Most replayed" curve; None when it isn't (#376).
    # Only the default ranking (no named scorer and no model) chooses the curve.
    default_ranking = model_dir is None and baseline is None
    heatmap: tuple[HeatmapPoint, ...] | None = None
    if youtube:
        n_viewer_clips_total = 0  # YouTube has no viewer clips: nothing to warn about
        if default_ranking:
            heatmap = read_youtube_heatmap(data_dir, video_id)
            if heatmap is None:
                add_warning(
                    "most_replayed_missing",
                    MOST_REPLAYED_MISSING_CHAT if chat_ok else MOST_REPLAYED_MISSING,
                )
    elif clips_ok and snapshot is not None:
        viewer_clips = snapshot.clips.filter(
            (pl.col("video_id") == video_id) & pl.col("vod_offset_s").is_not_null()
        ).unique("clip_id", keep="last", maintain_order=True)
        n_viewer_clips_total = viewer_clips.height
        all_moments = _moments_of(snapshot.clips, video_id, None)
        viewer_moments = _viewer_moments_of(all_moments, vod.duration_s)
        moments = _moments_in(all_moments, video_id, span)
        incomplete = snapshot.manifest.get("complete") is False or bool(
            snapshot.manifest.get("saturated_ranges")
        )
        if incomplete:
            warnings.append(
                AnalysisWarning(
                    code="viewer_clips_incomplete",
                    message=_CLIPS_INCOMPLETE,
                )
            )
    else:
        if clips_entry is not None and clips_entry.status == "ok":
            # The snapshot is recorded done but can't be read. Ingest takes an unreadable
            # snapshot again on the next run (`_snapshot_exists`), so re-analyzing fixes it.
            log.warning(
                "clip snapshot unreadable video_id=%s dir=%s", video_id, clips_dir(data_dir)
            )
            warnings.append(
                AnalysisWarning(
                    code="viewer_clips_missing",
                    message=_SNAPSHOT_UNREADABLE,
                )
            )
        else:
            message, reason = _missing_reason("clips", clips_entry)
            warnings.append(
                AnalysisWarning(code="viewer_clips_missing", message=message, reason=reason)
            )

    publish_warnings()  # the full set, including the snapshot-based warnings

    # --- Features and scoring ------------------------------------------------------------------
    stage("computing_features")
    windows = _timed(
        "windows",
        lambda: make_windows(
            video_id, vod.duration_s, tuple((s.offset_s, s.duration_s) for s in vod.muted_segments)
        ),
    )
    # The windows that are scored and ranked: those inside the range. The features (and the
    # timeline's activity) still cover every window, so the z-scores describe the whole stream.
    ranked_windows = windows if span is None else _windows_in(windows, span)
    if heatmap is not None and not heatmap_covers(ranked_windows, heatmap):
        # A curve that ends before the chosen part ranks nothing there (#376).
        heatmap = None
        add_warning(
            "most_replayed_missing",
            MOST_REPLAYED_NOT_IN_RANGE_CHAT if chat_ok else MOST_REPLAYED_NOT_IN_RANGE,
        )
    # The chat replay is read once: its features, and its message count for the result (#188).
    n_chat_messages: int | None = None
    # Kept for the optional AI helper's chat lines (#385); None without chat.
    chat_messages: pl.DataFrame | None = None
    chat_features: pl.DataFrame | None = None
    # Stretches the replay lost (#240): no chat reading there for the Chat grade (#303).
    chat_gaps: tuple[tuple[float, float], ...] = ()
    if messages is not None:
        n_chat_messages = messages.height
        chat_messages = messages
        chat_features = _timed(
            "chat_features", lambda: compute_chat_features(windows, messages, lexicon=lexicon)
        )
        # A replay with long holes inside busy chat (#240), warned about inside the range only.
        # Measured on the features' message counts (clip links left out), like the timeline's
        # activity and `mark_missing_chat`, so all three find the same gaps.
        gappy, chat_gaps = _chat_gaps(windows, chat_features, vod.duration_s, span)
        if gappy is not None:
            add_warning("chat_partly_missing", gappy)
    audio_features = (
        _timed(
            "audio_features",
            lambda: compute_audio_features(windows, normalized_audio_path(data_dir, video_id)),
        )
        if audio_ok
        else None
    )
    # § 3.5 precedence step 3, whatever scorer was chosen: with neither signal family and
    # no viewer-clip moment, no scorer — random included — has anything to rank. The
    # contract's rule is scorer-independent here: a retry is worth it when ANY missing
    # input failed transiently. (A chosen scorer whose OWN inputs are missing, but which
    # could have run, is classified through _ScorerUnavailable below instead.)
    if chat_features is None and audio_features is None and not moments and heatmap is None:
        raise _nothing_to_rank(catalog, video_id)
    rules = ranking_rules if ranking_rules is not None else RankingRules()
    # The app's model, on the default ranking only (#47); scored here so whether the ranking
    # rules apply is known before the silent-audio warning is worded. Any problem falls back.
    # Not for a YouTube video (#376): its model was trained on Twitch chat and isn't measured on
    # YouTube; its curve, or chat and loudness without a curve, ranks it.
    app: AppModel | None = None
    model_scores: pl.DataFrame | None = None
    fallback: tuple[str, str] | None = None

    def reactions() -> pl.DataFrame | None:
        if chat_messages is None:
            return None
        return compute_reaction_features(windows, chat_messages, lexicon=lexicon)

    if default_ranking and app_model is not None and not youtube:
        app, model_scores, fallback = _timed(
            "model_scoring",
            lambda: _try_app_model(
                app_model, ranked_windows, chat_features, audio_features, reactions
            ),
        )
    # The ranking rules run on the default chat_loudness ranking: Twitch's fallback, and a
    # YouTube video with chat but no curve (never on the Most replayed curve).
    use_rules = (
        rules.enabled
        and default_ranking
        and heatmap is None
        and (not youtube or chat_ok)
        and (app is None or app.ranking_rules)
    )
    if audio_features is not None:
        silent_s = silent_seconds(
            audio_features.join(
                ranked_windows.select("window_id", "start_s", "end_s"), on="window_id"
            ),
            rules,
        )
        if silent_s >= rules.silent_warning_min_s:
            add_warning(
                "audio_partly_silent",
                _silent_message(silent_s, ranked_lower=use_rules, ranged=span is not None),
            )
    stage("ranking")
    try:
        scored = (
            (model_scores, app.scorer, app.model_id)
            if app is not None and model_scores is not None
            else _timed(
                "scoring",
                lambda: (
                    _most_replayed_scores(ranked_windows, heatmap)
                    if heatmap is not None
                    else _score_windows(
                        ranked_windows,
                        chat_features,
                        audio_features,
                        baseline=effective_baseline,
                        model_dir=model_dir,
                        allow_degrade=default_ranking,
                        reactions=reactions,
                    )
                ),
            )
        )
    except _ScorerUnavailable as exc:
        # A chosen scorer's inputs are missing; the code still follows § 3.5 (a transient
        # fetch failure of an input the scorer needs keeps upstream_unavailable's "try again
        # later"; anything else can't be fixed by retrying).
        raise _nothing_to_rank(catalog, video_id, exc.reason, exc.needed) from None
    features: pl.DataFrame | None = None
    audio_wav: Path | None = None
    display_scale: Callable[[float], int] | None = None
    ruled: RuledScores | None = None
    flags: dict[str, tuple[str, ...]] = {}
    window_scores: WindowScores | None = None
    if scored is None:  # neither signal family arrived, and moments exist
        # Viewer-clip moments alone rank, in stream order; the scorer field records that
        # no signal scored anything (a zero score everywhere would invent a peak at 0 s).
        scorer_info = ScorerInfo(kind="heuristic", name="no_signals")
        candidates = _timed(
            "candidates",
            lambda: _moments_only(moments, span or (0.0, vod.duration_s)),
        )
    else:
        scores, scorer, run_id = scored
        base_scores = scores
        if scorer is None:
            scorer_info = ScorerInfo(kind="heuristic", name=MOST_REPLAYED_SCORER)
            display_scale = _replay_rating
        else:
            scorer_info = ScorerInfo(
                kind=scorer.kind, name=app.name if app is not None else scorer.name, run_id=run_id
            )
        features = _feature_frame(chat_features, audio_features)
        if use_rules:
            ruled = apply_ranking_rules(
                scores, features, duration_s=vod.duration_s, rules=rules, analysis_range=span
            )
            scores = ruled.scores
        before_clips = scores
        if default_ranking and viewer_clips is not None:
            scores = apply_clip_boost(scores, viewer_clips)
        audio_wav = normalized_audio_path(data_dir, video_id) if audio_ok else None
        ranked_scores = scores
        if app is not None and app.display_low_quantile is not None:
            # The card's 0-100 number follows the model's final ranking score (#47).
            display_scale = within_vod_scale(
                ranked_scores["score"].to_numpy(), app.display_low_quantile
            )
        candidates, window_scores = _timed(
            "candidates",
            lambda: generate_candidates_with_trace(
                ranked_scores,
                duration_s=vod.duration_s,
                features=features,
                moments=moments,
                audio_path=audio_wav,
                params=candidate_params,
                bounds_s=span,
                rules_applied=ruled is not None,
            ),
        )
        if ruled is not None:
            flags = candidate_flags(candidates, ruled)
        if window_scores is not None:
            window_scores = _with_walkthrough(
                window_scores,
                ranked_scores,
                base_scores,
                before_clips,
                ruled,
                chat_features,
                audio_features,
            )
    if include_speech_features and candidates:
        if not audio_ok:
            add_warning(
                "speech_unavailable",
                "speech features skipped because normalized VOD audio is unavailable",
            )
        else:
            speech_wav = normalized_audio_path(data_dir, video_id)
            extraction = _timed(
                "speech_features",
                lambda: extract_speech_features(
                    candidates,
                    speech_wav,
                    video_id=video_id,
                    vod_duration_s=vod.duration_s,
                    top_n=speech_top_n,
                    pad_s=speech_pad_s,
                    model_name=speech_model,
                    keywords=speech_keywords,
                    transcriber=speech_transcriber,
                    data_dir=data_dir,
                ),
            )
            if extraction.by_candidate_id:
                candidates = [
                    c.model_copy(
                        update={"speech_features": extraction.by_candidate_id[c.candidate_id]}
                    )
                    if c.candidate_id in extraction.by_candidate_id
                    else c
                    for c in candidates
                ]
            if extraction.warning is not None:
                add_warning("speech_unavailable", extraction.warning)
    candidates = _timed(
        "explain",
        lambda: explain_candidates(
            candidates,
            windows=windows,
            features=features,
            duration_s=vod.duration_s,
            audio_path=audio_wav,
            ranking_flags=flags,
            # Whether the VOD's clips couldn't be fetched (None) or it has none (0), and its
            # clip rate, for the Viewer clips grade; lost chat isn't graded as quiet (#303).
            n_viewer_clips_total=n_viewer_clips_total,
            viewer_clips_ranked=default_ranking,
            chat_missing_spans=chat_gaps or None,
            # The rules' own threshold (configs/ranking.yaml), so a window the ranking calls
            # silent has no usable audio for the Audio grade either.
            silence_frac_min=rules.silence_frac_min,
            # A download that failed isn't a VOD without chat or audio: the grade's note says
            # which. Read from the warnings as recorded (§ 3.5 `reason`), so a note can't say
            # more than its warning: a supplied video file whose audio couldn't be read was
            # never downloaded, and its warning has no reason.
            chat_download_failed=_warning_reason(warnings, "chat_missing") == "download_failed",
            audio_download_failed=_warning_reason(warnings, "audio_missing") == "download_failed",
            youtube=youtube,
            replay_peaks=None
            if heatmap is None
            else {c.candidate_id: replay_peak(heatmap, c.start_s, c.end_s) for c in candidates},
            display_scale=display_scale,
        ),
    )
    if fallback is not None:
        reason, detail = fallback
        log.warning(
            "scorer fallback video_id=%s reason=%s using=%s detail=%s",
            video_id,
            reason,
            scorer_info.name,
            detail,
        )
    if title_polisher is not None:
        stats = candidate_stats(candidates, windows=windows, features=features)
        explained = candidates
        candidates = _timed(
            "polish_titles", lambda: polish_titles(explained, stats, title_polisher)
        )
    display_name, broadcaster = _broadcaster(
        vod.broadcaster_id, data_dir, tools, use_helix=not youtube
    )
    if broadcaster is not None and on_broadcaster is not None:
        on_broadcaster(broadcaster)
    ai_info: AiHelperInfo | None = None
    if ai_helper is not None and candidates:
        helper = ai_helper
        helped = candidates[: helped_count(resolved_clip_count)]
        try:
            texts = _moment_texts(
                helped,
                chat_messages,
                data_dir=data_dir,
                video_id=video_id,
                audio_wav=audio_wav,
                speech_model=speech_model,
                names=_channel_names(display_name, broadcaster),
            )
        except Exception as exc:  # optional: the helper never fails the analysis
            log.warning("AI helper: no chat text for it (%s)", type(exc).__name__)
            texts = [MomentText() for _ in helped]
        ranked = candidates
        outcome = _timed(
            "ai_helper",
            lambda: run_ai_helper(
                ranked, texts, helper, display_follows_rank=display_scale is not None
            ),
        )
        candidates, ai_info = outcome.candidates, outcome.info
    result = AnalysisResult(
        generated_at=clock(),
        vod=VodSummary(
            video_id=video_id,
            title=vod.title,
            broadcaster_id=vod.broadcaster_id,
            broadcaster_display_name=display_name,
            duration_s=vod.duration_s,
            created_at=vod.created_at,
        ),
        scorer=scorer_info,
        n_viewer_clips_total=n_viewer_clips_total,
        warnings=tuple(warnings),
        clip_count=resolved_clip_count,
        candidates=tuple(candidates),
        n_chat_messages=n_chat_messages,
        n_windows=ranked_windows.height if scored is not None else None,
        activity=_timed(
            "activity",
            lambda: timeline_activity(
                windows, chat_features, audio_features, duration_s=vod.duration_s
            ),
        ),
        analysis_range=None if span is None else AnalysisRange(start_s=span[0], end_s=span[1]),
        window_scores=window_scores,
        viewer_moments=viewer_moments,
        display_score_is_model_rating=(
            True if app is not None and display_scale is not None else None
        ),
        ai_helper=ai_info,
    )
    path = result_path(artifacts_dir, video_id, out_path)
    _write_result(path, result)
    log.info(
        "analyzed video_id=%s candidates=%d warnings=%d elapsed_s=%.1f scorer=%s out=%s",
        video_id,
        len(result.candidates),
        len(result.warnings),
        time.monotonic() - started,
        scorer_info.name,
        path,
    )
    return result


# --- Pieces -------------------------------------------------------------------------------------


def _youtube_playable_length(vod: Vod, path: Path, runner: Runner | None) -> Vod:
    """A YouTube video's length as far as `path` plays (#376): its download or the user's file.

    YouTube reports whole seconds, and the file usually ends a fraction of a second before that
    (its video stream a little before its audio); a file the user gave may be up to
    `VIDEO_MISMATCH_TOLERANCE_S` shorter. Moments are kept inside the span both streams cover,
    the span exports check, so the last moment of the video can be rendered. Without the file,
    or when it can't be read, the reported length stands.
    """
    if not path.is_file():
        return vod
    try:
        info, times = probe_media_and_times(path, runner=runner)
        streams = [info.video_streams[0].index] if info.video_streams else []
        streams += [info.audio_streams[0].index] if info.audio_streams else []
        if not streams:
            return vod
        ends = probe_stream_ends(
            path,
            streams,
            container_start_s=times.container_start_s,
            duration_hint_s=info.duration_s,
            runner=runner,
        )
        start_s, end_s = covered_span(times, streams, info.duration_s, ends)
    except (FFmpegError, OSError) as exc:
        log.warning("youtube video unreadable video_id=%s error=%s", vod.video_id, exc)
        return vod
    playable_s = math.floor((end_s - max(start_s, 0.0)) * 1000.0) / 1000.0
    if not 0.0 < playable_s < vod.duration_s:
        return vod
    log.info(
        "youtube length video_id=%s reported_s=%.3f playable_s=%.3f",
        vod.video_id,
        vod.duration_s,
        playable_s,
    )
    return replace(vod, duration_s=playable_s)


def _require_youtube_video(
    catalog: dict[tuple[str, str], CatalogEntry],
    data_dir: Path,
    video_id: str,
    step: StepResult | None = None,
) -> None:
    """Fail unless the YouTube video's picture was downloaded and joined (the ``video`` step).

    `step` is this run's ``video`` step from the ingest report. It wins over the catalog, whose
    write a full drive can stop (#377), unless it only says an earlier run did the work.

    Raises:
        AnalyzeError: ``vod_unavailable`` when YouTube refused the video, else
            ``upstream_unavailable`` (a network or tool problem: trying again resumes it).
    """
    entry = catalog.get(("video", video_id))
    status = entry.status if entry is not None else None
    error = entry.error if entry is not None else None
    if step is not None and step.outcome in ("ok", "failed", "unavailable"):
        status = step.outcome
        error = None if step.outcome == "ok" else step.detail
    joined = youtube_video_path(data_dir, video_id)
    if status == "ok" and joined.is_file():
        return
    error = error or "the video step didn't run"
    log.warning("youtube video missing video_id=%s error=%s", video_id, error)
    if status == "unavailable":
        raise AnalyzeError(
            "vod_unavailable",
            "YouTube won't let this video be downloaded: it's private, removed, members-only or "
            "age-restricted; pass a file of the video you already have with --video to analyze "
            "it anyway",
            detail=error,
        )
    raise AnalyzeError("upstream_unavailable", YOUTUBE_VIDEO_MISSING, detail=error)


def _moment_texts(
    candidates: Sequence[Candidate],
    messages: pl.DataFrame | None,
    *,
    data_dir: Path,
    video_id: str,
    audio_wav: Path | None,
    speech_model: str,
    names: Sequence[str] = (),
) -> list[MomentText]:
    """The AI helper's text for `candidates`: chat lines and any cached transcript.

    Transcripts come only from the transcript cache (speech features or caption export may
    have filled it); nothing is transcribed for the helper. Any cache problem means no
    transcript, never a failed analysis.
    """
    cache: TranscriptCache | None = None
    if audio_wav is not None:
        try:
            cache = TranscriptCache.for_vod(
                data_dir, video_id, model_name=speech_model, wav_path=audio_wav
            )
        except Exception as exc:  # the transcript is a bonus
            log.debug("AI helper: no transcript cache (%s)", type(exc).__name__)
    texts: list[MomentText] = []
    for candidate in candidates:
        transcript: str | None = None
        if cache is not None:
            try:
                words = cache.get_words(candidate.start_s, candidate.end_s)
            except Exception as exc:  # the transcript is a bonus
                log.debug("AI helper: transcript lookup failed (%s)", type(exc).__name__)
                words = None
            if words:
                transcript = clean_transcript(" ".join(word.text for word in words), names=names)
        texts.append(
            MomentText(
                chat=chat_lines(messages, candidate.start_s, candidate.end_s, names=names),
                transcript=transcript,
            )
        )
    return texts


def _channel_names(display_name: str, broadcaster: Broadcaster | None) -> tuple[str, ...]:
    """The channel's display name and login, redacted from the AI helper's chat text (#385)."""
    names = [display_name]
    if broadcaster is not None:
        names += [broadcaster.login, broadcaster.display_name]
    return tuple(dict.fromkeys(name for name in names if name))


def _read_chat(path: Path) -> pl.DataFrame:
    """The saved chat table, waiting out a program that briefly has the file open (Windows).

    Raises:
        OSError: The file still can't be opened, or isn't there.
    """
    data = retry_windows_lock(path.read_bytes)
    return pl.read_parquet(io.BytesIO(data))


def _require_vod_meta(catalog: dict[tuple[str, str], CatalogEntry], video_id: str) -> None:
    """Classify an unresolved `vod_meta` catalog entry per api-contract.md § 3.5."""
    meta = catalog.get(("vod_meta", video_id))
    youtube = is_youtube_video_id(video_id)
    if meta is not None and meta.status == "unavailable":
        if youtube:
            raise AnalyzeError(
                "vod_unavailable", meta.error or "YouTube won't show this video here"
            )
        raise AnalyzeError("vod_unavailable", "Twitch has no published video with this ID")
    if youtube and meta is not None and (meta.error or "").startswith(UNSUPPORTED_PREFIX):
        raise AnalyzeError("vod_unsupported", (meta.error or "").removeprefix(UNSUPPORTED_PREFIX))
    if youtube and meta is not None and meta.status == "failed" and meta.error:
        raise AnalyzeError("upstream_unavailable", meta.error)
    if meta is None or meta.status != "ok":
        if meta is not None and meta.error == DETAILS_NOT_SAVED:
            raise AnalyzeError("upstream_unavailable", DETAILS_NOT_SAVED)
        detail = "no details" if meta is None else (meta.error or "no details")
        raise AnalyzeError(
            "upstream_unavailable", f"the VOD's metadata couldn't be fetched: {detail}"
        )


def _timed[T](stage: str, work: Callable[[], T]) -> T:
    """Run `work` and log how long the pipeline stage took."""
    started = time.monotonic()
    result = work()
    log.info("analyze stage=%s elapsed_s=%.1f", stage, time.monotonic() - started)
    return result


def _probe_video_file(video_file: Path | None, runner: Runner | None) -> MediaInfo | None:
    """Check the optional local video file the way the API's request handler does (§ 3.1)."""
    if video_file is None:
        return None
    if not video_file.is_file():
        log.warning("local video not found path=%s", video_file)
        raise AnalyzeError(
            "invalid_video_path",
            "the video file was not found",
            detail=f"video file not found: {video_file}",
        )
    try:
        info = probe(video_file, runner=runner)
    except FFmpegError as exc:
        log.warning("local video unreadable path=%s error=%r", video_file, str(exc))
        raise AnalyzeError(
            "invalid_video_path",
            "the video file is not a readable video file",
            detail=f"{video_file} is not a readable video file: {exc}",
        ) from None
    if not info.video_streams or not math.isfinite(info.duration_s) or info.duration_s <= 0:
        log.warning("local video has no video stream or duration path=%s", video_file)
        raise AnalyzeError(
            "invalid_video_path",
            "the video file has no video stream or no known duration",
            detail=f"{video_file} has no video stream or no known duration",
        )
    return info


def _check_range(range_start_s: float | None, range_end_s: float | None) -> None:
    """Reject a range that can't be a part of any VOD (``invalid_range``, § 3.5)."""
    for name, value in (("start", range_start_s), ("end", range_end_s)):
        if value is not None and not (math.isfinite(value) and value >= 0):
            raise AnalyzeError("invalid_range", f"the range's {name} must be 0 s or later")
    start = 0.0 if range_start_s is None else range_start_s
    if range_end_s is not None and range_end_s <= start:
        raise AnalyzeError("invalid_range", "the range must end after it starts")


def _check_range_fits(
    duration_s: float, range_start_s: float | None, range_end_s: float | None
) -> None:
    """``invalid_range`` when the range, its end clamped to the VOD's, leaves under a minute.

    A range covering the whole VOD is the whole VOD, however short the VOD is (§ 3.5).
    """
    span = _analysis_span(duration_s, range_start_s, range_end_s)
    if span is None or span[1] - span[0] >= MIN_RANGE_S:
        return
    if span[0] >= duration_s:
        message = (
            f"The range starts at {_clock(span[0])}, at or after the VOD ends "
            f"({_clock(duration_s)}). Pick a range with at least a minute of the VOD in it."
        )
    else:
        message = (
            f"The range leaves only {_clock(max(span[1] - span[0], 0.0))} of the VOD "
            f"({_clock(duration_s)} long). Pick a range with at least a minute of the VOD in it."
        )
    raise AnalyzeError("invalid_range", message)


def _analysis_span(
    duration_s: float, range_start_s: float | None, range_end_s: float | None
) -> tuple[float, float] | None:
    """The part of the VOD to rank, its end clamped to the VOD's; None for the whole VOD.

    A range covering the whole VOD (from 0, to its end or past it) is the whole VOD, so it
    gives exactly the result of no range at all.
    """
    start = 0.0 if range_start_s is None else float(range_start_s)
    end = duration_s if range_end_s is None else min(float(range_end_s), duration_s)
    if start <= 0 and end >= duration_s:
        return None
    return start, end


def _windows_in(windows: pl.DataFrame, span: tuple[float, float]) -> pl.DataFrame:
    """The windows lying inside `span` (a window straddling an edge is left out)."""
    lo, hi = span
    return windows.filter((pl.col("start_s") >= lo) & (pl.col("end_s") <= hi))


def _clock(seconds: float) -> str:
    """``h:mm:ss`` (or ``m:ss``) for messages."""
    total = max(0, math.floor(seconds))
    hours, rest = divmod(total, 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def _youtube_words(message: str) -> str:
    """A Twitch-worded warning (`_MISSING_MESSAGES`) as it reads for a YouTube video."""
    return (
        message.replace("Twitch", "YouTube")
        .replace("VOD", "video")
        .replace("this stream", "this video")
        .replace(" and viewer clips", "")
    )


def _missing_reason(step: str, entry: CatalogEntry | None) -> tuple[str, str | None]:
    """A `*_missing` warning's message and reason, from the step's catalog entry."""
    return _missing_message(step, None if entry is None else entry.status)


def _warning_reason(warnings: Sequence[AnalysisWarning], code: str) -> str | None:
    """The `reason` of the recorded warning with `code`, or None (no such warning, or no reason)."""
    return next((warning.reason for warning in warnings if warning.code == code), None)


def _muted_message(spans_s: Sequence[tuple[float, float]], span: tuple[float, float] | None) -> str:
    """The ``audio_partly_muted`` warning: which minutes Twitch muted, in plain words.

    With `span` (the analyzed part), only the muted parts inside it count. Minutes are rounded
    outward, so a short mute still reads as a span ("12-13 min").
    """
    lo, hi = (0.0, math.inf) if span is None else span
    inside = sorted((max(start, lo), min(end, hi)) for start, end in spans_s)
    inside = [(start, end) for start, end in inside if end > start]
    minutes = sum(end - start for start, end in inside) / 60
    listed = [f"{math.floor(start / 60)}-{max(math.ceil(end / 60), 1)}" for start, end in inside]
    joined = listed[0] if len(listed) == 1 else f"{', '.join(listed[:-1])} and {listed[-1]}"
    amount = (
        "less than a minute"
        if round(minutes) == 0
        else "about 1 minute"
        if round(minutes) == 1
        else f"about {round(minutes)} minutes"
    )
    where = "the selected part of this stream's" if span is not None else "this stream's"
    return (
        f"Twitch muted {amount} of {where} audio ({joined} min), so loudness couldn't help "
        "rank moments there."
    )


def _silent_message(silent_s: float, *, ranked_lower: bool, ranged: bool = False) -> str:
    """The ``audio_partly_silent`` warning: how much audio is silent, and what that changed."""
    minutes = silent_s / 60
    amount = f"about {minutes:.0f} minutes" if minutes >= 1.5 else f"about {silent_s:.0f} s"
    where = "the selected range's audio" if ranged else "the VOD's audio"
    message = (
        f"{amount[0].upper()}{amount[1:]} of {where} is silent (often music muted out of "
        "the VOD, or a starting screen), so audio signals are unreliable there"
    )
    return message + ("; moments there were ranked lower" if ranked_lower else "")


# What a `*_missing` warning says (api-contract.md § 3.5), by input and cause: plain sentences
# for the user, with no tool, exception or exit code in them (ingest logs those). `failed` is a
# download that was tried and failed (a crash, the network, Twitch answering badly): analyzing
# again downloads it again. `unavailable` is Twitch not having it, which a retry won't change.
_MISSING_MESSAGES: Final = {
    ("chat", "failed"): (
        "The chat couldn't be downloaded from Twitch, so moments were ranked without it. "
        "Re-analyze to try again.",
        "download_failed",
    ),
    ("chat", "unavailable"): (
        "Twitch has no chat replay for this VOD, so moments were ranked without it.",
        "no_replay",
    ),
    ("audio", "failed"): (
        "The audio couldn't be downloaded from Twitch, so moments were ranked without it. "
        "Re-analyze to try again.",
        "download_failed",
    ),
    ("audio", "unavailable"): ("Twitch doesn't offer this VOD's audio for download.", None),
    ("clips", "failed"): (
        "Twitch's viewer clips couldn't be fetched, so no moment comes from them. Re-analyze "
        "to try again.",
        "download_failed",
    ),
    ("clips", "unavailable"): (
        "Twitch's viewer clips couldn't be obtained for this VOD, so no moment comes from them.",
        None,
    ),
}


def _missing_message(step: str, status: str | None) -> tuple[str, str | None]:
    """A `*_missing` warning's message and reason, from a step's outcome or catalog status.

    A step without a row (it never ran) reads like one Twitch didn't have the input for.
    """
    return _MISSING_MESSAGES[(step, "failed" if status == "failed" else "unavailable")]


_CLIPS_INCOMPLETE: Final = (
    "Twitch returned only part of this VOD's viewer clips (its clip search has a limit), so "
    "some clipped moments may be missing."
)
_SNAPSHOT_UNREADABLE: Final = (
    "This VOD's saved viewer clips couldn't be read, so no moment comes from them. Re-analyze "
    "to fetch them again."
)

# The warnings results and jobs were saved with before the messages were plain sentences
# (#299), as (code, pattern, step) for the `*_missing` ones: "<what> failed: <the exception>;
# trying again later may help" and "<what> couldn't be obtained for this VOD; trying again
# later won't help", the viewer clip list's with "; no candidate is built from viewer clips".
_OLD_STEP_NAMES: Final = {"chat": "chat", "audio": "audio", "the viewer clip list": "clips"}
_OLD_MISSING: Final = re.compile(
    r"(?P<what>chat|audio|the viewer clip list) (?:(?P<failed>failed: .*; trying again later "
    r"may help)|couldn't be obtained for this VOD; trying again later won't help)"
    r"(?:; no candidate is built from viewer clips)?",
    re.DOTALL,
)
_OLD_MISSING_CODES: Final = {
    "chat": "chat_missing",
    "audio": "audio_missing",
    "the viewer clip list": "viewer_clips_missing",
}
_OLD_SNAPSHOT: Final = re.compile(r"the clip snapshot on disk couldn't be read; remove the .*")
_OLD_INCOMPLETE: Final = "the clip list hit a query limit, so some viewer clips may be missing"
_OLD_MUTED: Final = re.compile(
    r"Twitch muted part of the VOD's audio \((?P<spans>[0-9s+, ]+)\); audio signals are "
    r"unreliable there"
)
_OLD_MUTED_SPAN: Final = re.compile(r"(\d+)s\+(\d+)s")
_OLD_LOST_CHAT: Final = re.compile(
    r"The chat replay has no messages for minutes (?P<spans>[0-9, -]+) of the VOD .*", re.DOTALL
)
_OLD_GAP: Final = re.compile(r"(\d+)-(\d+)")


def plain_warnings(warnings: Iterable[AnalysisWarning]) -> tuple[AnalysisWarning, ...]:
    """`warnings` with the ones saved before #299 in today's plain sentences, with `reason`.

    Results and jobs saved before then kept the raw text: "chat failed: ChatDownloadError: ...
    exit code ...; trying again later may help", the folder to delete for a damaged clip list,
    seconds for muted audio, the lost chat's stretch counts. Read on the way out (the files
    and rows on disk aren't rewritten), they get the sentences `analyze_vod` writes now (the
    `*_missing` ones from `_MISSING_MESSAGES`). A warning in any other form is kept as it is.
    """
    return tuple(_plain(warning) for warning in warnings)


def _plain(warning: AnalysisWarning) -> AnalysisWarning:
    if warning.reason is not None:
        return warning  # written since #299
    text = warning.message.strip()
    missing = _OLD_MISSING.fullmatch(text)
    if missing is not None and _OLD_MISSING_CODES[missing["what"]] == warning.code:
        status = "failed" if missing["failed"] else "unavailable"
        message, reason = _missing_message(_OLD_STEP_NAMES[missing["what"]], status)
        return warning.model_copy(update={"message": message, "reason": reason})
    if warning.code == "viewer_clips_missing" and _OLD_SNAPSHOT.fullmatch(text):
        return warning.model_copy(update={"message": _SNAPSHOT_UNREADABLE})
    if warning.code == "viewer_clips_incomplete" and text == _OLD_INCOMPLETE:
        return warning.model_copy(update={"message": _CLIPS_INCOMPLETE})
    muted = _OLD_MUTED.fullmatch(text)
    if warning.code == "audio_partly_muted" and muted is not None:
        spans = [
            (float(start), float(start) + float(length))
            for start, length in _OLD_MUTED_SPAN.findall(muted["spans"])
        ]
        if spans:
            return warning.model_copy(update={"message": _muted_message(spans, None)})
    lost = _OLD_LOST_CHAT.fullmatch(text)
    if warning.code == "chat_partly_missing" and lost is not None:
        gaps = [
            (60.0 * float(start), 60.0 * float(end))
            for start, end in _OLD_GAP.findall(lost["spans"])
        ]
        if gaps:
            # The old hint to re-analyze was only in a result saved before the check (#304).
            saved = "Re-analyze the VOD to rebuild" in text
            message = lost_chat_message(gaps, saved_result=saved)
            return warning.model_copy(update={"message": message})
    return warning


@dataclass(frozen=True, slots=True)
class _Snapshot:
    """A VOD's clip snapshot: its Parquet rows and its manifest."""

    clips: pl.DataFrame
    manifest: dict[str, object]


def _read_snapshot(data_dir: Path, video_id: str) -> _Snapshot | None:
    """The VOD's latest readable clip snapshot (newest first), or None when there is none."""
    manifests = sorted(clips_dir(data_dir).glob(f"{validate_video_id(video_id)}-*.json"))
    for manifest in reversed(manifests):
        parquet = manifest.with_suffix(".parquet")
        if not parquet.is_file():
            continue
        try:
            data: object = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            log.warning("clip snapshot manifest unreadable path=%s error=%s", manifest, exc)
            continue
        if not isinstance(data, dict):
            log.warning("clip snapshot manifest malformed path=%s", manifest)
            continue
        try:
            clips = pl.read_parquet(parquet)
        except Exception as exc:  # polars raises ComputeError and more on damaged files
            log.warning("clip snapshot parquet unreadable path=%s error=%s", parquet, exc)
            continue
        return _Snapshot(clips, data)
    return None


def _moments_of(
    clips: pl.DataFrame, video_id: str, span: tuple[float, float] | None = None
) -> list[MomentInput]:
    """The snapshot's viewer-clip moments of this VOD, for candidate generation.

    With a `span` (the analyzed part of the VOD), only the moments overlapping it.
    """
    merged = merge_clips_into_moments(clips.filter(pl.col("video_id") == video_id))
    skipped = merged.n_without_vod_offset + merged.n_without_video
    if skipped:
        log.info("clips without a VOD position skipped video_id=%s n=%d", video_id, skipped)
    moments = [
        MomentInput(
            moment_id=row["moment_id"],
            start_s=row["start_s"],
            end_s=row["end_s"],
            clip_ids=tuple(row["clip_ids"]),
        )
        for row in merged.moments.iter_rows(named=True)
    ]
    return _moments_in(moments, video_id, span)


def _moments_in(
    moments: list[MomentInput], video_id: str, span: tuple[float, float] | None
) -> list[MomentInput]:
    if span is None:
        return moments
    inside = [m for m in moments if m.start_s < span[1] and m.end_s > span[0]]
    if len(inside) < len(moments):
        log.info(
            "viewer-clip moments outside the range dropped video_id=%s n=%d",
            video_id,
            len(moments) - len(inside),
        )
    return inside


def _viewer_moments_of(
    moments: Sequence[MomentInput], duration_s: float
) -> tuple[ViewerMoment, ...]:
    """Merged viewer-clip moments across the VOD, clamped to ``[0, duration_s]`` (#354)."""
    out: list[ViewerMoment] = []
    for m in moments:
        if not m.clip_ids:
            continue
        start_s = max(0.0, min(float(m.start_s), duration_s))
        end_s = min(float(m.end_s), duration_s)
        if end_s <= start_s:
            continue
        out.append(ViewerMoment(start_s=start_s, end_s=end_s, n_clips=len(m.clip_ids)))
    out.sort(key=lambda vm: (vm.start_s, vm.end_s))
    return tuple(out)


def _feature_frame(
    chat_features: pl.DataFrame | None, audio_features: pl.DataFrame | None
) -> pl.DataFrame | None:
    """The per-window features that arrived: both families joined, one, or None."""
    if chat_features is None and audio_features is None:
        return None
    if chat_features is None:
        assert audio_features is not None
        return audio_features
    if audio_features is None:
        return chat_features
    chat = chat_features.select("window_id", *CHAT_FEATURE_COLUMNS)
    audio = audio_features.select("window_id", *AUDIO_FEATURE_COLUMNS)
    return chat.join(audio, on="window_id", how="full", coalesce=True)


def _with_walkthrough(
    trace: WindowScores,
    ranked: pl.DataFrame,
    base: pl.DataFrame,
    before_clips: pl.DataFrame,
    ruled: RuledScores | None,
    chat_features: pl.DataFrame | None,
    audio_features: pl.DataFrame | None,
) -> WindowScores:
    """`trace` with the numbers each window's score was made from (#354, api-contract § 4.1).

    `ranked` holds the scores candidate generation saw, `base` the scorer's own and
    `before_clips` those after the rules but before viewer clips were added; all are keyed by
    ``window_id``, in the trace's window order once sorted by start. The signals are the scorer's
    inputs: ``chat_msg_rate`` and ``audio_rms_max`` with their VOD z-scores, ``None`` where the
    scorer counted a signal as 0 (Twitch-muted audio, lost chat).
    """
    order = ranked.select("window_id", "start_s").sort("start_s").select("window_id")
    if order.height != len(trace.scores):
        return trace

    def column(frame: pl.DataFrame, name: str) -> list[float | None]:
        joined = order.join(
            frame.select("window_id", name), on="window_id", how="left", maintain_order="left"
        )
        return [
            float(v) if v is not None and math.isfinite(v) else None
            for v in joined[name].cast(pl.Float64).to_list()
        ]

    def scores_of(frame: pl.DataFrame) -> tuple[float, ...]:
        return tuple(v if v is not None else 0.0 for v in column(frame, "score"))

    update: dict[str, object] = {}
    clip_points = tuple(
        after - before
        for after, before in zip(scores_of(ranked), scores_of(before_clips), strict=True)
    )
    if any(clip_points):
        update["base_scores"] = scores_of(base)
        update["clip_points"] = clip_points
    if ruled is not None and ruled.median is not None:
        update["base_scores"] = scores_of(base)
        update["rules_median"] = ruled.median
        index_of = {wid: i for i, wid in enumerate(order["window_id"].to_list())}
        update["rule_adjustments"] = tuple(
            RuleAdjustment(window_index=index_of[wid], flags=flags, factor=ruled.factors[wid])
            for wid, flags in sorted(ruled.flags.items(), key=lambda item: index_of[item[0]])
            if wid in index_of and wid in ruled.factors
        )
    signals: dict[str, object] = {}
    if chat_features is not None and {"chat_msg_rate", "chat_msg_rate_z"} <= set(
        chat_features.columns
    ):
        rate = chat_features["chat_msg_rate"].cast(pl.Float64)
        signals |= {
            "chat_rate": tuple(column(chat_features, "chat_msg_rate")),
            "chat_z": tuple(column(chat_features, "chat_msg_rate_z")),
            "chat_mean": float(rate.mean() or 0.0),  # pyright: ignore[reportArgumentType]
            "chat_std": float(rate.std(ddof=0) or 0.0),  # pyright: ignore[reportArgumentType]
        }
    if audio_features is not None and {"audio_rms_max", "audio_rms_max_z"} <= set(
        audio_features.columns
    ):
        loud = audio_features["audio_rms_max"].cast(pl.Float64)
        muted = (
            audio_features.select("window_id", muted=pl.col("audio_is_muted").fill_null(0.0) == 1.0)
            if "audio_is_muted" in audio_features.columns
            else audio_features.select("window_id", muted=pl.lit(False))
        )
        used = audio_features.join(muted, on="window_id").select(
            "window_id",
            z=pl.when(pl.col("muted")).then(None).otherwise(pl.col("audio_rms_max_z")),
        )
        std = float(loud.std(ddof=0) or 0.0)  # pyright: ignore[reportArgumentType]
        signals |= {
            "loudness": tuple(column(audio_features, "audio_rms_max")),
            "loudness_z": tuple(column(used, "z")),
            "loudness_mean": float(loud.mean() or 0.0),  # pyright: ignore[reportArgumentType]
            "loudness_std": max(std, STD_FLOOR_RMS),
        }
    if signals:
        update["signals"] = WindowSignals.model_validate(signals)
    return trace.model_copy(update=update) if update else trace


def _try_app_model(
    app_model: Callable[[], AppModel],
    windows: pl.DataFrame,
    chat_features: pl.DataFrame | None,
    audio_features: pl.DataFrame | None,
    reactions: Callable[[], pl.DataFrame | None] | None = None,
) -> tuple[AppModel | None, pl.DataFrame | None, tuple[str, str] | None]:
    """The app model and its window scores, or why the default ranking runs instead.

    `reactions` computes the reaction features; it is called only for a model that reads them.
    Never raises: a missing signal, a model that can't be had or can't score, and even a bug
    in it, all fall back (#47); the third value is ``(reason, detail)`` for the log line.
    """
    if chat_features is None or audio_features is None:
        missing = "chat_missing" if chat_features is None else "audio_missing"
        return None, None, (missing, "the model needs both chat and audio")
    try:
        model = app_model()
        families = {"chat": chat_features, "audio": audio_features}
        reacted = reactions() if reactions is not None and _reads_reactions(model.scorer) else None
        if reacted is not None:
            families["reactions"] = reacted
        mismatch = _feature_mismatch(model, **families)
        if mismatch is not None:
            return None, None, ("feature_mismatch", mismatch)
        features = _with_reactions(_feature_frame(chat_features, audio_features), reacted)
        assert features is not None
        scores = model.scorer.score(features)
        return model, _with_window_bounds(scores, windows), None
    except AppModelError as exc:
        return None, None, (exc.reason, exc.detail)
    except ScorerError as exc:
        return None, None, ("score_failed", str(exc))
    except Exception as exc:  # a bug in the model path must not fail the analysis
        log.exception("app model failed unexpectedly")
        return None, None, ("unexpected_error", repr(exc))


def _reads_reactions(scorer: Scorer) -> bool:
    """Whether `scorer` needs the reaction features on top of chat and audio."""
    return any(feature.startswith("react_") for feature in scorer.required_features)


def _with_reactions(
    features: pl.DataFrame | None, reactions: pl.DataFrame | None
) -> pl.DataFrame | None:
    """The per-window `features` with the reaction columns, when there are any."""
    if features is None or reactions is None:
        return features
    return features.join(
        reactions.select("window_id", *REACTION_FEATURE_COLUMNS),
        on="window_id",
        how="left",
        maintain_order="left",
    )


def _feature_mismatch(model: AppModel, **families: pl.DataFrame) -> str | None:
    """Why the run's features aren't the ones `model` was trained on, or None when they are.

    Each family's ``feature_version`` (e.g. ``chat-v2+lexicon-v2``: a different chat lexicon
    changes it) must equal the model's. A model without known versions isn't checked (the
    resolver logged that once).
    """
    if model.feature_versions is None:
        return None
    for family, frame in families.items():
        expected = model.feature_versions.get(family)
        if expected is None:
            continue
        found = (
            sorted(frame.get_column("feature_version").drop_nulls().unique().to_list())
            if "feature_version" in frame.columns
            else []
        )
        if found != [expected]:
            shown = ", ".join(found) or "unknown"
            return f"the model was trained on {family} features {expected}, this run has {shown}"
    return None


def _with_window_bounds(scores: pl.DataFrame, windows: pl.DataFrame) -> pl.DataFrame:
    """The scorer's window scores with the windows' times, as generate_candidates needs."""
    return scores.join(windows.select("window_id", "start_s", "end_s"), on="window_id")


class _ScorerUnavailable(Exception):
    """A chosen scorer's inputs are missing; the caller classifies it per § 3.5.

    Attributes:
        reason: What the scorer was missing, for the error message.
        needed: The ingest steps whose data the scorer needs (``chat``, ``audio``).
    """

    def __init__(self, reason: str, needed: tuple[str, ...]) -> None:
        super().__init__(reason)
        self.reason = reason
        self.needed = needed


def _needed_steps(scorer: Scorer) -> tuple[str, ...]:
    """The ingest steps a scorer's required features come from, sorted."""
    return tuple(
        sorted(
            {
                "chat" if feature.startswith(("chat_", "react_")) else "audio"
                for feature in scorer.required_features
            }
        )
    )


def _score_windows(
    windows: pl.DataFrame,
    chat_features: pl.DataFrame | None,
    audio_features: pl.DataFrame | None,
    *,
    baseline: str,
    model_dir: Path | None,
    allow_degrade: bool = True,
    reactions: Callable[[], pl.DataFrame | None] | None = None,
) -> tuple[pl.DataFrame, Scorer, str | None] | None:
    """Score the windows with a scorer that can run, or None when no signal arrived.

    `allow_degrade` is True for the default ranking, whose ``chat_loudness`` degrades to the
    families that arrived; a named scorer runs as named. `reactions` computes the reaction
    features, for a model that reads them.

    Raises:
        _ScorerUnavailable: A named scorer's required features are missing; the caller
            classifies it per § 3.5.
        ScorerError: `baseline` isn't a known scorer name, or `model_dir` isn't a saved run.
    """
    features = _feature_frame(chat_features, audio_features)
    scoreable = features if features is not None else windows.select("window_id")
    if model_dir is not None:
        scorer = load_scorer(model_dir)
        if reactions is not None and features is not None and _reads_reactions(scorer):
            scoreable = _with_reactions(features, reactions())
            assert scoreable is not None
        try:
            scores = scorer.score(scoreable)
        except ScorerError as exc:
            raise _ScorerUnavailable(
                f"the {scorer.name} model can't score this VOD: {exc}", _needed_steps(scorer)
            ) from None
        return _with_window_bounds(scores, windows), scorer, model_dir.name
    name = baseline
    if name == ChatLoudness.name and allow_degrade:
        # The composite default degrades to whichever family arrived; a named scorer runs
        # as named and fails with the § 3.5 codes when its signal is missing.
        if chat_features is None and audio_features is None:
            return None
        if chat_features is None:
            name = Loudness.name
        elif audio_features is None:
            name = ChatSpike.name
    scorer = make_scorer(name)
    try:
        scores = scorer.score(scoreable)
    except ScorerError as exc:
        raise _ScorerUnavailable(
            f"the {scorer.name} scorer can't score this VOD: {exc}", _needed_steps(scorer)
        ) from None
    return _with_window_bounds(scores, windows), scorer, None


def _most_replayed_scores(
    windows: pl.DataFrame, heatmap: Sequence[HeatmapPoint]
) -> tuple[pl.DataFrame, None, None]:
    """The windows scored by YouTube's "Most replayed" curve (#376).

    Shaped like `_score_windows`'s result; the scorer is None (recorded as `MOST_REPLAYED_SCORER`).
    """
    return heatmap_window_scores(windows, heatmap), None, None


def _replay_rating(score: float) -> int:
    """The 0-100 number of a moment ranked by "Most replayed": the curve's 0-1 level."""
    return round(100 * min(max(score, 0.0), 1.0))


def _moments_only(
    moments: Sequence[MomentInput], span: tuple[float, float], *, limit: int = MAX_CANDIDATES
) -> list[Candidate]:
    """Viewer-clip moments as candidates in stream order, when no signal scored anything.

    Each keeps its own span, clamped to `span` (the VOD, or the analyzed part of it); a moment
    that no longer fits is dropped. At most `limit` rank (the first ones in stream order).
    """
    lo, hi = span
    kept = [
        moment
        for moment in sorted(moments, key=lambda m: (m.start_s, m.moment_id))
        if max(moment.start_s, lo) < hi and min(moment.end_s, hi) > max(moment.start_s, lo)
    ][:limit]
    return [
        Candidate(
            candidate_id=f"c{rank:03d}",
            rank=rank,
            score=0.0,
            start_s=float(max(moment.start_s, lo)),
            end_s=float(min(moment.end_s, hi)),
            source="viewer_clips",
            n_viewer_clips=len(moment.clip_ids),
            top_signals=(),
        )
        for rank, moment in enumerate(kept, start=1)
    ]


def _nothing_to_rank(
    catalog: dict[tuple[str, str], CatalogEntry],
    video_id: str,
    scorer_reason: str | None = None,
    needed: tuple[str, ...] = INPUT_STEPS,
) -> AnalyzeError:
    """The § 3.5 failure when nothing can be ranked (precedence step 3).

    `scorer_reason` names what a chosen scorer was missing, and `needed` the ingest steps
    whose data that scorer uses: only a NEEDED step failing while fetching (tool and
    network errors count as transient, and when unsure, treat as transient) keeps
    `upstream_unavailable`'s "trying again later may help" — a retry can't bring back an
    input that is gone for good, whatever else failed.
    """
    transient = [
        step
        for step in needed
        if (entry := catalog.get((step, video_id))) is not None and entry.status == "failed"
    ]
    if transient:
        trail = f"{', '.join(transient)} failed while being fetched"
        reason = scorer_reason if scorer_reason is not None else "chat and audio are both missing"
        return AnalyzeError(
            "upstream_unavailable", f"{reason} and {trail}; trying again later may work"
        )
    if scorer_reason is not None:
        return AnalyzeError("no_usable_signals", scorer_reason)
    return AnalyzeError(
        "no_usable_signals",
        "nothing to rank: chat and audio are both missing and no viewer clip has a VOD position",
    )


def _broadcaster(
    broadcaster_id: str, data_dir: Path, tools: IngestTools, *, use_helix: bool = True
) -> tuple[str, Broadcaster | None]:
    """The channel's display name and row (Get Users by ID), persisting its login on disk.

    Upserts the fetched `Broadcaster` row into ``processed/broadcasters.parquet`` on a best-effort
    basis so downstream preset lookup resolves the canonical login even on a fresh data directory.
    Falls back to a cached row in ``broadcasters.parquet`` (which keeps no avatar), or to
    `broadcaster_id` as the name and no row. A YouTube channel (`use_helix` False) is read from
    the row its metadata step cached.
    """
    if tools.helix is not None and use_helix:
        try:
            (user,) = tools.helix.get_users_by_id([broadcaster_id])
        except Exception as exc:  # a header nicety; the analysis doesn't depend on it
            log.warning(
                "broadcaster display name unavailable broadcaster_id=%s error=%s: %r",
                broadcaster_id,
                type(exc).__name__,
                str(exc),
            )
        else:
            try:
                write_broadcaster(data_dir, user)
            except Exception as exc:
                log.warning(
                    "broadcaster cache write failed broadcaster_id=%s error=%s: %r",
                    broadcaster_id,
                    type(exc).__name__,
                    str(exc),
                )
            return user.display_name, user
    try:
        cached = read_broadcaster(data_dir, broadcaster_id)
    except Exception as exc:
        log.warning(
            "broadcaster cache read failed broadcaster_id=%s error=%s: %r",
            broadcaster_id,
            type(exc).__name__,
            str(exc),
        )
        return broadcaster_id, None
    return (cached.display_name, cached) if cached is not None else (broadcaster_id, None)


def _chat_gaps(
    windows: pl.DataFrame,
    chat_features: pl.DataFrame,
    duration_s: float,
    span: tuple[float, float] | None,
) -> tuple[str | None, tuple[tuple[float, float], ...]]:
    """The replay's ``chat_partly_missing`` warning and suspect gaps, from one coverage check.

    Coverage is measured on each window's message count from its chat features (its rate times
    its length), so messages the features leave out (clip links) don't fill a gap: the timeline's
    activity (`timeline_activity`) and a saved result's check (`mark_missing_chat`) count the
    same way. The warning names only the parts of the gaps inside `span` (#265); the gaps are
    all of them, for the Chat grade. A VOD without a positive length (Helix reports ``0s`` for
    some) can't be measured: no warning and no gaps.
    """
    if not (math.isfinite(duration_s) and duration_s > 0):
        return None, ()
    frame = windows.select("window_id", "start_s", "end_s").join(
        chat_features.select("window_id", "chat_msg_rate"), on="window_id"
    )
    starts_s = frame["start_s"].to_list()
    counts = [
        rate * (end - start)
        for rate, start, end in zip(
            frame["chat_msg_rate"].to_list(), starts_s, frame["end_s"].to_list(), strict=True
        )
    ]
    coverage = binned_chat_coverage(starts_s, counts, duration_s)
    warning = coverage.warning_message(span=span) if coverage.suspect_gaps_in(span) else None
    return warning, coverage.suspect_gaps


def result_path(artifacts_dir: Path, video_id: str, out_path: Path | None = None) -> Path:
    """Where an analysis JSON goes: `out_path`, or ``<artifacts_dir>/analysis/<video_id>.json``."""
    return (
        out_path
        if out_path is not None
        else artifacts_dir / "analysis" / f"{video_path_key(video_id)}.json"
    )


def _write_result(path: Path, result: AnalysisResult) -> None:
    """Write the result JSON atomically, so a reader never sees a partial file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.part")
    try:
        temp.write_text(result.model_dump_json(indent=2) + "\n", encoding="utf-8", newline="\n")
        replace_with_retry(temp, path)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise


__all__ = [
    "DEFAULT_SCORER",
    "MOST_REPLAYED_MISSING",
    "MOST_REPLAYED_MISSING_CHAT",
    "MOST_REPLAYED_NOT_IN_RANGE",
    "MOST_REPLAYED_NOT_IN_RANGE_CHAT",
    "MOST_REPLAYED_SCORER",
    "VIDEO_MISMATCH_TOLERANCE_S",
    "YOUTUBE_VIDEO_MISSING",
    "AnalyzeError",
    "FailureCode",
    "analyze_vod",
    "plain_warnings",
    "result_path",
]
