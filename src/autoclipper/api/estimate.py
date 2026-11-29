"""How far along a pipeline analysis job is, and how long it has left (api-contract.md § 3.4, #262).

The six analysis stages differ a lot in length: downloading a VOD's audio takes about 90 s per
VOD-hour, scoring it about a second. So each stage has an expected duration, a fixed part plus a
part per hour, from measured runs: the 25-VOD pilot ingest (docs/data/pilot-report.md § 9, 103
VOD-hours) for the four ingest stages and the analyze profile of #252 for features and ranking.
The ingest stages and the features scale with the whole VOD even for a job with a range (#265):
ingest downloads and caches all of it, and the features cover the whole stream so that its
z-scores and ``activity`` describe all of it. Only the ranking scales with the part the job
analyzes (its range, else the whole VOD), and it takes about a second whatever the length, so a
range barely changes the estimate. A stage the data directory already holds (its catalog row is
done, so ingest will pass over it) is expected to take no time.

While the job runs, `JobEstimate` refines that plan:

- A stage that has begun means every earlier stage is done, however long it was expected to take.
- The finished downloads' actual time against their expected time gives a speed factor (a slow
  connection makes every download slow), applied to the downloads still ahead. Only the clip,
  chat and audio downloads (`DOWNLOAD_STAGES`) set it and follow it. ``resolving_vod`` is a few
  API calls (an FFprobe for a local file), so its time is latency rather than bandwidth; the
  features and ranking run on this machine; and a job with its own video file converts its
  audio here instead of downloading it. Those keep their expected time. Only stages that ran
  count, each against its full expected time: a stage over in under `PASSED_OVER_S` was served
  from the cache and says nothing about speed. It is used once at least `MIN_MEASURED_S` of
  expected work has run, and clamped to `SPEED_RANGE`.
- In the current stage, a measured ``stage_fraction`` projects the stage's total length.
  Without one, the stage's time left is its expected length minus the time it has run, but a
  stage still running is assumed to need at least `MIN_LEFT_SHARE` of its expected length
  more, plus `OVERRUN_FACTOR` of any time it has run past that length. So the countdown is
  exact for most of a stage on schedule, and an overrunning stage makes the estimate grow
  instead of claiming the stage is about to end; it never jumps.

The overall fraction is the share of the job's expected total time that has passed: elapsed /
(elapsed + time left). It never moves backwards and stays below 1 while the job runs (the job's
``progress`` is ``null`` once it's done). There is no estimate (``null``) until the VOD's length is
known.
"""

import itertools
from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from typing import Final

from autoclipper.api.mock import JOB_STAGES
from autoclipper.ingest.catalog import CatalogEntry
from autoclipper.ingest.vod import LOCAL_FILE_TOOL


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
    # 784 s, chat 2,999 s, audio download 8,811 s and WAV normalization 539 s for 103.44 h.
    "resolving_vod": StageCost(2.0, 0.0),
    "fetching_clips": StageCost(2.0, 7.6),
    "downloading_chat": StageCost(2.0, 29.0),
    "downloading_audio": StageCost(2.0, 90.4),  # download 85.2 s/h + normalization 5.2 s/h
    # #252's profile: windows and chat and audio features about 0.9 s per VOD-hour, scoring to
    # activity under 1 s whatever the length.
    "computing_features": StageCost(1.0, 1.0),
    "ranking": StageCost(1.0, 0.0),
}
"""Expected duration of each analysis stage, in `JOB_STAGES` order."""

LOCAL_AUDIO_COST: Final = StageCost(1.0, 5.2)
"""``downloading_audio`` for a job with its own video file: only the WAV conversion runs."""

MIN_MEASURED_S: Final = 10.0
"""Expected seconds of finished work before their actual time adjusts the rest."""

SPEED_RANGE: Final = (0.2, 5.0)
"""Bounds of the speed factor (actual / expected time of the finished stages)."""

PASSED_OVER_S: Final = 1.0
"""A finished stage shorter than this was passed over (served from the cache), not run."""

MIN_LEFT_SHARE: Final = 0.1
"""A running stage is assumed to need at least this share of its expected length more.

The downloads' real length varies (the speed factor comes from other stages), so a stage that
reaches its expected end may well have a while to go. Without this floor the fraction would race
to about 0.98 while a long download overruns."""

OVERRUN_FACTOR: Final = 0.5
"""A stage past its expected length is assumed to need this share of its overrun more."""

MAX_RUNNING_FRACTION: Final = 0.99
"""The highest overall fraction a running job reports; 1 means done."""

_MIN_STAGE_FRACTION: Final = 0.02
"""A measured stage fraction below this is too small to project the stage's length from."""

_STAGE_NAMES: Final = tuple(name for name, _ in JOB_STAGES)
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

DOWNLOAD_STAGES: Final = frozenset({"fetching_clips", "downloading_chat", "downloading_audio"})
"""The stages that wait on the connection: they set the speed factor and follow it."""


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
    removed, and the speed factor absorbs that.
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
        stages.add(stage)
    return frozenset(stages)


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
    """

    started: float
    vod_s: float | None = None
    range_start_s: float | None = None
    range_end_s: float | None = None
    cached: Collection[str] = frozenset()
    local_audio: bool = False
    # When each stage that has begun began, by 0-based stage index, in order.
    _began: dict[int, float] = field(default_factory=dict, init=False)
    _last_fraction: float = field(default=0.0, init=False)

    def __post_init__(self) -> None:
        self._began[0] = self.started

    def stage_began(self, stage: str, now: float) -> None:
        """Note that `stage` began at `now`; every earlier stage is then done."""
        index = _STAGE_NAMES.index(stage)
        if index > max(self._began):
            self._began[index] = now

    def estimate(
        self, now: float, stage_fraction: float | None = None
    ) -> tuple[float | None, float | None]:
        """``(overall_fraction, eta_s)`` at `now`, rounded; ``(None, None)`` without a basis.

        Args:
            now: The current time.
            stage_fraction: The current stage's measured fraction, if any.
        """
        if self.vod_s is None or self.vod_s <= 0:
            return None, None
        speed = self._speed()
        downloads = self._download_stages()
        # Each stage's expected seconds, the downloads' at the measured speed.
        expected = [
            seconds * (speed if name in downloads else 1.0)
            for name, seconds in zip(_STAGE_NAMES, self._expected(uncached=False), strict=True)
        ]
        current = max(self._began)
        elapsed = max(now - self.started, 0.0)
        in_stage = max(now - self._began[current], 0.0)
        if stage_fraction is not None and stage_fraction >= _MIN_STAGE_FRACTION:
            stage_left = in_stage * (1.0 - stage_fraction) / stage_fraction
        else:
            stage_s = expected[current]
            overrun_s = max(in_stage - stage_s, 0.0)
            floor_s = MIN_LEFT_SHARE * stage_s + OVERRUN_FACTOR * overrun_s
            stage_left = max(stage_s - in_stage, floor_s)
        left = stage_left + sum(expected[current + 1 :])
        total = elapsed + left
        fraction = elapsed / total if total > 0 else 0.0
        self._last_fraction = max(self._last_fraction, min(fraction, MAX_RUNNING_FRACTION))
        return round(self._last_fraction, 3), round(left, 1)

    def _expected(self, *, uncached: bool) -> list[float]:
        """Each stage's expected seconds; cached ones 0 unless `uncached`."""
        assert self.vod_s is not None
        vod_hours = self.vod_s / 3600.0
        # A range past the VOD's end leaves nothing; the job fails `invalid_range` (§ 3.5).
        span_s = analyzed_span_s(self.vod_s, self.range_start_s, self.range_end_s) or 0.0
        costs = dict(STAGE_COSTS)
        if self.local_audio:
            costs["downloading_audio"] = LOCAL_AUDIO_COST
        return [
            0.0
            if name in self.cached and not uncached
            else costs[name].seconds(vod_hours if name in WHOLE_VOD_STAGES else span_s / 3600.0)
            for name in _STAGE_NAMES
        ]

    def _download_stages(self) -> frozenset[str]:
        """The stages that set and follow the speed factor (`DOWNLOAD_STAGES`).

        A job with its own video file converts its audio on this machine instead.
        """
        return DOWNLOAD_STAGES - {"downloading_audio"} if self.local_audio else DOWNLOAD_STAGES

    def _speed(self) -> float:
        """Actual over expected time of the finished downloads that ran, clamped.

        1 until at least `MIN_MEASURED_S` of expected work has been measured.
        """
        full = self._expected(uncached=True)
        downloads = self._download_stages()
        starts = sorted(self._began.items())
        expected_s = actual_s = 0.0
        # From one recorded begin to the next: the stages in between were passed over unseen.
        for (index, began), (following, ended) in itertools.pairwise(starts):
            ran = all(name in downloads for name in _STAGE_NAMES[index:following])
            if ran and ended - began >= PASSED_OVER_S:
                expected_s += sum(full[index:following])
                actual_s += ended - began
        if expected_s < MIN_MEASURED_S:
            return 1.0
        low, high = SPEED_RANGE
        return min(max(actual_s / expected_s, low), high)
