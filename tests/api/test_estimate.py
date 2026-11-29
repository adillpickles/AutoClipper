"""Tests for the pipeline jobs' progress estimate (`autoclipper.api.estimate`, #262)."""

from collections.abc import Sequence
from datetime import UTC, datetime

import pytest

from autoclipper.api import mock
from autoclipper.api.estimate import (
    DOWNLOAD_STAGES,
    LOCAL_AUDIO_COST,
    MAX_RUNNING_FRACTION,
    MIN_LEFT_SHARE,
    MIN_MEASURED_S,
    OVERRUN_FACTOR,
    STAGE_COSTS,
    WHOLE_VOD_STAGES,
    JobEstimate,
    analyzed_span_s,
    cached_stages,
)
from autoclipper.ingest.catalog import CatalogEntry
from autoclipper.ingest.vod import LOCAL_FILE_TOOL

HOUR = 3600.0
NOW = datetime(2026, 11, 28, 12, 0, tzinfo=UTC)
STAGES = [name for name, _ in mock.JOB_STAGES]


def expected_total(hours: float, *, skip: tuple[str, ...] = ()) -> float:
    return sum(cost.seconds(hours) for name, cost in STAGE_COSTS.items() if name not in skip)


def seconds(names: Sequence[str], hours: float = 1.0) -> float:
    return sum(STAGE_COSTS[name].seconds(hours) for name in names)


def test_every_analysis_stage_has_an_expected_duration_in_order() -> None:
    assert list(STAGE_COSTS) == STAGES
    # The downloads dominate, as in the pilot ingest: audio, then chat.
    per_hour = {name: cost.per_hour_s for name, cost in STAGE_COSTS.items()}
    assert max(per_hour, key=per_hour.__getitem__) == "downloading_audio"
    assert sorted(per_hour, key=per_hour.__getitem__)[-2] == "downloading_chat"


@pytest.mark.parametrize(
    ("duration_s", "start", "end", "span"),
    [
        (HOUR, None, None, HOUR),
        (HOUR, 600.0, 1800.0, 1200.0),
        (HOUR, 600.0, None, 3000.0),
        (HOUR, None, 9999.0, HOUR),  # the end is clamped to the VOD
        (HOUR, 3600.0, None, None),  # nothing left to analyze
        (None, None, None, None),
        (0.0, None, None, None),
    ],
)
def test_the_analyzed_span_is_the_range_within_the_vod(
    duration_s: float | None, start: float | None, end: float | None, span: float | None
) -> None:
    assert analyzed_span_s(duration_s, start, end) == span


def test_without_the_length_there_is_no_estimate() -> None:
    estimate = JobEstimate(started=0.0)
    estimate.stage_began("fetching_clips", 1.0)

    assert estimate.estimate(5.0) == (None, None)


def test_a_fresh_job_expects_every_stage_scaled_by_its_length() -> None:
    one_hour = JobEstimate(started=0.0, vod_s=HOUR)
    two_hours = JobEstimate(started=0.0, vod_s=2 * HOUR)

    assert one_hour.estimate(0.0) == (0.0, round(expected_total(1.0), 1))
    assert two_hours.estimate(0.0) == (0.0, round(expected_total(2.0), 1))


def test_a_range_scales_only_the_ranking() -> None:
    """Ingest and the features cover the whole VOD even for a ranged job (#265)."""
    ranged = JobEstimate(started=0.0, vod_s=2 * HOUR, range_start_s=600.0, range_end_s=2400.0)

    assert set(STAGES[:5]) == WHOLE_VOD_STAGES
    whole_vod = seconds(STAGES[:5], 2.0)
    assert ranged.estimate(0.0) == (0.0, round(whole_vod + seconds(["ranking"], 0.5), 1))
    # A range past the VOD's end leaves nothing to rank: only the ranking's fixed part.
    past = JobEstimate(started=0.0, vod_s=HOUR, range_start_s=HOUR + 60.0)
    assert past.estimate(0.0)[1] == round(seconds(STAGES[:5]) + STAGE_COSTS["ranking"].fixed_s, 1)


def test_cached_stages_and_a_local_file_expect_less() -> None:
    cached = JobEstimate(started=0.0, vod_s=HOUR, cached={"downloading_chat", "fetching_clips"})
    local = JobEstimate(started=0.0, vod_s=HOUR, local_audio=True)

    assert cached.estimate(0.0)[1] == round(
        expected_total(1.0, skip=("downloading_chat", "fetching_clips")), 1
    )
    audio = STAGE_COSTS["downloading_audio"].seconds(1.0)
    assert local.estimate(0.0)[1] == round(
        expected_total(1.0) - audio + LOCAL_AUDIO_COST.seconds(1.0), 1
    )


def test_the_fraction_is_the_share_of_the_expected_time_passed() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("fetching_clips", 2.0)  # resolving took its expected 2 s

    fraction, eta = estimate.estimate(6.0)

    total = expected_total(1.0)
    assert eta == round(total - 6.0, 1)
    assert fraction == round(6.0 / total, 3)


def test_cached_stages_pass_over_instantly() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    before = estimate.estimate(0.5)[0]
    # Ingest found clips, chat and audio done and moved straight to the features.
    estimate.stage_began("computing_features", 0.6)

    fraction, eta = estimate.estimate(0.6)

    assert eta == round(sum(STAGE_COSTS[name].seconds(1.0) for name in STAGES[4:]), 1)
    assert fraction is not None
    assert before is not None
    assert fraction > before
    assert fraction > 0.1  # most of the expected work is behind it


def test_slow_downloads_slow_the_downloads_ahead_not_the_analysis() -> None:
    estimate = JobEstimate(started=0.0, vod_s=2 * HOUR)
    estimate.stage_began("fetching_clips", 2.0)  # resolving on schedule
    clips_s = seconds(["fetching_clips"], 2.0)
    assert clips_s >= MIN_MEASURED_S
    # The clips took twice their expected time: a slow connection.
    began_chat = 2.0 + 2 * clips_s
    estimate.stage_began("downloading_chat", began_chat)

    _, eta = estimate.estimate(began_chat)

    # Chat and audio are slow too; the features and ranking run on this machine.
    assert set(STAGES[1:4]) == DOWNLOAD_STAGES
    assert eta == round(2 * seconds(STAGES[2:4], 2.0) + seconds(STAGES[4:], 2.0), 1)


def test_resolving_the_vod_never_sets_the_download_speed() -> None:
    """Resolving is a few API calls (an FFprobe for a local file): latency, not bandwidth."""
    estimate = JobEstimate(started=0.0, vod_s=2 * HOUR)
    estimate.stage_began("fetching_clips", 8.0)  # four times its expected 2 s
    clips_s = seconds(["fetching_clips"], 2.0)
    estimate.stage_began("downloading_chat", 8.0 + clips_s)  # the clips on schedule

    _, eta = estimate.estimate(8.0 + clips_s)

    assert estimate._speed() == 1.0  # pyright: ignore[reportPrivateUsage]
    assert eta == round(seconds(STAGES[2:], 2.0), 1)
    # Nor does a stretch that includes it: resolving and the clips at twice their time, with
    # no callback for the clips.
    unseen = JobEstimate(started=0.0, vod_s=2 * HOUR)
    unseen.stage_began("downloading_chat", 2 * seconds(STAGES[:2], 2.0))
    assert unseen._speed() == 1.0  # pyright: ignore[reportPrivateUsage]


def test_a_local_files_audio_neither_follows_nor_sets_the_download_speed() -> None:
    """A job with its own video file converts its audio on this machine, like the features."""
    estimate = JobEstimate(started=0.0, vod_s=2 * HOUR, local_audio=True)
    estimate.stage_began("fetching_clips", 2.0)
    clips_s = seconds(["fetching_clips"], 2.0)
    began_chat = 2.0 + 2 * clips_s  # a slow connection
    estimate.stage_began("downloading_chat", began_chat)

    _, eta = estimate.estimate(began_chat)

    chat_s = seconds(["downloading_chat"], 2.0)
    local_s = LOCAL_AUDIO_COST.seconds(2.0)
    assert eta == round(2 * chat_s + local_s + seconds(STAGES[4:], 2.0), 1)
    # A slow conversion says nothing about the connection either.
    slow = JobEstimate(started=0.0, vod_s=2 * HOUR, cached=frozenset(STAGES[:3]), local_audio=True)
    assert local_s >= MIN_MEASURED_S
    slow.stage_began("downloading_audio", 0.5)
    slow.stage_began("computing_features", 0.5 + 10 * local_s)
    assert slow._speed() == 1.0  # pyright: ignore[reportPrivateUsage]


def test_the_analysis_stages_never_set_the_download_speed() -> None:
    estimate = JobEstimate(started=0.0, vod_s=10 * HOUR, cached=frozenset(STAGES[:4]))
    features_s = seconds(["computing_features"], 10.0)
    assert features_s >= MIN_MEASURED_S
    estimate.stage_began("computing_features", 0.5)  # ingest passed over everything
    # The features took ten times their expected time on a slow machine.
    began_ranking = 0.5 + 10 * features_s
    estimate.stage_began("ranking", began_ranking)

    _, eta = estimate.estimate(began_ranking)

    assert estimate._speed() == 1.0  # pyright: ignore[reportPrivateUsage]
    assert eta == round(seconds(["ranking"], 10.0), 1)


def test_stages_passed_over_unseen_count_with_the_stage_before_them() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("fetching_clips", 2.0)
    clips_and_chat = seconds(STAGES[1:3])
    assert clips_and_chat >= MIN_MEASURED_S
    # No callback for downloading_chat: clips and chat together took twice their time.
    began_audio = 2.0 + 2 * clips_and_chat
    estimate.stage_began("downloading_audio", began_audio)

    _, eta = estimate.estimate(began_audio)

    assert eta == round(2 * seconds(STAGES[3:4]) + seconds(STAGES[4:]), 1)


def test_a_stage_on_schedule_counts_down_until_its_last_tenth() -> None:
    """The ETA falls a second per second, then holds a tenth of the stage until it ends."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("downloading_audio", 0.0)  # earlier stages cached
    expected_audio = seconds(["downloading_audio"])
    rest = seconds(STAGES[4:])

    for share in (0.0, 0.5, 0.8, 1.0 - MIN_LEFT_SHARE):
        _, eta = estimate.estimate(share * expected_audio)
        assert eta == round((1.0 - share) * expected_audio + rest, 1)
    for share in (0.95, 1.0):
        _, eta = estimate.estimate(share * expected_audio)
        assert eta == round(MIN_LEFT_SHARE * expected_audio + rest, 1)


def test_an_overrunning_stage_keeps_the_eta_growing_and_the_fraction_below_one() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("downloading_chat", 0.0)  # earlier stages cached
    expected_chat = seconds(["downloading_chat"])
    rest = seconds(STAGES[3:])

    etas: list[float] = []
    fractions: list[float] = []
    for now in (expected_chat * 2, expected_chat * 4, expected_chat * 20):
        fraction, eta = estimate.estimate(now)
        assert fraction is not None
        assert eta is not None
        fractions.append(fraction)
        etas.append(eta)
        overrun = now - expected_chat
        assert eta == round(MIN_LEFT_SHARE * expected_chat + OVERRUN_FACTOR * overrun + rest, 1)

    assert etas == sorted(etas)
    assert fractions == sorted(fractions)
    assert all(fraction < 1 for fraction in fractions)


def test_a_measured_stage_fraction_projects_the_stage() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("downloading_audio", 0.0)
    rest = sum(STAGE_COSTS[name].seconds(1.0) for name in STAGES[4:])

    _, eta = estimate.estimate(30.0, stage_fraction=0.25)

    assert eta == round(90.0 + rest, 1)  # a quarter in 30 s: 90 s to go


def test_the_fraction_never_moves_backwards_and_stays_below_one() -> None:
    estimate = JobEstimate(started=0.0, vod_s=10 * HOUR)
    seen: list[float] = []
    now = 0.0
    for stage, run_s in zip(STAGES, (1.0, 400.0, 10.0, 5000.0, 1.0, 0.5), strict=True):
        estimate.stage_began(stage, now)
        for step in range(5):
            fraction, _ = estimate.estimate(now + run_s * step / 4)
            assert fraction is not None
            seen.append(fraction)
        now += run_s

    assert seen == sorted(seen)
    assert seen[-1] <= MAX_RUNNING_FRACTION < 1


def _entry(step: str, status: str = "ok", tool: str = "helix") -> CatalogEntry:
    return CatalogEntry(step, "9000000101", status, tool, "1", NOW)  # type: ignore[arg-type]


def test_cached_stages_come_from_the_catalog() -> None:
    catalog = {
        ("vod_meta", "9000000101"): _entry("vod_meta"),
        ("clips", "9000000101"): _entry("clips", "unavailable"),
        ("chat", "9000000101"): _entry("chat", "failed"),
        ("audio", "9000000101"): _entry("audio", tool="yt-dlp@2026.08.19"),
        ("chat", "9000000102"): _entry("chat"),  # another VOD's
    }

    downloaded = cached_stages(catalog, "9000000101", local_audio=False)
    local = cached_stages(catalog, "9000000101", local_audio=True)

    assert downloaded == {"resolving_vod", "fetching_clips", "downloading_audio"}
    # A downloaded WAV doesn't stand in for the job's own file: ingest converts that again.
    assert local == {"resolving_vod", "fetching_clips"}
    local_wav = {("audio", "9000000101"): _entry("audio", tool=LOCAL_FILE_TOOL)}
    assert cached_stages(local_wav, "9000000101", local_audio=True) == {"downloading_audio"}
    assert cached_stages(local_wav, "9000000101", local_audio=False) == frozenset()
