"""The API with YouTube links (#376): the setup page's lookup and a job's media.

No network: yt-dlp's info dict is a fake, and the analysis is a fake that records its call.
"""

from collections.abc import Callable, Iterator, Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult, AnalysisWarning
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.twitch_api import Broadcaster
from autoclipper.ingest.vod import IngestTools
from autoclipper.ingest.youtube import youtube_video_path
from autoclipper.schemas import YOUTUBE_SHORTS_MESSAGE

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
YT = "AbCdEfGhIjK"
VIDEO_ID = f"yt-{YT}"
LINK = f"https://www.youtube.com/watch?v={YT}"


def info(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "id": YT,
        "title": "A YouTube replay",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "uploader_id": "@SomeChannel",
        "duration": 3600,
        "live_status": "was_live",
        "timestamp": 1764000000,
        "thumbnail": "https://i.ytimg.com/vi/x/maxresdefault.jpg",
    }
    base.update(overrides)
    return base


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


class FakeAnalyze:
    """Records the call and returns a done result for the YouTube video."""

    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        scenario = mock.scenario_for("9000000001").result
        assert scenario is not None
        self.result: AnalysisResult = scenario.model_copy(
            update={"vod": scenario.vod.model_copy(update={"video_id": VIDEO_ID})}
        )

    def __call__(
        self,
        video_id: str,
        *,
        data_dir: Path,
        artifacts_dir: Path,
        tools: IngestTools,
        lexicon: Lexicon,
        video_file: Path | None,
        baseline: str,
        clock: Callable[[], datetime],
        on_stage: Callable[[str], None],
        on_warnings: Callable[[Sequence[AnalysisWarning]], None],
        range_start_s: float | None = None,
        range_end_s: float | None = None,
        clip_length: str = "auto",
        on_broadcaster: Callable[[Broadcaster], None] | None = None,
        on_stage_fraction: Callable[[str, float], None] | None = None,
    ) -> AnalysisResult:
        del artifacts_dir, tools, lexicon, baseline, clock, on_warnings, on_broadcaster
        del range_start_s, range_end_s, clip_length, on_stage_fraction
        self.calls.append({"video_id": video_id, "video_file": video_file, "data_dir": data_dir})
        for name, _ in mock.JOB_STAGES:
            on_stage(name)
        return self.result


def unused_fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"a YouTube job never fetches segments ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def make_client(
    tmp_path: Path, samples: SampleMedia
) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    clients: list[TestClient] = []

    def make(
        youtube_info: Callable[[str], Mapping[str, object]] | None = None, **kwargs: object
    ) -> tuple[TestClient, MockService]:
        options: dict[str, Any] = {
            "samples": samples,
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "auto_export_top": 0,
        }
        options.update(kwargs)
        service = MockService(**options)
        client = TestClient(create_app(service, youtube_info=youtube_info))
        client.__enter__()
        clients.append(client)
        return client, service

    yield make
    for client in clients:
        client.__exit__(None, None, None)


def pipeline(
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
    analyze: FakeAnalyze,
    youtube_info: Callable[[str], Mapping[str, object]] | None = None,
) -> tuple[TestClient, MockService]:
    return make_client(
        youtube_info,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=IngestTools,
        analyze=analyze,
        segment_fetcher=unused_fetcher,
    )


def test_the_lookup_reads_a_youtube_video_with_ytdlp(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    asked: list[str] = []

    def fetch(url: str) -> Mapping[str, object]:
        asked.append(url)
        return info()

    client, _ = pipeline(make_client, tmp_path, FakeAnalyze(), fetch)

    response = client.get(f"{API}/vods/lookup", params={"vod": f"https://youtu.be/{YT}"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["video_id"] == VIDEO_ID
    assert body["title"] == "A YouTube replay"
    assert body["broadcaster_display_name"] == "Some Channel"
    assert body["broadcaster_login"] == "somechannel"
    assert body["duration_s"] == 3600
    assert body["thumbnail_url"] == "https://i.ytimg.com/vi/x/maxresdefault.jpg"
    assert body["created_at"] == datetime.fromtimestamp(1764000000, tz=UTC).isoformat().replace(
        "+00:00", "Z"
    )
    assert asked == [LINK]


@pytest.mark.parametrize(
    ("fetch_error", "overrides", "status", "code"),
    [
        ("ERROR: [youtube] x: Private video", None, 404, "vod_unavailable"),
        (None, {"live_status": "is_live"}, 422, "vod_unsupported"),
        (
            "ERROR: [youtube] x: Sign in to confirm you're not a bot",
            None,
            502,
            "upstream_unavailable",
        ),
    ],
)
def test_lookup_errors_use_the_contract_codes(
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
    fetch_error: str | None,
    overrides: dict[str, object] | None,
    status: int,
    code: str,
) -> None:
    def fetch(_: str) -> Mapping[str, object]:
        if fetch_error is not None:
            raise RuntimeError(fetch_error)
        return info(**(overrides or {}))

    client, _ = pipeline(make_client, tmp_path, FakeAnalyze(), fetch)

    response = client.get(f"{API}/vods/lookup", params={"vod": LINK})

    assert response.status_code == status
    assert response.json()["error"]["code"] == code


def test_a_shorts_link_is_refused_with_its_own_message(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    client, _ = pipeline(make_client, tmp_path, FakeAnalyze())
    shorts = f"https://www.youtube.com/shorts/{YT}"

    lookup = client.get(f"{API}/vods/lookup", params={"vod": shorts})
    job = client.post(f"{API}/jobs", json={"vod": shorts})

    for response in (lookup, job):
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "invalid_vod_link"
        assert response.json()["error"]["message"] == YOUTUBE_SHORTS_MESSAGE


def test_a_youtube_job_reads_the_video_its_analysis_downloaded(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    analyze = FakeAnalyze()
    client, _ = pipeline(make_client, tmp_path, analyze)

    created = client.post(f"{API}/jobs", json={"vod": LINK})
    assert created.status_code == 201, created.text
    job = client.get(f"{API}/jobs/{created.json()['job_id']}").json()

    assert job["state"] == "done"
    assert job["video_id"] == VIDEO_ID
    assert job["video_source"] == "download"
    # The analysis downloads the YouTube video itself: no user file is passed in.
    assert analyze.calls == [
        {"video_id": VIDEO_ID, "video_file": None, "data_dir": tmp_path / "data"}
    ]
    # Its media is the downloaded file, like a user's file: missing until it's there, never a
    # Twitch segment download.
    media = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/media").json()
    assert media["preview"]["reason"] == "local_file_missing"
    joined = youtube_video_path(tmp_path / "data", VIDEO_ID)
    joined.parent.mkdir(parents=True)
    joined.write_bytes(b"x")
    media = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/media").json()
    assert media["preview"]["reason"] != "local_file_missing"
    assert media["export"]["status"] == "available"


def test_the_progress_says_what_a_youtube_analysis_does() -> None:
    progress = mock.stage_progress(3, youtube=True)
    assert progress.stage == "downloading_chat"
    assert "YouTube" in progress.message
    assert mock.stage_progress(4, youtube=True).message == "Downloading the video"
    assert mock.stage_progress(4).message == "Downloading audio"
