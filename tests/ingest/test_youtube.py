"""Tests for YouTube videos (#376): links, yt-dlp's details, the "Most replayed" curve.

No network: yt-dlp's info dicts are fakes shaped like the ones yt-dlp 2026.11.23 returns.
"""

import io
import json
import sys
import types
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Self

import polars as pl
import pytest

from autoclipper import disk_space
from autoclipper.ffmpeg import (
    CommandResult,
    FFmpegCommand,
    FFmpegError,
    FFmpegNotFoundError,
    FFmpegTimeoutError,
)
from autoclipper.ingest import youtube as youtube_mod
from autoclipper.ingest.media import (
    YOUTUBE_AUDIO_FORMAT_SELECTOR,
    DownloadedMedia,
    DownloadIntegrityError,
    DownloadNetworkError,
    DownloadRequest,
    InvalidVideoIdError,
    VodUnavailableError,
    classify_download_error,
    download_audio,
    normalized_audio_path,
    validate_video_id,
    video_id_from_path_key,
    video_path_key,
    vod_url,
    ytdlp_options,
)
from autoclipper.ingest.youtube import (
    VIDEO_FORMAT_SELECTOR,
    HeatmapPoint,
    YouTubeLookupError,
    curve_recheck_due,
    fetch_youtube_video,
    heatmap_window_scores,
    parse_heatmap,
    read_youtube_heatmap,
    replay_peak,
    to_broadcaster,
    to_vod,
    write_youtube_meta,
    youtube_id,
    youtube_meta_exists,
    youtube_meta_path,
    youtube_video_from_info,
    youtube_video_path,
    ytdlp_info,
)
from autoclipper.labels.windows import make_windows
from autoclipper.schemas import (
    INVALID_VOD_LINK_MESSAGE,
    YOUTUBE_SHORTS_MESSAGE,
    invalid_vod_message,
    is_youtube_shorts,
    is_youtube_video_id,
    parse_vod,
)

YT = "dQw4w9WgXcQ"  # an 11-character ID shape; no request is made for it
VIDEO_ID = f"yt-{YT}"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


def info(**overrides: object) -> dict[str, object]:
    """A yt-dlp info dict for a finished 10-minute video with a "Most replayed" curve."""
    base: dict[str, object] = {
        "id": YT,
        "title": "A long stream replay",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "uploader_id": "@SomeChannel",
        "duration": 600,
        "live_status": "was_live",
        "timestamp": 1764000000,
        "upload_date": "20251124",
        "thumbnail": "https://i.ytimg.com/vi/x/maxresdefault.jpg",
        "view_count": 1234,
        "heatmap": [
            {"start_time": i * 6.0, "end_time": (i + 1) * 6.0, "value": 0.1} for i in range(100)
        ],
    }
    base.update(overrides)
    return base


# --- Links ----------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "link",
    [
        f"https://www.youtube.com/watch?v={YT}",
        f"https://youtube.com/watch?v={YT}&t=42s",
        f"http://m.youtube.com/watch?feature=share&v={YT}",
        f"music.youtube.com/watch?v={YT}",
        f"www.youtube.com/watch/?v={YT}#frag",
        f"https://youtu.be/{YT}",
        f"youtu.be/{YT}?si=abc",
        f"https://www.youtube.com/live/{YT}",
        f"https://youtube.com/live/{YT}?feature=share",
        f"  HTTPS://WWW.YOUTUBE.COM/watch?v={YT}  ",
        VIDEO_ID,
    ],
)
def test_youtube_links_parse_to_a_prefixed_id(link: str) -> None:
    assert parse_vod(link) == VIDEO_ID
    assert is_youtube_video_id(VIDEO_ID)


def test_a_youtube_id_keeps_its_case() -> None:
    assert parse_vod("https://youtu.be/AbCdEfGhIjK") == "yt-AbCdEfGhIjK"


@pytest.mark.parametrize(
    "link",
    [
        "https://www.youtube.com/watch?v=short",  # not 11 characters
        f"https://www.youtube.com/watch?v={YT}x",  # 12 characters
        f"https://youtube.com/embed/{YT}",
        "https://www.youtube.com/@SomeChannel",
        f"https://youtubeXcom/watch?v={YT}",  # the dot is literal
        f"https://evil.example/youtu.be/{YT}",
        f"yt-{YT[:10]}",
        f"YT-{YT}",
    ],
)
def test_other_youtube_shapes_are_not_videos(link: str) -> None:
    assert parse_vod(link) is None


def test_twitch_links_still_parse_to_digits() -> None:
    assert parse_vod("https://www.twitch.tv/videos/2345678901") == "2345678901"
    assert parse_vod("2345678901") == "2345678901"
    assert not is_youtube_video_id("2345678901")


@pytest.mark.parametrize(
    "link",
    [
        f"https://www.youtube.com/shorts/{YT}",
        f"youtube.com/shorts/{YT}?feature=share",
        f"m.youtube.com/shorts/{YT}",
    ],
)
def test_shorts_get_their_own_message(link: str) -> None:
    assert parse_vod(link) is None
    assert is_youtube_shorts(link)
    assert invalid_vod_message(link) == YOUTUBE_SHORTS_MESSAGE
    assert "Shorts aren't supported" in YOUTUBE_SHORTS_MESSAGE


def test_anything_else_gets_the_stream_or_video_message() -> None:
    assert invalid_vod_message("not a link") == INVALID_VOD_LINK_MESSAGE
    assert "stream or video" in INVALID_VOD_LINK_MESSAGE


def test_video_ids_and_urls_cover_both_platforms(tmp_path: Path) -> None:
    assert validate_video_id(VIDEO_ID) == VIDEO_ID
    assert vod_url(VIDEO_ID) == f"https://www.youtube.com/watch?v={YT}"
    assert youtube_id(VIDEO_ID) == YT
    key = video_path_key(VIDEO_ID)
    assert youtube_video_path(tmp_path, VIDEO_ID) == tmp_path / "raw/video" / key / "full.mp4"
    for bad in (f"yt-{YT}/..", "yt-../../etc/x", f"yt-{YT} "):
        with pytest.raises(InvalidVideoIdError):
            validate_video_id(bad)
    with pytest.raises(ValueError, match="isn't a YouTube video ID"):
        youtube_id("2345678901")


def test_ids_that_differ_only_in_case_never_share_a_file(tmp_path: Path) -> None:
    # Windows and macOS ignore case by default; YouTube doesn't (R7).
    upper, lower = f"yt-{YT}", f"yt-{YT.lower()}"
    keys = {video_path_key(upper), video_path_key(lower)}
    assert len({k.lower() for k in keys}) == 2
    for video_id in (upper, lower, "2345678901"):
        assert video_id_from_path_key(video_path_key(video_id)) == video_id
    assert video_path_key("2345678901") == "2345678901"  # Twitch paths are unchanged
    for path_of in (youtube_video_path, youtube_meta_path, normalized_audio_path):
        a, b = path_of(tmp_path, upper), path_of(tmp_path, lower)
        assert str(a).lower() != str(b).lower()
    for bad in ("yt-abc", f"yt-{YT.lower()}-fff", f"yt-{YT.lower()}-001x", "yt-AbCdEfGhIjK"):
        with pytest.raises(InvalidVideoIdError):
            video_id_from_path_key(bad)


def test_audio_of_ids_that_differ_only_in_case_is_kept_apart(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    source = make_test_media("a.m4a", duration_s=2.0, video_size=None)
    upper, lower = f"yt-{YT}", f"yt-{YT.lower()}"
    asked: list[str] = []

    def fake(request: DownloadRequest, /) -> DownloadedMedia:
        asked.append(request.url)
        path = request.output_dir / f"{request.stem}.m4a"
        path.write_bytes(source.read_bytes())
        return DownloadedMedia(path, 2.0)

    first = download_audio(upper, data_dir=tmp_path, downloader=fake)
    second = download_audio(lower, data_dir=tmp_path, downloader=fake)

    assert first != second
    assert len(asked) == 2  # the second video's audio is its own download, not the first's
    assert first.is_file()
    assert second.is_file()


def test_youtube_downloads_ask_for_a_js_runtime_and_the_audio_format(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.tools import discovery
    from autoclipper.tools.discovery import JsRuntime

    monkeypatch.setenv("AUTOCLIPPER_TOOLS_DIR", str(tmp_path / "tools"))
    monkeypatch.setattr(discovery, "youtube_runtime", lambda settings=None: None)
    request = DownloadRequest(
        vod_url(VIDEO_ID), tmp_path, "x", format=YOUTUBE_AUDIO_FORMAT_SELECTOR
    )
    options = ytdlp_options(request)
    assert options["format"] == YOUTUBE_AUDIO_FORMAT_SELECTOR
    assert options["remote_components"] == ["ejs:github"]
    runtimes = options["js_runtimes"]
    assert isinstance(runtimes, dict)
    assert runtimes == {"deno": {}, "node": {}}  # none found: yt-dlp looks for either
    assert options["cachedir"] == str(tmp_path / "tools" / "yt-dlp-cache")
    # The runtime preflight approved is the one yt-dlp gets (R10).
    deno = JsRuntime(name="deno", path=tmp_path / "deno.exe", source="managed")
    monkeypatch.setattr(discovery, "youtube_runtime", lambda settings=None: deno)
    runtimes = ytdlp_options(request)["js_runtimes"]
    assert runtimes == {"deno": {"path": str(tmp_path / "deno.exe")}}
    # A Twitch download is unchanged: no JS runtime, the audio-only selector.
    twitch = ytdlp_options(DownloadRequest(vod_url("2345678901"), tmp_path, "x"))
    assert "js_runtimes" not in twitch
    assert twitch["format"] != YOUTUBE_AUDIO_FORMAT_SELECTOR


# --- The video's details --------------------------------------------------------------------------


def test_details_come_from_the_info_dict() -> None:
    video = youtube_video_from_info(info(), video_id=VIDEO_ID, fetched_at=NOW)

    assert video.title == "A long stream replay"
    assert video.channel_name == "Some Channel"
    assert video.channel_handle == "SomeChannel"
    assert video.duration_s == 600.0
    assert video.created_at == datetime.fromtimestamp(1764000000, tz=UTC)
    assert video.heatmap is not None
    assert len(video.heatmap) == 100
    vod = to_vod(video)
    assert (vod.video_id, vod.type, vod.duration_s, vod.muted_segments) == (
        VIDEO_ID,
        "archive",
        600.0,
        (),
    )
    assert vod.broadcaster_id == "UCabcdefghijklmnopqrstuv"
    channel = to_broadcaster(video)
    assert (channel.login, channel.display_name) == ("somechannel", "Some Channel")


def test_details_fall_back_when_fields_are_missing() -> None:
    sparse = {"id": YT, "duration": 61.5, "upload_date": "20251124"}
    video = youtube_video_from_info(sparse, video_id=VIDEO_ID, fetched_at=NOW)

    assert video.title == VIDEO_ID
    assert video.channel_id == "youtube"
    assert video.channel_handle is None
    assert video.created_at == datetime(2025, 11, 24, tzinfo=UTC)
    assert video.heatmap is None
    assert video.view_count == 0


@pytest.mark.parametrize(
    "overrides",
    [
        {"live_status": "is_live"},
        {"live_status": "is_upcoming"},
        {"live_status": "post_live"},
        {"is_live": True, "live_status": None},
        {"duration": None},
        {"duration": 0},
    ],
)
def test_live_upcoming_or_lengthless_videos_are_unsupported(overrides: dict[str, object]) -> None:
    with pytest.raises(YouTubeLookupError) as caught:
        youtube_video_from_info(info(**overrides), video_id=VIDEO_ID, fetched_at=NOW)
    assert caught.value.problem == "unsupported"


@pytest.mark.parametrize(
    ("error", "problem"),
    [
        (
            f"ERROR: [youtube] {YT}: Private video. Sign in if you've been granted access",
            "unavailable",
        ),
        (f"ERROR: [youtube] {YT}: Video unavailable. This video has been removed", "unavailable"),
        (f"ERROR: [youtube] {YT}: Join this channel to get access to members-only", "unavailable"),
        (f"ERROR: [youtube] {YT}: Sign in to confirm your age", "unavailable"),
        (f"ERROR: [youtube] {YT}: Sign in to confirm you're not a bot", "failed"),
        ("ERROR: Unable to download webpage: <urlopen error timed out>", "failed"),
        ("ERROR: something new went wrong", "failed"),
    ],
)
def test_lookup_errors_are_classified(error: str, problem: str) -> None:
    def fetch(url: str) -> Mapping[str, object]:
        assert url == f"https://www.youtube.com/watch?v={YT}"
        raise RuntimeError(error)

    with pytest.raises(YouTubeLookupError) as caught:
        fetch_youtube_video(VIDEO_ID, fetch_info=fetch, clock=lambda: NOW)
    assert caught.value.problem == problem
    assert YT not in caught.value.message  # the user's message has no tool output


def test_the_details_and_curve_are_saved_and_read_back(tmp_path: Path) -> None:
    video = fetch_youtube_video(VIDEO_ID, fetch_info=lambda _: info(), clock=lambda: NOW)
    assert not youtube_meta_exists(tmp_path, VIDEO_ID)

    write_youtube_meta(tmp_path, video)

    assert youtube_meta_exists(tmp_path, VIDEO_ID)
    assert read_youtube_heatmap(tmp_path, VIDEO_ID) == video.heatmap
    assert not list(tmp_path.rglob("*.part"))


def test_a_video_without_a_curve_reads_back_none(tmp_path: Path) -> None:
    video = fetch_youtube_video(
        VIDEO_ID, fetch_info=lambda _: info(heatmap=None), clock=lambda: NOW
    )
    write_youtube_meta(tmp_path, video)
    assert read_youtube_heatmap(tmp_path, VIDEO_ID) is None
    assert read_youtube_heatmap(tmp_path, "yt-AAAAAAAAAAA") is None  # nothing saved


def test_parse_heatmap_drops_bad_points_and_sorts() -> None:
    raw = [
        {"start_time": 6, "end_time": 12, "value": 0.5},
        {"start_time": 0, "end_time": 6, "value": 1.7},  # clamped to 1
        {"start_time": 12, "end_time": 12, "value": 0.3},  # empty span
        {"start_time": -1, "end_time": 3, "value": 0.3},  # negative start
        {"start_time": 18, "end_time": 24, "value": float("nan")},
        {"start_time": 24, "end_time": 30, "value": True},  # a bool isn't a number
        "junk",
    ]
    assert parse_heatmap(raw) == (HeatmapPoint(0, 6, 1.0), HeatmapPoint(6, 12, 0.5))
    assert parse_heatmap([]) is None
    assert parse_heatmap(None) is None
    assert parse_heatmap("0,1") is None


# --- The curve as window scores -------------------------------------------------------------------


def windows_for(duration_s: float) -> pl.DataFrame:
    return make_windows(VIDEO_ID, duration_s, ())


def scores(duration_s: float, heatmap: list[HeatmapPoint]) -> list[float]:
    return heatmap_window_scores(windows_for(duration_s), heatmap)["score"].to_list()


def test_each_window_gets_the_overlap_weighted_mean() -> None:
    # Uneven points: 0-4 s at 0.2, 4-25 s at 0.8, 25-30 s at 0.4.
    curve = [HeatmapPoint(0, 4, 0.2), HeatmapPoint(4, 25, 0.8), HeatmapPoint(25, 30, 0.4)]

    got = scores(30.0, curve)

    assert got[0] == pytest.approx((4 * 0.2 + 6 * 0.8) / 10)
    assert got[1] == pytest.approx(0.8)
    assert got[2] == pytest.approx((5 * 0.8 + 5 * 0.4) / 10)


def test_the_opening_is_capped_at_the_next_point() -> None:
    curve = [HeatmapPoint(0, 10, 1.0), HeatmapPoint(10, 20, 0.3), HeatmapPoint(20, 30, 0.9)]

    got = scores(30.0, curve)

    assert got == pytest.approx([0.3, 0.3, 0.9])
    assert replay_peak(curve, 0.0, 15.0) == pytest.approx(0.3)
    assert replay_peak(curve, 15.0, 30.0) == pytest.approx(0.9)


def test_a_video_shorter_than_its_curve_reads_only_its_part() -> None:
    curve = [HeatmapPoint(i * 6.0, (i + 1) * 6.0, i / 10) for i in range(10)]  # 60 s

    got = heatmap_window_scores(windows_for(25.0), curve)

    assert got.height == windows_for(25.0).height
    assert got["score"].max() is not None
    assert all(0.0 <= value <= 1.0 for value in got["score"].to_list())


def test_windows_the_curve_does_not_reach_score_zero() -> None:
    curve = [HeatmapPoint(0, 10, 0.4), HeatmapPoint(10, 20, 0.6)]

    got = scores(40.0, curve)

    assert got[:2] == pytest.approx([0.4, 0.6])
    assert got[2:] == [0.0, 0.0]
    assert replay_peak(curve, 25.0, 40.0) is None


def test_scores_keep_the_windows_ids_and_order() -> None:
    windows = windows_for(30.0)
    got = heatmap_window_scores(windows, [HeatmapPoint(0, 30, 0.5)])
    assert got.columns == ["window_id", "start_s", "end_s", "score"]
    assert got["window_id"].to_list() == windows["window_id"].to_list()


# --- Second review (#377) ------------------------------------------------------------------------


def _media_404() -> RuntimeError:
    from yt_dlp.networking.common import Response
    from yt_dlp.networking.exceptions import HTTPError

    response = Response(io.BytesIO(b""), "https://media.example/videoplayback", {}, 404)
    error = RuntimeError("ERROR: unable to download video data: HTTP Error 404")
    error.__cause__ = HTTPError(response)
    return error


def test_a_media_404_is_a_gone_twitch_vod_but_a_failed_youtube_transfer() -> None:
    # R1d: Twitch keeps its rule; a YouTube media host's 404 is tried again.
    assert isinstance(classify_download_error(_media_404(), "123"), VodUnavailableError)
    youtube = classify_download_error(_media_404(), "yt-x", media_gone_is_unavailable=False)
    assert isinstance(youtube, DownloadNetworkError)


def test_a_youtube_audio_404_is_tried_again(tmp_path: Path) -> None:
    def missing(_: DownloadRequest, /) -> DownloadedMedia:
        raise _media_404()

    with pytest.raises(DownloadNetworkError):
        download_audio(VIDEO_ID, data_dir=tmp_path, downloader=missing)


# --- Coverage: lookup, saved details and download edge cases --------------------------------------


def test_ytdlp_info_asks_ytdlp_for_the_page_without_downloading(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[dict[str, object], str, bool]] = []
    result = info()

    class FakeYoutubeDL:
        def __init__(self, options: dict[str, object]) -> None:
            self.options = options

        def __enter__(self) -> Self:
            return self

        def __exit__(self, *exc: object) -> None:
            del exc

        def extract_info(self, url: str, *, download: bool) -> object:
            calls.append((self.options, url, download))
            return result

    class FakeYtDlpModule(types.ModuleType):
        YoutubeDL = FakeYoutubeDL

    monkeypatch.setitem(sys.modules, "yt_dlp", FakeYtDlpModule("yt_dlp"))
    url = vod_url(VIDEO_ID)

    assert ytdlp_info(url) == result
    assert len(calls) == 1
    options, asked_url, download = calls[0]
    assert asked_url == url
    assert download is False
    assert options["skip_download"] is True
    assert options["noplaylist"] is True
    assert options["noprogress"] is True
    assert options["color"] == "never"
    assert options["remote_components"] == ["ejs:github"]
    assert options["logger"] is not None


@pytest.mark.parametrize("result", [None, ["not", "a", "mapping"]])
def test_ytdlp_info_rejects_details_that_are_not_a_mapping(
    monkeypatch: pytest.MonkeyPatch, result: object
) -> None:
    class FakeYoutubeDL:
        def __init__(self, options: dict[str, object]) -> None:
            del options

        def __enter__(self) -> Self:
            return self

        def __exit__(self, *exc: object) -> None:
            del exc

        def extract_info(self, url: str, *, download: bool) -> object:
            del url, download
            return result

    class FakeYtDlpModule(types.ModuleType):
        YoutubeDL = FakeYoutubeDL

    monkeypatch.setitem(sys.modules, "yt_dlp", FakeYtDlpModule("yt_dlp"))

    with pytest.raises(YouTubeLookupError) as caught:
        ytdlp_info(vod_url(VIDEO_ID))
    assert caught.value.problem == "failed"
    assert caught.value.message == "YouTube didn't return this video's details."


def test_a_lookup_error_from_the_fetcher_is_kept() -> None:
    original = YouTubeLookupError("unsupported", "Wait for the replay.")

    def fetch(url: str) -> Mapping[str, object]:
        assert url == vod_url(VIDEO_ID)
        raise original

    with pytest.raises(YouTubeLookupError) as caught:
        fetch_youtube_video(VIDEO_ID, fetch_info=fetch)
    assert caught.value is original


def test_a_bad_timestamp_falls_back_to_the_upload_date() -> None:
    video = youtube_video_from_info(
        {"duration": 60, "timestamp": 10**30, "upload_date": "20251124"},
        video_id=VIDEO_ID,
        fetched_at=NOW,
    )
    assert video.created_at == datetime(2025, 11, 24, tzinfo=UTC)


@pytest.mark.parametrize("upload_date", ["20250230", "2025-11-24", None])
def test_an_invalid_or_missing_upload_date_falls_back_to_fetched_at(
    upload_date: str | None,
) -> None:
    raw: dict[str, object] = {"duration": 60}
    if upload_date is not None:
        raw["upload_date"] = upload_date
    video = youtube_video_from_info(raw, video_id=VIDEO_ID, fetched_at=NOW)
    assert video.created_at == NOW


def test_channel_fields_fall_back_to_uploader_and_channel_id() -> None:
    video = youtube_video_from_info(
        {
            "duration": 60,
            "channel_id": "UCx",
            "uploader": "Uploader",
            "uploader_id": "plain",
        },
        video_id=VIDEO_ID,
        fetched_at=NOW,
    )
    assert video.channel_handle is None
    assert video.channel_name == "Uploader"
    channel = to_broadcaster(video)
    assert (channel.broadcaster_id, channel.login, channel.display_name) == (
        "UCx",
        "ucx",
        "Uploader",
    )


def test_a_failed_meta_save_removes_its_part_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = fetch_youtube_video(VIDEO_ID, fetch_info=lambda _: info(), clock=lambda: NOW)

    def fail_replace(source: Path, target: Path) -> None:
        del source, target
        raise OSError("disk full")

    monkeypatch.setattr(youtube_mod, "replace_with_retry", fail_replace)
    with pytest.raises(OSError, match="disk full"):
        write_youtube_meta(tmp_path, video)
    folder = youtube_meta_path(tmp_path, VIDEO_ID).parent
    assert list(folder.iterdir()) == []


@pytest.mark.parametrize(
    "content",
    [
        "not json",
        "[]",
        '{"heatmap": null}',
        '{"heatmap": "bad"}',
        '{"heatmap": [[0, 1], "junk", [0, 1, 0.5, 2]]}',
    ],
)
def test_saved_heatmaps_that_are_missing_or_malformed_read_as_none(
    tmp_path: Path, content: str
) -> None:
    path = youtube_meta_path(tmp_path, VIDEO_ID)
    path.parent.mkdir(parents=True)
    path.write_text(content, encoding="utf-8")
    assert read_youtube_heatmap(tmp_path, VIDEO_ID) is None


def test_curve_recheck_ignores_missing_broken_or_curved_saved_details(tmp_path: Path) -> None:
    assert curve_recheck_due(tmp_path, VIDEO_ID, NOW) is False
    path = youtube_meta_path(tmp_path, VIDEO_ID)
    path.parent.mkdir(parents=True)
    path.write_text("not json", encoding="utf-8")
    assert curve_recheck_due(tmp_path, VIDEO_ID, NOW) is False
    path.write_text("[]", encoding="utf-8")
    assert curve_recheck_due(tmp_path, VIDEO_ID, NOW) is False
    path.write_text(
        json.dumps({"heatmap": [[0.0, 6.0, 0.5]], "fetched_at": "2020-01-01T00:00:00+00:00"}),
        encoding="utf-8",
    )
    assert curve_recheck_due(tmp_path, VIDEO_ID, NOW) is False


def test_curve_recheck_asks_again_for_old_or_undated_details(tmp_path: Path) -> None:
    path = youtube_meta_path(tmp_path, VIDEO_ID)
    path.parent.mkdir(parents=True)

    def due(payload: dict[str, object], now: datetime) -> bool:
        path.write_text(json.dumps(payload), encoding="utf-8")
        return curve_recheck_due(tmp_path, VIDEO_ID, now)

    assert due({"heatmap": None, "fetched_at": "bad"}, NOW) is True
    assert due({"heatmap": None}, NOW) is True
    # Naive save times are UTC: under an hour old doesn't retry, an hour old does.
    assert due({"heatmap": None, "fetched_at": "2026-12-01T11:30:00"}, NOW) is False
    assert due({"heatmap": None, "fetched_at": "2026-12-01T10:30:00"}, NOW) is True
    assert due({"heatmap": None, "fetched_at": "2026-12-01T11:00:00+00:00"}, NOW) is True


class _FakeMediaRunner:
    """Plays FFprobe and FFmpeg for download checks without running either binary."""

    def __init__(
        self,
        media: dict[str, list[tuple[str, float]]],
        *,
        join: str | BaseException = "write",
    ) -> None:
        self.media = media
        self.join = join
        self.commands: list[FFmpegCommand] = []

    def __call__(self, command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del timeout_s
        self.commands.append(command)
        if command.program == "ffmpeg":
            output = Path(command.args[-1])
            if isinstance(self.join, BaseException):
                raise self.join
            if self.join == "write":
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(b"joined")
            return CommandResult(0)
        entries = command.args[command.args.index("-show_entries") + 1]
        source = Path(command.args[-1])
        streams = self.media[source.name]
        if entries.startswith("packet="):
            packets = [
                {
                    "stream_index": index,
                    "pts_time": "0.000000",
                    "duration_time": f"{duration:.6f}",
                }
                for index, (_kind, duration) in enumerate(streams)
            ]
            return CommandResult(0, stdout=json.dumps({"packets": packets}).encode("utf-8"))
        stream_entries: list[dict[str, object]] = []
        for index, (kind, duration) in enumerate(streams):
            stream: dict[str, object] = {
                "index": index,
                "codec_type": kind,
                "start_time": "0.000000",
                "duration": f"{duration:.6f}",
            }
            if kind == "video":
                stream.update(
                    {"codec_name": "h264", "width": 64, "height": 36, "pix_fmt": "yuv420p"}
                )
            else:
                stream.update({"codec_name": "aac", "sample_rate": "48000", "channels": 2})
            stream_entries.append(stream)
        container_duration = max((duration for _, duration in streams), default=10.0)
        payload = {
            "format": {
                "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
                "duration": f"{container_duration:.6f}",
                "start_time": "0.000000",
            },
            "streams": stream_entries,
        }
        return CommandResult(0, stdout=json.dumps(payload).encode("utf-8"))


def _probe_file(tmp_path: Path) -> Path:
    path = tmp_path / "probe.mp4"
    path.write_bytes(b"media")
    return path


def _enough_space(directory: Path) -> int:
    del directory
    return 10**12


def _staged_download(tmp_path: Path) -> tuple[Path, Path, Path]:
    data = tmp_path / "data"
    staged = youtube_video_path(data, VIDEO_ID).with_name("video.download.mp4")
    staged.parent.mkdir(parents=True)
    staged.write_bytes(b"video")
    audio = tmp_path / "audio.m4a"
    audio.write_bytes(b"audio")
    return data, staged, audio


def test_covered_span_without_streams_is_two_nones(tmp_path: Path) -> None:
    path = _probe_file(tmp_path)
    runner = _FakeMediaRunner({path.name: []})
    assert youtube_mod._covered_s(path, runner) == (None, None)


@pytest.mark.parametrize(
    ("streams", "expected"),
    [
        ([("audio", 10.0)], "the joined file's video has no stream"),
        ([("video", 10.0)], "the joined file's audio has no stream"),
    ],
)
def test_a_joined_file_missing_a_stream_is_a_problem(
    tmp_path: Path, streams: list[tuple[str, float]], expected: str
) -> None:
    path = _probe_file(tmp_path)
    runner = _FakeMediaRunner({path.name: streams})
    assert youtube_mod._joined_problem(path, 10.0, runner) == expected


def test_an_unreadable_joined_file_is_reported_as_a_problem(tmp_path: Path) -> None:
    problem = youtube_mod._joined_problem(tmp_path / "gone.mp4", 10.0, None)
    assert problem is not None
    assert problem.startswith("the joined file can't be read: ")


def test_an_existing_complete_joined_video_is_returned_without_download(
    tmp_path: Path,
) -> None:
    data = tmp_path / "data"
    final = youtube_video_path(data, VIDEO_ID)
    final.parent.mkdir(parents=True)
    final.write_bytes(b"joined")
    runner = _FakeMediaRunner({"full.mp4": [("video", 10.0), ("audio", 10.0)]})

    def no_download(request: DownloadRequest) -> DownloadedMedia:
        raise AssertionError(f"should not download {request.url}")

    joined = youtube_mod.download_youtube_video(
        VIDEO_ID,
        data_dir=data,
        audio_file=tmp_path / "unused.m4a",
        duration_s=10.0,
        downloader=no_download,
        runner=runner,
    )
    assert joined == final
    assert runner.commands


@pytest.mark.parametrize("name", ["full.mp4", "video.download.mp4"])
@pytest.mark.parametrize("problem", ["missing", "slow"])
def test_a_check_that_could_not_run_keeps_the_downloaded_video(
    tmp_path: Path, name: str, problem: str
) -> None:
    data = tmp_path / "data"
    kept = youtube_video_path(data, VIDEO_ID).with_name(name)
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"gigabytes of video")

    def broken_tool(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if problem == "missing":
            raise FFmpegNotFoundError("ffprobe")
        raise FFmpegTimeoutError(command, timeout_s, b"")

    def no_download(request: DownloadRequest) -> DownloadedMedia:
        raise AssertionError(f"should not download {request.url}")

    with pytest.raises(FFmpegError):
        youtube_mod.download_youtube_video(
            VIDEO_ID,
            data_dir=data,
            audio_file=tmp_path / "unused.m4a",
            duration_s=10.0,
            downloader=no_download,
            runner=broken_tool,
        )
    assert kept.read_bytes() == b"gigabytes of video"


def test_a_download_without_a_known_length_skips_the_size_estimate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    called: list[DownloadRequest] = []

    def fail_download(request: DownloadRequest) -> DownloadedMedia:
        called.append(request)
        raise RuntimeError("ERROR: Unable to download webpage: timed out")

    def unexpected_free_space(directory: Path) -> int:
        del directory
        raise AssertionError("free space shouldn't be checked before an unestimated download")

    monkeypatch.setattr(disk_space, "free_bytes", unexpected_free_space)
    data = tmp_path / "data"
    with pytest.raises(DownloadNetworkError):
        youtube_mod.download_youtube_video(
            VIDEO_ID,
            data_dir=data,
            audio_file=tmp_path / "audio.m4a",
            duration_s=None,
            downloader=fail_download,
        )
    assert len(called) == 1
    assert called[0].url == vod_url(VIDEO_ID)
    assert called[0].format == VIDEO_FORMAT_SELECTOR
    assert youtube_video_path(data, VIDEO_ID).parent.is_dir()


def test_a_joined_video_whose_picture_is_short_evicts_the_picture_and_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data, staged, audio = _staged_download(tmp_path)
    runner = _FakeMediaRunner(
        {
            "video.download.mp4": [("video", 10.0)],
            "full.part.mp4": [("video", 2.0), ("audio", 10.0)],
        }
    )
    monkeypatch.setattr(disk_space, "free_bytes", _enough_space)
    with pytest.raises(DownloadIntegrityError) as caught:
        youtube_mod.download_youtube_video(
            VIDEO_ID, data_dir=data, audio_file=audio, duration_s=10.0, runner=runner
        )
    assert "the joined file's video plays 2.0 s" in str(caught.value)
    final = youtube_video_path(data, VIDEO_ID)
    assert not staged.exists()
    assert not final.exists()
    assert list(final.parent.iterdir()) == []


def test_a_joined_video_whose_sound_is_short_keeps_the_picture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data, staged, audio = _staged_download(tmp_path)
    runner = _FakeMediaRunner(
        {
            "video.download.mp4": [("video", 10.0)],
            "full.part.mp4": [("video", 10.0), ("audio", 2.0)],
        }
    )
    monkeypatch.setattr(disk_space, "free_bytes", _enough_space)
    with pytest.raises(DownloadIntegrityError) as caught:
        youtube_mod.download_youtube_video(
            VIDEO_ID, data_dir=data, audio_file=audio, duration_s=10.0, runner=runner
        )
    assert "the joined file's audio plays 2.0 s" in str(caught.value)
    final = youtube_video_path(data, VIDEO_ID)
    assert staged.is_file()
    assert not final.exists()
    assert not (final.parent / "full.part.mp4").exists()


def test_an_os_error_while_joining_keeps_the_picture_and_is_raised(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data, staged, audio = _staged_download(tmp_path)
    final = youtube_video_path(data, VIDEO_ID)
    partial = final.with_name("full.part.mp4")
    partial.write_bytes(b"stale partial")
    runner = _FakeMediaRunner(
        {
            "video.download.mp4": [("video", 10.0)],
            "full.part.mp4": [("video", 10.0), ("audio", 10.0)],
        },
        join=OSError("the join was interrupted"),
    )
    monkeypatch.setattr(disk_space, "free_bytes", _enough_space)
    with pytest.raises(OSError, match="the join was interrupted"):
        youtube_mod.download_youtube_video(
            VIDEO_ID, data_dir=data, audio_file=audio, duration_s=10.0, runner=runner
        )
    assert staged.is_file()
    assert not final.exists()
    assert not partial.exists()


def test_an_interrupted_join_cleans_up_the_partial_and_keeps_the_picture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data, staged, audio = _staged_download(tmp_path)
    final = youtube_video_path(data, VIDEO_ID)
    partial = final.with_name("full.part.mp4")
    partial.write_bytes(b"stale partial")
    runner = _FakeMediaRunner(
        {
            "video.download.mp4": [("video", 10.0)],
            "full.part.mp4": [("video", 10.0), ("audio", 10.0)],
        },
        join=KeyboardInterrupt(),
    )
    monkeypatch.setattr(disk_space, "free_bytes", _enough_space)
    with pytest.raises(KeyboardInterrupt):
        youtube_mod.download_youtube_video(
            VIDEO_ID, data_dir=data, audio_file=audio, duration_s=10.0, runner=runner
        )
    assert staged.is_file()
    assert not final.exists()
    assert not partial.exists()


# How a check can end without saying anything about the file: ffprobe was killed or crashed
# (POSIX, Windows), was told to stop, or couldn't open the file.
UNFINISHED_CHECKS = [
    pytest.param(-9, b"", id="killed"),
    pytest.param(0xC0000005, b"", id="crashed"),
    pytest.param(0xC000013A, b"", id="ctrl-c"),
    pytest.param(255, b"Exiting normally, received signal 2.", id="stopped"),
    pytest.param(1, b"full.mp4: Permission denied", id="locked"),
]


@pytest.mark.parametrize("name", ["full.mp4", "video.download.mp4"])
@pytest.mark.parametrize(("returncode", "stderr"), UNFINISHED_CHECKS)
def test_a_check_that_ended_early_keeps_the_downloaded_video(
    tmp_path: Path, name: str, returncode: int, stderr: bytes
) -> None:
    data = tmp_path / "data"
    kept = youtube_video_path(data, VIDEO_ID).with_name(name)
    kept.parent.mkdir(parents=True)
    kept.write_bytes(b"gigabytes of video")

    def ended_early(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(returncode, stderr=stderr)

    def no_download(request: DownloadRequest) -> DownloadedMedia:
        raise AssertionError(f"should not download {request.url}")

    with pytest.raises(FFmpegError):
        youtube_mod.download_youtube_video(
            VIDEO_ID,
            data_dir=data,
            audio_file=tmp_path / "unused.m4a",
            duration_s=10.0,
            downloader=no_download,
            runner=ended_early,
        )
    assert kept.read_bytes() == b"gigabytes of video"


def test_a_finished_video_ffprobe_calls_damaged_is_downloaded_again(tmp_path: Path) -> None:
    data = tmp_path / "data"
    final = youtube_video_path(data, VIDEO_ID)
    final.parent.mkdir(parents=True)
    final.write_bytes(b"not a video")
    asked: list[DownloadRequest] = []

    def damaged(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        del command, timeout_s
        return CommandResult(1, stderr=b"full.mp4: Invalid data found when processing input")

    def offline(request: DownloadRequest) -> DownloadedMedia:
        asked.append(request)
        raise RuntimeError("ERROR: Unable to download webpage: timed out")

    with pytest.raises(DownloadNetworkError):
        youtube_mod.download_youtube_video(
            VIDEO_ID,
            data_dir=data,
            audio_file=tmp_path / "unused.m4a",
            duration_s=None,
            downloader=offline,
            runner=damaged,
        )
    assert len(asked) == 1
    assert not final.exists()


@pytest.mark.parametrize(
    ("returncode", "stderr", "kept"),
    [
        *(pytest.param(*case.values, True, id=case.id) for case in UNFINISHED_CHECKS),
        pytest.param(1, b"Invalid data found when processing input", False, id="bad-picture"),
    ],
)
def test_a_join_that_was_stopped_keeps_the_picture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, returncode: int, stderr: bytes, kept: bool
) -> None:
    data, staged, audio = _staged_download(tmp_path)
    checks = _FakeMediaRunner({"video.download.mp4": [("video", 10.0)]})

    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if command.program == "ffmpeg":
            return CommandResult(returncode, stderr=stderr)
        return checks(command, timeout_s=timeout_s)

    monkeypatch.setattr(disk_space, "free_bytes", _enough_space)
    with pytest.raises(FFmpegError if kept else DownloadIntegrityError):
        youtube_mod.download_youtube_video(
            VIDEO_ID, data_dir=data, audio_file=audio, duration_s=10.0, runner=runner
        )
    assert staged.exists() is kept
