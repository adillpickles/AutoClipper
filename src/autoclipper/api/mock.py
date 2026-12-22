"""The mock job runner's fixed scenarios (docs/architecture/api-contract.md § 11).

Each VOD ID maps to an outcome: a ``done`` job with one of the § 4.7 results, or a failure. The
values follow the contract's examples exactly, so frontend fixtures written from the contract
match the mock. Scores are made up and measure nothing (``scorer.kind`` is ``mock``).
"""

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from html import escape
from pathlib import Path
from typing import Final
from urllib.parse import quote

import polars as pl

from autoclipper.analysis import (
    Activity,
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    CandidateGrades,
    CandidatePeak,
    ScorerInfo,
    SignalDetail,
    SignalStrength,
    ViewerMoment,
    VodSummary,
    WindowScores,
)
from autoclipper.export.reframe import DEFAULT_FACECAM_FRACTION
from autoclipper.ffmpeg import ffmpeg_command, run_command
from autoclipper.fsutil import replace_with_retry
from autoclipper.models.candidates import CandidateParams, generate_candidates_with_trace
from autoclipper.schemas import (
    YOUTUBE_PREFIX,
    ApiError,
    ChannelInfo,
    ChannelVod,
    ChannelVodsResponse,
    FramedPart,
    FrameRegion,
    Framing,
    JobOptions,
    Progress,
    VodInfo,
)

MOCK_SCORER: Final = ScorerInfo(kind="mock", name="mock", run_id=None)

# The VOD whose video can't be downloaded: preview and export unavailable (§ 5.2).
NO_MEDIA_VIDEO_ID: Final = "9000000007"

JOB_STAGES: Final = (
    ("resolving_vod", "Looking up the VOD"),
    ("fetching_clips", "Fetching viewer clips"),
    ("downloading_chat", "Downloading chat replay"),
    ("downloading_audio", "Downloading audio"),
    ("computing_features", "Computing chat and audio features"),
    ("ranking", "Ranking moments"),
)

CHAT_MISSING: Final = AnalysisWarning(
    code="chat_missing",
    message=(
        "Chat replay isn't available for this VOD, so moments are ranked from audio and viewer "
        "clips only."
    ),
    reason="no_replay",  # Twitch has no replay; a failed download is "download_failed" (§ 3.5)
)
AUDIO_MISSING: Final = AnalysisWarning(
    code="audio_missing",
    message=(
        "Audio isn't available for this VOD, so moments are ranked from chat and viewer clips only."
    ),
)


@dataclass(frozen=True, slots=True)
class Scenario:
    """What the mock does for one VOD.

    Attributes:
        result: The finished result (with ``generated_at`` replaced at finish time), or None
            for a failing scenario.
        error: The failure, for a failing scenario.
        fail_at_stage: 1-based index of the stage the failure happens in.
        warnings: The job's warnings (equal to the result's for a done job).
    """

    result: AnalysisResult | None = None
    error: ApiError | None = None
    fail_at_stage: int = 1
    warnings: tuple[AnalysisWarning, ...] = field(default=())


def _vod(video_id: str, number: int, duration_s: float, created_at: datetime) -> VodSummary:
    return VodSummary(
        video_id=video_id,
        title=f"Synthetic stream {number}",
        broadcaster_id="9100000001",
        broadcaster_display_name="user_001",
        duration_s=duration_s,
        created_at=created_at,
    )


MOCK_YOUTUBE_CHANNEL_ID: Final = "UCMockVideos000000000000"
MOCK_YOUTUBE_EMPTY_ID: Final = "UCMockEmpty0000000000000"
_MOCK_YOUTUBE_NAME: Final = "Mock Videos"


@dataclass(frozen=True, slots=True)
class _MockYouTubeVideo:
    title: str
    created_at: datetime
    view_count: int
    was_live: bool


# The mock YouTube channel's list, newest first (§ 11).
_MOCK_YOUTUBE_VIDEOS: Final[dict[str, _MockYouTubeVideo]] = {
    "yt-MockStream2": _MockYouTubeVideo(
        "Synthetic live stream 2", datetime(2026, 10, 13, tzinfo=UTC), 5310, True
    ),
    "yt-MockVideo02": _MockYouTubeVideo(
        "Synthetic video 2", datetime(2026, 10, 12, tzinfo=UTC), 8120, False
    ),
    "yt-MockStream1": _MockYouTubeVideo(
        "Synthetic live stream 1", datetime(2026, 10, 6, tzinfo=UTC), 4470, True
    ),
    "yt-MockVideo01": _MockYouTubeVideo(
        "Synthetic video 1", datetime(2026, 9, 22, tzinfo=UTC), 9050, False
    ),
}


_GENERATED_AT: Final = datetime(2026, 10, 19, 15, 2, 41, tzinfo=UTC)

type _Grade = tuple[str | None, str]
"""A family's letter (None when it wasn't available) and its note."""

_CLIPPED_ELSEWHERE: Final = "Viewers clipped other moments of this stream, but not this one"


def _grades(chat: _Grade, audio: _Grade, viewer_clips: _Grade) -> CandidateGrades:
    """A scenario candidate's grades (#303, docs/ml/scores-and-grades.md), as the § 4.7 examples."""
    return CandidateGrades.model_validate(
        {
            family: {"grade": grade, "note": note}
            for family, (grade, note) in (
                ("chat", chat),
                ("audio", audio),
                ("viewer_clips", viewer_clips),
            )
        }
    )


_EXAMPLE_CANDIDATES: Final = (
    Candidate(
        candidate_id="c001",
        rank=1,
        score=3.42,
        start_s=118.0,
        end_s=148.0,
        source="both",
        n_viewer_clips=3,
        top_signals=("chat_msg_rate_z", "audio_rms_max_z"),
        title="Loud audio & laughing chat",
        reason=(
            "Chat erupted in laughter while the stream hit its loudest point, and a few viewers "
            "clipped it"
        ),
        signal_details=(
            SignalDetail(
                kind="chat_rate", label="Chat rate", detail="6\u00d7 usual stream rate (z=3.4)"
            ),
            SignalDetail(
                kind="chat_laugh", label="Chat reaction", detail="High laugh-reaction activity"
            ),
            SignalDetail(
                kind="audio_loudness",
                label="Audio loudness",
                detail="Loudest moment of the stream (z=2.6)",
            ),
            SignalDetail(
                kind="viewer_clips",
                label="Viewer clips",
                detail="3 viewer clips overlap this moment",
            ),
        ),
        signal_strength=SignalStrength(chat_z=3.4, audio_z=2.6),
        display_score=75,
        grades=_grades(
            ("A", "Chat was far busier than usual"),
            ("B", "Clearly louder than usual for this stream"),
            ("B", "A few viewers clipped this moment"),
        ),
    ),
    Candidate(
        candidate_id="c002",
        rank=2,
        score=2.87,
        start_s=251.5,
        end_s=276.5,
        source="discovered",
        n_viewer_clips=0,
        top_signals=("audio_rms_max_z",),
        title="Loud audio spike",
        reason="The audio got loud",
        signal_details=(
            SignalDetail(
                kind="audio_loudness",
                label="Audio loudness",
                detail="Sudden spike vs. last 5 min (rz=2.9)",
            ),
            SignalDetail(
                kind="pause_snap",
                label="Speech boundaries",
                detail="Start and end aligned to speech pauses",
            ),
        ),
        signal_strength=SignalStrength(chat_z=0.8, audio_z=2.9),
        display_score=44,
        grades=_grades(
            ("D", "Chat stayed near its usual pace"),
            ("B", "Clearly louder than usual for this stream"),
            ("D", _CLIPPED_ELSEWHERE),
        ),
    ),
    Candidate(
        candidate_id="c003",
        rank=3,
        score=1.05,
        start_s=40.0,
        end_s=62.0,
        source="viewer_clips",
        n_viewer_clips=1,
        top_signals=(),
        title="Viewer-clipped moment",
        reason="A viewer clipped it",
        signal_details=(
            SignalDetail(
                kind="viewer_clips",
                label="Viewer clips",
                detail="1 viewer clip overlaps this moment",
            ),
        ),
        signal_strength=SignalStrength(chat_z=0.6, audio_z=0.4),
        display_score=33,
        grades=_grades(
            ("D", "Chat stayed near its usual pace"),
            (
                None,
                "The audio is silent here (often music muted out of the VOD), so the score "
                "leaves it out",
            ),
            ("C", "One viewer clipped this moment"),
        ),
    ),
)


def mock_activity(
    duration_s: float,
    *,
    chat_peaks: tuple[tuple[float, float], ...] = (),
    loud_peaks: tuple[tuple[float, float], ...] = (),
    chat: bool = True,
    loudness: bool = True,
) -> Activity:
    """Made-up timeline activity (#213): a steady murmur with a bump at each peak.

    Peaks are ``(at_s, strength)``, strength 0-1. Chat is messages per second, loudness dBFS,
    one point per 10 s. Deterministic, so the web fixtures in ``web/src/lib/api/fixtures``
    carry the same numbers. Measures nothing, like the rest of the mock.
    """
    step_s = 10.0
    n = math.ceil(duration_s / step_s)

    def bump(t: float, peaks: tuple[tuple[float, float], ...]) -> float:
        return max((s * math.exp(-(((t - at) / 18.0) ** 2)) for at, s in peaks), default=0.0)

    centres = [(i + 0.5) * step_s for i in range(n)]
    chat_values = tuple(
        round(
            1.4
            + 0.5 * abs(math.sin(i * 1.73))
            + 0.3 * math.sin(i * 0.41)
            + 7.0 * bump(t, chat_peaks),
            3,
        )
        for i, t in enumerate(centres)
    )
    loud_values = tuple(
        round(
            min(
                0.0,
                -31.0
                + 3.0 * math.sin(i * 0.9)
                + 2.0 * math.cos(i * 2.3)
                + 20.0 * bump(t, loud_peaks),
            ),
            1,
        )
        for i, t in enumerate(centres)
    )
    return Activity(
        step_s=step_s,
        chat=chat_values if chat else None,
        loudness=loud_values if loudness else None,
    )


EXAMPLE_ACTIVITY: Final = mock_activity(
    360.0,
    chat_peaks=((130.0, 1.0), (50.0, 0.35)),
    loud_peaks=((135.0, 0.85), (262.0, 1.0), (50.0, 0.3)),
)
"""The first § 4.7 result's activity: chat and loudness rise at its moments."""


def mock_window_scores(
    duration_s: float,
    candidates: Sequence[Candidate],
    *,
    suppressed_peaks: tuple[tuple[float, float], ...] = (),
) -> WindowScores:
    """Made-up per-window scores run through the production peak finder (#354).

    Builds one 10 s window per step across ``duration_s`` with peaks at each candidate's midpoint
    (matching ``candidate.score``) and optional secondary bumps within 60 s so mock mode shows
    both kept and suppressed peaks, then runs `generate_candidates_with_trace` so ``smoothed``,
    ``peak_indices`` and ``kept_peak_indices`` always agree with the real generator. Measures
    nothing, like the rest of the mock.
    """
    window_s = 10.0
    n = math.ceil(duration_s / window_s)
    # Peak index for each candidate at its midpoint window.
    cand_indices: dict[str, int] = {
        c.candidate_id: min(n - 1, max(0, int(((c.start_s + c.end_s) / 2) // window_s)))
        for c in candidates
    }
    raw: list[float] = []
    for i in range(n):
        t = (i + 0.5) * window_s
        val = 0.0
        for c in candidates:
            mid = (c.start_s + c.end_s) / 2
            val = max(val, c.score * math.exp(-(((t - mid) / 16.0) ** 2)))
        for at_s, strength in suppressed_peaks:
            val = max(val, strength * math.exp(-(((t - at_s) / 10.0) ** 2)))
        raw.append(val)
    # Pin each candidate's peak window and any synthetic secondary peak to its target score.
    for c in candidates:
        raw[cand_indices[c.candidate_id]] = float(c.score)
    for at_s, strength in suppressed_peaks:
        idx = min(n - 1, max(0, int(at_s // window_s)))
        raw[idx] = float(strength)
    scores_df = pl.DataFrame(
        {
            "window_id": [f"mock:w{i:04d}" for i in range(n)],
            "start_s": [i * window_s for i in range(n)],
            "end_s": [min((i + 1) * window_s, duration_s) for i in range(n)],
            "score": raw,
        }
    )
    _, trace = generate_candidates_with_trace(
        scores_df,
        duration_s=duration_s,
        params=CandidateParams(smooth_windows=3, min_gap_s=60.0),
        rules_applied=False,
    )
    assert trace is not None
    return trace.model_copy(
        update={
            "candidate_peaks": tuple(
                CandidatePeak(
                    candidate_id=c.candidate_id, window_index=cand_indices[c.candidate_id]
                )
                for c in candidates
            )
        }
    )


EXAMPLE_WINDOW_SCORES: Final = mock_window_scores(
    360.0,
    _EXAMPLE_CANDIDATES,
    suppressed_peaks=((175.0, 2.05),),
)

EXAMPLE_VIEWER_MOMENTS: Final = (
    ViewerMoment(start_s=44.0, end_s=60.0, n_clips=1),
    ViewerMoment(start_s=124.0, end_s=146.0, n_clips=3),
)


def _example_result(video_id: str) -> AnalysisResult:
    """The first § 4.7 result (one candidate of each source) for `video_id`."""
    vod = _vod(video_id, 1, 360.0, datetime(2026, 10, 12, 18, 0, tzinfo=UTC))
    video = _MOCK_YOUTUBE_VIDEOS.get(video_id)
    if video is not None:
        vod = vod.model_copy(
            update={
                "title": video.title,
                "broadcaster_id": MOCK_YOUTUBE_CHANNEL_ID,
                "broadcaster_display_name": _MOCK_YOUTUBE_NAME,
                "created_at": video.created_at,
            }
        )
    return AnalysisResult(
        generated_at=_GENERATED_AT,
        vod=vod,
        scorer=MOCK_SCORER,
        n_viewer_clips_total=4,
        candidates=_EXAMPLE_CANDIDATES,
        n_chat_messages=2418,
        n_windows=36,
        activity=EXAMPLE_ACTIVITY,
        window_scores=EXAMPLE_WINDOW_SCORES,
        viewer_moments=EXAMPLE_VIEWER_MOMENTS,
    )


def scenario_for(video_id: str) -> Scenario:
    """The § 11 scenario of a VOD; any ID not listed gets the first § 4.7 result."""
    if video_id == "9000000002":
        result = AnalysisResult(
            generated_at=_GENERATED_AT,
            vod=_vod(video_id, 2, 360.0, datetime(2026, 10, 12, 18, 0, tzinfo=UTC)),
            scorer=MOCK_SCORER,
            n_viewer_clips_total=0,
            activity=mock_activity(360.0, chat_peaks=((26.0, 0.8),), loud_peaks=((30.0, 0.4),)),
            candidates=(
                Candidate(
                    candidate_id="c001",
                    rank=1,
                    score=1.8,
                    start_s=12.0,
                    end_s=40.0,
                    source="discovered",
                    n_viewer_clips=0,
                    top_signals=("chat_msg_rate_z",),
                    title="Hype chat surge",
                    reason="Chat got hyped",
                    signal_details=(
                        SignalDetail(
                            kind="chat_rate",
                            label="Chat rate",
                            detail="4\u00d7 usual stream rate (z=2.4)",
                        ),
                        SignalDetail(
                            kind="chat_hype",
                            label="Chat reaction",
                            detail="High hype-reaction activity",
                        ),
                    ),
                    signal_strength=SignalStrength(chat_z=2.4, audio_z=1.1),
                    display_score=58,
                    grades=_grades(
                        ("B", "Clearly more hype in chat than usual"),
                        ("C", "A little louder than usual"),
                        (
                            None,
                            "Nobody has clipped this VOD yet, so the score leaves viewer clips out",
                        ),
                    ),
                ),
            ),
        )
        return Scenario(result=result)
    if video_id == "9000000003":
        result = AnalysisResult(
            generated_at=datetime(2026, 10, 19, 15, 10, 12, tzinfo=UTC),
            vod=_vod(video_id, 3, 300.0, datetime(2026, 10, 13, 18, 0, tzinfo=UTC)),
            scorer=MOCK_SCORER,
            n_viewer_clips_total=1,
            warnings=(CHAT_MISSING,),
            n_windows=30,
            activity=mock_activity(300.0, loud_peaks=((87.0, 0.9), (202.0, 0.45)), chat=False),
            candidates=(
                Candidate(
                    candidate_id="c001",
                    rank=1,
                    score=2.1,
                    start_s=75.0,
                    end_s=100.0,
                    source="discovered",
                    n_viewer_clips=0,
                    top_signals=("audio_rms_max_z",),
                    title="Loudest moment of stream",
                    reason="The stream hit its loudest point",
                    signal_details=(
                        SignalDetail(
                            kind="audio_loudness",
                            label="Audio loudness",
                            detail="Loudest moment of the stream (z=2.1)",
                        ),
                    ),
                    signal_strength=SignalStrength(chat_z=None, audio_z=2.1),
                    display_score=45,
                    grades=_grades(
                        (
                            None,
                            "No chat replay was available for this VOD, so the score leaves "
                            "chat out",
                        ),
                        ("B", "Clearly louder than usual for this stream"),
                        ("D", _CLIPPED_ELSEWHERE),
                    ),
                ),
                # As a result saved before #303 has it: no display score, no grades.
                Candidate(
                    candidate_id="c002",
                    rank=2,
                    score=1.3,
                    start_s=190.0,
                    end_s=215.0,
                    source="viewer_clips",
                    n_viewer_clips=1,
                    top_signals=(),
                    title="Viewer-clipped moment",
                    reason="1 viewer clip",
                    signal_details=(
                        SignalDetail(
                            kind="viewer_clips",
                            label="Viewer clips",
                            detail="1 viewer clip overlaps this moment",
                        ),
                    ),
                    signal_strength=SignalStrength(chat_z=None, audio_z=0.7),
                ),
            ),
        )
        return Scenario(result=result, warnings=(CHAT_MISSING,))
    if video_id == "9000000004":
        return Scenario(
            error=ApiError(
                code="vod_unavailable",
                message=(
                    "This VOD isn't available on Twitch. It may have been deleted, expired or "
                    "made private."
                ),
            ),
            fail_at_stage=1,
        )
    if video_id == "9000000005":
        return Scenario(
            error=ApiError(
                code="no_usable_signals",
                message=(
                    "This VOD has no chat replay, no usable audio and no viewer clips, so "
                    "there's nothing to rank."
                ),
            ),
            fail_at_stage=4,
            warnings=(CHAT_MISSING, AUDIO_MISSING),
        )
    if video_id == "9000000006":
        result = AnalysisResult(
            generated_at=_GENERATED_AT,
            vod=_vod(video_id, 6, 360.0, datetime(2026, 10, 12, 18, 0, tzinfo=UTC)),
            scorer=MOCK_SCORER,
            n_viewer_clips_total=0,
            candidates=(),
        )
        return Scenario(result=result)
    return Scenario(result=_example_result(video_id))


LOCAL_AUDIO_MESSAGE: Final = "Converting the video's audio"
"""``downloading_audio``'s message for a job with its own video file (a ``video_path`` or an
upload, #302): nothing is downloaded, the file's audio is converted (§ 3.4)."""


YOUTUBE_STAGE_MESSAGES: Final[dict[str, str]] = {
    "resolving_vod": "Looking up the video",
    "fetching_clips": "Skipping viewer clips (YouTube has none)",
    "downloading_chat": "Downloading chat replay",
    "downloading_audio": "Downloading the video",
    "computing_features": "Computing audio features",
}
"""The stage messages of a YouTube video's analysis (#376); the stages are the same."""


def stage_progress(
    index: int,
    fraction: float | None = None,
    *,
    overall_fraction: float | None = None,
    eta_s: float | None = None,
    local_audio: bool = False,
    youtube: bool = False,
) -> Progress:
    """`Progress` for the 1-based analysis stage `index`.

    With `local_audio` (the job has its own video file), ``downloading_audio`` says it converts
    the file's audio instead of downloading it. With `youtube` (#376), the messages say what a
    YouTube video's analysis does (`YOUTUBE_STAGE_MESSAGES`).
    """
    stage, message = JOB_STAGES[index - 1]
    if youtube:
        message = YOUTUBE_STAGE_MESSAGES.get(stage, message)
    if local_audio and stage == "downloading_audio":
        message = LOCAL_AUDIO_MESSAGE
    return Progress(
        stage=stage,
        stage_index=index,
        stage_count=len(JOB_STAGES),
        stage_fraction=fraction,
        message=message,
        overall_fraction=overall_fraction,
        eta_s=eta_s,
    )


AUDIO_STAGE_INDEX: Final = 4
"""``downloading_audio``'s place in `JOB_STAGES`."""

MOCK_AUDIO_FRACTIONS: Final[tuple[float, ...]] = (0.0, 0.35, 0.71)
"""The made-up ``stage_fraction`` the mock runner reports through its audio stage (#302), a
third of the stage each: the download starting, half way, then done
while the file is converted."""


def mock_stage_progress(
    index: int, step_s: float, fraction: float | None = None, *, local_audio: bool = False
) -> Progress:
    """The mock runner's progress in stage `index` (#259), `fraction` of the way through it.

    Every stage takes `step_s`, so the estimate rises by one sixth per stage and the ETA
    counts down, in whole seconds like the pipeline's (§ 3.4); `fraction` is reported as the
    stage's measured ``stage_fraction``. `local_audio` is `stage_progress`'s.
    """
    stages = len(JOB_STAGES)
    done = index - 1 + (fraction or 0.0)
    return stage_progress(
        index,
        fraction,
        overall_fraction=round(done / stages, 3),
        eta_s=float(round((stages - done) * step_s)),
        local_audio=local_audio,
    )


# --- Mock channel VOD listings (§ 9.7, § 11) --------------------------------------------------

MOCK_PREANALYZED_VIDEO_IDS: Final = frozenset({"9000000002"})
"""VOD IDs pre-marked as already analyzed in mock channel listings."""


@dataclass(frozen=True, slots=True)
class MockChannelOutcome:
    """What the mock returns for ``GET /api/v1/channels/vods``."""

    response: ChannelVodsResponse | None = None
    error_status: int | None = None
    error: ApiError | None = None


@dataclass(frozen=True, slots=True)
class _MockVodEntry:
    video_id: str
    view_count: int


# Ordered newest-first; title, duration_s and created_at come from `scenario_for(video_id)` so
# browsing a channel and opening a VOD's analysis result show identical VOD metadata (§ 11).
_MOCK_CHANNEL_VODS: Final = (
    _MockVodEntry(video_id="9000000003", view_count=2890),
    _MockVodEntry(video_id="9000000001", view_count=4820),
    _MockVodEntry(video_id="9000000002", view_count=3410),
    _MockVodEntry(video_id="9000000006", view_count=640),
    _MockVodEntry(video_id="9000000007", view_count=1210),
)


def _mock_channel_vod(
    entry: _MockVodEntry, finished: Mapping[str, str], active: Mapping[str, str]
) -> ChannelVod:
    scenario = scenario_for(entry.video_id)
    assert scenario.result is not None
    vod = scenario.result.vod
    return ChannelVod(
        video_id=entry.video_id,
        title=vod.title,
        created_at=vod.created_at,
        duration_s=vod.duration_s,
        thumbnail_url=mock_thumbnail_url(entry.video_id, vod.title),
        url=f"https://www.twitch.tv/videos/{entry.video_id}",
        view_count=entry.view_count,
        analyzed=(entry.video_id in finished or entry.video_id in MOCK_PREANALYZED_VIDEO_IDS),
        last_job_id=finished.get(entry.video_id),
        active_job_id=active.get(entry.video_id),
    )


def channel_scenario_for(
    login: str,
    *,
    limit: int = 20,
    done_jobs: Mapping[str, str] | None = None,
    active_jobs: Mapping[str, str] | None = None,
) -> MockChannelOutcome:
    """The § 11 channel VOD listing scenario for a normalized lowercase channel login."""
    if login == "unknown_channel":
        return MockChannelOutcome(
            error_status=404,
            error=ApiError(
                code="channel_not_found",
                message=(
                    "No Twitch channel with that name was found. Check the spelling and try again."
                ),
            ),
        )
    if login == "no_credentials":
        return MockChannelOutcome(
            error_status=503,
            error=ApiError(
                code="twitch_credentials_missing",
                message=(
                    "Twitch API credentials aren't configured on this server. Add "
                    "your Twitch keys in Settings, or set TWITCH_CLIENT_ID and "
                    "TWITCH_CLIENT_SECRET in .env, to browse channel VODs."
                ),
                details={"missing": ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]},
            ),
        )
    if login == "twitch_error":
        return MockChannelOutcome(
            error_status=502,
            error=ApiError(
                code="upstream_unavailable",
                message="Twitch isn't responding right now. Try again in a moment.",
            ),
        )
    if login == "empty_channel":
        return MockChannelOutcome(
            response=ChannelVodsResponse(
                channel=ChannelInfo(
                    broadcaster_id="9100000099",
                    login="empty_channel",
                    display_name="Empty_Channel",
                    profile_image_url=None,
                ),
                vods=(),
                truncated=False,
            )
        )
    finished = done_jobs or {}
    selected = _MOCK_CHANNEL_VODS[:limit]
    vods = tuple(_mock_channel_vod(entry, finished, active_jobs or {}) for entry in selected)
    return MockChannelOutcome(
        response=ChannelVodsResponse(
            channel=ChannelInfo(
                broadcaster_id="9100000001",
                login=login,
                # The login, as the mock results name the broadcaster (Library and Channels agree).
                display_name=login,
                profile_image_url=mock_avatar_url(login),
            ),
            vods=vods,
            truncated=len(_MOCK_CHANNEL_VODS) > limit,
        )
    )


def youtube_channel_scenario_for(
    page: str,
    *,
    limit: int = 20,
    done_jobs: Mapping[str, str] | None = None,
    active_jobs: Mapping[str, str] | None = None,
) -> MockChannelOutcome:
    """The § 11 listing scenario for a YouTube channel's page (`parse_youtube_channel`)."""
    if page == "@unknown_channel":
        return MockChannelOutcome(
            error_status=404,
            error=ApiError(
                code="channel_not_found",
                message=(
                    "No YouTube channel with that handle was found. Check the spelling, or leave "
                    "out the @ for a Twitch channel."
                ),
            ),
        )
    if page == "@youtube_error":
        return MockChannelOutcome(
            error_status=502,
            error=ApiError(
                code="upstream_unavailable",
                message="YouTube couldn't be reached. Check the connection and try again.",
            ),
        )
    if page in ("@empty_channel", f"channel/{MOCK_YOUTUBE_EMPTY_ID}"):
        return MockChannelOutcome(
            response=ChannelVodsResponse(
                channel=ChannelInfo(
                    platform="youtube",
                    broadcaster_id=MOCK_YOUTUBE_EMPTY_ID,
                    login="empty_channel",
                    display_name="Empty Channel",
                    profile_image_url=None,
                ),
                vods=(),
                truncated=False,
            )
        )
    finished = done_jobs or {}
    active = active_jobs or {}
    login = MOCK_BROADCASTER_LOGINS[MOCK_YOUTUBE_CHANNEL_ID]
    vods = tuple(
        ChannelVod(
            video_id=video_id,
            title=video.title,
            created_at=video.created_at,
            created_at_estimated=True,
            was_live=video.was_live,
            duration_s=_example_result(video_id).vod.duration_s,
            thumbnail_url=mock_thumbnail_url(video_id, video.title),
            url=f"https://www.youtube.com/watch?v={video_id.removeprefix(YOUTUBE_PREFIX)}",
            view_count=video.view_count,
            analyzed=video_id in finished,
            last_job_id=finished.get(video_id),
            active_job_id=active.get(video_id),
        )
        for video_id, video in list(_MOCK_YOUTUBE_VIDEOS.items())[:limit]
    )
    return MockChannelOutcome(
        response=ChannelVodsResponse(
            channel=ChannelInfo(
                platform="youtube",
                broadcaster_id=MOCK_YOUTUBE_CHANNEL_ID,
                login=login,
                display_name=_MOCK_YOUTUBE_NAME,
                profile_image_url=mock_avatar_url(login),
            ),
            vods=vods,
            truncated=len(_MOCK_YOUTUBE_VIDEOS) > limit,
        )
    )


# --- UI overhaul mock data (#259) ---------------------------------------------------------------

MOCK_BROADCASTER_LOGINS: Final = {
    "9100000001": "user_001",
    MOCK_YOUTUBE_CHANNEL_ID: "mock_videos",
}
"""Logins of the mock channels, by broadcaster ID."""


def _hue(text: str) -> int:
    return sum(ord(char) for char in text) * 37 % 360


def _svg_data_url(svg: str) -> str:
    # `#` would start a fragment and a space isn't allowed in a URL, so both are escaped.
    return "data:image/svg+xml," + quote(svg, safe="=:/;,()-.")


def mock_avatar_url(login: str) -> str:
    """A made-up channel avatar (#259): the login's first letters on a colour from its name.

    A ``data:`` URL, so it needs no file or network; clients use it like any image URL.
    """
    initials = escape(login.lstrip("_")[:2].upper() or "?")
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">'
        f'<rect width="96" height="96" fill="hsl({_hue(login)} 55% 42%)"/>'
        '<text x="48" y="60" font-family="sans-serif" font-size="36" font-weight="700" '
        f'text-anchor="middle" fill="#ffffff">{initials}</text></svg>'
    )
    return _svg_data_url(svg)


MOCK_THUMBNAIL_TITLE_Y: Final = 52
"""The baseline of a mock thumbnail's title in its 320x180 picture: the upper part, clear of
the middle where the app draws a status pill, the facecam box in the bottom left and the length
badge in the bottom right."""


def mock_thumbnail_url(video_id: str, title: str) -> str:
    """A made-up 320x180 VOD thumbnail (#259): a gradient, the title near the top, a facecam box."""
    hue = _hue(video_id)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">'
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
        f'<stop offset="0" stop-color="hsl({hue} 45% 30%)"/>'
        f'<stop offset="1" stop-color="hsl({(hue + 60) % 360} 50% 16%)"/>'
        '</linearGradient></defs><rect width="320" height="180" fill="url(#g)"/>'
        '<rect x="8" y="114" width="80" height="58" rx="4" fill="#000000" fill-opacity="0.35" '
        'stroke="#ffffff" stroke-opacity="0.5"/>'
        f'<text x="160" y="{MOCK_THUMBNAIL_TITLE_Y}" font-family="sans-serif" font-size="18" '
        'font-weight="700" '
        f'text-anchor="middle" fill="#ffffff">{escape(title)}</text></svg>'
    )
    return _svg_data_url(svg)


@dataclass(frozen=True, slots=True)
class MockLookupOutcome:
    """What the mock returns for ``GET /api/v1/vods/lookup``: a `VodInfo` or an error."""

    info: VodInfo | None = None
    error_status: int | None = None
    error: ApiError | None = None


# VOD IDs whose lookup fails in mock mode (§ 11); their jobs behave like any other ID's.
LOOKUP_NO_CREDENTIALS_VIDEO_ID: Final = "9000000090"
LOOKUP_TWITCH_ERROR_VIDEO_ID: Final = "9000000091"
LOOKUP_UNSUPPORTED_VIDEO_ID: Final = "9000000092"
LOOKUP_RECORDING_VIDEO_ID: Final = "9000000093"


def mock_vod_summary(video_id: str) -> VodSummary | None:
    """The VOD a mock scenario describes, or None for the one Twitch doesn't have (§ 11)."""
    scenario = scenario_for(video_id)
    if scenario.result is not None:
        return scenario.result.vod
    if scenario.error is not None and scenario.error.code == "vod_unavailable":
        return None
    # A failing scenario with a real VOD (no usable signals): the same synthetic metadata.
    return _vod(video_id, int(video_id[-1]), 360.0, datetime(2026, 10, 12, 18, 0, tzinfo=UTC))


def vod_lookup_for(video_id: str, *, existing_job_id: str | None) -> MockLookupOutcome:
    """The § 11 VOD lookup scenario of `video_id` (already normalized)."""
    if video_id == LOOKUP_NO_CREDENTIALS_VIDEO_ID:
        return MockLookupOutcome(
            error_status=503,
            error=ApiError(
                code="twitch_credentials_missing",
                message=(
                    "Twitch API credentials aren't configured on this server. Add "
                    "your Twitch keys in Settings, or set TWITCH_CLIENT_ID and "
                    "TWITCH_CLIENT_SECRET in .env, to look up VODs."
                ),
                details={"missing": ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]},
            ),
        )
    if video_id == LOOKUP_TWITCH_ERROR_VIDEO_ID:
        return MockLookupOutcome(
            error_status=502,
            error=ApiError(
                code="upstream_unavailable",
                message="Twitch isn't responding right now. Try again in a moment.",
            ),
        )
    if video_id == LOOKUP_UNSUPPORTED_VIDEO_ID:
        return MockLookupOutcome(error_status=422, error=VOD_UNSUPPORTED)
    if video_id == LOOKUP_RECORDING_VIDEO_ID:
        return MockLookupOutcome(error_status=422, error=VOD_RECORDING)
    vod = mock_vod_summary(video_id)
    if vod is None:
        return MockLookupOutcome(error_status=404, error=VOD_UNAVAILABLE)
    login = MOCK_BROADCASTER_LOGINS.get(vod.broadcaster_id, vod.broadcaster_display_name.lower())
    return MockLookupOutcome(
        info=VodInfo(
            video_id=video_id,
            title=vod.title,
            broadcaster_id=vod.broadcaster_id,
            broadcaster_login=login,
            broadcaster_display_name=vod.broadcaster_display_name,
            profile_image_url=mock_avatar_url(login),
            created_at=vod.created_at,
            duration_s=vod.duration_s,
            thumbnail_url=mock_thumbnail_url(video_id, vod.title),
            existing_job_id=existing_job_id,
        )
    )


VOD_UNAVAILABLE: Final = ApiError(
    code="vod_unavailable",
    message=(
        "This VOD isn't available on Twitch. It may have been deleted, expired or made private."
    ),
)
VOD_UNSUPPORTED: Final = ApiError(
    code="vod_unsupported",
    message="This video is a highlight or upload. AutoClipper analyzes past broadcasts only.",
)
VOD_RECORDING: Final = ApiError(
    code="vod_unsupported",
    message="This stream is still live. Analyze the VOD once the stream has ended.",
    details={"reason": "live"},
)
RANGE_PAST_END: Final = ApiError(
    code="invalid_range",
    message=(
        "The range starts too close to the end of this VOD. Pick a range with at least a "
        "minute of the VOD in it."
    ),
)


def range_failure(video_id: str, options: JobOptions) -> ApiError | None:
    """The mock worker's `invalid_range` failure (§ 3.5): under a minute left after the start."""
    vod = mock_vod_summary(video_id)
    start = options.range_start_s
    if vod is None or start is None:
        return None
    return RANGE_PAST_END if vod.duration_s - start < 60.0 else None


MOCK_SOURCE_WIDTH: Final = 1920
MOCK_SOURCE_HEIGHT: Final = 1080
MOCK_FACECAM: Final = FrameRegion(x=0.02, y=0.64, w=0.25, h=0.32)
"""Where the mock's streamer sits: a webcam box in the bottom-left corner."""
MOCK_FACE: Final = FrameRegion(x=0.09, y=0.67, w=0.11, h=0.16)
"""The streamer's face in the upper middle of the webcam, as a detection finds it."""
NO_FRAMING_MESSAGE: Final = (
    "The framing can't be shown: this VOD's video isn't available. Analyze it again with the "
    "video file to adjust the crop."
)


def mock_framing(*, video_available: bool, interval: tuple[float, float] | None = None) -> Framing:
    """The mock's framing of a candidate (§ 6.7): a detected bottom-left facecam in 1080p.

    It's on screen throughout the candidate's `interval` (VOD seconds), so a ``stacked`` render
    is one ``facecam`` part (#313); it was found in the clip, not remembered. Without the VOD's
    video (`9000000007` without a file of its own) there's nothing to frame.
    """
    if not video_available:
        return Framing(
            status="unavailable",
            source_width=None,
            source_height=None,
            facecam=None,
            facecam_source=None,
            default_layout="center_crop",
            stacked_facecam_fraction=DEFAULT_FACECAM_FRACTION,
            message=NO_FRAMING_MESSAGE,
        )
    return Framing(
        status="ready",
        source_width=MOCK_SOURCE_WIDTH,
        source_height=MOCK_SOURCE_HEIGHT,
        facecam=MOCK_FACECAM,
        facecam_source="detected",
        face=MOCK_FACE,
        default_layout="stacked",
        stacked_facecam_fraction=DEFAULT_FACECAM_FRACTION,
        message=None,
        parts=None
        if interval is None
        else (FramedPart(start_s=interval[0], end_s=interval[1], kind="facecam"),),
        facecam_remembered=None,
    )


def _noise(t: float) -> float:
    """A deterministic 0-1 value per time, for jitter that looks random but never changes."""
    value = math.sin(t * 12.9898 + 78.233) * 43758.5453
    return value - math.floor(value)


def _activity_at(series: Sequence[float | None], step_s: float, t: float) -> float | None:
    index = min(len(series) - 1, max(0, int(t // step_s)))
    return series[index]


def mock_timeline_series(
    result: AnalysisResult, start_s: float, step_s: float, points: int
) -> tuple[tuple[float, ...] | None, tuple[float | None, ...] | None]:
    """Made-up waveform peaks (0-1) and chat rates for a clip timeline (§ 6.8).

    They follow the result's `activity`, so a loud or busy moment there is loud or busy here,
    with speech-like wobble on top. None for a family the result has no activity for.
    """
    activity = result.activity
    if activity is None:
        return None, None
    times = [start_s + (i + 0.5) * step_s for i in range(points)]
    waveform: tuple[float, ...] | None = None
    if activity.loudness is not None:
        loudness = activity.loudness
        peaks: list[float] = []
        for t in times:
            db = _activity_at(loudness, activity.step_s, t)
            level = 0.0 if db is None else min(1.0, max(0.0, (db + 60.0) / 45.0))
            envelope = 0.35 + 0.65 * abs(math.sin(t * 5.1)) * (0.7 + 0.3 * math.sin(t * 1.3))
            peaks.append(round(min(1.0, level * envelope * (0.85 + 0.3 * _noise(t))), 3))
        waveform = tuple(peaks)
    chat: tuple[float | None, ...] | None = None
    if activity.chat is not None:
        rates: list[float | None] = []
        for t in times:
            rate = _activity_at(activity.chat, activity.step_s, t)
            rates.append(None if rate is None else round(rate * (0.6 + 0.8 * _noise(t + 0.37)), 2))
        chat = tuple(rates)
    return waveform, chat


def build_filmstrip(
    source: Path,
    frame_times_s: Sequence[float],
    output: Path,
    *,
    tile_width: int,
    tile_height: int,
    origin_s: float = 0.0,
) -> None:
    """Write a horizontal JPEG sprite of `source`'s frames at `frame_times_s` (§ 6.8).

    The times are evenly spaced (`filmstrip_frame_times`), so one FFmpeg pass with an ``fps``
    filter takes every frame. `origin_s` is the VOD time at the file's time 0.

    Raises:
        FFmpegError: FFmpeg is missing or failed.
    """
    count = len(frame_times_s)
    gap = frame_times_s[1] - frame_times_s[0] if count > 1 else 1.0
    output.parent.mkdir(parents=True, exist_ok=True)
    partial = output.with_name(f"{output.stem}.part.jpg")
    command = ffmpeg_command(
        "-y",
        *("-ss", f"{max(0.0, frame_times_s[0] - origin_s):.3f}", "-t", f"{gap * count:.3f}"),
        *("-i", source),
        *(
            "-vf",
            f"fps=1/{gap:.6f},scale={tile_width}:{tile_height}:force_original_aspect_ratio="
            f"decrease,pad={tile_width}:{tile_height}:(ow-iw)/2:(oh-ih)/2,tile={count}x1",
        ),
        *("-frames:v", "1", "-q:v", "5", "-f", "image2", partial),
    )
    try:
        run_command(command, timeout_s=60.0)
        replace_with_retry(partial, output)
    finally:
        partial.unlink(missing_ok=True)
