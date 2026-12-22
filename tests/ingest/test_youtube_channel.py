"""Tests for reading a YouTube channel's lists (recorded yt-dlp shapes, made-up names)."""

import threading
import time
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta

import pytest

from autoclipper.ingest.youtube import YouTubeLookupError
from autoclipper.ingest.youtube_channel import (
    CACHE_TTL_S,
    MAX_CACHED_CHANNELS,
    TAB_PAGE_SIZE,
    TabFetcher,
    YouTubeChannel,
    YouTubeChannelCache,
    fetch_youtube_channel,
)

CHANNEL_ID = "UCMockVideos000000000000"
NOW = datetime(2026, 12, 20, 15, 30, tzinfo=UTC)
NO_TAB = "ERROR: [youtube:tab] @mockvideos: This channel does not have a {} tab"


def _entry(youtube_id: str, ago: timedelta | None = None, /, **fields: object) -> dict[str, object]:
    entry: dict[str, object] = {
        "_type": "url",
        "ie_key": "Youtube",
        "id": youtube_id,
        "url": f"https://www.youtube.com/watch?v={youtube_id}",
        "title": f"Synthetic {youtube_id}",
        "duration": 754,
        "view_count": 1200,
        "live_status": None,
        "availability": None,
        "timestamp": None if ago is None else int((NOW - ago).timestamp()),
        "thumbnails": [
            {"url": "https://i.ytimg.com/small.jpg", "width": 168, "height": 94},
            {"url": "https://i.ytimg.com/large.jpg", "width": 336, "height": 188},
        ],
    }
    entry.update(fields)
    return entry


def _tab(*entries: Mapping[str, object], **fields: object) -> dict[str, object]:
    info: dict[str, object] = {
        "channel_id": CHANNEL_ID,
        "channel": "Mock Videos",
        "uploader_id": "@MockVideos",
        "thumbnails": [
            {"url": "https://yt3.example/banner=w1060", "width": 1060, "height": 175},
            {"url": "https://yt3.example/pic=s900-c-k", "width": 900, "height": 900},
        ],
        "entries": list(entries),
    }
    info.update(fields)
    return info


def _fetcher(asked: list[str] | None = None, /, **tabs: Mapping[str, object] | str) -> TabFetcher:
    """Answers each tab's URL with its info, or raises its message."""

    def fetch(url: str) -> Mapping[str, object]:
        if asked is not None:
            asked.append(url)
        name = url.rsplit("/", 1)[1]
        answer = tabs.get(name, NO_TAB.format(name))
        if isinstance(answer, str):
            raise RuntimeError(answer)
        return answer

    return fetch


def _fetch(page: str = "@mockvideos", /, **tabs: Mapping[str, object] | str) -> YouTubeChannel:
    return fetch_youtube_channel(page, fetch_tab=_fetcher(**tabs), clock=lambda: NOW)


def test_reads_the_channel_its_videos_and_its_streams() -> None:
    channel = _fetch(
        videos=_tab(_entry("MockVideo01", timedelta(hours=2))),
        streams=_tab(_entry("MockStream1", timedelta(hours=5), live_status="was_live")),
    )
    assert (channel.channel_id, channel.name, channel.handle) == (
        CHANNEL_ID,
        "Mock Videos",
        "MockVideos",
    )
    assert channel.avatar_url == "https://yt3.example/pic=s176-c-k"
    assert channel.more is False
    (video,) = channel.videos
    assert video.video_id == "yt-MockVideo01"
    assert video.title == "Synthetic MockVideo01"
    assert video.duration_s == 754
    assert video.created_at == NOW - timedelta(hours=2)
    assert video.thumbnail_url == "https://i.ytimg.com/large.jpg"
    assert video.view_count == 1200
    assert video.was_live is False
    assert [stream.was_live for stream in channel.streams] == [True]


def test_asks_only_for_the_two_tabs_with_the_page_encoded() -> None:
    asked: list[str] = []
    fetch_youtube_channel(
        "@\u65e5\u672c", fetch_tab=_fetcher(asked, videos=_tab(), streams=_tab()), clock=lambda: NOW
    )
    assert sorted(asked) == [
        "https://www.youtube.com/@%E6%97%A5%E6%9C%AC/streams",
        "https://www.youtube.com/@%E6%97%A5%E6%9C%AC/videos",
    ]


@pytest.mark.parametrize(
    "fields",
    [
        {"live_status": "is_live", "duration": None},
        {"live_status": "is_upcoming"},
        {"live_status": "post_live"},
        {"duration": None},
        {"duration": 0},
        {"availability": "subscriber_only"},
        {"availability": "private"},
        {"url": "https://www.youtube.com/shorts/MockVideo01"},
        {"id": "short"},
        {"id": None},
    ],
)
def test_leaves_out_what_cannot_be_analyzed(fields: dict[str, object]) -> None:
    channel = _fetch(
        videos=_tab(_entry("MockVideo01", None, **fields), _entry("MockVideo02")), streams=_tab()
    )
    assert [video.video_id for video in channel.videos] == ["yt-MockVideo02"]


def test_a_channel_without_a_live_tab_lists_its_videos() -> None:
    channel = _fetch(videos=_tab(_entry("MockVideo01")))
    assert len(channel.videos) == 1
    assert channel.streams == ()


def test_a_channel_with_neither_tab_is_empty_but_named() -> None:
    channel = _fetch(featured=_tab())
    assert channel.name == "Mock Videos"
    assert channel.latest(20) == ([], False)


def test_a_video_in_both_tabs_is_listed_once_as_a_stream() -> None:
    same = _tab(_entry("MockStream1", timedelta(days=1)))
    channel = _fetch(videos=same, streams=same)
    videos, _ = channel.latest(20)
    assert [(v.video_id, v.was_live) for v in videos] == [("yt-MockStream1", True)]


def test_estimated_dates_keep_the_listed_order_and_undo_the_midnight_rounding() -> None:
    midnight = datetime(2026, 12, 20, tzinfo=UTC)
    channel = _fetch(
        videos=_tab(
            _entry("MockVideo05", timedelta(hours=1)),
            _entry("MockVideo04", timedelta(minutes=30)),
            _entry("MockVideo03", timestamp=int((midnight - timedelta(days=1)).timestamp())),
            _entry("MockVideo02", timestamp=int((midnight - timedelta(days=20)).timestamp())),
            _entry("MockVideo01", timestamp="soon"),
        ),
        streams=_tab(),
    )
    assert [video.created_at for video in channel.videos] == [
        NOW - timedelta(hours=1),
        NOW - timedelta(hours=1),
        NOW - timedelta(days=2),
        NOW - timedelta(days=21),
        None,
    ]


def test_a_date_in_the_future_is_now() -> None:
    channel = _fetch(videos=_tab(_entry("MockVideo01", timedelta(hours=-3))), streams=_tab())
    assert channel.videos[0].created_at == NOW


def test_latest_shares_the_places_between_videos_and_streams() -> None:
    def channel(n_videos: int, n_live: int) -> YouTubeChannel:
        return _fetch(
            videos=_tab(*(_entry(f"MockVideo{i:02}", timedelta(hours=i)) for i in range(n_videos))),
            streams=_tab(*(_entry(f"MockLive_{i:02}", timedelta(days=i)) for i in range(n_live))),
        )

    def counts(listed: YouTubeChannel, limit: int) -> tuple[int, int, bool]:
        videos, truncated = listed.latest(limit)
        dates = [v.created_at or NOW for v in videos]
        assert dates == sorted(dates, reverse=True)
        live = sum(v.was_live for v in videos)
        return len(videos) - live, live, truncated

    assert counts(channel(15, 15), 20) == (10, 10, True)
    assert counts(channel(15, 3), 20) == (15, 3, False)
    assert counts(channel(3, 15), 12) == (3, 9, True)
    assert counts(channel(5, 5), 1) in {(1, 0, True), (0, 1, True)}
    # A full first page means YouTube lists more.
    assert counts(channel(TAB_PAGE_SIZE, 0), 100) == (TAB_PAGE_SIZE, 0, True)


@pytest.mark.parametrize(
    ("page", "error", "problem", "message"),
    [
        ("@nobody", "HTTP Error 404: Not Found", "unavailable", "with that handle"),
        ("user/nobody", "HTTP Error 404: Not Found", "unavailable", "wasn't found"),
        ("c/gone", "This account has been terminated", "unavailable", "wasn't found"),
        ("@x", "HTTP Error 429: Too Many Requests", "failed", "limiting requests"),
        ("@x", "Sign in to confirm you're not a bot", "failed", "limiting requests"),
        ("@x", "<urlopen error [Errno 11001] getaddrinfo failed>", "failed", "couldn't be"),
        ("@x", "HTTP Error 503: Service Unavailable", "failed", "couldn't be"),
        ("@x", "Unable to extract yt initial data", "failed", "couldn't be read"),
    ],
)
def test_failures_say_what_happened_in_plain_words(
    page: str, error: str, problem: str, message: str
) -> None:
    with pytest.raises(YouTubeLookupError) as caught:
        _fetch(page, videos=error, streams=error)
    assert caught.value.problem == problem
    assert message in caught.value.message
    assert error not in caught.value.message


def test_one_failed_tab_fails_the_lookup_instead_of_hiding_half_the_list() -> None:
    with pytest.raises(YouTubeLookupError):
        _fetch(videos=_tab(_entry("MockVideo01")), streams="HTTP Error 503")


def test_a_youtube_that_never_answers_fails_the_lookup_soon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("autoclipper.ingest.youtube_channel.LOOKUP_TIMEOUT_S", 0.1)
    answer = threading.Event()

    def fetch(url: str) -> Mapping[str, object]:
        answer.wait(10)
        return _tab()

    started = time.monotonic()
    try:
        with pytest.raises(YouTubeLookupError) as caught:
            fetch_youtube_channel("@mockvideos", fetch_tab=fetch)
        assert time.monotonic() - started < 5
    finally:
        answer.set()
    assert caught.value.problem == "failed"
    assert "too long" in caught.value.message


def test_a_page_that_names_no_channel_is_not_found() -> None:
    with pytest.raises(YouTubeLookupError) as caught:
        _fetch(videos=_tab(channel_id=None), streams=_tab(channel_id=None))
    assert caught.value.problem == "unavailable"


def test_the_cache_answers_for_a_while_under_the_page_and_the_channel_id() -> None:
    asked: list[str] = []
    now = [100.0]
    cache = YouTubeChannelCache(
        _fetcher(asked, videos=_tab(_entry("MockVideo01")), streams=_tab()),
        monotonic=lambda: now[0],
    )
    first = cache.get("@mockvideos")
    now[0] += CACHE_TTL_S - 1
    assert cache.get("@mockvideos") is first
    assert cache.get(f"channel/{CHANNEL_ID}") is first
    assert len(asked) == 2
    now[0] += 1
    assert cache.get("@mockvideos") is not first
    assert len(asked) == 4


def test_the_cache_keeps_no_failure_and_stays_small() -> None:
    down = [True]
    asked: list[str] = []

    def fetch(url: str) -> Mapping[str, object]:
        asked.append(url)
        if down[0]:
            raise RuntimeError("HTTP Error 503")
        return _tab()

    cache = YouTubeChannelCache(fetch)
    with pytest.raises(YouTubeLookupError):
        cache.get("@mockvideos")
    down[0] = False
    assert cache.get("@mockvideos").name == "Mock Videos"
    for number in range(MAX_CACHED_CHANNELS):
        cache.get(f"@mock{number}")
    before = len(asked)
    cache.get("@mockvideos")
    assert len(asked) == before + 2
