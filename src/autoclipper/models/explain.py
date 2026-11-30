"""Deterministic titles, explanations, grades and display scores for ranked candidates.

The scorer's ranking is final: this module never reorders, drops or rescores candidates. It
reads only aggregate numeric features per window (never raw chat messages or usernames;
docs/data/data-governance.md § 2), viewer-clip counts and optional speech-pause alignment to
attach these fields to each `Candidate` (#65, #265, #303):

- ``grades``: a letter (A-D) for Chat, Audio and Viewer clips from fixed thresholds on each
  signal's own strength, with one plain line saying why. A signal that wasn't available (no
  chat replay, audio muted or silent in every window, no viewer clips for the VOD) has no
  letter and its line says why.
- ``display_score``: 0-100 on a fixed scale, the weighted mean of the available signals' points
  (the same points the letters are bands of), so a score never disagrees with its grades.
  Not relative to the other candidates of the result.
- ``title``: short 2-5 word human title. It names only signals graded A or B.
- ``reason``: one short plain sentence about the signals graded A or B (and C when nothing
  stood out more), with no number: the numbers are in ``signal_details``.
- ``signal_details``: the raw statistics (rates, z-scores, counts) behind the grades, one entry
  per statistic, for the UI's expander.
- ``signal_strength``: the candidate's peak ``chat_msg_rate_z`` and ``audio_rms_max_z``
  (`SignalStrength`), as before.

The scale and thresholds are documented in docs/ml/scores-and-grades.md; the constants below
are the source of truth.

When the default ranking's rules (`autoclipper.models.ranking_rules`, #192) lowered a
candidate's score, its reason ends with what lowered it ("ranked lower: near the start of the
stream, the VOD's audio is silent here") and a ``ranking_rule`` detail says the same, so a
down-weighted moment that still ranks is never presented as plain hype.
"""

import logging
import math
import wave
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from types import EllipsisType
from typing import Final, Literal

import numpy as np
import numpy.typing as npt
import polars as pl

from autoclipper.analysis import (
    Candidate,
    CandidateGrades,
    LetterGrade,
    SignalDetail,
    SignalGrade,
    SignalStrength,
)
from autoclipper.models.pauses import PauseSnapParams, find_pauses_in_wav

log = logging.getLogger(__name__)

# Explicit allowlist of aggregate numeric feature columns this module may read. Raw text,
# usernames or hashes are never inspected even if a caller passes extra columns.
_CHAT_NUMERIC_COLUMNS: Final[tuple[str, ...]] = (
    "chat_msg_rate",
    "chat_msg_rate_z",
    "chat_msg_rate_rz",
    "chat_unique_rate_z",
    "chat_laugh_rate",
    "chat_hype_rate",
    "chat_shock_rate",
    "chat_keyword_rate",
    "chat_emote_frac",
    "chat_caps_frac",
    "chat_repeat_frac",
    "chat_event_count",
    "chat_msg_rate_lead1",
    "chat_msg_rate_lead2",
)
_AUDIO_NUMERIC_COLUMNS: Final[tuple[str, ...]] = (
    "audio_rms_max",
    "audio_rms_max_z",
    "audio_rms_rz",
    "audio_onset_rate",
    "audio_is_muted",
    "audio_silence_frac",
)
_AUDIO_EVENT_COLUMNS: Final[tuple[str, ...]] = (
    "audio_evt_laughter",
    "audio_evt_scream",
    "audio_evt_cheer",
    "audio_evt_music",
)
ALLOWED_FEATURE_COLUMNS: Final[tuple[str, ...]] = (
    *_CHAT_NUMERIC_COLUMNS,
    *_AUDIO_NUMERIC_COLUMNS,
    *_AUDIO_EVENT_COLUMNS,
)
# Read for the grades and the explanations, but not passed on to the title polisher.
_NOT_IN_STATS: Final = frozenset({"audio_is_muted", "audio_silence_frac"})

# --- The scale (docs/ml/scores-and-grades.md) ---------------------------------------------------

type GradeFamily = Literal["chat", "audio", "viewer_clips"]

GRADE_WEIGHTS: Final[Mapping[GradeFamily, float]] = {
    "chat": 0.45,
    "audio": 0.30,
    "viewer_clips": 0.25,
}
"""Each family's weight in `display_score`; an unavailable family's weight is left out."""

GRADE_FLOORS: Final[tuple[tuple[LetterGrade, float], ...]] = (("A", 80.0), ("B", 60.0), ("C", 40.0))
"""The lowest points of each letter; below C's is D."""

# Chat and audio strengths are z-scores against the VOD's own windows: 1 -> 40 points (C),
# 2 -> 60 (B), 3 -> 80 (A), 6 or more -> 100; 0 or below -> 0. Linear in between.
Z_KNOTS: Final[tuple[float, ...]] = (0.0, 1.0, 2.0, 3.0, 6.0)
Z_POINTS: Final[tuple[float, ...]] = (0.0, 40.0, 60.0, 80.0, 100.0)
# Viewer clips on the moment: 0 -> 25 (D), 1 -> 50 (C), 2 -> 60 (B), 5 -> 80 (A), 10+ -> 100.
CLIP_KNOTS: Final[tuple[float, ...]] = (0.0, 1.0, 2.0, 5.0, 10.0)
CLIP_POINTS: Final[tuple[float, ...]] = (25.0, 50.0, 60.0, 80.0, 100.0)
# A detected scream, laugh or cheer (`audio_evt_*`, opt-in) makes the audio at least a B.
AUDIO_EVENT_POINTS: Final = 60.0
# A window whose frames are at least this silent has no usable audio (music muted out of the
# VOD, which Twitch doesn't report; the ranking rules' default `silence_frac_min`).
SILENT_AUDIO_FRAC: Final = 0.95
# Strengths are rounded to this many decimals before grading, as the details show them.
_STRENGTH_DECIMALS_GRADED: Final = 1

# Minimum VOD-average message rate (msgs/s) before reporting a multiplicative rate jump ("6x").
_MIN_CHAT_MEAN_FOR_RATIO: Final = 0.05
# A reaction category is notable enough to name ("laughing chat") at this peak rate and share
# of that window's messages.
_MIN_REACTION_RATE: Final = 0.10
_MIN_REACTION_SHARE: Final = 0.15
_MIN_LOOKBACK_MINUTES: Final = 5
_MIN_STREAM_SPAN_FOR_LOUDEST_S: Final = 60.0
_PAUSE_NARROW_HALF_WINDOW_S: Final = 1.0
_PAUSE_EDGE_TOLERANCE_S: Final = 0.05

# The chat reaction categories that make up the reaction z-score, in tie-break order:
# (category, column, noun for details, words for notes and sentences).
_REACTION_SPECS: Final[tuple[tuple[str, str, str, str], ...]] = (
    ("laugh", "chat_laugh_rate", "Laughs", "laughing"),
    ("hype", "chat_hype_rate", "Hype reactions", "hype"),
    ("shock", "chat_shock_rate", "Shocked reactions", "shocked reactions"),
)

# (column, threshold, event_kind, detail_prefix, counts toward the audio grade)
_AUDIO_EVENT_SPECS: Final[tuple[tuple[str, float, str, str, bool], ...]] = (
    ("audio_evt_scream", 0.5, "scream", "Scream/shout detected", True),
    ("audio_evt_laughter", 0.5, "laughter", "Laughter detected", True),
    ("audio_evt_cheer", 0.5, "cheer", "Cheering/applause detected", True),
    ("audio_evt_music", 0.7, "music", "Music cue detected", False),
)

# Ranking-rule flags (`autoclipper.models.ranking_rules.FLAGS`) in plain English.
_RANKING_FLAG_TEXT: Final[dict[str, str]] = {
    "stream_start": "near the start of the stream",
    "range_start": "near the start of the selected range",
    "stream_end": "near the end of the stream",
    "range_end": "near the end of the selected range",
    "silent_audio": "the VOD's audio is silent here",
    "greetings": "chat is mostly greetings or goodbyes",
    "answer_spam": "chat is mostly different short answers, not a shared reaction",
}

# --- Words --------------------------------------------------------------------------------------

_NO_CHAT_NOTE: Final = "No chat replay was available for this VOD, so the score leaves chat out"
_CHAT_UNMEASURED_NOTE: Final = "Chat wasn't measured here, so the score leaves it out"
_NO_AUDIO_NOTE: Final = "No audio was available for this VOD, so the score leaves audio out"
_AUDIO_MUTED_NOTE: Final = "Twitch muted the audio here, so the score leaves it out"
_AUDIO_SILENT_NOTE: Final = (
    "The audio is silent here (often music muted out of the VOD), so the score leaves it out"
)
_AUDIO_UNMEASURED_NOTE: Final = "Audio wasn't measured here, so the score leaves it out"
_CLIPS_FAILED_NOTE: Final = (
    "Twitch's viewer clips couldn't be fetched for this VOD, so the score leaves them out"
)
_CLIPS_NONE_YET_NOTE: Final = (
    "Nobody has clipped this VOD yet, so the score leaves viewer clips out"
)
_CLIPS_NOT_FOUND_NOTE: Final = (
    "No viewer clips were found for this VOD, so the score leaves them out"
)

_CHAT_LEVEL: Final[dict[LetterGrade, str]] = {
    "A": "Chat was far busier than usual",
    "B": "Chat was clearly busier than usual",
    "C": "Chat was a little busier than usual",
    "D": "Chat stayed near its usual pace",
}
_UNIQUE_LEVEL: Final[dict[LetterGrade, str]] = {
    "A": "Far more people chatting than usual",
    "B": "Clearly more people chatting than usual",
    "C": "A few more people chatting than usual",
    "D": "Chat stayed near its usual pace",
}
_REACTION_LEVEL: Final[dict[LetterGrade, str]] = {
    "A": "Far more {words} in chat than usual",
    "B": "Clearly more {words} in chat than usual",
    "C": "A bit more {words} in chat than usual",
    "D": "Chat stayed near its usual pace",
}
_AUDIO_LEVEL: Final[dict[LetterGrade, str]] = {
    "A": "Much louder than usual for this stream",
    "B": "Clearly louder than usual for this stream",
    "C": "A little louder than usual",
    "D": "About as loud as usual",
}
_AUDIO_EVENT_NOTE: Final[dict[str, str]] = {
    "scream": "A scream or shout was detected in the audio",
    "laughter": "Laughter was detected in the audio",
    "cheer": "Cheering was detected in the audio",
}
_CLIPS_LEVEL: Final[dict[LetterGrade, str]] = {
    "A": "Lots of viewers clipped this moment",
    "B": "A few viewers clipped this moment",
    "C": "One viewer clipped this moment",
    "D": "Viewers clipped other moments of this stream, but not this one",
}

# Sentence pieces, lowercase; the first one is capitalized.
_CHAT_PHRASE: Final[dict[tuple[str | None, LetterGrade], str]] = {
    ("laugh", "A"): "chat erupted in laughter",
    ("laugh", "B"): "chat laughed",
    ("hype", "A"): "chat went wild with hype",
    ("hype", "B"): "chat got hyped",
    ("shock", "A"): "chat erupted in shock",
    ("shock", "B"): "chat reacted in shock",
    (None, "A"): "chat exploded",
    (None, "B"): "chat spiked",
}
_AUDIO_EVENT_PHRASE: Final[dict[str, str]] = {
    "scream": "the streamer screamed",
    "laughter": "the streamer burst out laughing",
    "cheer": "cheering broke out",
}
_CLIPS_PHRASE: Final[dict[LetterGrade, str]] = {
    "A": "lots of viewers clipped it",
    "B": "a few viewers clipped it",
    "C": "a viewer clipped it",
}


type _FloatArray = npt.NDArray[np.float64]
type _BoolArray = npt.NDArray[np.bool_]


def z_points(z: float) -> float:
    """Points (0-100) for a chat or audio strength `z` (`Z_KNOTS` -> `Z_POINTS`, clamped)."""
    return float(np.interp(z, Z_KNOTS, Z_POINTS))


def clip_points(n_viewer_clips: int) -> float:
    """Points (0-100) for a moment's viewer-clip count (`CLIP_KNOTS` -> `CLIP_POINTS`)."""
    return float(np.interp(float(n_viewer_clips), CLIP_KNOTS, CLIP_POINTS))


def grade_for_points(points: float) -> LetterGrade:
    """The letter whose band holds `points`: A from 80, B from 60, C from 40, else D."""
    for letter, floor in GRADE_FLOORS:
        if points >= floor:
            return letter
    return "D"


def display_score_for(points: Mapping[GradeFamily, float | None]) -> int | None:
    """The weighted mean of the available families' points, rounded half up to an int.

    A family whose points are None (unavailable) is left out and the others' weights scale up.
    None when no family is available.
    """
    available = [(GRADE_WEIGHTS[family], p) for family, p in points.items() if p is not None]
    if not available:
        return None
    total = sum(weight for weight, _ in available)
    mean = sum(weight * p for weight, p in available) / total
    return min(100, max(0, math.floor(mean + 0.5)))


@dataclass(frozen=True, slots=True)
class _FeatureIndex:
    """Precomputed window arrays and VOD baselines for fast per-candidate explanations."""

    starts: _FloatArray
    ends: _FloatArray
    columns: dict[str, _FloatArray]
    vod_span_s: float
    vod_chat_mean: float
    unmuted: _BoolArray
    # Windows with usable audio: not muted by Twitch and not digitally silent.
    usable_audio: _BoolArray
    # The z-score (vs. the VOD's windows) of laugh + hype + shock messages per second.
    reaction_z: _FloatArray | None
    has_chat: bool
    has_audio: bool


@dataclass(slots=True)
class _Family:
    """One family's grade, points (None when unavailable) and note."""

    grade: LetterGrade | None
    points: float | None
    note: str

    def graded(self) -> SignalGrade:
        return SignalGrade(grade=self.grade, note=self.note)

    def at_least(self, letter: LetterGrade) -> bool:
        order = "ABCD"
        return self.grade is not None and order.index(self.grade) <= order.index(letter)


@dataclass(slots=True)
class _Assessment:
    """Everything one candidate's title, reason, grades and score are built from."""

    chat: _Family
    audio: _Family
    clips: _Family
    # The reaction category chat is named for ("laughing chat"); only set when it's notable.
    mood: str | None = None
    loudest_stream: bool = False
    # A detected scream, laugh or cheer, set when the audio is graded A or B (titles name it).
    event_kind: str | None = None
    details: list[SignalDetail] = field(default_factory=list)


def explain_candidates(
    candidates: Sequence[Candidate],
    *,
    windows: pl.DataFrame | None = None,
    features: pl.DataFrame | None = None,
    duration_s: float | None = None,
    audio_path: Path | None = None,
    pause_snapped_edges: Mapping[str, tuple[bool, bool]] | None = None,
    pause_snapped_ids: Collection[str] | None = None,
    pause_snap: PauseSnapParams | None = None,
    ranking_flags: Mapping[str, Sequence[str]] | None = None,
    n_viewer_clips_total: int | EllipsisType | None = ...,
) -> list[Candidate]:
    """Attach the explanation fields, the grades and the display score to each candidate.

    The fields are ``title``, ``reason``, ``signal_details``, ``signal_strength``, ``grades``
    and ``display_score``. Candidate order, count, ``rank``, ``score``, bounds, ``source``,
    ``n_viewer_clips`` and ``top_signals`` are strictly preserved.

    Args:
        candidates: Already-ranked candidates from candidate generation.
        windows: Optional window time bounds (``window_id``, ``start_s``, ``end_s``).
        features: Optional per-window aggregate features (chat, audio and/or audio events),
            keyed by ``window_id`` (or already holding ``start_s`` and ``end_s``). Only numeric
            columns in `ALLOWED_FEATURE_COLUMNS` are read. A family whose columns are absent
            didn't arrive, and its grade says so.
        duration_s: Optional VOD duration in seconds (for clamping WAV pause checks).
        audio_path: Optional normalized 16 kHz WAV used to detect whether clip boundaries sit on
            speech pauses when explicit per-edge snap flags are not passed.
        pause_snapped_edges: Optional mapping ``candidate_id -> (start_snapped, end_snapped)``
            from candidate generation. Takes precedence over WAV re-detection.
        pause_snapped_ids: Optional explicit set of ``candidate_id``s known to have both edges
            snapped to speech pauses.
        pause_snap: Optional `PauseSnapParams` for WAV pause checks.
        ranking_flags: Optional mapping ``candidate_id -> flags`` of the ranking rules that
            lowered each candidate's score (`autoclipper.models.ranking_rules.candidate_flags`).
        n_viewer_clips_total: The result's ``n_viewer_clips_total``: None when the clip list
            couldn't be fetched, 0 when the VOD has no viewer clips. Left out (``...``), the
            candidates tell: viewer clips count as available when any candidate has one.

    Returns:
        New list of `Candidate` objects in the exact input order with the fields populated.
    """
    if not candidates:
        return []

    index = _build_feature_index(windows, features)
    wav = audio_path if audio_path is not None and audio_path.is_file() else None
    snap_params = pause_snap or PauseSnapParams()
    snapped_set = set(pause_snapped_ids) if pause_snapped_ids is not None else None
    wav_failed = False
    clips_on_vod, clips_missing_note = _viewer_clips_availability(candidates, n_viewer_clips_total)

    explained: list[Candidate] = []
    for candidate in candidates:
        pause_state: str | None = None
        if pause_snapped_edges is not None and candidate.candidate_id in pause_snapped_edges:
            start_snapped, end_snapped = pause_snapped_edges[candidate.candidate_id]
            pause_state = _pause_state_from_flags(start_snapped, end_snapped)
        elif snapped_set is not None and candidate.candidate_id in snapped_set:
            pause_state = "both"
        elif wav is not None and not wav_failed:
            eff_duration = duration_s
            if eff_duration is None:
                eff_duration = (
                    float(index.ends[-1])
                    if index is not None and index.ends.size > 0
                    else candidate.end_s + _PAUSE_NARROW_HALF_WINDOW_S
                )
            try:
                pause_state = _detect_pause_alignment(
                    wav,
                    candidate.start_s,
                    candidate.end_s,
                    duration_s=eff_duration,
                    params=snap_params,
                    index=index,
                )
            except (OSError, ValueError, wave.Error) as exc:
                log.warning("skipping pause alignment check path=%s error=%s", wav, exc)
                wav_failed = True

        flags = () if ranking_flags is None else ranking_flags.get(candidate.candidate_id, ())
        assessment = _assess(candidate, index, clips_on_vod, clips_missing_note)
        title, reason, details = _explain_one(candidate, assessment, pause_state, flags)
        explained.append(
            candidate.model_copy(
                update={
                    "title": title,
                    "reason": reason,
                    "signal_details": tuple(details),
                    "signal_strength": _signal_strength(candidate, index),
                    "grades": CandidateGrades(
                        chat=assessment.chat.graded(),
                        audio=assessment.audio.graded(),
                        viewer_clips=assessment.clips.graded(),
                    ),
                    "display_score": display_score_for(
                        {
                            "chat": assessment.chat.points,
                            "audio": assessment.audio.points,
                            "viewer_clips": assessment.clips.points,
                        }
                    ),
                }
            )
        )
    return explained


_STRENGTH_DECIMALS: Final = 2


def _signal_strength(candidate: Candidate, index: _FeatureIndex | None) -> SignalStrength:
    """The candidate's peak chat and audio z-scores (`SignalStrength`).

    The largest finite ``chat_msg_rate_z`` among the windows overlapping the candidate, and the
    largest ``audio_rms_max_z`` among those Twitch didn't mute (the contract's definition, #265).
    None for a family that didn't arrive, and for audio when no such window has a finite value
    (every window muted, say).
    """
    if index is None:
        return SignalStrength()
    inside = (index.starts < candidate.end_s) & (index.ends > candidate.start_s)
    cols = index.columns
    chat = _max_finite(cols["chat_msg_rate_z"][inside]) if "chat_msg_rate_z" in cols else None
    audio = (
        _max_finite(cols["audio_rms_max_z"][inside & index.unmuted])
        if "audio_rms_max_z" in cols
        else None
    )
    return SignalStrength(
        chat_z=None if chat is None else round(chat, _STRENGTH_DECIMALS),
        audio_z=None if audio is None else round(audio, _STRENGTH_DECIMALS),
    )


def candidate_stats(
    candidates: Sequence[Candidate],
    *,
    windows: pl.DataFrame | None = None,
    features: pl.DataFrame | None = None,
) -> list[dict[str, float]]:
    """Peak aggregate feature values inside each candidate, for the optional title polisher.

    Reads the same windows and features as `explain_candidates` and only the numeric columns in
    `ALLOWED_FEATURE_COLUMNS` (never text, usernames or hashes, whatever else `features` holds).
    Each value is the largest finite value among the windows overlapping the candidate, rounded
    to 2 decimals; audio columns skip muted windows, as the explanations do. ``audio_is_muted``
    and ``audio_silence_frac`` themselves are left out. A column without a finite value is
    omitted.

    Returns:
        One dict per candidate, in input order (empty dicts when there are no features).
    """
    index = _build_feature_index(windows, features)
    stats: list[dict[str, float]] = []
    for candidate in candidates:
        values: dict[str, float] = {}
        if index is not None:
            inside = (index.starts < candidate.end_s) & (index.ends > candidate.start_s)
            for column, array in index.columns.items():
                if column in _NOT_IN_STATS:
                    continue
                mask = inside & index.unmuted if column.startswith("audio_") else inside
                peak = _max_finite(array[mask])
                if peak is not None:
                    values[column] = round(peak, 2)
        stats.append(values)
    return stats


def _build_feature_index(
    windows: pl.DataFrame | None, features: pl.DataFrame | None
) -> _FeatureIndex | None:
    if features is None or features.height == 0:
        return None

    present = [
        col
        for col in ALLOWED_FEATURE_COLUMNS
        if col in features.columns and features[col].dtype.is_numeric()
    ]
    if not present:
        return None

    if windows is not None and {"window_id", "start_s", "end_s"} <= set(windows.columns):
        if "window_id" not in features.columns:
            return None
        frame = (
            windows.select("window_id", "start_s", "end_s")
            .join(features.select("window_id", *present), on="window_id", how="left")
            .sort("start_s")
        )
    elif {"start_s", "end_s"} <= set(features.columns):
        frame = features.select("start_s", "end_s", *present).sort("start_s")
    else:
        return None

    if frame.height == 0:
        return None

    starts = frame["start_s"].cast(pl.Float64).to_numpy()
    ends = frame["end_s"].cast(pl.Float64).to_numpy()
    cols: dict[str, _FloatArray] = {}
    for col in present:
        cols[col] = frame[col].cast(pl.Float64).fill_null(float("nan")).to_numpy()

    if "audio_is_muted" in cols:
        muted = cols["audio_is_muted"]
        unmuted = ~(np.isfinite(muted) & (muted >= 0.5))
    else:
        unmuted = np.ones(len(starts), dtype=np.bool_)
    usable_audio = unmuted.copy()
    if "audio_silence_frac" in cols:
        silence = cols["audio_silence_frac"]
        usable_audio &= ~(np.isfinite(silence) & (silence >= SILENT_AUDIO_FRAC))

    vod_chat_mean = _finite_mean(cols["chat_msg_rate"]) if "chat_msg_rate" in cols else 0.0
    reaction_cols = [cols[col] for _, col, _, _ in _REACTION_SPECS if col in cols]
    reaction_z = _vod_z(np.sum(reaction_cols, axis=0)) if reaction_cols else None
    vod_span_s = float(ends[-1] - starts[0]) if len(starts) > 0 else 0.0

    return _FeatureIndex(
        starts=starts,
        ends=ends,
        columns=cols,
        vod_span_s=vod_span_s,
        vod_chat_mean=vod_chat_mean,
        unmuted=unmuted,
        usable_audio=usable_audio,
        reaction_z=reaction_z,
        has_chat=any(col.startswith("chat_") for col in cols),
        has_audio="audio_rms_max_z" in cols or any(col in cols for col in _AUDIO_EVENT_COLUMNS),
    )


def _vod_z(values: _FloatArray) -> _FloatArray:
    """``(x - mean) / std`` over the finite values (docs/ml/features.md § Normalization).

    A VOD whose values barely vary scores 0 everywhere; a non-finite value stays NaN.
    """
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return np.full(values.shape, np.nan)
    std = float(np.std(finite))
    if std < 1e-9:
        return np.where(np.isfinite(values), 0.0, np.nan)
    return (values - float(np.mean(finite))) / std


def _viewer_clips_availability(
    candidates: Sequence[Candidate], n_viewer_clips_total: int | EllipsisType | None
) -> tuple[bool, str]:
    """Whether the VOD has viewer clips to grade by, and the note when it hasn't."""
    any_clipped = any(c.n_viewer_clips > 0 for c in candidates)
    if isinstance(n_viewer_clips_total, EllipsisType):
        return any_clipped, _CLIPS_NOT_FOUND_NOTE
    if n_viewer_clips_total is None:
        return any_clipped, _CLIPS_FAILED_NOTE
    return any_clipped or n_viewer_clips_total > 0, _CLIPS_NONE_YET_NOTE


# --- Assessment ---------------------------------------------------------------------------------


def _assess(
    candidate: Candidate,
    index: _FeatureIndex | None,
    clips_on_vod: bool,
    clips_missing_note: str,
) -> _Assessment:
    inside = (
        (index.starts < candidate.end_s) & (index.ends > candidate.start_s)
        if index is not None
        else None
    )
    assessment = _Assessment(
        chat=_Family(None, None, _NO_CHAT_NOTE),
        audio=_Family(None, None, _NO_AUDIO_NOTE),
        clips=_assess_clips(candidate, clips_on_vod, clips_missing_note),
    )
    if index is not None and inside is not None:
        if index.has_chat:
            _assess_chat(index, inside, assessment)
        if index.has_audio:
            _assess_audio(index, inside, assessment)
    if candidate.n_viewer_clips > 0:
        count = candidate.n_viewer_clips
        assessment.details.append(
            SignalDetail(
                kind="viewer_clips",
                label="Viewer clips",
                detail=f"{count} viewer {'clip overlaps' if count == 1 else 'clips overlap'} "
                "this moment",
            )
        )
    return assessment


def _assess_clips(candidate: Candidate, clips_on_vod: bool, missing_note: str) -> _Family:
    count = candidate.n_viewer_clips
    if count == 0 and not clips_on_vod:
        return _Family(None, None, missing_note)
    points = clip_points(count)
    grade = grade_for_points(points)
    return _Family(grade, points, _CLIPS_LEVEL[grade])


def _assess_chat(index: _FeatureIndex, inside: _BoolArray, out: _Assessment) -> None:
    cols = index.columns
    rate_z = _rounded_peak(cols.get("chat_msg_rate_z"), inside)
    unique_z = _rounded_peak(cols.get("chat_unique_rate_z"), inside)
    # Reactions count only when they are a real share of chat: a near-constant reaction rate
    # turns a burst of a few messages into a huge z-score.
    category = _reaction_category(index, inside)
    reaction_z = _rounded_peak(index.reaction_z, inside) if category is not None else None
    out.mood = category

    strengths = [
        (name, value)
        for name, value in (("rate", rate_z), ("unique", unique_z), ("reaction", reaction_z))
        if value is not None
    ]
    details = out.details
    peak_rate, peak_rate_idx = _peak_with_index(cols.get("chat_msg_rate"), inside)

    if rate_z is not None:
        if peak_rate is None or index.vod_chat_mean < _MIN_CHAT_MEAN_FOR_RATIO:
            detail = f"z={rate_z:.1f} against the stream's usual rate"
        elif peak_rate <= 0:
            detail = f"No messages here (z={rate_z:.1f})"
        else:
            ratio = _format_multiplier(peak_rate / index.vod_chat_mean)
            detail = f"{ratio} usual stream rate (z={rate_z:.1f})"
        details.append(SignalDetail(kind="chat_rate", label="Chat rate", detail=detail))
    if unique_z is not None and unique_z >= 1.0 and (rate_z is None or unique_z > rate_z):
        details.append(
            SignalDetail(
                kind="chat_unique",
                label="Unique chatters",
                detail=f"More different people chatting than usual (z={unique_z:.1f})",
            )
        )
    if category is not None:
        details.append(_reaction_detail(index, inside, category, reaction_z))
    _secondary_chat_details(index, inside, peak_rate, peak_rate_idx, details)

    if not strengths:
        out.chat = _Family(None, None, _CHAT_UNMEASURED_NOTE)
        return
    # The strongest of the three; on a tie the message rate, then unique chatters, decide.
    driver, strength = max(strengths, key=lambda item: item[1])
    points = z_points(strength)
    grade = grade_for_points(points)
    words = _reaction_words(category)
    if driver == "reaction" and words is not None:
        note = _REACTION_LEVEL[grade].format(words=words)
    elif driver == "unique":
        note = _UNIQUE_LEVEL[grade]
    else:
        note = _CHAT_LEVEL[grade]
        if grade != "D" and words is not None:
            note += f", with lots of {words}"
    out.chat = _Family(grade, points, note)


def _reaction_category(index: _FeatureIndex, inside: _BoolArray) -> str | None:
    """The candidate's reaction category (laugh, hype, shock) when chat clearly reacted.

    A category qualifies when its peak rate is at least `_MIN_REACTION_RATE` messages per
    second and at least `_MIN_REACTION_SHARE` of that window's messages (without a message rate,
    the peak rate alone decides). The qualifying category with the highest peak rate wins;
    None when none qualifies.
    """
    cols = index.columns
    rates = cols.get("chat_msg_rate")
    best: tuple[float, str] | None = None
    for cat, col, _, _ in _REACTION_SPECS:
        if col not in cols:
            continue
        peak, peak_idx = _peak_with_index(cols[col], inside)
        if peak is None or peak_idx is None or peak < _MIN_REACTION_RATE:
            continue
        window_rate = float(rates[peak_idx]) if rates is not None else math.nan
        if math.isfinite(window_rate) and window_rate > 0:
            share = peak / window_rate
        else:
            share = 1.0 if rates is None else 0.0
        if share >= _MIN_REACTION_SHARE and (best is None or peak > best[0]):
            best = (peak, cat)
    return None if best is None else best[1]


def _reaction_detail(
    index: _FeatureIndex, inside: _BoolArray, category: str, reaction_z: float | None
) -> SignalDetail:
    noun = next(n for cat, _, n, _ in _REACTION_SPECS if cat == category)
    column = next(col for cat, col, _, _ in _REACTION_SPECS if cat == category)
    cols = index.columns
    peak, peak_idx = _peak_with_index(cols[column], inside)
    rates = cols.get("chat_msg_rate")
    share: float | None = None
    if peak is not None and peak_idx is not None and rates is not None:
        window_rate = float(rates[peak_idx])
        if math.isfinite(window_rate) and window_rate > 0:
            share = min(1.0, peak / window_rate)
    z_note = f" (reactions z={reaction_z:.1f})" if reaction_z is not None else ""
    detail = (
        f"{noun} made up {round(share * 100)}% of messages{z_note}"
        if share is not None
        else f"{noun} in chat{z_note}"
    )
    return SignalDetail(kind=f"chat_{category}", label="Chat reaction", detail=detail)


def _secondary_chat_details(
    index: _FeatureIndex,
    inside: _BoolArray,
    peak_rate: float | None,
    peak_rate_idx: int | None,
    details: list[SignalDetail],
) -> None:
    cols = index.columns
    if "chat_event_count" in cols:
        ev = cols["chat_event_count"][inside]
        ev_total = float(np.nansum(ev)) if np.isfinite(ev).any() else 0.0
        if ev_total >= 2.0:
            details.append(
                SignalDetail(
                    kind="chat_events",
                    label="Stream events",
                    detail=f"{round(ev_total)} stream events in chat",
                )
            )
    # Emote and uppercase fractions come from the peak chat-rate window, so an almost-empty
    # neighbouring window can't mischaracterize the peak.
    if peak_rate is None or peak_rate < 0.3 or peak_rate_idx is None:
        return
    for column, kind, label, what in (
        ("chat_emote_frac", "chat_emotes", "Emote density", "emotes"),
        ("chat_caps_frac", "chat_caps", "All-caps chat", "uppercase letters"),
    ):
        if column not in cols:
            continue
        frac = float(cols[column][peak_rate_idx])
        if math.isfinite(frac) and frac >= 0.5:
            details.append(
                SignalDetail(
                    kind=kind, label=label, detail=f"{round(frac * 100)}% {what} in peak window"
                )
            )


def _assess_audio(index: _FeatureIndex, inside: _BoolArray, out: _Assessment) -> None:
    cols = index.columns
    eligible = inside & index.usable_audio
    if not eligible.any():
        if inside.any() and not (inside & index.unmuted).any():
            out.audio = _Family(None, None, _AUDIO_MUTED_NOTE)
        elif inside.any():
            out.audio = _Family(None, None, _AUDIO_SILENT_NOTE)
        else:
            out.audio = _Family(None, None, _AUDIO_UNMEASURED_NOTE)
        return

    z = _rounded_peak(cols.get("audio_rms_max_z"), eligible)
    if z is not None:
        lead = _loudness_lead(index, eligible, z, out)
        out.details.append(
            SignalDetail(
                kind="audio_loudness", label="Audio loudness", detail=f"{lead} (z={z:.1f})"
            )
        )

    event = _audio_events(index, eligible, out.details)
    if z is None and event is None:
        out.audio = _Family(None, None, _AUDIO_UNMEASURED_NOTE)
        return
    points = z_points(z) if z is not None else 0.0
    if event is not None and points < AUDIO_EVENT_POINTS:
        points = AUDIO_EVENT_POINTS
        out.event_kind = event
        out.audio = _Family(grade_for_points(points), points, _AUDIO_EVENT_NOTE[event])
        return
    grade = grade_for_points(points)
    if event is not None and grade in ("A", "B"):
        out.event_kind = event
    if out.loudest_stream and grade in ("A", "B"):
        note = "The loudest moment of the stream"
    else:
        note = _AUDIO_LEVEL[grade]
    out.audio = _Family(grade, points, note)


def _loudness_lead(index: _FeatureIndex, eligible: _BoolArray, z: float, out: _Assessment) -> str:
    """How the loudness peak compares with the rest of the stream, for its detail.

    "Loudest moment of the stream", "Loudest in the last N min" (at least 5 minutes back) or
    "Peak loudness"; the comparisons only for a peak of at least z = 1.
    """
    cols = index.columns
    if z < 1.0 or "audio_rms_max" not in cols:
        return "Peak loudness"
    rms = cols["audio_rms_max"]
    eligible_indices = np.flatnonzero(eligible & np.isfinite(rms))
    if eligible_indices.size == 0:
        return "Peak loudness"
    peak_idx = int(eligible_indices[int(np.argmax(rms[eligible_indices]))])
    peak_rms = float(rms[peak_idx])
    louder_anywhere = np.flatnonzero(
        index.usable_audio & np.isfinite(rms) & (rms > peak_rms + 1e-9)
    )
    if louder_anywhere.size == 0 and index.vod_span_s >= _MIN_STREAM_SPAN_FOR_LOUDEST_S:
        out.loudest_stream = True
        return "Loudest moment of the stream"
    earlier_louder = louder_anywhere[louder_anywhere < peak_idx]
    if earlier_louder.size > 0:
        lookback_s = max(0.0, float(index.starts[peak_idx] - index.ends[int(earlier_louder[-1])]))
    else:
        lookback_s = max(0.0, float(index.starts[peak_idx] - index.starts[0]))
    lookback_min = int(lookback_s // 60)
    if lookback_min >= 120:
        return f"Loudest in over {lookback_min // 60} hours"
    if lookback_min >= _MIN_LOOKBACK_MINUTES:
        return f"Loudest in the last {lookback_min} min"
    return "Peak loudness"


def _audio_events(
    index: _FeatureIndex, eligible: _BoolArray, details: list[SignalDetail]
) -> str | None:
    """Add a detail per detected audio event; return the strongest one that counts, if any."""
    hits: list[tuple[float, str, str, bool]] = []
    for col, threshold, kind, prefix, counts in _AUDIO_EVENT_SPECS:
        if col not in index.columns:
            continue
        prob = _max_finite(index.columns[col][eligible])
        if prob is not None and prob >= threshold:
            hits.append((prob, kind, f"{prefix} ({round(prob * 100)}%)", counts))
    hits.sort(key=lambda item: (-item[0], item[1]))
    for _, _, text, _ in hits:
        details.append(SignalDetail(kind="audio_event", label="Audio event", detail=text))
    return next((kind for _, kind, _, counts in hits if counts), None)


# --- Title and reason ---------------------------------------------------------------------------


def _explain_one(
    candidate: Candidate,
    assessment: _Assessment,
    pause_state: str | None,
    ranking_flags: Sequence[str] = (),
) -> tuple[str, str, list[SignalDetail]]:
    details = assessment.details
    pause_detail = {
        "both": "Start and end aligned to speech pauses",
        "start": "Start aligned to a speech pause",
        "end": "End aligned to a speech pause",
    }.get(pause_state or "")
    if pause_detail is not None:
        details.append(
            SignalDetail(kind="pause_snap", label="Speech boundaries", detail=pause_detail)
        )

    # Ranking rules that lowered the score: always stated, whatever else the reason holds.
    lowered = [_RANKING_FLAG_TEXT[flag] for flag in ranking_flags if flag in _RANKING_FLAG_TEXT]
    if lowered:
        details.append(
            SignalDetail(
                kind="ranking_rule",
                label="Ranked lower",
                detail=_capitalize("; ".join(lowered)),
            )
        )

    reason = _compose_reason(assessment)
    if lowered:
        reason += "; ranked lower: " + ", ".join(lowered)
    return _compose_title(candidate, assessment), reason, details


def _chat_phrase(assessment: _Assessment) -> str | None:
    chat = assessment.chat
    if not chat.at_least("B"):
        return None
    assert chat.grade is not None
    return _CHAT_PHRASE[(assessment.mood, chat.grade)]


def _audio_phrase(assessment: _Assessment) -> str | None:
    audio = assessment.audio
    if not audio.at_least("B"):
        return None
    if assessment.event_kind is not None:
        return _AUDIO_EVENT_PHRASE[assessment.event_kind]
    if assessment.loudest_stream:
        return "the stream hit its loudest point"
    return "the audio got really loud" if audio.grade == "A" else "the audio got loud"


def _compose_reason(assessment: _Assessment) -> str:
    """One plain sentence about the strong signals; no number (the details hold those)."""
    chat = _chat_phrase(assessment)
    audio = _audio_phrase(assessment)
    if chat is not None and audio is not None:
        main: str | None = f"{chat} while {audio}"
    else:
        main = chat or audio
    if main is None:
        mild_chat = assessment.chat.grade == "C"
        mild_audio = assessment.audio.grade == "C"
        if mild_chat and mild_audio:
            main = "chat and audio picked up a little"
        elif mild_chat:
            main = "chat picked up a little"
        elif mild_audio:
            main = "the audio got a little louder"
    clips = assessment.clips
    clips_phrase = _CLIPS_PHRASE.get(clips.grade) if clips.grade is not None else None
    if main is not None and clips_phrase is not None:
        return _capitalize(f"{main}, and {clips_phrase}")
    if main is not None:
        return _capitalize(main)
    if clips_phrase is not None:
        return _capitalize(clips_phrase)
    graded = (assessment.chat.grade, assessment.audio.grade, clips.grade)
    if all(grade is None for grade in graded):
        return "No chat, audio or viewer clips were measured for this moment"
    return "Nothing stood out much here"


def _compose_title(candidate: Candidate, assessment: _Assessment) -> str:
    chat_ok = assessment.chat.at_least("B")
    chat_big = assessment.chat.grade == "A"
    loud = assessment.audio.at_least("B")
    mood = assessment.mood if chat_ok else None
    evt = assessment.event_kind if loud else None

    # Vocal titles ("Laughter", "Shout", "Scream") need a detected audio event; plain loudness
    # is "Loud audio". Every claim needs that signal's grade to be A or B.
    if mood == "laugh":
        if evt == "laughter":
            return "Laughter & chat burst"
        if loud:
            return "Loud audio & laughing chat"
        return "Chat erupts laughing" if chat_big else "Laughing chat"
    if mood == "hype":
        if evt == "scream":
            return "Hype shout & chat surge"
        if loud:
            return "Loud audio & hype chat"
        return "Hype chat surge" if chat_big else "Hyped-up chat"
    if mood == "shock":
        if evt == "scream":
            return "Shocked shout & chat spike"
        if loud:
            return "Loud audio & shocked chat"
        return "Shocked chat reaction"

    if evt == "scream":
        return "Loud scream & chat spike" if chat_ok else "Loud scream moment"
    if evt == "laughter":
        return "Big laugh & chat spike" if chat_ok else "Big laugh moment"
    if evt == "cheer":
        return "Cheering & chat surge" if chat_ok else "Cheering moment"

    if chat_ok and loud:
        return "Loud audio & chat spike"
    if chat_ok:
        return "Big chat spike" if chat_big else "Chat surge"
    if loud:
        if assessment.loudest_stream:
            return "Loudest moment of stream"
        return (
            "Loud moment with viewer clips" if candidate.n_viewer_clips > 0 else "Loud audio spike"
        )
    if assessment.clips.grade == "A":
        return "Popular viewer clip"
    if assessment.clips.grade in ("B", "C"):
        return "Viewer-clipped moment"
    mild_chat = assessment.chat.grade == "C"
    mild_audio = assessment.audio.grade == "C"
    if mild_chat and mild_audio:
        return "Small chat & audio bump"
    if mild_chat:
        return "Small chat bump"
    if mild_audio:
        return "Small loudness bump"
    return "Quiet stream moment"


def _reaction_words(category: str | None) -> str | None:
    return next((words for cat, _, _, words in _REACTION_SPECS if cat == category), None)


# --- Speech pauses ------------------------------------------------------------------------------


def _pause_state_from_flags(start_snapped: bool, end_snapped: bool) -> str | None:
    if start_snapped and end_snapped:
        return "both"
    if start_snapped:
        return "start"
    if end_snapped:
        return "end"
    return None


def _edge_is_muted(edge_s: float, index: _FeatureIndex | None) -> bool:
    if index is None:
        return False
    hits = np.flatnonzero((index.starts <= edge_s) & (edge_s < index.ends))
    return bool(hits.size > 0 and not index.unmuted[int(hits[0])])


def _detect_pause_alignment(
    wav_path: Path,
    start_s: float,
    end_s: float,
    *,
    duration_s: float,
    params: PauseSnapParams,
    index: _FeatureIndex | None,
) -> str | None:
    start_aligned = not _edge_is_muted(start_s, index) and _edge_on_pause(
        wav_path, start_s, duration_s, params
    )
    end_aligned = not _edge_is_muted(end_s, index) and _edge_on_pause(
        wav_path, end_s, duration_s, params
    )
    return _pause_state_from_flags(start_aligned, end_aligned)


def _edge_on_pause(
    wav_path: Path,
    edge_s: float,
    duration_s: float,
    params: PauseSnapParams,
) -> bool:
    # Check both the snap search radius (`max_shift_s + min_pause_s`, matching
    # `snap_interval_to_wav`) and a narrower ±1 s window so both long pauses and short speech
    # bursts adjacent to the boundary are recognized, while completely silent stretches are never
    # reported as speech pauses.
    wide_pad = params.max_shift_s + params.min_pause_s
    radii = (
        (wide_pad,)
        if wide_pad <= _PAUSE_NARROW_HALF_WINDOW_S
        else (
            wide_pad,
            _PAUSE_NARROW_HALF_WINDOW_S,
        )
    )
    for pad in radii:
        lo = max(0.0, edge_s - pad)
        hi = min(duration_s, edge_s + pad)
        if hi - lo < params.min_pause_s:
            continue
        pauses = find_pauses_in_wav(wav_path, lo, hi, params=params)
        if any(
            (p_start - _PAUSE_EDGE_TOLERANCE_S <= edge_s <= p_end + _PAUSE_EDGE_TOLERANCE_S)
            and not (p_start <= lo + 0.02 and p_end >= hi - 0.02)
            for p_start, p_end in pauses
        ):
            return True
    return False


# --- Small helpers ------------------------------------------------------------------------------


def _format_multiplier(ratio: float) -> str:
    if ratio >= 2.5:
        return f"{round(ratio)}\u00d7"
    return f"{ratio:.1f}\u00d7"


def _capitalize(text: str) -> str:
    return text[0].upper() + text[1:] if text else text


def _finite_mean(values: _FloatArray) -> float:
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return 0.0
    return float(np.mean(finite))


def _max_finite(values: _FloatArray) -> float | None:
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return None
    val = float(np.max(finite))
    return val if math.isfinite(val) else None


def _rounded_peak(values: _FloatArray | None, mask: _BoolArray) -> float | None:
    """The largest finite value under `mask`, rounded as the grades and details use it."""
    if values is None:
        return None
    peak = _max_finite(values[mask])
    return None if peak is None else round(peak, _STRENGTH_DECIMALS_GRADED)


def _peak_with_index(
    values: _FloatArray | None, mask: _BoolArray
) -> tuple[float | None, int | None]:
    """The largest finite value under `mask` and its window index (first on a tie)."""
    if values is None:
        return None, None
    candidates = np.flatnonzero(mask & np.isfinite(values))
    if candidates.size == 0:
        return None, None
    best = int(candidates[int(np.argmax(values[candidates]))])
    return float(values[best]), best


__all__ = [
    "ALLOWED_FEATURE_COLUMNS",
    "AUDIO_EVENT_POINTS",
    "CLIP_KNOTS",
    "CLIP_POINTS",
    "GRADE_FLOORS",
    "GRADE_WEIGHTS",
    "SILENT_AUDIO_FRAC",
    "Z_KNOTS",
    "Z_POINTS",
    "candidate_stats",
    "clip_points",
    "display_score_for",
    "explain_candidates",
    "grade_for_points",
    "z_points",
]
