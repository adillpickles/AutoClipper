"""Tests for the pipeline jobs' progress estimate (`autoclipper.api.estimate`, #262, #287)."""

import itertools
from collections.abc import Sequence
from datetime import UTC, datetime

import pytest

from autoclipper.analyze import (
    AUDIO_CHECK_PER_HOUR_S,
    AUDIO_DOWNLOAD_SHARE,
    CHAT_DOWNLOAD_SHARE,
    YOUTUBE_DOWNLOAD_SHARE,
)
from autoclipper.api import mock
from autoclipper.api.estimate import (
    LOCAL_AUDIO_COST,
    MAX_RUNNING_FRACTION,
    MIN_LEFT_SHARE,
    OVERRUN_FACTOR,
    PRIOR_WEIGHT,
    STAGE_COSTS,
    STALL_MIN_S,
    UNKNOWN_FACTOR,
    UNKNOWN_SLACK_S,
    WHOLE_VOD_STAGES,
    YOUTUBE_DOWNLOAD_COST,
    JobEstimate,
    analyzed_span_s,
    cached_stages,
    time_left_s,
)
from autoclipper.ingest.catalog import CatalogEntry
from autoclipper.ingest.vod import LOCAL_FILE_TOOL
from autoclipper.ingest.youtube import AUDIO_SHARE as YOUTUBE_AUDIO_SHARE

HOUR = 3600.0
NOW = datetime(2026, 11, 28, 12, 0, tzinfo=UTC)
STAGES = [name for name, _ in mock.JOB_STAGES]


AUDIO = ("downloading_audio",)


def expected_total(hours: float, *, skip: tuple[str, ...] = AUDIO) -> float:
    """What a fresh job plans; the audio is ready when the longer chat download ends."""
    return sum(cost.seconds(hours) for name, cost in STAGE_COSTS.items() if name not in skip)


def seconds(names: Sequence[str], hours: float = 1.0) -> float:
    return sum(STAGE_COSTS[name].seconds(hours) for name in names)


def test_every_analysis_stage_has_an_expected_duration_in_order() -> None:
    assert list(STAGE_COSTS) == STAGES
    # The two downloads dominate (since #299's re-tune of the audio, a busy chat's download is
    # planned longer per hour than the audio's).
    per_hour = {name: cost.per_hour_s for name, cost in STAGE_COSTS.items()}
    assert set(sorted(per_hour, key=per_hour.__getitem__)[-2:]) == {
        "downloading_audio",
        "downloading_chat",
    }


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


def test_time_left_counts_down_then_holds_a_floor_then_gives_up() -> None:
    assert time_left_s(100.0, 0.0) == 100.0
    assert time_left_s(100.0, 50.0) == 50.0
    # The last tenth holds, then an overrun adds half of itself.
    assert time_left_s(100.0, 95.0) == MIN_LEFT_SHARE * 100.0
    assert time_left_s(100.0, 150.0) == MIN_LEFT_SHARE * 100.0 + OVERRUN_FACTOR * 50.0
    # Past twice its length (and a minute over), nobody can tell.
    assert time_left_s(100.0, UNKNOWN_FACTOR * 100.0 + 1.0) is None
    # A short piece of work gets a minute's slack before that.
    assert time_left_s(5.0, 5.0 + UNKNOWN_SLACK_S) is not None
    assert time_left_s(5.0, 5.0 + UNKNOWN_SLACK_S + 1.0) is None


def test_without_the_length_there_is_no_estimate() -> None:
    estimate = JobEstimate(started=0.0)
    estimate.stage_began("fetching_clips", 1.0)

    assert estimate.estimate(5.0) == (None, None)


def test_a_fresh_job_expects_every_stage_scaled_by_its_length() -> None:
    one_hour = JobEstimate(started=0.0, vod_s=HOUR)
    two_hours = JobEstimate(started=0.0, vod_s=2 * HOUR)

    assert one_hour.estimate(0.0) == (0.0, round(expected_total(1.0)))
    assert two_hours.estimate(0.0) == (0.0, round(expected_total(2.0)))


def test_a_range_scales_only_the_ranking() -> None:
    """Ingest and the features cover the whole VOD even for a ranged job (#265)."""
    ranged = JobEstimate(started=0.0, vod_s=2 * HOUR, range_start_s=600.0, range_end_s=2400.0)

    assert set(STAGES[:5]) == WHOLE_VOD_STAGES
    whole_vod = seconds([*STAGES[:3], "computing_features"], 2.0)
    assert ranged.estimate(0.0) == (0.0, round(whole_vod + seconds(["ranking"], 0.5)))
    # A range past the VOD's end leaves nothing to rank: only the ranking's fixed part.
    past = JobEstimate(started=0.0, vod_s=HOUR, range_start_s=HOUR + 60.0)
    assert past.estimate(0.0)[1] == round(
        seconds([*STAGES[:3], "computing_features"]) + STAGE_COSTS["ranking"].fixed_s
    )


def test_cached_stages_and_a_local_file_expect_less() -> None:
    cached = JobEstimate(started=0.0, vod_s=HOUR, cached={"downloading_chat", "fetching_clips"})
    local = JobEstimate(started=0.0, vod_s=HOUR, local_audio=True)

    assert cached.estimate(0.0)[1] == round(
        expected_total(1.0, skip=("downloading_chat", "fetching_clips"))
    )
    # The job's own file is converted after the chat.
    assert local.estimate(0.0)[1] == round(expected_total(1.0) + LOCAL_AUDIO_COST.seconds(1.0))


def test_only_the_audio_that_outlasts_the_chat_is_added_to_it() -> None:
    estimate = JobEstimate(started=0.0, vod_s=4 * HOUR, cached=frozenset(STAGES[:2]))
    estimate.stage_began("downloading_chat", 0.0)
    after = seconds(STAGES[4:], 4.0)
    audio = seconds(AUDIO, 4.0)
    estimate.stage_progress("downloading_chat", 0.0, 0.0)
    assert estimate.estimate(0.0)[1] == round(seconds(["downloading_chat"], 4.0) + after)

    # A quiet chat: all of it in 10 s, so the audio has 10 s behind it and the rest to go.
    estimate.stage_progress("downloading_chat", CHAT_DOWNLOAD_SHARE, 10.0)
    assert estimate.estimate(10.0)[1] == round(audio - 10.0 + after)

    # It really had got further than the plan: its first report says so.
    estimate.stage_began("downloading_audio", 32.0)
    estimate.stage_progress("downloading_audio", AUDIO_DOWNLOAD_SHARE, 32.0)
    assert estimate.estimate(32.0)[1] == round((1.0 - AUDIO_DOWNLOAD_SHARE) * audio + after)


def test_a_youtube_video_expects_its_chat_stage_until_cached() -> None:
    fresh = JobEstimate(started=0.0, vod_s=HOUR, youtube=True)
    expected = expected_total(
        1.0, skip=("fetching_clips", "downloading_audio")
    ) + YOUTUBE_DOWNLOAD_COST.seconds(1.0)
    assert fresh.estimate(0.0)[1] == round(expected)
    cached = JobEstimate(
        started=0.0,
        vod_s=HOUR,
        youtube=True,
        cached=frozenset({"downloading_chat", "fetching_clips"}),
    )
    assert cached.estimate(0.0)[1] == round(expected - STAGE_COSTS["downloading_chat"].seconds(1.0))


def test_the_fraction_is_the_share_of_the_expected_time_passed() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("fetching_clips", 2.0)  # resolving took its expected 2 s

    fraction, eta = estimate.estimate(6.0)

    total = expected_total(1.0)
    assert eta == round(total - 6.0)
    assert fraction == round(6.0 / total, 3)


def test_cached_stages_pass_over_instantly() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    before = estimate.estimate(0.5)[0]
    # Ingest found clips, chat and audio done and moved straight to the features.
    estimate.stage_began("computing_features", 0.6)

    fraction, eta = estimate.estimate(0.6)

    assert eta == round(seconds(STAGES[4:]))
    assert fraction is not None
    assert before is not None
    assert fraction > before
    assert fraction > 0.1  # most of the expected work is behind it


def test_a_slow_chat_says_nothing_about_the_audio_download() -> None:
    """#287: a busy chat once scaled the audio's plan by up to 5x, so the ETA leapt minutes."""
    estimate = JobEstimate(started=0.0, vod_s=4 * HOUR, cached=frozenset(STAGES[:2]))
    estimate.stage_began("downloading_chat", 0.5)
    chat_s = seconds(["downloading_chat"], 4.0)
    # The chat took three times its plan (a busy chat is bound by its message count).
    began_audio = 0.5 + 3 * chat_s
    estimate.stage_began("downloading_audio", began_audio)

    _, eta = estimate.estimate(began_audio)

    assert eta == round(seconds(STAGES[3:], 4.0))


def test_a_stage_on_schedule_counts_down_until_its_last_tenth() -> None:
    """The ETA falls a second per second, then holds a tenth of the stage until it ends."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("downloading_audio", 0.0)  # earlier stages cached
    expected_audio = seconds(["downloading_audio"])
    rest = seconds(STAGES[4:])

    for share in (0.0, 0.5, 0.8, 1.0 - MIN_LEFT_SHARE):
        _, eta = estimate.estimate(share * expected_audio)
        assert eta == round((1.0 - share) * expected_audio + rest)
    for share in (0.95, 1.0):
        _, eta = estimate.estimate(share * expected_audio)
        assert eta == round(MIN_LEFT_SHARE * expected_audio + rest)


def test_an_overrunning_stage_grows_the_eta_then_admits_it_cant_tell() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR)
    estimate.stage_began("downloading_chat", 0.0)  # earlier stages cached
    expected_chat = seconds(["downloading_chat"])
    rest = seconds(STAGES[4:])

    etas: list[float] = []
    fractions: list[float] = []
    for now in (expected_chat * 1.2, expected_chat * 1.5, expected_chat * 1.9):
        fraction, eta = estimate.estimate(now)
        assert fraction is not None
        assert eta is not None
        fractions.append(fraction)
        etas.append(eta)
        overrun = now - expected_chat
        assert eta == round(MIN_LEFT_SHARE * expected_chat + OVERRUN_FACTOR * overrun + rest)
    assert etas == sorted(etas)
    assert fractions == sorted(fractions)

    # Past twice its plan the server can't tell: no ETA, and the fraction holds.
    fraction, eta = estimate.estimate(expected_chat * 2.5)
    assert eta is None
    assert fraction == fractions[-1]
    # The next stage gives it a basis again.
    estimate.stage_began("downloading_audio", expected_chat * 3)
    fraction, eta = estimate.estimate(expected_chat * 3)
    assert eta == round(seconds(STAGES[3:]))
    assert fraction is not None
    assert fraction >= fractions[-1]


def test_a_measured_fraction_starts_at_the_plan_and_ends_at_the_measurement() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.0)
    planned = seconds(["downloading_audio"])
    rest = seconds(STAGES[4:])

    # The first report changes nothing yet: nothing has been measured.
    estimate.stage_progress("downloading_audio", 0.0, 1.0)
    assert estimate.estimate(1.0)[1] == round(planned + rest)
    # Going at exactly the plan's speed, the projection is the plan's.
    estimate.stage_progress("downloading_audio", 0.5, 1.0 + 0.5 * planned)
    assert estimate.estimate(1.0 + 0.5 * planned)[1] == round(0.5 * planned + rest)


def test_a_measured_fraction_blends_the_plan_with_the_speed_measured() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.0)
    planned = seconds(["downloading_audio"])
    rest = seconds(STAGES[4:])
    estimate.stage_progress("downloading_audio", 0.0, 0.0)
    # A quarter in 60 s; the plan would have taken a quarter of `planned`.
    estimate.stage_progress("downloading_audio", 0.25, 60.0)

    _, eta = estimate.estimate(60.0)

    per_unit = (60.0 + PRIOR_WEIGHT * planned) / (0.25 + PRIOR_WEIGHT)
    # The rest of the download at the blended speed, the WAV conversion at the planned one.
    converting = (1.0 - AUDIO_DOWNLOAD_SHARE) * planned
    assert eta == round((AUDIO_DOWNLOAD_SHARE - 0.25) * per_unit + converting + rest)


def test_a_resumed_download_measures_its_speed_from_the_first_report() -> None:
    """The half a resumed download already had took no time now; it mustn't look fast."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.0)
    rest = seconds(STAGES[4:])
    planned = seconds(["downloading_audio"])
    estimate.stage_progress("downloading_audio", 0.5, 2.0)
    estimate.stage_progress("downloading_audio", 0.6, 32.0)  # 10 % in 30 s

    _, eta = estimate.estimate(32.0)

    per_unit = (30.0 + PRIOR_WEIGHT * planned) / (0.1 + PRIOR_WEIGHT)
    converting = (1.0 - AUDIO_DOWNLOAD_SHARE) * planned
    assert eta == round((AUDIO_DOWNLOAD_SHARE - 0.6) * per_unit + converting + rest)


def test_a_fraction_that_drops_starts_the_measurement_again() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.0)
    planned = seconds(["downloading_audio"])
    rest = seconds(STAGES[4:])
    estimate.stage_progress("downloading_audio", 0.0, 0.0)
    estimate.stage_progress("downloading_audio", 0.4, 100.0)
    estimate.stage_progress("downloading_audio", 0.1, 101.0)  # the download started over

    _, eta = estimate.estimate(101.0)

    assert eta == round(0.9 * planned + rest)


def test_a_youtube_video_leaves_only_its_joining_after_the_downloads() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]), youtube=True)
    estimate.stage_began("downloading_audio", 0.0)
    estimate.stage_progress("downloading_audio", 0.0, 0.0)
    estimate.stage_progress("downloading_audio", YOUTUBE_DOWNLOAD_SHARE, 200.0)

    _, eta = estimate.estimate(200.0)

    joining = (1.0 - YOUTUBE_DOWNLOAD_SHARE) * YOUTUBE_DOWNLOAD_COST.seconds(1.0)
    assert eta == round(joining + seconds(STAGES[4:]))


def test_the_chat_download_is_measured_up_to_its_share_of_the_stage() -> None:
    """#333: the chat stage's fraction measures the comment download; the commenter lookup and
    writing after it keep their planned length."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:2]))
    estimate.stage_began("downloading_chat", 0.0)
    planned = seconds(["downloading_chat"])
    rest = seconds(STAGES[4:])
    estimate.stage_progress("downloading_chat", 0.0, 0.0)
    # A quarter in 60 s, well behind the plan's speed.
    estimate.stage_progress("downloading_chat", 0.25, 60.0)

    _, eta = estimate.estimate(60.0)

    per_unit = (60.0 + PRIOR_WEIGHT * planned) / (0.25 + PRIOR_WEIGHT)
    finishing = (1.0 - CHAT_DOWNLOAD_SHARE) * planned
    assert eta == round((CHAT_DOWNLOAD_SHARE - 0.25) * per_unit + finishing + rest)


def _downloading_audio(*, until: float) -> JobEstimate:
    """A job whose audio download got 1 % further every second, up to `until`."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.0)
    for percent in range(round(until * 100) + 1):
        estimate.stage_progress("downloading_audio", percent / 100, float(percent))
    return estimate


def test_a_stalled_download_holds_the_bar_and_the_time_left() -> None:
    estimate = _downloading_audio(until=0.4)  # the last report is at 40 s

    # Nothing arrives any more: from a few seconds on, neither number improves.
    held = estimate.estimate(40.0 + STALL_MIN_S)
    assert held[1] is not None
    for waited in (10.0, 20.0, 40.0, UNKNOWN_SLACK_S):
        assert estimate.estimate(40.0 + waited) == held

    # The download goes on: the bar moves again, forwards.
    estimate.stage_progress("downloading_audio", 0.41, 100.0)
    fraction, eta = estimate.estimate(100.0)
    assert fraction is not None
    assert held[0] is not None
    assert fraction >= held[0]
    assert eta is not None
    assert eta >= held[1]


def test_a_long_stall_leaves_the_time_left_unknown_until_the_download_goes_on() -> None:
    estimate = _downloading_audio(until=0.4)
    held = estimate.estimate(40.0 + STALL_MIN_S)

    assert estimate.estimate(40.0 + 600.0) == (held[0], None)

    estimate.stage_progress("downloading_audio", 0.41, 641.0)
    assert estimate.estimate(641.0)[1] is not None


@pytest.mark.parametrize("youtube", [False, True])
def test_a_finished_download_is_not_a_stalled_one(youtube: bool) -> None:
    """After its last report comes the file's check and conversion, which report nothing."""
    share = YOUTUBE_DOWNLOAD_SHARE if youtube else AUDIO_DOWNLOAD_SHARE
    estimate = JobEstimate(started=0.0, vod_s=4 * HOUR, cached=frozenset(STAGES[:3]))
    estimate.youtube = youtube
    estimate.stage_began("downloading_audio", 0.0)
    estimate.stage_progress("downloading_audio", 0.0, 0.0)
    estimate.stage_progress("downloading_audio", share, 100.0)
    before, soon = estimate.estimate(100.0), estimate.estimate(110.0)

    assert before[1] is not None
    assert soon[1] == before[1] - 10.0


def test_converting_a_youtube_videos_audio_is_not_a_stall() -> None:
    """Between the audio's download and the picture's, the audio is checked and converted."""
    estimate = JobEstimate(started=0.0, vod_s=6 * HOUR, cached=frozenset(STAGES[:3]), youtube=True)
    estimate.stage_began("downloading_audio", 0.0)
    audio_end = YOUTUBE_AUDIO_SHARE * YOUTUBE_DOWNLOAD_SHARE
    for second in range(61):
        estimate.stage_progress("downloading_audio", second / 60 * audio_end, float(second))
    done, converting = estimate.estimate(60.0), estimate.estimate(110.0)

    assert done[1] is not None
    assert converting[1] == done[1] - 50.0
    # Much longer than converting takes: the picture's download isn't getting through.
    held = estimate.estimate(60.0 + 6 * AUDIO_CHECK_PER_HOUR_S + 60.0)
    assert estimate.estimate(60.0 + 6 * AUDIO_CHECK_PER_HOUR_S + 120.0) == held


def test_a_slow_download_that_still_reports_is_not_stalled() -> None:
    """The chat tool counts whole percents: on a slow chat they are many seconds apart."""
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:2]))
    estimate.stage_began("downloading_chat", 0.0)
    for percent in range(21):
        estimate.stage_progress("downloading_chat", percent / 100, percent * 20.0)
    reported = estimate.estimate(400.0)[1]
    before_the_next = estimate.estimate(419.0)[1]

    assert reported is not None
    assert before_the_next == reported - 19.0


def test_another_stages_fraction_is_ignored() -> None:
    estimate = JobEstimate(started=0.0, vod_s=HOUR, cached=frozenset(STAGES[:2]))
    estimate.stage_began("downloading_chat", 0.0)
    before = estimate.estimate(10.0)
    estimate.stage_progress("downloading_audio", 0.5, 10.0)

    assert estimate.estimate(10.0) == before
    # A new stage forgets the old one's measurement.
    estimate.stage_progress("downloading_chat", 0.5, 10.0)
    estimate.stage_began("downloading_audio", 20.0)
    assert estimate.estimate(20.0)[1] == round(seconds(STAGES[3:]))


def _audio_download(speed: float, *, vod_hours: float = 4.0) -> list[tuple[float, float, float]]:
    """Polls every 2 s of a job whose audio downloads at `speed` times the plan's speed.

    The earlier stages are cached; the download reports its fraction every second (as
    `ProgressThrottle` does), then the WAV conversion takes its planned share. Returns
    ``(now, eta, actual time left)`` for each poll.
    """
    estimate = JobEstimate(started=0.0, vod_s=vod_hours * HOUR, cached=frozenset(STAGES[:3]))
    estimate.stage_began("downloading_audio", 0.5)
    planned = seconds(["downloading_audio"], vod_hours)
    download_s = AUDIO_DOWNLOAD_SHARE * planned / speed
    convert_s = (1.0 - AUDIO_DOWNLOAD_SHARE) * planned
    audio_end = 0.5 + 1.0 + download_s + convert_s  # a second to open the download
    job_end = audio_end + seconds(STAGES[4:], vod_hours)
    polls: list[tuple[float, float, float]] = []
    now = 0.5
    while now < audio_end:
        into = now - 1.5
        if into >= 0:
            downloaded = min(into / download_s, 1.0)
            estimate.stage_progress("downloading_audio", downloaded * AUDIO_DOWNLOAD_SHARE, now)
        if round(now * 2) % 4 == 0:  # a poll every 2 s
            _, eta = estimate.estimate(now)
            assert eta is not None
            polls.append((now, eta, job_end - now))
        now += 0.5
    return polls


@pytest.mark.parametrize("speed", [0.5, 2.0])
def test_a_slow_or_fast_audio_download_converges_without_jumping(speed: float) -> None:
    """#287's check: a download at half or twice the planned speed, polled like the page."""
    polls = _audio_download(speed)

    # Between two polls 2 s apart the estimate moves by at most half a minute besides counting
    # down: it settles on the measured speed over the first part of the download, never in
    # leaps of minutes.
    for (_, before, _), (_, after, _) in itertools.pairwise(polls):
        assert abs(after - (before - 2.0)) <= 30.0
    # And it converges: within a quarter of the actual time left once a quarter of the stage has
    # passed, within a tenth by half. The slack covers the last tenth of the file's check and
    # conversion, which the estimate holds until the stage ends (`MIN_LEFT_SHARE`).
    total = polls[-1][0]
    for now, eta, actual in polls:
        if now >= 0.25 * total:
            assert abs(eta - actual) <= 0.25 * actual + 15.0
        if now >= 0.5 * total:
            assert abs(eta - actual) <= 0.1 * actual + 15.0


def test_the_fraction_never_moves_backwards_and_stays_below_one() -> None:
    estimate = JobEstimate(started=0.0, vod_s=10 * HOUR)
    seen: list[float] = []
    now = 0.0
    for stage, run_s in zip(STAGES, (1.0, 400.0, 10.0, 5000.0, 1.0, 0.5), strict=True):
        estimate.stage_began(stage, now)
        for step in range(5):
            if stage == "downloading_audio":
                estimate.stage_progress(
                    stage, step / 4 * AUDIO_DOWNLOAD_SHARE, now + run_s * step / 4
                )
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


def test_a_recorded_run_ends_its_audio_stage_close_to_the_real_time_left() -> None:
    """Recorded stage timings (synthetic numbers shaped like the second pass's QA run, a 3-hour
    VOD): the estimate at the end of the audio download is within half a minute of the time
    really left. With the old 35 s per hour for checking and converting the file it stayed
    about 100 s high there."""
    vod_hours = 3.0
    timings = {  # seconds each stage took
        "resolving_vod": 1.0,
        "fetching_clips": 20.0,
        "downloading_chat": 220.0,
    }
    download_s, convert_s, features_s, ranking_s = 250.0, 25.0, 3.0, 1.0
    estimate = JobEstimate(started=0.0, vod_s=vod_hours * HOUR)
    now = 0.0
    for name, took in timings.items():
        estimate.stage_began(name, now)
        now += took
    estimate.stage_began("downloading_audio", now)
    download_start = now + 1.0
    while now < download_start + download_s:
        now += 1.0
        done = min(max(now - download_start, 0.0) / download_s, 1.0)
        estimate.stage_progress("downloading_audio", done * AUDIO_DOWNLOAD_SHARE, now)
    actual_left = convert_s + features_s + ranking_s

    _, eta = estimate.estimate(now)

    assert eta is not None
    assert abs(eta - actual_left) <= 30.0


def test_a_chat_download_that_fails_at_once_takes_its_planned_time_with_it() -> None:
    """A 5-hour VOD whose chat download failed at once: once the audio stage begins, the chat's
    planned minutes are gone from the estimate, which is then the audio and what follows."""
    vod_hours = 5.0
    estimate = JobEstimate(started=0.0, vod_s=vod_hours * HOUR)
    estimate.stage_began("fetching_clips", 1.0)
    estimate.stage_began("downloading_chat", 20.0)
    _, during = estimate.estimate(20.0)
    estimate.stage_began("downloading_audio", 21.0)  # the chat failed after a second

    _, after = estimate.estimate(21.0)

    assert during is not None
    assert after is not None
    assert after == pytest.approx(seconds(STAGES[3:], vod_hours), abs=1.0)
    expected_drop = seconds(["downloading_chat"], vod_hours) - seconds(AUDIO, vod_hours)
    assert during - after >= expected_drop - 2.0


def test_a_ranged_run_whose_chat_fails_is_estimated_within_a_third_once_the_chat_ends() -> None:
    """Recorded stage timings (synthetic numbers shaped like a review run): a 30-minute range
    of a 5.4-hour VOD. Resolving 5 s, clips 5 s, the chat failing after 28 s, the whole VOD's
    audio in 112 s (download, then the check and conversion) and the rest 7 s: 157 s in all.

    The first estimate still holds the chat's plan, since nothing tells it the chat will fail.
    From the moment the chat ends it must be within 30 % of the time really left, and it stays
    there through the audio stage as the measured download speed takes over."""
    vod_hours = 5.4
    estimate = JobEstimate(
        started=0.0, vod_s=vod_hours * HOUR, range_start_s=3600.0, range_end_s=5400.0
    )
    download_s, convert_s, rest_s = 60.0, 52.0, 7.0
    estimate.stage_began("fetching_clips", 5.0)
    estimate.stage_began("downloading_chat", 10.0)
    chat_end = 38.0
    estimate.stage_began("downloading_audio", chat_end)
    job_end = chat_end + download_s + convert_s + rest_s

    _, at_chat_end = estimate.estimate(chat_end)

    assert at_chat_end is not None
    left = job_end - chat_end
    assert abs(at_chat_end - left) <= 0.3 * left
    assert at_chat_end >= 0.9 * left  # not optimistic

    now = chat_end
    while now < chat_end + download_s + convert_s:
        now += 1.0
        downloaded = min((now - chat_end) / download_s, 1.0)
        estimate.stage_progress("downloading_audio", downloaded * AUDIO_DOWNLOAD_SHARE, now)
        if round(now) % 10 == 0:
            _, eta = estimate.estimate(now)
            assert eta is not None
            actual = job_end - now
            assert abs(eta - actual) <= 0.3 * actual + 15.0, (now, eta, actual)
