"""The ``AnalysisResult`` document: one analyzed VOD's ranked candidates.

Pydantic models for docs/architecture/api-contract.md § 4, shared by ``autoclipper analyze``
(which writes the JSON) and the API (which returns it), so a saved CLI result is also a valid
frontend fixture. Construction checks the invariants of § 4.5; a model that exists is valid.

Times are float seconds from VOD start, wall-clock times aware UTC datetimes serialized as
ISO-8601 with ``Z``, and Twitch IDs strings.
"""

import math
from datetime import UTC, datetime
from typing import Annotated, Final, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    PlainSerializer,
    field_validator,
    model_validator,
)

from autoclipper.clip_count import MAX_CLIP_COUNT

SCHEMA_VERSION: Final = "1.1"
MAX_CANDIDATES: Final = 200

type SchemaVersion = Literal["1.0", "1.1"]
type Source = Literal["viewer_clips", "discovered", "both"]
type ScorerKind = Literal["heuristic", "trained_model", "mock"]
# Where a candidate's `title` came from when it isn't the deterministic one (open enum).
type TitleSource = Literal["llm"]
# How the optional AI helper (#385) went for one analysis.
type AiHelperState = Literal["used", "failed"]

AI_SUMMARY_MAX_CHARS: Final = 140
"""Longest `Candidate.ai_summary` the AI helper may write (#385)."""
AI_NUDGE_MAX: Final = 0.05
"""Largest `Candidate.ai_nudge` in size: a fraction of the candidate's own score (#385)."""


def _aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("must be timezone-aware (UTC)")
    return value.astimezone(UTC)


UtcDatetime = Annotated[
    datetime,
    AfterValidator(_aware_utc),
    PlainSerializer(lambda v: v.isoformat().replace("+00:00", "Z"), return_type=str),
]
"""An aware datetime, normalized to UTC and written as ``2026-10-19T15:02:41Z``."""


def _finite(value: float) -> float:
    if not math.isfinite(value):
        raise ValueError("must be finite")
    return value


FiniteFloat = Annotated[float, AfterValidator(_finite)]


# A window needs at least this much of the VOD left (half a 10 s window); a shorter tail
# has no activity point (#213).
ACTIVITY_MIN_TAIL_S: Final = 5.0


class _Model(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class VodSummary(_Model):
    """What the results header and timeline need about the VOD."""

    video_id: str = Field(min_length=1)
    title: str
    broadcaster_id: str = Field(min_length=1)
    broadcaster_display_name: str
    duration_s: FiniteFloat = Field(gt=0)
    created_at: UtcDatetime


class ScorerInfo(_Model):
    """What produced the scores."""

    kind: ScorerKind
    name: str = Field(min_length=1)
    run_id: str | None = None


class AnalysisWarning(_Model):
    """A degraded-input notice (api-contract.md § 3.5), e.g. ``chat_missing``.

    `reason` says why an input is missing, when that is known (an open enum, § 3.5):
    ``download_failed`` when a download was tried and failed (analyzing again may help),
    ``no_replay`` when Twitch has no chat replay for the VOD. Omitted otherwise, and absent from
    results and servers that predate it.
    """

    code: str = Field(min_length=1)
    message: str
    reason: str | None = Field(default=None, min_length=1, exclude_if=lambda v: v is None)


class SignalDetail(_Model):
    """One human-readable contributing signal behind a candidate's explanation."""

    kind: str = Field(min_length=1)
    label: str = Field(min_length=1)
    detail: str = Field(min_length=1)

    @field_validator("kind", "label", "detail")
    @classmethod
    def _non_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        return value


class SpeechFeatures(_Model):
    """Per-candidate Whisper speech features (docs/ml/features.md § Phase 2, #64)."""

    speech_word_rate: FiniteFloat = Field(ge=0)
    speech_exclaim_density: FiniteFloat = Field(ge=0, le=1)
    speech_question_density: FiniteFloat = Field(ge=0, le=1)
    speech_keyword_rate: FiniteFloat = Field(ge=0)
    speech_frac: FiniteFloat = Field(ge=0, le=1)
    speech_peak_loudness_align: FiniteFloat = Field(ge=0, le=1)


class SignalStrength(_Model):
    """How strongly chat and audio peaked inside a candidate (api-contract.md § 4.2, #259).

    The peak window z-scores the results screen grades from. A family that didn't arrive (no
    chat replay, no audio) is ``None``. The pipeline (#265, `autoclipper.models.explain`) fills
    each with its own family's peak over the candidate's windows: ``chat_msg_rate_z``, and
    ``audio_rms_max_z`` skipping Twitch-muted windows, the same peaks ``signal_details`` quote.
    So ``audio_z`` is also ``None`` when audio arrived but none of the candidate's windows has
    usable audio, e.g. Twitch muted every one of them.
    """

    chat_z: FiniteFloat | None = None
    audio_z: FiniteFloat | None = None


type LetterGrade = Literal["A", "B", "C", "D"]


class SignalGrade(_Model):
    """One signal family's letter grade and the plain line that says why (#303).

    ``grade`` is None when the signal wasn't available for this moment (no chat replay, audio
    muted or silent in every window, no viewer clips for the VOD); ``note`` then says why. The
    thresholds are in docs/ml/scores-and-grades.md.
    """

    grade: LetterGrade | None
    note: str = Field(min_length=1)

    @field_validator("note")
    @classmethod
    def _non_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        return value


class CandidateGrades(_Model):
    """A candidate's Chat, Audio and Viewer clips grades, always all three (#303).

    `most_replayed` is YouTube's "Most replayed" grade (#376), present only on a YouTube video
    ranked by that curve, and absent otherwise.
    """

    chat: SignalGrade
    audio: SignalGrade
    viewer_clips: SignalGrade
    most_replayed: SignalGrade | None = Field(default=None, exclude_if=lambda v: v is None)


class Candidate(_Model):
    """One ranked candidate moment (api-contract.md § 4.2)."""

    candidate_id: str = Field(min_length=1)
    rank: int = Field(ge=1)
    score: FiniteFloat
    start_s: FiniteFloat = Field(ge=0)
    end_s: FiniteFloat
    source: Source
    n_viewer_clips: int = Field(ge=0)
    top_signals: tuple[str, ...] = ()
    title: str | None = None
    reason: str | None = None
    signal_details: tuple[SignalDetail, ...] = ()
    speech_features: SpeechFeatures | None = Field(default=None, exclude_if=lambda v: v is None)
    # "llm" when the optional title polisher rewrote `title`; omitted for the deterministic one.
    title_source: TitleSource | None = Field(default=None, exclude_if=lambda v: v is None)
    # Peak chat and audio z-scores for the results grades (#259); omitted when not computed,
    # so results saved before it existed load unchanged.
    signal_strength: SignalStrength | None = Field(default=None, exclude_if=lambda v: v is None)
    # 0-100 on a fixed scale from the grades' points (#303), and the grades themselves. Both
    # omitted when not computed (results saved before them, raw pre-explanation candidates);
    # `display_score` also when no signal could be graded.
    display_score: int | None = Field(default=None, ge=0, le=100, exclude_if=lambda v: v is None)
    grades: CandidateGrades | None = Field(default=None, exclude_if=lambda v: v is None)
    # The optional AI helper's one-line summary of the moment (#385); omitted when the helper
    # was off, failed or gave none, and the UI shows `reason` instead.
    ai_summary: str | None = Field(
        default=None, min_length=1, max_length=AI_SUMMARY_MAX_CHARS, exclude_if=lambda v: v is None
    )
    # The AI helper's score nudge (#385), already included in `score`: the score before it was
    # ``score - ai_nudge * |score before|``. Omitted when the helper didn't nudge this moment.
    ai_nudge: FiniteFloat | None = Field(
        default=None, ge=-AI_NUDGE_MAX, le=AI_NUDGE_MAX, exclude_if=lambda v: v is None
    )

    @field_validator("title", "reason", "ai_summary")
    @classmethod
    def _non_blank_optional(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("must not be blank when set")
        return value

    @field_validator("top_signals")
    @classmethod
    def _distinct_signals(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        if len(set(value)) != len(value) or not all(value):
            raise ValueError("top_signals must be distinct, non-empty names")
        return value

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.end_s <= self.start_s:
            raise ValueError("end_s must be after start_s")
        if (self.n_viewer_clips == 0) != (self.source == "discovered"):
            raise ValueError("n_viewer_clips is 0 exactly when source is 'discovered'")
        if self.title_source is not None and self.title is None:
            raise ValueError("title_source is set only together with a title")
        return self


MAX_ACTIVITY_POINTS: Final = 400
"""Most points an `Activity` series may have (the pipeline writes at most 300)."""
LOUDNESS_FLOOR_DBFS: Final = -60.0
"""Loudness values are clamped to [-60, 0] dBFS; -60 is the features' silence level."""


class Activity(_Model):
    """Per-window chat and loudness, downsampled for the results timeline (§ 4.1, #213).

    Point ``i`` covers ``[i * step_s, (i + 1) * step_s)`` of the VOD, the last one cut at its
    end. The series may stop up to one step short of the end (a tail too short for a window).
    ``chat`` is chat messages per second, ``loudness`` the mean frame RMS in dBFS. A family that
    didn't arrive is ``None``; a point where nothing was measured (no window, chat the replay
    lost, no audio frames, a Twitch-muted window) is a ``None`` entry, never 0.
    """

    step_s: FiniteFloat = Field(gt=0)
    chat: tuple[FiniteFloat | None, ...] | None = None
    loudness: tuple[FiniteFloat | None, ...] | None = None

    @model_validator(mode="after")
    def _check(self) -> Self:
        series = [s for s in (self.chat, self.loudness) if s is not None]
        if not series:
            raise ValueError("activity needs chat, loudness or both")
        lengths = {len(s) for s in series}
        if len(lengths) != 1:
            raise ValueError("chat and loudness must have the same length")
        (length,) = lengths
        if not 1 <= length <= MAX_ACTIVITY_POINTS:
            raise ValueError(f"activity must have 1 to {MAX_ACTIVITY_POINTS} points")
        if self.chat is not None and any(v is not None and v < 0 for v in self.chat):
            raise ValueError("chat rates must be >= 0")
        if self.loudness is not None and any(
            v is not None and not LOUDNESS_FLOOR_DBFS <= v <= 0 for v in self.loudness
        ):
            raise ValueError(f"loudness must be within [{LOUDNESS_FLOOR_DBFS:g}, 0] dBFS")
        return self

    @property
    def n_points(self) -> int:
        """How many points each series has."""
        series = self.chat if self.chat is not None else self.loudness
        assert series is not None
        return len(series)


class AiHelperInfo(_Model):
    """How the optional AI helper (#385, api-contract.md § 4.1) went for this analysis.

    Never holds the key, the endpoint URL or any text that was sent.
    """

    provider: str = Field(min_length=1)
    model: str = Field(min_length=1)
    state: AiHelperState
    n_requests: int = Field(ge=0)
    n_summaries: int = Field(ge=0)
    n_nudged: int = Field(ge=0)
    # A short, plain reason when `state` is "failed" or some requests failed; else None.
    message: str | None = Field(default=None, min_length=1, exclude_if=lambda v: v is None)


class AnalysisRange(_Model):
    """The part of the VOD an analysis ranked, ``[start_s, end_s)`` in VOD time (#265)."""

    start_s: FiniteFloat = Field(ge=0)
    end_s: FiniteFloat

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.end_s <= self.start_s:
            raise ValueError("analysis_range end_s must be after start_s")
        return self


class CandidatePeak(_Model):
    """Which ranked window produced a candidate's peak score (§ 4.1, #354)."""

    candidate_id: str = Field(min_length=1)
    window_index: int = Field(ge=0)


class ViewerMoment(_Model):
    """One merged Twitch viewer-clip moment on the VOD (§ 4.1, #354).

    Intervals come from `merge_clips_into_moments` across the whole VOD (overlapping clips or
    clips within 5 s merged), independent of which candidates were returned. Contains no raw
    clip IDs, URLs or creator names.
    """

    start_s: FiniteFloat = Field(ge=0)
    end_s: FiniteFloat
    n_clips: int = Field(ge=1)

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.end_s <= self.start_s:
            raise ValueError("viewer_moment end_s must be after start_s")
        return self


class RuleAdjustment(_Model):
    """One ranked window the ranking rules lowered (§ 4.1, #192, #354).

    Its score became ``rules_median + factor * (base - rules_median)``, where ``base`` is its
    ``base_scores`` entry; ``flags`` name the rules (``autoclipper.models.ranking_rules.FLAGS``).
    """

    window_index: int = Field(ge=0)
    flags: tuple[str, ...] = Field(min_length=1)
    factor: FiniteFloat = Field(ge=0, lt=1)


class WindowSignals(_Model):
    """The two signals behind each ranked window's score, as the scorer read them (§ 4.1, #354).

    Each series has one entry per ``window_scores`` window. ``chat_rate`` is chat messages per
    second (``chat_msg_rate``) and ``loudness`` the window's loudest frame RMS on a 0-1 full-scale
    level (``audio_rms_max``). ``*_z`` is ``(value - *_mean) / *_std`` against every window of the
    VOD, the values the scorer added: ``None`` where it counted the signal as 0 (a window Twitch
    muted, chat the replay lost). ``chat_std`` is the population standard deviation (a chat z is
    0 when it is below 1e-9); ``loudness_std`` is floored at the -60 dBFS silence level. A family
    that didn't arrive is ``None`` throughout.
    """

    chat_rate: tuple[FiniteFloat | None, ...] | None = None
    chat_z: tuple[FiniteFloat | None, ...] | None = None
    chat_mean: FiniteFloat | None = None
    chat_std: FiniteFloat | None = Field(default=None, ge=0)
    loudness: tuple[FiniteFloat | None, ...] | None = None
    loudness_z: tuple[FiniteFloat | None, ...] | None = None
    loudness_mean: FiniteFloat | None = None
    loudness_std: FiniteFloat | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _check(self) -> Self:
        for family in ("chat", "loudness"):
            value = getattr(self, "chat_rate" if family == "chat" else "loudness")
            z = getattr(self, f"{family}_z")
            stats = (getattr(self, f"{family}_mean"), getattr(self, f"{family}_std"))
            present = [value is not None, z is not None, *(v is not None for v in stats)]
            if any(present) and not all(present):
                raise ValueError(f"window_scores.signals {family}: series and stats go together")
            if value is not None and z is not None and len(value) != len(z):
                raise ValueError(f"window_scores.signals {family}: series lengths differ")
        return self


class WindowScores(_Model):
    """Per-window rank scores and peak-selection trace inside the ranked span (§ 4.1, #354).

    Window ``i`` covers ``[start_s + i * stride_s, min(start_s + i * stride_s + window_s,
    vod.duration_s))``, matching every row scored by `autoclipper.analyze`. ``scores`` holds the
    full-precision rank scores that entered candidate generation (after the #192 ranking rules
    when ``rules_applied`` is true); ``smoothed`` is the recorded full-precision centred rolling
    mean over ``smooth_windows`` windows with partial edge windows (``min_samples=1``).
    ``peak_indices`` lists every unique snapped peak window (each smoothed local maximum moved
    to the highest raw score within its smoothing span) before ``min_gap_s`` non-max
    suppression; ``kept_peak_indices`` is the subset that survived (suppression visits peaks by
    raw score descending, ties to the earlier window; the list is in ascending window index);
    ``candidate_peaks`` maps each returned candidate to its peak window index.

    The walkthrough fields (#354) show how each score was made. ``base_scores`` are the scorer's
    own scores, before the ranking rules and viewer clips (present when either changed a score);
    ``rules_median`` is the median of ``base_scores`` the rules measured heights from;
    ``rule_adjustments`` lists every window they lowered, ascending by index; ``clip_points`` is
    what viewer clips added to each window after the rules (present when any did). ``signals``
    holds the chat and loudness each window was scored from. All are omitted in files saved
    before them.
    """

    start_s: FiniteFloat = Field(ge=0)
    window_s: FiniteFloat = Field(gt=0)
    stride_s: FiniteFloat = Field(gt=0)
    scores: tuple[FiniteFloat, ...] = Field(min_length=1)
    smoothed: tuple[FiniteFloat, ...] = Field(min_length=1)
    smooth_windows: int = Field(ge=1)
    min_gap_s: FiniteFloat = Field(ge=0)
    rules_applied: bool = False
    peak_indices: tuple[int, ...] = ()
    kept_peak_indices: tuple[int, ...] = ()
    candidate_peaks: tuple[CandidatePeak, ...] = ()
    base_scores: tuple[FiniteFloat, ...] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    rules_median: FiniteFloat | None = Field(default=None, exclude_if=lambda v: v is None)
    rule_adjustments: tuple[RuleAdjustment, ...] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    clip_points: tuple[Annotated[FiniteFloat, Field(ge=0)], ...] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    signals: WindowSignals | None = Field(default=None, exclude_if=lambda v: v is None)

    @model_validator(mode="after")
    def _check(self) -> Self:
        n = len(self.scores)
        if len(self.smoothed) != n:
            raise ValueError("window_scores.smoothed must have the same length as scores")
        if self.base_scores is not None and len(self.base_scores) != n:
            raise ValueError("window_scores.base_scores must have the same length as scores")
        if self.clip_points is not None:
            if len(self.clip_points) != n:
                raise ValueError("window_scores.clip_points must have the same length as scores")
            if self.base_scores is None:
                raise ValueError("window_scores.clip_points needs base_scores")
        if self.rule_adjustments:
            indices = [a.window_index for a in self.rule_adjustments]
            if any(i >= n for i in indices) or indices != sorted(set(indices)):
                raise ValueError(
                    "window_scores.rule_adjustments must be in range, ascending and unique"
                )
            if self.base_scores is None or self.rules_median is None:
                raise ValueError(
                    "window_scores.rule_adjustments needs base_scores and rules_median"
                )
        if self.signals is not None:
            for name in ("chat_rate", "chat_z", "loudness", "loudness_z"):
                series = getattr(self.signals, name)
                if series is not None and len(series) != n:
                    raise ValueError(f"window_scores.signals.{name} must have one entry per window")
        for name, indices in (
            ("peak_indices", self.peak_indices),
            ("kept_peak_indices", self.kept_peak_indices),
        ):
            if any(i < 0 or i >= n for i in indices):
                raise ValueError(f"window_scores.{name} out of range for {n} windows")
            if tuple(sorted(set(indices))) != indices:
                raise ValueError(f"window_scores.{name} must be strictly increasing and unique")
        if not set(self.kept_peak_indices) <= set(self.peak_indices):
            raise ValueError("window_scores.kept_peak_indices must be a subset of peak_indices")
        seen_ids: set[str] = set()
        for cp in self.candidate_peaks:
            if cp.window_index >= n:
                raise ValueError(
                    f"window_scores.candidate_peaks[{cp.candidate_id}] out of range for {n} windows"
                )
            if cp.candidate_id in seen_ids:
                raise ValueError(
                    f"window_scores.candidate_peaks lists {cp.candidate_id} more than once"
                )
            seen_ids.add(cp.candidate_id)
        return self


# Candidate bounds are compared with the analysis range this loosely (float rounding).
_RANGE_TOLERANCE_S: Final = 1e-6


class AnalysisResult(_Model):
    """One analyzed VOD (api-contract.md § 4.1), checked against § 4.5."""

    schema_version: SchemaVersion = SCHEMA_VERSION
    generated_at: UtcDatetime
    vod: VodSummary
    scorer: ScorerInfo
    n_viewer_clips_total: int | None = Field(ge=0)
    warnings: tuple[AnalysisWarning, ...] = ()
    # The resolved number of clips this analysis returns for display and automatic renders:
    # the requested count, or the automatic count for the analyzed length (1-20). Omitted on
    # results saved before it existed.
    clip_count: int | None = Field(
        default=None, ge=1, le=MAX_CLIP_COUNT, exclude_if=lambda v: v is None
    )
    candidates: tuple[Candidate, ...] = Field(max_length=MAX_CANDIDATES)
    # Pipeline counts the progress screen shows (#188). Omitted when unknown (no chat, nothing
    # scored, or a file saved before they existed), so older files load unchanged.
    n_chat_messages: int | None = Field(default=None, ge=0, exclude_if=lambda v: v is None)
    n_windows: int | None = Field(default=None, ge=0, exclude_if=lambda v: v is None)
    # Chat and loudness over the stream for the timeline (#213). Omitted when neither family
    # arrived, or in a file saved before it existed.
    activity: Activity | None = Field(default=None, exclude_if=lambda v: v is None)
    # The part of the VOD that was ranked when the user picked one (#265). Omitted for the
    # whole VOD, and in files saved before it existed. `activity` always covers the whole VOD.
    analysis_range: AnalysisRange | None = Field(default=None, exclude_if=lambda v: v is None)
    # Exact per-window rank scores and peak/candidate selection trace inside the ranked span
    # (#354). Omitted when no windows were scored (`no_signals`), and in files saved before it.
    window_scores: WindowScores | None = Field(default=None, exclude_if=lambda v: v is None)
    # Merged Twitch viewer-clip moments across the whole VOD (#354), independent of returned
    # candidates, for consumers that need every moment, such as the sample export (#361).
    # Omitted when viewer clips were unavailable or in files saved before it.
    viewer_moments: tuple[ViewerMoment, ...] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    # True when every candidate's `display_score` is the trained model's rating within the VOD
    # (#47, docs/ml/scores-and-grades.md § 3a), which follows the rank. Omitted otherwise: the
    # grade-based score of § 3b (the chat_loudness fallback, a flat VOD, older files).
    display_score_is_model_rating: bool | None = Field(default=None, exclude_if=lambda v: v is None)
    # Set when the optional AI helper (#385) ran for this analysis, whether or not it worked.
    # Omitted when it was off, so results without it are unchanged.
    ai_helper: AiHelperInfo | None = Field(default=None, exclude_if=lambda v: v is None)

    def without_walkthrough_fields(self) -> Self:
        """Return a copy omitting the #354 walkthrough fields for pre-#354 Python ``1.1`` readers.

        Python ``AnalysisResult`` uses ``extra="forbid"``, so older servers/CLIs cannot validate
        files containing ``window_scores`` or ``viewer_moments``. Use this helper when exporting
        a persisted result for an older Python reader.
        """
        return self.model_copy(update={"window_scores": None, "viewer_moments": None})

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.analysis_range is not None:
            span = self.analysis_range
            if span.end_s > self.vod.duration_s + _RANGE_TOLERANCE_S:
                raise ValueError("analysis_range ends after the VOD")
            outside = [
                c.candidate_id
                for c in self.candidates
                if c.start_s < span.start_s - _RANGE_TOLERANCE_S
                or c.end_s > span.end_s + _RANGE_TOLERANCE_S
            ]
            if outside:
                raise ValueError(f"candidate {outside[0]} lies outside analysis_range")
        if self.activity is not None:
            # One point per step from 0: the last one starts before the end, and only the
            # tail too short for a window (under ACTIVITY_MIN_TAIL_S) has no point.
            n, step = self.activity.n_points, self.activity.step_s
            end = self.vod.duration_s
            if (n - 1) * step >= end or n * step < end - ACTIVITY_MIN_TAIL_S - 1e-6:
                raise ValueError("activity must have one point per step_s of the VOD")
        ids = [c.candidate_id for c in self.candidates]
        if len(set(ids)) != len(ids):
            raise ValueError("candidate_id values must be unique")
        if self.window_scores is not None:
            ws = self.window_scores
            n_ws = len(ws.scores)
            if self.n_windows is not None and n_ws != self.n_windows:
                raise ValueError("window_scores length must match n_windows when both are set")
            last_start = ws.start_s + (n_ws - 1) * ws.stride_s
            if last_start >= self.vod.duration_s:
                raise ValueError("window_scores extends past vod.duration_s")
            if self.analysis_range is not None:
                last_end = min(last_start + ws.window_s, self.vod.duration_s)
                if ws.start_s < self.analysis_range.start_s - _RANGE_TOLERANCE_S:
                    raise ValueError("window_scores starts before analysis_range")
                if last_end > self.analysis_range.end_s + _RANGE_TOLERANCE_S:
                    raise ValueError("window_scores ends after analysis_range")
            known_ids = set(ids)
            missing_ids = [
                cp.candidate_id for cp in ws.candidate_peaks if cp.candidate_id not in known_ids
            ]
            if missing_ids:
                raise ValueError(
                    f"window_scores.candidate_peaks references unknown candidate {missing_ids[0]}"
                )
        for position, candidate in enumerate(self.candidates, start=1):
            if candidate.rank != position:
                raise ValueError("rank must be 1..N in array order")
            if candidate.end_s > self.vod.duration_s:
                raise ValueError(f"candidate {candidate.candidate_id} ends after the VOD")
        if self.ai_helper is None and any(
            c.ai_summary is not None or c.ai_nudge is not None for c in self.candidates
        ):
            raise ValueError("ai_summary and ai_nudge need ai_helper")
        keys = [rank_key(c) for c in self.candidates]
        if keys != sorted(keys):
            raise ValueError("candidates must be ordered by score, then start_s, then ID")
        clips_missing = any(w.code == "viewer_clips_missing" for w in self.warnings)
        if (self.n_viewer_clips_total is None) != clips_missing:
            raise ValueError(
                "n_viewer_clips_total is null exactly when warnings has viewer_clips_missing"
            )
        total = self.n_viewer_clips_total
        if total is None:
            if any(c.source != "discovered" for c in self.candidates):
                raise ValueError("without viewer clips every candidate must be 'discovered'")
            if self.viewer_moments is not None:
                raise ValueError("viewer_moments must be null when viewer clips are missing")
        else:
            if any(c.n_viewer_clips > total for c in self.candidates):
                raise ValueError("a candidate has more viewer clips than n_viewer_clips_total")
            if self.viewer_moments is not None:
                prev_key: tuple[float, float] | None = None
                moment_clips = 0
                for vm in self.viewer_moments:
                    if vm.end_s > self.vod.duration_s + _RANGE_TOLERANCE_S:
                        raise ValueError("viewer_moments extends past vod.duration_s")
                    key = (vm.start_s, vm.end_s)
                    if prev_key is not None and key < prev_key:
                        raise ValueError("viewer_moments must be sorted by start_s, then end_s")
                    prev_key = key
                    moment_clips += vm.n_clips
                if moment_clips > total:
                    raise ValueError("viewer_moments clip count exceeds n_viewer_clips_total")
        return self


def rank_key(candidate: Candidate) -> tuple[float, float, str]:
    """Sort key of § 4.3: score descending, then earlier ``start_s``, then smaller ID."""
    return (-candidate.score, candidate.start_s, candidate.candidate_id)
