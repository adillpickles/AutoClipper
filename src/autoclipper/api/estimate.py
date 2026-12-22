"""How far along a pipeline analysis job is, and how long it has left (api-contract.md § 3.4).

The six analysis stages differ a lot in length: downloading a VOD's chat takes over a minute
per VOD-hour, scoring it about a second. So each stage has an expected duration, a fixed part plus a
part per hour, from measured runs: the 25-VOD pilot ingest (docs/data/pilot-report.md § 9, 103
VOD-hours) for the clips, timed downloads of eight fragments at once for the audio, the
single-thread chat download of #240 for the chat, and the analyze profile of #252 for features and
ranking. The ingest stages and the features scale
with the whole VOD even for a job with a range (#265): ingest downloads and caches all of it,
and the features cover the whole stream so that its z-scores and ``activity`` describe all of
it. Only the ranking scales with the part the job analyzes (its range, else the whole VOD), and
it takes about a second whatever the length, so a range barely changes the estimate. A stage
the data directory already holds (its catalog row is done, so ingest will pass over it) is
expected to take no time.

While the job runs, `JobEstimate` refines that plan (#262, #287):

- A stage that has begun means every earlier stage is done, however long it was expected to take.
- A stage that measures its progress (the audio download and, from #333, the chat download
  report their ``stage_fraction``, `stage_progress`) projects its own time left from the speed
  measured since its first report, with the plan counted as if `PRIOR_WEIGHT` of the stage
  had already been measured going at the planned speed: seconds per unit of fraction =
  (seconds measured + `PRIOR_WEIGHT` x planned seconds) / (fraction moved + `PRIOR_WEIGHT`).
  So the estimate starts at the plan and moves to the measurement as the download goes
  (halfway at 10 % done) instead of jumping when it starts, and a noisy first few seconds
  can't swing it far. The speed is measured from the first report, so the time spent opening
  the download and the part a resumed download already had don't skew it. Only the stage's
  measured part goes at that speed (`MEASURED_SHARES`: the
  audio stage's download, not the check and WAV conversion after it, and the chat stage's
  comment download, not the commenter lookup and writing after it; those run at their
  planned speed).
- One stage's speed says nothing about another's: the clips are a few API pages, the chat is
  bound by its message count and the audio by the connection. So the stages ahead keep their
  planned length until they run. (Before #287 the clips' and chat's speed scaled the audio's
  plan, which made a busy chat add many minutes to a fast audio download.)
- A Twitch VOD's audio downloads while its chat does (`autoclipper.ingest.vod`). So until the
  audio stage begins, only the part of its plan that would outlast the chat counts.
- A stage without a measurement counts down to its planned end, but a stage still running is
  assumed to need at least `MIN_LEFT_SHARE` of its planned length more, plus `OVERRUN_FACTOR`
  of any time it has run past it, so an overrunning stage makes the estimate grow without
  jumping. A projection from a measurement past its end is treated the same way.
- A download whose reports stop has stalled (the connection is down), and time that passes then
  is no progress: the estimate stands where it was, bar and time left, until the next report.
  Reports are expected about every `REPORT_STEP` of the stage, so `STALL_STEPS` times that
  without one (at least `STALL_MIN_S`) is a stall. A stall longer than the time left, and than
  `UNKNOWN_SLACK_S`, leaves the time left unknown. Once the measured part is over there is
  nothing to report, so nothing stalls. A YouTube video's audio is checked and converted before
  its picture downloads; that reports nothing either, so its planned time isn't a stall.
- Past `UNKNOWN_FACTOR` times its planned length (and at least `UNKNOWN_SLACK_S` over it), the
  estimate says it doesn't know: ``eta_s`` is None, and ``overall_fraction`` holds its last
  value. An absent estimate is better than a confident wrong one.

The overall fraction is the share of the job's expected total time that has passed: elapsed /
(elapsed + time left). It never moves backwards and stays below 1 while the job runs (the job's
``progress`` is ``null`` once it's done). There is no estimate (``null``) until the VOD's length is
known.
"""

from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from typing import Final

from autoclipper.analyze import (
    AUDIO_CHECK_PER_HOUR_S,
    AUDIO_DOWNLOAD_PER_HOUR_S,
    AUDIO_DOWNLOAD_SHARE,
    CHAT_DOWNLOAD_SHARE,
    YOUTUBE_DOWNLOAD_SHARE,
)
from autoclipper.api.mock import JOB_STAGES
from autoclipper.ingest.catalog import CatalogEntry
from autoclipper.ingest.vod import LOCAL_FILE_TOOL
from autoclipper.ingest.youtube import AUDIO_SHARE as YOUTUBE_AUDIO_SHARE
from autoclipper.schemas import is_youtube_video_id


@dataclass(frozen=True, slots=True)
class StageCost:
    """A stage's expected duration: `fixed_s` plus `per_hour_s` per hour of VOD it processes."""

    fixed_s: float
    per_hour_s: float

    def seconds(self, hours: float) -> float:
        """The expected duration for `hours` of VOD."""
        return self.fixed_s + self.per_hour_s * hours


STAGE_COSTS: Final[Mapping[str, StageCost]] = {
    # Pilot ingest (pilot-report.md § 9): metadata and token 39 s for 25 VODs; clip snapshots
    # 784 s and audio download 8,811 s for 103.44 h.
    "resolving_vod": StageCost(2.0, 0.0),
    "fetching_clips": StageCost(2.0, 7.6),
    # The chat downloads in one thread since #240, bound by its message count (about 256
    # messages a second; 76 s per VOD-hour on the demo VOD measured there). A busy chat takes
    # longer; the pilot's 29 s per hour was four threads, which lost messages.
    "downloading_chat": StageCost(2.0, 76.0),
    # Download, then checking and converting the file (`autoclipper.analyze`'s
    # `AUDIO_DOWNLOAD_PER_HOUR_S`, `AUDIO_CHECK_PER_HOUR_S` and `AUDIO_DOWNLOAD_SHARE`).
    "downloading_audio": StageCost(2.0, AUDIO_DOWNLOAD_PER_HOUR_S + AUDIO_CHECK_PER_HOUR_S),
    # #252's profile: windows and chat and audio features about 0.9 s per VOD-hour, scoring to
    # activity under 1 s whatever the length.
    "computing_features": StageCost(1.0, 1.0),
    "ranking": StageCost(1.0, 0.0),
}
"""Expected duration of each analysis stage, in `JOB_STAGES` order."""

LOCAL_AUDIO_COST: Final = StageCost(1.0, 5.2)
"""``downloading_audio`` for a job with its own video file: only the WAV conversion runs."""

YOUTUBE_DOWNLOAD_COST: Final = StageCost(5.0, 240.0)
"""``downloading_audio`` for a YouTube video (#376): its audio, then its picture (up to 1080p),
joined. A guess of a few minutes per video-hour; the measured download speed takes over."""

YOUTUBE_SKIPPED_STAGES: Final = frozenset({"fetching_clips"})
"""The stages a YouTube video passes straight over: it has no viewer clips. Its chat replay is
downloaded when the video has one (standard chat cost; an ``unavailable`` catalog row counts as
cached), and its picture is downloaded in ``downloading_audio``."""

PRIOR_WEIGHT: Final = 0.1
"""The share of a measured stage the plan counts as, as if measured at the planned speed."""

MEASURED_SHARES: Final[Mapping[str, float]] = {
    "downloading_chat": CHAT_DOWNLOAD_SHARE,
    "downloading_audio": AUDIO_DOWNLOAD_SHARE,
}
"""The part of a stage its reported fraction measures (1 when a stage isn't listed): the audio
stage reports its download, which ends at this fraction; checking and converting the file is
the rest (a YouTube video's downloads end at `YOUTUBE_DOWNLOAD_SHARE`). The chat stage reports
its comment download (#333); looking up the commenters and writing the file is the rest."""

MIN_LEFT_SHARE: Final = 0.1
"""Work still running is assumed to need at least this share of its expected length more.

A download's real length varies, so a stage that reaches its planned end may well have a while
to go. Without this floor the fraction would race to about 0.98 while a long download
overruns."""

OVERRUN_FACTOR: Final = 0.5
"""Work past its expected length is assumed to need this share of its overrun more."""

UNKNOWN_FACTOR: Final = 2.0
"""Work that has run this many times its expected length leaves the estimate unknown ..."""

UNKNOWN_SLACK_S: Final = 60.0
"""... once it is also at least this many seconds over it (short stages vary a lot)."""

REPORT_STEP: Final = 0.01
"""The share of a stage that passes, at most, between two reports of a running download: the
chat tool counts in whole percents, and the others report more often."""

STALL_STEPS: Final = 3.0
STALL_MIN_S: Final = 5.0
"""A download has stalled after this many `REPORT_STEP` at its measured speed without a report,
and at least this many seconds."""

MAX_RUNNING_FRACTION: Final = 0.99
"""The highest overall fraction a running job reports; 1 means done."""

_STAGE_NAMES: Final = tuple(name for name, _ in JOB_STAGES)
_CHAT: Final = _STAGE_NAMES.index("downloading_chat")
_AUDIO: Final = _STAGE_NAMES.index("downloading_audio")
_STEP_STAGES: Final = {
    "vod_meta": "resolving_vod",
    "clips": "fetching_clips",
    "chat": "downloading_chat",
    "audio": "downloading_audio",
}
"""The analysis stage of each ingest step (catalog ``object_type``)."""

INGEST_STAGES: Final = frozenset(_STEP_STAGES.values())
"""The stages that ingest the VOD."""

WHOLE_VOD_STAGES: Final = INGEST_STAGES | {"computing_features"}
"""The stages that process the whole VOD whatever the job's range (#265); the rest, its range."""


def analyzed_span_s(
    duration_s: float | None, range_start_s: float | None, range_end_s: float | None
) -> float | None:
    """Seconds of the VOD a job analyzes: its range clamped to the VOD, else the whole VOD.

    None when the VOD's length isn't known or the range leaves nothing of it.
    """
    if duration_s is None or duration_s <= 0:
        return None
    start = max(range_start_s or 0.0, 0.0)
    end = duration_s if range_end_s is None else min(range_end_s, duration_s)
    span = end - start
    return span if span > 0 else None


def cached_stages(
    catalog: Mapping[tuple[str, str], CatalogEntry], video_id: str, *, local_audio: bool
) -> frozenset[str]:
    """The stages ingest will pass over for `video_id`, judged from its catalog rows.

    A step recorded ``ok`` or ``unavailable`` is skipped by the next run (`ingest_vod`), except
    audio from the other kind of source (a downloaded WAV for a job with its own file, or the
    other way round), which is made again. A guess: ingest also redoes a step whose output was
    removed, and the estimate then follows the stage as it runs.
    """
    stages: set[str] = set()
    for step, stage in _STEP_STAGES.items():
        entry = catalog.get((step, video_id))
        if entry is None or entry.status == "failed":
            continue
        if (
            step == "audio"
            and entry.status == "ok"
            and (entry.tool == LOCAL_FILE_TOOL) != (local_audio)
        ):
            continue
        if step == "audio" and not local_audio and is_youtube_video_id(video_id):
            # A YouTube video's download stage is its audio and then its picture (#376): kept
            # audio whose picture still has to download (a retry after it failed) isn't done.
            video = catalog.get(("video", video_id))
            if video is None or video.status != "ok":
                continue
        stages.add(stage)
    return frozenset(stages)


def time_left_s(expected_s: float, ran_s: float) -> float | None:
    """Seconds left of work expected to take `expected_s` that has run for `ran_s`.

    The plan's remainder, but at least `MIN_LEFT_SHARE` of the expected length plus
    `OVERRUN_FACTOR` of any overrun; None once the work has run past `UNKNOWN_FACTOR` times
    its expected length and `UNKNOWN_SLACK_S` over it.
    """
    overrun_s = max(ran_s - expected_s, 0.0)
    if overrun_s > max((UNKNOWN_FACTOR - 1.0) * expected_s, UNKNOWN_SLACK_S):
        return None
    return max(expected_s - ran_s, MIN_LEFT_SHARE * expected_s + OVERRUN_FACTOR * overrun_s)


@dataclass(slots=True)
class _Measured:
    """A stage's reported fractions: the first one, and the latest (time, fraction)."""

    first_at: float
    first: float
    last_at: float
    last: float


def _per_unit_s(measured: _Measured, planned_s: float) -> float:
    """Seconds the whole stage takes at the measured speed, blended with its plan."""
    moved = max(measured.last - measured.first, 0.0)
    measured_s = max(measured.last_at - measured.first_at, 0.0)
    return (measured_s + PRIOR_WEIGHT * planned_s) / (moved + PRIOR_WEIGHT)


@dataclass(slots=True)
class JobEstimate:
    """One running job's stages as they begin, and its estimate from them.

    Times are seconds on a monotonic clock. Not thread-safe: the service calls it with its
    lock held.

    Args:
        started: When the job began running.
        vod_s: The whole VOD's length, None until known; ingest and the features scale with it.
        range_start_s: The job's range (``JobOptions``), if any; the ranking scales with the
            part of the VOD it leaves (`analyzed_span_s`).
        range_end_s: See `range_start_s`.
        cached: Stages ingest will pass over (`cached_stages`).
        local_audio: Whether the job converts its own video file's audio instead of downloading.
        youtube: Whether the job is a YouTube video (#376) the analysis downloads whole.
    """

    started: float
    vod_s: float | None = None
    range_start_s: float | None = None
    range_end_s: float | None = None
    cached: Collection[str] = frozenset()
    local_audio: bool = False
    youtube: bool = False
    # When each stage that has begun began, by 0-based stage index, in order.
    _began: dict[int, float] = field(default_factory=dict, init=False)
    # The current stage's reported fractions, if it reports any.
    _measured: _Measured | None = field(default=None, init=False)
    _last_fraction: float | None = field(default=None, init=False)

    def __post_init__(self) -> None:
        self._began[0] = self.started

    @property
    def current_stage(self) -> str:
        """The stage the job is in: the last one that has begun."""
        return _STAGE_NAMES[max(self._began)]

    def stage_began(self, stage: str, now: float) -> None:
        """Note that `stage` began at `now`; every earlier stage is then done."""
        index = _STAGE_NAMES.index(stage)
        if index > max(self._began):
            self._began[index] = now
            self._measured = None

    def stage_progress(self, stage: str, fraction: float, now: float) -> None:
        """Note that `stage` reported `fraction` (0-1) done at `now`.

        Ignored unless `stage` is the current stage, and when it repeats the last fraction (the
        countdown runs from the last time the work moved). A fraction lower than the last one
        starts the measurement again (the work restarted).
        """
        if stage != self.current_stage:
            return
        fraction = min(max(fraction, 0.0), 1.0)
        measured = self._measured
        if measured is None or fraction < measured.last:
            self._measured = _Measured(now, fraction, now, fraction)
        elif fraction > measured.last:
            measured.last_at, measured.last = now, fraction

    def estimate(self, now: float) -> tuple[float | None, float | None]:
        """``(overall_fraction, eta_s)`` at `now`, rounded; Nones without a basis.

        ``eta_s`` is None while the current stage has overrun so far that its end can't be
        told (`time_left_s`); the fraction then holds the last value it had.
        """
        if self.vod_s is None or self.vod_s <= 0:
            return None, None
        expected = self._expected()
        current = max(self._began)
        stalled_s = self._stalled_s(expected[current], now)
        now -= stalled_s  # a stalled download holds the estimate where it was
        stage_left = self._stage_left(expected[current], now - self._began[current], now)
        if stage_left is None or stalled_s > max(stage_left, UNKNOWN_SLACK_S):
            fraction = self._last_fraction
            return (None if fraction is None else round(fraction, 3)), None
        if self._audio_overlaps_chat() and current <= _CHAT:
            chat_left = stage_left if current == _CHAT else expected[_CHAT]
            audio_ran = now - self._began[_CHAT] if current == _CHAT else 0.0
            expected[_AUDIO] = max(expected[_AUDIO] - audio_ran - chat_left, 0.0)
        left = stage_left + sum(expected[current + 1 :])
        elapsed = max(now - self.started, 0.0)
        total = elapsed + left
        fraction = min(elapsed / total if total > 0 else 0.0, MAX_RUNNING_FRACTION)
        if self._last_fraction is None or fraction > self._last_fraction:
            self._last_fraction = fraction
        return round(self._last_fraction, 3), float(round(left))

    def _audio_overlaps_chat(self) -> bool:
        """Whether the audio downloads while the chat does.

        A nearly full drive still makes them run one by one; that shows once the audio's stage
        begins.
        """
        return not (
            self.local_audio
            or self.youtube
            or "downloading_chat" in self.cached
            or "downloading_audio" in self.cached
        )

    def _measured_share(self) -> float:
        """The part of the current stage its reported fraction measures (`MEASURED_SHARES`)."""
        if self.youtube and self.current_stage == "downloading_audio":
            return YOUTUBE_DOWNLOAD_SHARE
        return MEASURED_SHARES.get(self.current_stage, 1.0)

    def _stalled_s(self, planned_s: float, now: float) -> float:
        """How long the current stage's download has been without a report it should have made."""
        measured = self._measured
        if measured is None or self._measured_share() - measured.last <= REPORT_STEP:
            return 0.0
        due_s = max(STALL_STEPS * REPORT_STEP * _per_unit_s(measured, planned_s), STALL_MIN_S)
        audio_end = YOUTUBE_AUDIO_SHARE * YOUTUBE_DOWNLOAD_SHARE
        if self.youtube and self.vod_s and abs(measured.last - audio_end) < REPORT_STEP / 10:
            due_s += AUDIO_CHECK_PER_HOUR_S * self.vod_s / 3600.0
        return max(now - measured.last_at - due_s, 0.0)

    def _stage_left(self, planned_s: float, in_stage_s: float, now: float) -> float | None:
        """Seconds left of the current stage, planned `planned_s`, running for `in_stage_s`."""
        measured = self._measured
        if measured is None:
            return time_left_s(planned_s, max(in_stage_s, 0.0))
        share = self._measured_share()
        # The measured part at the measured speed, the rest of the stage at the planned one.
        per_unit_s = _per_unit_s(measured, planned_s)
        projected_s = max(share - measured.last, 0.0) * per_unit_s + (1.0 - share) * planned_s
        # Counted down from the last report, with the same floor and limit as a plan.
        return time_left_s(projected_s, max(now - measured.last_at, 0.0))

    def _expected(self) -> list[float]:
        """Each stage's expected seconds, cached ones 0."""
        assert self.vod_s is not None
        vod_hours = self.vod_s / 3600.0
        # A range past the VOD's end leaves nothing; the job fails `invalid_range` (§ 3.5).
        span_s = analyzed_span_s(self.vod_s, self.range_start_s, self.range_end_s) or 0.0
        costs = dict(STAGE_COSTS)
        if self.local_audio:
            costs["downloading_audio"] = LOCAL_AUDIO_COST
        elif self.youtube:
            costs["downloading_audio"] = YOUTUBE_DOWNLOAD_COST
        return [
            0.0
            if name in self.cached or (self.youtube and name in YOUTUBE_SKIPPED_STAGES)
            else costs[name].seconds(vod_hours if name in WHOLE_VOD_STAGES else span_s / 3600.0)
            for name in _STAGE_NAMES
        ]
