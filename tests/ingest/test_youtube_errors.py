"""How YouTube's refusals are classified (#376): gone for good, not yet, or try again.

The wording is yt-dlp 2026.11.23's (yt_dlp/extractor/youtube/_video.py, extractor/common.py).
Nothing here reaches the network: yt-dlp's info and downloads are faked.
"""

from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path

import pytest

from autoclipper.ingest.catalog import read_catalog
from autoclipper.ingest.media import DownloadedMedia as _DownloadedMedia
from autoclipper.ingest.media import (
    DownloadNetworkError,
    DownloadRequest,
    VodUnavailableError,
    classify_download_error,
)
from autoclipper.ingest.vod import IngestTools, ingest_vod
from autoclipper.ingest.youtube import YouTubeLookupError, fetch_youtube_video

YT = "AbCdEfGhIjK"
VIDEO_ID = f"yt-{YT}"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)

# YouTube's answer once a session has asked for too many videos: "Video unavailable" is
# YouTube's heading, the rest says it is temporary (yt-dlp appends the rate-limit advice).
RATE_LIMITED = (
    f"ERROR: [youtube] {YT}: Video unavailable. This content isn't available, try again later. "
    "The current session has been rate-limited by YouTube for up to an hour. It is recommended "
    "to use `-t sleep` to add a delay between video requests to avoid exceeding the rate limit."
)
CAPTCHA = (
    f"ERROR: [youtube] {YT}: Video unavailable. YouTube is requiring a captcha challenge "
    "before playback"
)
GEO_BLOCKED = (
    f"ERROR: [youtube] {YT}: The uploader has not made this video available in your country"
)
GEO_DEFAULT = f"ERROR: [youtube] {YT}: This video is not available from your location due to geo"
NO_RECORDING = f"ERROR: [youtube] {YT}: This live stream recording is not available."


def _lookup(error: str) -> YouTubeLookupError:
    def fetch(_url: str) -> Mapping[str, object]:
        raise RuntimeError(error)

    with pytest.raises(YouTubeLookupError) as caught:
        fetch_youtube_video(VIDEO_ID, fetch_info=fetch, clock=lambda: NOW)
    return caught.value


@pytest.mark.parametrize("error", [RATE_LIMITED, CAPTCHA], ids=["rate limit", "captcha"])
def test_a_temporary_refusal_is_tried_again(error: str) -> None:
    caught = _lookup(error)

    assert caught.problem == "failed"
    assert "try again" in caught.message.lower()
    assert YT not in caught.message


@pytest.mark.parametrize(
    "error", [GEO_BLOCKED, GEO_DEFAULT, NO_RECORDING], ids=["geo", "geo default", "no recording"]
)
def test_a_lasting_refusal_is_unavailable(error: str) -> None:
    assert _lookup(error).problem == "unavailable"


def test_a_rate_limited_media_download_is_a_network_error() -> None:
    error = classify_download_error(
        RuntimeError(RATE_LIMITED), VIDEO_ID, media_gone_is_unavailable=False
    )

    assert isinstance(error, DownloadNetworkError)


def test_a_removed_video_is_still_unavailable_to_the_media_download() -> None:
    error = classify_download_error(
        RuntimeError(f"ERROR: [youtube] {YT}: Video unavailable. This video has been removed"),
        VIDEO_ID,
        media_gone_is_unavailable=False,
    )

    assert isinstance(error, VodUnavailableError)


def test_a_rate_limited_run_is_recorded_as_failed_so_the_next_run_asks_again(
    tmp_path: Path,
) -> None:
    # Recorded `unavailable`, the video would be skipped as gone by every later run.
    def refuse(_url: str) -> Mapping[str, object]:
        raise RuntimeError(RATE_LIMITED)

    def download(_request: DownloadRequest, /) -> _DownloadedMedia:
        raise RuntimeError(RATE_LIMITED)

    ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path,
        tools=IngestTools(
            downloader=download,
            clock=lambda: NOW,
            youtube_info=refuse,
            youtube_live_chat=lambda *_: False,
        ),
    )

    catalog = read_catalog(tmp_path)
    assert catalog[("vod_meta", VIDEO_ID)].status == "failed"
    assert catalog[("audio", VIDEO_ID)].status == "failed"
