"""A YouTube job's progress estimate (#376): its download stage is the audio and the picture."""

from datetime import UTC, datetime

import pytest

from autoclipper.api.estimate import JobEstimate, cached_stages
from autoclipper.ingest.catalog import CatalogEntry
from autoclipper.ingest.vod import LOCAL_FILE_TOOL

NOW = datetime(2026, 12, 1, tzinfo=UTC)
VIDEO = "yt-dQw4w9WgXcQ"


def _entry(step: str, status: str = "ok", tool: str = "yt-dlp@2026.11.23") -> CatalogEntry:
    return CatalogEntry(step, VIDEO, status, tool, "1", NOW)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "video",
    [None, "failed"],
    ids=["picture never downloaded", "picture download failed"],
)
def test_kept_audio_without_the_picture_still_downloads(video: str | None) -> None:
    # A retry after the picture failed keeps the audio but still downloads the whole picture.
    catalog = {("vod_meta", VIDEO): _entry("vod_meta"), ("audio", VIDEO): _entry("audio")}
    if video is not None:
        catalog[("video", VIDEO)] = _entry("video", video)

    cached = cached_stages(catalog, VIDEO, local_audio=False)

    assert cached == {"resolving_vod"}


def test_kept_audio_and_picture_pass_over_the_download() -> None:
    catalog = {
        ("vod_meta", VIDEO): _entry("vod_meta"),
        ("audio", VIDEO): _entry("audio"),
        ("video", VIDEO): _entry("video"),
    }

    assert cached_stages(catalog, VIDEO, local_audio=False) == {
        "resolving_vod",
        "downloading_audio",
    }


def test_a_youtube_job_with_its_own_file_needs_no_picture() -> None:
    catalog = {("audio", VIDEO): _entry("audio", tool=LOCAL_FILE_TOOL)}

    assert cached_stages(catalog, VIDEO, local_audio=True) == {"downloading_audio"}


def test_a_youtube_job_whose_picture_is_still_to_download_expects_minutes() -> None:
    catalog = {("vod_meta", VIDEO): _entry("vod_meta"), ("audio", VIDEO): _entry("audio")}
    estimate = JobEstimate(
        started=0.0,
        vod_s=3600.0,
        youtube=True,
        cached=cached_stages(catalog, VIDEO, local_audio=False),
    )

    _, eta_s = estimate.estimate(0.0)

    assert eta_s is not None
    assert eta_s > 120.0
