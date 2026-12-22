"""The API with YouTube links (#376): the setup page's lookup and a job's media.

No network: yt-dlp's info dict is a fake, and the analysis is a fake that records its call.
"""

import shutil
from collections.abc import Callable, Iterator, Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult, AnalysisWarning
from autoclipper.api import mock
from autoclipper.api import service as service_mod
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.export.clip import render_clip
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ffmpeg import ffmpeg_command, run_command
from autoclipper.ingest.media import DownloadedMedia, DownloadRequest, VideoSegment
from autoclipper.ingest.twitch_api import Broadcaster
from autoclipper.ingest.vod import IngestTools
from autoclipper.ingest.youtube import VIDEO_FORMAT_SELECTOR, youtube_video_path
from autoclipper.schemas import YOUTUBE_SHORTS_MESSAGE, CreateJobRequest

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
        baseline: str | None,
        clock: Callable[[], datetime],
        on_stage: Callable[[str], None],
        on_warnings: Callable[[Sequence[AnalysisWarning]], None],
        range_start_s: float | None = None,
        range_end_s: float | None = None,
        clip_length: str = "auto",
        clip_count: int | None = None,
        on_broadcaster: Callable[[Broadcaster], None] | None = None,
        on_stage_fraction: Callable[[str, float], None] | None = None,
    ) -> AnalysisResult:
        del artifacts_dir, tools, lexicon, baseline, clock, on_warnings, on_broadcaster
        del range_start_s, range_end_s, clip_length, clip_count, on_stage_fraction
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
    assert progress.message == "Downloading chat replay"
    assert mock.stage_progress(4, youtube=True).message == "Downloading the video"
    assert mock.stage_progress(4).message == "Downloading audio"


# --- Review fixes (#377) -------------------------------------------------------------------------

SHORT_S = 60.0


class FlakyYtDlp:
    """yt-dlp's two downloads from generated media; the first picture download times out."""

    def __init__(self, audio: Path, video: Path) -> None:
        self.audio = audio
        self.video = video
        self.picture_failures = 1
        self.formats: list[str | None] = []

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        self.formats.append(request.format)
        picture = request.format == VIDEO_FORMAT_SELECTOR
        if picture and self.picture_failures:
            self.picture_failures -= 1
            raise RuntimeError(f"ERROR: [youtube] {YT}: Read timed out.")
        source = self.video if picture else self.audio
        path = request.output_dir / f"{request.stem}{source.suffix}"
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, path)
        return DownloadedMedia(path, SHORT_S)


@pytest.mark.ffmpeg
def test_a_failed_picture_download_fails_the_job_and_posting_again_renders(
    make_client: Callable[..., tuple[TestClient, MockService]],
    make_test_media: Callable[..., Path],
    tmp_path: Path,
) -> None:
    # R1: the job doesn't finish without its video; the same POST tries again and works.
    audio = make_test_media("source.m4a", duration_s=SHORT_S, video_size=None)
    with_audio = make_test_media(
        "video.mp4", duration_s=SHORT_S, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    video = tmp_path / "video-only.mp4"
    run_command(ffmpeg_command("-y", "-i", with_audio, "-an", "-c", "copy", video), timeout_s=60)
    fake = FlakyYtDlp(audio, video)
    curve = [
        {"start_time": i * 6.0, "end_time": i * 6.0 + 6.0, "value": 1.0 if i == 5 else 0.2}
        for i in range(10)
    ]

    def tools_for() -> IngestTools:
        return IngestTools(
            downloader=fake,
            youtube_info=lambda _: info(duration=SHORT_S, heatmap=curve),
            youtube_live_chat=lambda *_: False,
        )

    client, _ = make_client(
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=tools_for,
        segment_fetcher=unused_fetcher,
        probe_video=None,
        render=render_clip,
    )  # analyze: the real `analyze_vod`

    first = client.post(f"{API}/jobs", json={"vod": LINK})
    assert first.status_code == 201, first.text
    failed = client.get(f"{API}/jobs/{first.json()['job_id']}").json()
    assert failed["state"] == "failed"
    assert failed["error"]["code"] == "upstream_unavailable"

    again = client.post(f"{API}/jobs", json={"vod": LINK})
    assert again.status_code == 201, again.text
    assert again.json()["job_id"] != failed["job_id"]
    job = client.get(f"{API}/jobs/{again.json()['job_id']}").json()
    assert job["state"] == "done", job["error"]
    top = client.get(f"{API}/jobs/{job['job_id']}/result").json()["candidates"][0]
    body = {
        "job_id": job["job_id"],
        "candidate_id": top["candidate_id"],
        "start_s": top["start_s"],
        "end_s": top["end_s"],
        "layout": "center_crop",
        "captions": False,
    }
    created = client.post(f"{API}/exports", json=body)
    assert created.status_code == 201, created.text
    export = client.get(f"{API}/exports/{created.json()['export_id']}").json()
    assert export["state"] == "done", export


def test_deleting_the_last_job_of_a_youtube_video_removes_its_download(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    # R8: the cached video is the whole video; it goes with the last job that reads it.
    client, _ = pipeline(make_client, tmp_path, FakeAnalyze())
    joined = youtube_video_path(tmp_path / "data", VIDEO_ID)
    joined.parent.mkdir(parents=True)
    joined.write_bytes(b"x" * 100)
    auto = client.post(f"{API}/jobs", json={"vod": LINK}).json()["job_id"]
    short = client.post(f"{API}/jobs", json={"vod": LINK, "clip_length": "short"}).json()["job_id"]
    assert auto != short

    kept = client.delete(f"{API}/jobs/{auto}")  # without its exports: everything stays
    assert kept.status_code == 200, kept.text
    assert joined.is_file()
    other = client.delete(f"{API}/jobs/{short}", params={"delete_exports": "true"})
    assert other.status_code == 200, other.text
    assert not joined.exists()
    assert not joined.parent.exists()


def test_a_download_another_job_reads_is_kept(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    client, _ = pipeline(make_client, tmp_path, FakeAnalyze())
    joined = youtube_video_path(tmp_path / "data", VIDEO_ID)
    joined.parent.mkdir(parents=True)
    joined.write_bytes(b"x" * 100)
    auto = client.post(f"{API}/jobs", json={"vod": LINK}).json()["job_id"]
    client.post(f"{API}/jobs", json={"vod": LINK, "clip_length": "short"})

    deleted = client.delete(f"{API}/jobs/{auto}", params={"delete_exports": "true"})

    assert deleted.status_code == 200, deleted.text
    assert joined.is_file()


# --- Second review (#377) ------------------------------------------------------------------------


def test_a_finished_youtube_job_without_its_video_is_not_reused(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    # R1c: a done job whose downloaded video is gone can't preview or export; a new POST makes a
    # new job (which downloads it again) instead of returning the broken one.
    analyze = FakeAnalyze()
    client, _ = pipeline(make_client, tmp_path, analyze)
    joined = youtube_video_path(tmp_path / "data", VIDEO_ID)
    joined.parent.mkdir(parents=True)
    joined.write_bytes(b"x" * 100)
    first = client.post(f"{API}/jobs", json={"vod": LINK})
    assert first.status_code == 201, first.text
    same = client.post(f"{API}/jobs", json={"vod": LINK})
    assert same.status_code == 200
    assert same.json()["job_id"] == first.json()["job_id"]

    joined.unlink()
    again = client.post(f"{API}/jobs", json={"vod": LINK})

    assert again.status_code == 201, again.text
    assert again.json()["job_id"] != first.json()["job_id"]
    assert len(analyze.calls) == 2


def test_a_job_registered_while_a_delete_runs_keeps_the_video(
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # R1c: the delete decided the download was unused, then a new analysis of the video
    # registered (and finished) before the file went. The file stays for the new job.
    client, service = pipeline(make_client, tmp_path, FakeAnalyze())
    joined = youtube_video_path(tmp_path / "data", VIDEO_ID)
    joined.parent.mkdir(parents=True)
    joined.write_bytes(b"x" * 100)
    old = client.post(f"{API}/jobs", json={"vod": LINK}).json()["job_id"]
    registered: list[str] = []
    real_is_within = service_mod._is_within

    def is_within(path: Path, root: Path) -> bool:
        # Outside the lock, after the delete's first check: another POST of the same link.
        if not registered and root.name == "analysis" and not service._lock.locked():
            registered.append(service.create_job(CreateJobRequest(vod=LINK))[0].job_id)
        return real_is_within(path, root)

    monkeypatch.setattr(service_mod, "_is_within", is_within)

    deleted = client.delete(f"{API}/jobs/{old}", params={"delete_exports": "true"})

    assert deleted.status_code == 200, deleted.text
    assert registered
    assert registered[0] != old
    assert joined.is_file()
    new = client.get(f"{API}/jobs/{registered[0]}").json()
    assert new["state"] == "done"
    media = client.get(f"{API}/jobs/{registered[0]}/candidates/c001/media").json()
    assert media["preview"]["reason"] != "local_file_missing"
    assert media["export"]["status"] == "available"
