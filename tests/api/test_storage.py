"""Tests for the Storage endpoints and cleanup (api-contract.md § 9.13)."""

import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import mock
from autoclipper.api import service as service_mod
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia, _SegmentState
from autoclipper.export.clip import ClipSpec
from autoclipper.export.cut import Interval
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.features.chat import load_lexicon
from autoclipper.ffmpeg import FFmpegError
from autoclipper.ingest.media import VideoSegment, video_path_key
from autoclipper.ingest.vod import IngestTools

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


def write(path: Path, size: int, fill: bytes = b"x") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(fill * size)
    return path


class WriteRenderer:
    """Writes a small file for each export without decoding media."""

    def __init__(self) -> None:
        self.specs: list[ClipSpec] = []

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        region: object,
        transcriber: object,
        on_stage: Callable[[str], None],
        on_warning: object = None,
        on_framing: object = None,
        on_caption_lines: object = None,
    ) -> None:
        del region, transcriber, on_warning, on_framing, on_caption_lines
        self.specs.append(spec)
        on_stage("rendering")
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"rendered clip")


class WriteHighlightsRenderer:
    """Writes a small file for each highlights video without decoding media."""

    def __call__(
        self,
        request: HighlightsRequest,
        /,
        *,
        transcriber: object,
        on_stage: Callable[[str], None],
    ) -> HighlightsResult:
        del transcriber
        on_stage("rendering")
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"rendered highlights")
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=sum(seg.end_s - seg.start_s for seg in request.segments),
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )


class FakeFetcher:
    """Writes a segment file for each requested range, recording the calls."""

    def __init__(self, raw_video: Path, payload: bytes = b"video-segment") -> None:
        self.raw_video = raw_video
        self.payload = payload
        self.calls: list[tuple[str, float, float]] = []

    def __call__(self, video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        self.calls.append((video_id, begin_s, end_s))
        directory = self.raw_video / video_id
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"segment-{round(begin_s)}-{round(end_s)}.mp4"
        path.write_bytes(self.payload)
        return VideoSegment(path, float(round(begin_s)), float(round(end_s)))


class FakeAnalyze:
    """Returns the mock result for any VOD without touching ingest."""

    def __init__(self) -> None:
        self.calls: list[str] = []

    def __call__(self, video_id: str, **kwargs: object) -> AnalysisResult:
        del kwargs
        self.calls.append(video_id)
        scenario = mock.scenario_for("9000000001")
        assert scenario.result is not None
        return scenario.result


def unused_fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def env(tmp_path: Path) -> dict[str, Path]:
    samples_dir = tmp_path / "samples"
    samples_dir.mkdir()
    samples = samples_dir / "preview.mp4"
    samples.write_bytes(b"preview.mp4" * 100)
    return {
        "data": tmp_path / "data",
        "artifacts": tmp_path / "artifacts",
        "output": tmp_path / "output",
        "samples": samples,
    }


@pytest.fixture
def make_client(
    env: dict[str, Path],
) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    clients: list[TestClient] = []

    def make(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": SampleMedia(env["samples"]),
            "output_dir": env["artifacts"],
            "step_s": 0.0,
            "synchronous": True,
            "render": WriteRenderer(),
            "highlights_render": WriteHighlightsRenderer(),
            "auto_export_top": 0,
            "data_dir": env["data"],
            "artifacts_dir": env["artifacts"],
            "job_runner": "pipeline",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "analyze": FakeAnalyze(),
            "segment_fetcher": FakeFetcher(env["data"] / "raw" / "video"),
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        client = TestClient(create_app(service), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        return client, service

    yield make
    for client in clients:
        client.__exit__(None, None, None)


def make_pipeline(
    make_client: Callable[..., tuple[TestClient, MockService]],
    env: dict[str, Path],
    *,
    fetcher: FakeFetcher | None = None,
) -> tuple[TestClient, MockService]:
    fetch = fetcher or FakeFetcher(env["data"] / "raw" / "video")
    return make_client(segment_fetcher=fetch)


def done_job(client: TestClient, vod: str = "9000000001") -> dict[str, Any]:
    response = client.post(f"{API}/jobs", json={"vod": vod})
    assert response.status_code == 201, response.text
    job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
    assert job["state"] == "done", job
    return job


def body_with_error(response: object) -> dict[str, Any]:
    return response.json()["error"]  # type: ignore[attr-defined]


def test_storage_reports_groups_vods_and_free_space(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    data, artifacts = env["data"], env["artifacts"]
    write(data / "raw" / "audio" / "111.mp4", 100)
    write(data / "raw" / "audio" / "111.part", 50)
    write(data / "raw" / "video" / "111" / "segment-0-10.mp4", 200)
    video_id = "yt-AbCdEfGhIjK"
    yt_key = video_path_key(video_id)
    write(data / "raw" / "video" / yt_key / "full.mp4", 300)
    write(data / "interim" / "audio" / "111.wav", 400)
    write(data / "interim" / "audio" / "111.source.json", 10)
    write(data / "raw" / "chat" / "111.json", 20)
    write(data / "interim" / "transcripts" / "111" / "a.json", 30)
    write(data / "interim" / "chat" / "111.parquet", 40)
    write(data / "processed" / "vods.parquet", 45)
    write(data / "catalog.parquet", 5)
    write(artifacts / "exports" / "exp_1.mp4", 500)
    write(artifacts / "exports" / "exp_1.captions.json", 15)
    write(artifacts / "highlights" / "hl_1.mp4", 600)
    write(artifacts / "media" / "med_1.mp4", 70)
    write(artifacts / "media" / "filmstrips" / "fs.jpg", 25)
    write(artifacts / "cache" / "models" / "x.bin", 35)
    write(artifacts / "facecam" / "vods" / "111.json", 12)
    write(artifacts / "mock-media" / "preview.mp4", 8)
    write(artifacts / "analysis" / "111.json", 90)
    write(artifacts / "uploads" / "upl_0123456789abcdef.mp4", 700)
    write(artifacts / "uploads" / "upl_0123456789abcdef.json", 6)
    write(artifacts / "uploads" / ".upl_1111111111111111.ab.part.mp4", 110)  # still uploading
    write(artifacts / "models" / "run" / "x.json", 13)
    write(artifacts / "reports" / "r" / "x.md", 14)
    write(artifacts / "features" / "111.parquet", 16)
    write(artifacts / "unknown-extra.bin", 999)
    client, _ = make_client()
    write(artifacts / "ai-helper.json", 7, b" ")
    db = artifacts / "library.db"
    assert db.is_file()
    db_size = sum(p.stat().st_size for p in artifacts.glob("library.db*") if p.is_file())

    response = client.get(f"{API}/storage")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert [g["id"] for g in body["groups"]] == [
        "source_media",
        "uploads",
        "renders",
        "working",
        "kept",
        "output_folder",
    ]
    groups = {g["id"]: g for g in body["groups"]}
    assert groups["source_media"] == {"id": "source_media", "bytes": 1060, "deletable": True}
    assert groups["renders"] == {"id": "renders", "bytes": 1115, "deletable": True}
    assert groups["uploads"] == {"id": "uploads", "bytes": 706, "deletable": True}
    assert groups["working"] == {"id": "working", "bytes": 188, "deletable": True}
    assert groups["kept"] == {
        "id": "kept",
        "bytes": 352 + db_size,
        "deletable": False,
    }
    assert groups["output_folder"] == {"id": "output_folder", "bytes": 0, "deletable": False}
    assert isinstance(body["free_bytes"], int)
    assert body["free_bytes"] >= 0
    assert body["busy"] is False
    assert body["vods"] == [
        {
            "video_id": "111",
            "title": None,
            "channel": None,
            "bytes": 760,
            "in_use": False,
        },
        {
            "video_id": video_id,
            "title": None,
            "channel": None,
            "bytes": 300,
            "in_use": False,
        },
    ]


def test_storage_reports_vod_titles_and_channels(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_pipeline(make_client, env)
    job = done_job(client, "9000000100")
    assert job["video_id"] == "9000000100"
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    write(env["data"] / "raw" / "audio" / "9000000100.mp4", 12)

    body = client.get(f"{API}/storage").json()

    (vod,) = body["vods"]
    assert vod["video_id"] == "9000000100"
    assert vod["title"] == result["vod"]["title"]
    assert vod["channel"] == result["vod"]["broadcaster_display_name"]
    assert vod["bytes"] == 12
    assert vod["in_use"] is False


def test_cleanup_working_clears_only_caches_and_is_idempotent(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    data, artifacts = env["data"], env["artifacts"]
    working_files = [
        write(artifacts / "media" / "med_1.mp4", 10),
        write(artifacts / "cache" / "facecam" / "det.json", 20),
        write(artifacts / "media" / "filmstrips" / "fs.jpg", 30),
        write(artifacts / "mock-media" / "preview.mp4", 40),
        write(data / "interim" / "transcripts" / "111" / "t.json", 50),
        write(data / "raw" / "chat" / "111.json", 60),
    ]
    kept = [
        write(data / "raw" / "audio" / "111.mp4", 70),
        write(data / "interim" / "audio" / "111.wav", 80),
        write(artifacts / "exports" / "exp_1.mp4", 90),
        write(artifacts / "analysis" / "111.json", 100),
        write(artifacts / "uploads" / "up_1.mp4", 110),
        # Where each streamer's webcam sits: tiny, and slow to learn again.
        write(artifacts / "facecam" / "vods" / "111.json", 120),
        write(artifacts / "facecam" / "channels" / "streamer.json", 130),
    ]
    client, _ = make_client()

    response = client.post(f"{API}/storage/cleanup", json={"target": "working"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["target"] == "working"
    assert body["video_id"] is None
    assert body["freed_bytes"] == 210
    assert body["deleted_files"] == len(working_files)
    assert body["failed_files"] == 0
    groups = {g["id"]: g["bytes"] for g in body["usage"]["groups"]}
    assert groups["working"] == 0
    assert all(not path.exists() for path in working_files)
    assert all(path.exists() for path in kept)
    # Empty subfolders under cleaned roots are pruned, roots stay.
    assert not (artifacts / "media" / "filmstrips").exists()
    assert (artifacts / "media").is_dir()

    again = client.post(f"{API}/storage/cleanup", json={"target": "working"})

    assert again.status_code == 200
    assert again.json()["freed_bytes"] == 0
    assert again.json()["deleted_files"] == 0


def test_cleanup_renders_keeps_output_folder_analysis_uploads_and_allows_reexport(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_client()
    output = env["output"]
    saved = client.put(f"{API}/settings", json={"output_folder": str(output)})
    assert saved.status_code == 200
    job = done_job(client)
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    candidate = result["candidates"][0]
    export_body = {
        "job_id": job["job_id"],
        "candidate_id": candidate["candidate_id"],
        "start_s": candidate["start_s"],
        "end_s": candidate["end_s"],
        "layout": "center_crop",
        "captions": False,
    }
    created = client.post(f"{API}/exports", json=export_body)
    assert created.status_code == 201, created.text
    export = client.get(f"{API}/exports/{created.json()['export_id']}").json()
    assert export["state"] == "done"
    app_file = env["artifacts"] / "exports" / f"{export['export_id']}.mp4"
    assert app_file.is_file()
    copies = [p for p in output.iterdir() if p.is_file()]
    assert len(copies) == 1
    copy = copies[0]
    copy_bytes = copy.read_bytes()
    cli_export = write(env["artifacts"] / "exports" / "manual_export.mp4", 33)
    highlight = write(env["artifacts"] / "highlights" / "hl_manual.mp4", 44)
    analysis = write(env["artifacts"] / "analysis" / "keep.json", 55)
    upload = write(env["artifacts"] / "uploads" / "keep.mp4", 66)
    db = env["artifacts"] / "library.db"
    assert db.is_file()

    response = client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["target"] == "renders"
    assert body["freed_bytes"] == 13 + 33 + 44
    assert body["failed_files"] == 0
    assert not app_file.exists()
    assert not cli_export.exists()
    assert not highlight.exists()
    assert copy.exists()
    assert copy.read_bytes() == copy_bytes
    assert analysis.exists()
    assert upload.exists()
    assert db.exists()
    groups = {g["id"]: g["bytes"] for g in body["usage"]["groups"]}
    assert groups["renders"] == 0
    assert groups["output_folder"] == len(copy_bytes)
    for route in ("", "/file"):  # a deleted clip no longer reads as done, so the page remakes it
        missing = client.get(f"{API}/exports/{export['export_id']}{route}")
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "export_file_missing"

    reexport = client.post(f"{API}/exports", json=export_body)

    assert reexport.status_code == 201, reexport.text
    again = client.get(f"{API}/exports/{reexport.json()['export_id']}").json()
    assert again["state"] == "done"
    assert (env["artifacts"] / "exports" / f"{again['export_id']}.mp4").is_file()
    # Its copy goes over the first one, so the folder never fills up with twins.
    assert list(output.iterdir()) == [copy]


def test_cleanup_renders_excludes_output_folder_inside_artifacts(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    artifacts = env["artifacts"]
    output = artifacts / "exports" / "user_pick"
    output.mkdir(parents=True)
    exported = write(artifacts / "exports" / "app.mp4", 10)
    user_file = write(output / "my_clip.mp4", 20)
    other = write(output / "other.txt", 5)
    client, _ = make_client()
    saved = client.put(f"{API}/settings", json={"output_folder": str(output)})
    assert saved.status_code == 200

    body = client.get(f"{API}/storage").json()
    groups = {g["id"]: g["bytes"] for g in body["groups"]}
    assert groups["renders"] == 10  # the output folder's files aren't counted as app renders

    response = client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    assert response.status_code == 200
    assert not exported.exists()
    assert user_file.exists()
    assert other.exists()
    assert (artifacts / "exports").is_dir()
    assert output.is_dir()


def test_cleanup_never_follows_symlinks(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
) -> None:
    outside = tmp_path / "outside"
    outside_file = write(outside / "keep.mp4", 25)
    exports = env["artifacts"] / "exports"
    exports.mkdir(parents=True)
    app_file = write(exports / "app.mp4", 10)
    try:
        (exports / "linkdir").symlink_to(outside, target_is_directory=True)
        (exports / "linkfile.mp4").symlink_to(outside_file)
    except OSError as exc:  # Windows without symlink privilege
        pytest.skip(f"symlinks unavailable: {exc}")
    client, _ = make_client()
    body = client.get(f"{API}/storage").json()
    groups = {g["id"]: g["bytes"] for g in body["groups"]}
    assert groups["renders"] == 10

    response = client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    assert response.status_code == 200
    assert not app_file.exists()
    assert outside_file.exists()
    assert (exports / "linkdir").exists() or (exports / "linkdir").is_symlink()
    assert (exports / "linkfile.mp4").is_symlink()


def test_cleanup_does_not_follow_windows_junctions(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
) -> None:
    if sys.platform != "win32":
        pytest.skip("Windows junctions only")
    outside = tmp_path / "outside"
    outside_file = write(outside / "keep.mp4", 25)
    exports = env["artifacts"] / "exports"
    exports.mkdir(parents=True)
    app_file = write(exports / "app.mp4", 10)
    junction = exports / "junction"
    made = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(junction), str(outside)],
        capture_output=True,
        check=False,
    )
    if made.returncode != 0:
        pytest.skip(f"couldn't create a junction: {made.stderr!r}")
    client, _ = make_client()
    body = client.get(f"{API}/storage").json()
    groups = {g["id"]: g["bytes"] for g in body["groups"]}
    assert groups["renders"] == 10

    response = client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    assert response.status_code == 200
    assert not app_file.exists()
    assert outside_file.exists()
    assert junction.is_junction()


def test_cleanup_source_media_all_and_per_vod_keeps_results_and_uploads(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    data, artifacts = env["data"], env["artifacts"]
    files_a = [
        write(data / "raw" / "audio" / "111.mp4", 10),
        write(data / "raw" / "video" / "111" / "segment-0-10.mp4", 20),
        write(data / "interim" / "audio" / "111.wav", 30),
    ]
    files_b = [
        write(data / "raw" / "audio" / "222.mp4", 40),
        write(data / "raw" / "video" / "222" / "segment-0-10.mp4", 50),
        write(data / "interim" / "audio" / "222.wav", 60),
    ]
    kept = [
        write(data / "interim" / "chat" / "111.parquet", 70),
        write(data / "interim" / "transcripts" / "111" / "t.json", 80),
        write(data / "raw" / "chat" / "111.json", 90),
        write(data / "processed" / "vods.parquet", 100),
        write(artifacts / "analysis" / "111.json", 110),
        write(artifacts / "uploads" / "up.mp4", 120),
        write(artifacts / "exports" / "exp.mp4", 130),
    ]
    client, _ = make_client()

    one = client.post(f"{API}/storage/cleanup", json={"target": "source_media", "video_id": "111"})

    assert one.status_code == 200, one.text
    body = one.json()
    assert body["video_id"] == "111"
    assert body["freed_bytes"] == 60
    assert body["deleted_files"] == 3
    assert all(not path.exists() for path in files_a)
    assert all(path.exists() for path in files_b)
    remaining = {v["video_id"]: v["bytes"] for v in body["usage"]["vods"]}
    assert remaining == {"222": 150}
    assert all(path.exists() for path in kept)

    all_media = client.post(f"{API}/storage/cleanup", json={"target": "source_media"})

    assert all_media.status_code == 200, all_media.text
    assert all_media.json()["freed_bytes"] == 150
    assert all_media.json()["deleted_files"] == 3
    assert all_media.json()["usage"]["vods"] == []
    assert all(not path.exists() for path in files_b)
    assert all(path.exists() for path in kept)
    assert not (data / "raw" / "video" / "111").exists()


def test_source_cleanup_never_deletes_or_counts_the_users_own_videos(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    video = env["data"] / "raw" / "video"
    own = [
        write(video / "my-stream.mp4", 1000),
        write(video / "old streams" / "friday.mp4", 1000),
        write(env["data"] / "raw" / "audio" / "voice memo.wav", 1000),
        write(video / "111" / "given-to-a-job.mp4", 1000),
    ]
    downloaded = write(video / "111" / "segment-0-10.mp4", 20)
    client, service = make_client()
    job = done_job(client)
    service._jobs[job["job_id"]].video_path = str(own[-1])  # pyright: ignore[reportPrivateUsage]

    groups = {g["id"]: g["bytes"] for g in client.get(f"{API}/storage").json()["groups"]}
    assert groups["source_media"] == 20

    body = client.post(f"{API}/storage/cleanup", json={"target": "source_media"}).json()

    assert (body["freed_bytes"], body["deleted_files"]) == (20, 1)
    assert not downloaded.exists()
    assert all(path.exists() for path in own)


def test_source_cleanup_keeps_cached_preview_and_export_refetches_segment(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    fetcher = FakeFetcher(env["data"] / "raw" / "video")
    client, service = make_pipeline(make_client, env, fetcher=fetcher)
    job = done_job(client, "9000000100")
    job_id = job["job_id"]
    result = client.get(f"{API}/jobs/{job_id}/result").json()
    candidate = result["candidates"][0]
    candidate_id = candidate["candidate_id"]
    raw_segment = write(env["data"] / "raw" / "video" / "9000000100" / "segment-0-100.mp4", 200)
    preview = write(env["artifacts"] / "media" / "seed.mp4", 12)
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._media["med_seed"] = preview  # pyright: ignore[reportPrivateUsage]
        service._segments[(job_id, candidate_id)] = _SegmentState(  # pyright: ignore[reportPrivateUsage]
            "ready",
            planned_begin_s=0.0,
            planned_end_s=360.0,
            path=raw_segment,
            begin_s=0.0,
            end_s=360.0,
            media_id="med_seed",
            preview_coverage=Interval(0.0, 360.0),
        )

    cleaned = client.post(f"{API}/storage/cleanup", json={"target": "source_media"})

    assert cleaned.status_code == 200, cleaned.text
    assert not raw_segment.exists()
    state = service._segments[(job_id, candidate_id)]  # pyright: ignore[reportPrivateUsage]
    assert state.path is None
    assert state.media_id == "med_seed"
    media = client.get(f"{API}/jobs/{job_id}/candidates/{candidate_id}/media").json()
    assert media["preview"]["status"] == "available"
    assert media["preview"]["url"] == f"{API}/media/med_seed"
    assert client.get(str(media["preview"]["url"])).content == b"x" * 12
    assert fetcher.calls == []

    export = client.post(
        f"{API}/exports",
        json={
            "job_id": job_id,
            "candidate_id": candidate_id,
            "start_s": candidate["start_s"],
            "end_s": candidate["end_s"],
            "layout": "center_crop",
            "captions": False,
        },
    )

    assert export.status_code == 201, export.text
    assert len(fetcher.calls) == 1
    done = client.get(f"{API}/exports/{export.json()['export_id']}").json()
    assert done["state"] == "done", done
    state = service._segments[(job_id, candidate_id)]  # pyright: ignore[reportPrivateUsage]
    assert state.path is not None
    assert state.path.is_file()

    cleaned_again = client.post(f"{API}/storage/cleanup", json={"target": "source_media"})
    assert cleaned_again.status_code == 200
    highlights = client.post(
        f"{API}/highlights",
        json={
            "job_id": job_id,
            "segments": [
                {
                    "candidate_id": candidate_id,
                    "start_s": candidate["start_s"],
                    "end_s": candidate["end_s"],
                }
            ],
        },
    )
    assert highlights.status_code == 201, highlights.text
    done_highlights = client.get(f"{API}/highlights/{highlights.json()['highlights_id']}").json()
    assert done_highlights["state"] == "done", done_highlights
    assert len(fetcher.calls) == 2


def test_source_cleanup_fetches_a_segment_that_was_its_own_preview_again(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def plays_as_it_is(
        source: Path, _target: Path, *, origin_s: float, max_end_s: float | None = None
    ) -> tuple[Path, Interval]:
        del max_end_s
        return source, Interval(origin_s, origin_s + 360.0)

    # Twitch segments are H.264/AAC MP4s, so the preview is the downloaded file itself.
    monkeypatch.setattr(service_mod, "_prepare_preview", plays_as_it_is)
    fetcher = FakeFetcher(env["data"] / "raw" / "video")
    client, _ = make_pipeline(make_client, env, fetcher=fetcher)
    job_id = done_job(client, "9000000100")["job_id"]
    media_url = f"{API}/jobs/{job_id}/candidates/c001/media"

    def preview_file() -> int:
        preview = client.get(media_url).json()["preview"]
        assert preview["status"] == "available", preview
        return client.get(preview["url"]).status_code

    assert preview_file() == 200
    fetched = len(fetcher.calls)

    cleaned = client.post(f"{API}/storage/cleanup", json={"target": "source_media"})

    assert cleaned.json()["deleted_files"] == 1
    assert preview_file() == 200
    assert len(fetcher.calls) == fetched + 1


def test_clips_made_again_after_a_cleanup_replace_their_copies(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_client()
    output = env["output"]
    client.put(f"{API}/settings", json={"output_folder": str(output)})
    job_id = done_job(client)["job_id"]
    clip = client.get(f"{API}/jobs/{job_id}/result").json()["candidates"][0]
    bounds = {key: clip[key] for key in ("candidate_id", "start_s", "end_s")}
    export_body = {"job_id": job_id, **bounds, "layout": "center_crop", "captions": False}
    reel_body = {"job_id": job_id, "segments": [bounds], "captions": False}
    old_export = client.post(f"{API}/exports", json=export_body).json()["export_id"]
    client.post(f"{API}/highlights", json=reel_body)
    copies = sorted(p.name for p in output.iterdir())
    assert len(copies) == 2

    client.post(f"{API}/storage/cleanup", json={"target": "renders"})
    # What the results page and the highlights window send when they're opened.
    again = client.post(f"{API}/exports", json=export_body)
    assert again.status_code == 201
    assert client.post(f"{API}/highlights", json=reel_body).status_code == 201

    assert sorted(p.name for p in output.iterdir()) == copies
    new_export = again.json()["export_id"]
    assert client.get(f"{API}/exports/{old_export}").json()["export_id"] == new_export
    row = client.get(f"{API}/jobs").json()["items"][0]
    assert (row["export_count"], row["missing_export_count"]) == (1, 0)
    assert (row["highlights_count"], row["missing_highlights_count"]) == (1, 0)


def test_a_clip_that_fails_to_be_made_again_says_why(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = make_client()
    job_id = done_job(client)["job_id"]
    clip = client.get(f"{API}/jobs/{job_id}/result").json()["candidates"][0]
    body = {
        "job_id": job_id,
        **{key: clip[key] for key in ("candidate_id", "start_s", "end_s")},
        "layout": "center_crop",
        "captions": False,
    }
    client.post(f"{API}/exports", json=body)
    client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    def broken(*_args: object, **_kwargs: object) -> None:
        raise FFmpegError("broken")

    monkeypatch.setattr(WriteRenderer, "__call__", broken)
    failed = client.post(f"{API}/exports", json=body).json()["export_id"]

    shown = client.get(f"{API}/exports/{failed}").json()
    assert (shown["export_id"], shown["state"]) == (failed, "failed")
    assert shown["error"]["code"] == "render_failed"

    # The same after a restart, which settles replacements again.
    restarted, _ = make_client()
    assert restarted.get(f"{API}/exports/{failed}").json()["state"] == "failed"


def test_source_cleanup_marks_youtube_video_local_file_missing(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    video_id = "yt-AbCdEfGhIjK"
    full = write(env["data"] / "raw" / "video" / video_path_key(video_id) / "full.mp4", 30)
    client, _ = make_pipeline(make_client, env)
    created = client.post(
        f"{API}/jobs", json={"vod": "https://www.youtube.com/watch?v=AbCdEfGhIjK"}
    )
    assert created.status_code == 201, created.text
    job = client.get(f"{API}/jobs/{created.json()['job_id']}").json()
    assert job["state"] == "done", job

    body = client.post(
        f"{API}/storage/cleanup", json={"target": "source_media", "video_id": video_id}
    ).json()

    assert body["freed_bytes"] == 30
    assert not full.exists()
    media = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/media").json()
    assert media["preview"]["status"] == "unavailable"
    assert media["preview"]["reason"] == "local_file_missing"
    assert media["export"]["reason"] == "local_file_missing"


def test_cleanup_blocks_on_active_work_and_per_vod_in_use(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    data = env["data"]
    files_a = [write(data / "raw" / "audio" / "9000000100.mp4", 10)]
    files_b = [write(data / "raw" / "audio" / "222.mp4", 20)]
    client, service = make_pipeline(make_client, env)
    job = done_job(client, "9000000100")
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._jobs[job["job_id"]].state = "queued"  # pyright: ignore[reportPrivateUsage]

    usage = client.get(f"{API}/storage").json()
    assert usage["busy"] is True
    assert {v["video_id"]: v["in_use"] for v in usage["vods"]} == {
        "9000000100": True,
        "222": False,
    }
    for target in ("source_media", "renders", "working"):
        response = client.post(f"{API}/storage/cleanup", json={"target": target})
        assert response.status_code == 409
        error = body_with_error(response)
        assert error["code"] == "storage_in_use"
        assert "still running" in error["message"]
    assert all(path.exists() for path in files_a + files_b)

    blocked = client.post(
        f"{API}/storage/cleanup",
        json={"target": "source_media", "video_id": "9000000100"},
    )
    assert blocked.status_code == 409
    assert body_with_error(blocked)["message"].startswith("This video is being analyzed")
    assert all(path.exists() for path in files_a)

    other = client.post(
        f"{API}/storage/cleanup", json={"target": "source_media", "video_id": "222"}
    )
    assert other.status_code == 200, other.text
    assert other.json()["freed_bytes"] == 20
    assert all(not path.exists() for path in files_b)
    assert all(path.exists() for path in files_a)

    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._jobs[job["job_id"]].state = "done"  # pyright: ignore[reportPrivateUsage]
    # A pending fetch item also counts as busy.
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._active_fetches = 1  # pyright: ignore[reportPrivateUsage]
    assert client.get(f"{API}/storage").json()["busy"] is True
    assert client.post(f"{API}/storage/cleanup", json={"target": "working"}).status_code == 409


def test_cleanup_reports_files_that_could_not_be_removed(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    blocked = write(env["artifacts"] / "exports" / "blocked.mp4", 10)
    other = write(env["artifacts"] / "exports" / "other.mp4", 20)
    original = Path.unlink

    def deny(self: Path, missing_ok: bool = False) -> None:
        if self == blocked:
            raise PermissionError("locked")
        original(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", deny)
    client, _ = make_client()

    response = client.post(f"{API}/storage/cleanup", json={"target": "renders"})

    assert response.status_code == 200
    body = response.json()
    assert body["freed_bytes"] == 20
    assert body["deleted_files"] == 1
    assert body["failed_files"] == 1
    assert blocked.exists()
    assert not other.exists()
    groups = {g["id"]: g["bytes"] for g in body["usage"]["groups"]}
    assert groups["renders"] == 10


def test_cleanup_request_validation_and_origin_check(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_client()

    bad_target = client.post(f"{API}/storage/cleanup", json={"target": "kept"})
    assert bad_target.status_code == 422
    assert bad_target.json()["error"]["code"] == "invalid_request"
    extra = client.post(f"{API}/storage/cleanup", json={"target": "working", "extra": True})
    assert extra.status_code == 422
    wrong_video = client.post(
        f"{API}/storage/cleanup", json={"target": "working", "video_id": "111"}
    )
    assert wrong_video.status_code == 422
    assert wrong_video.json()["error"]["details"] == {"fields": ["video_id"]}
    bad_video = client.post(
        f"{API}/storage/cleanup", json={"target": "source_media", "video_id": "../x"}
    )
    assert bad_video.status_code == 422
    assert bad_video.json()["error"]["details"] == {"fields": ["video_id"]}
    origin = client.post(
        f"{API}/storage/cleanup",
        json={"target": "working"},
        headers={"Origin": "https://evil.example"},
    )
    assert origin.status_code == 403
    assert origin.json()["error"]["code"] == "origin_not_allowed"


def test_storage_with_only_output_dir_and_missing_folders(
    env: dict[str, Path], make_client: Callable[..., tuple[TestClient, MockService]]
) -> None:
    client, _ = make_client(data_dir=None, job_runner="mock")
    body = client.get(f"{API}/storage").json()
    assert {g["id"]: g["bytes"] for g in body["groups"]}["source_media"] == 0
    assert body["vods"] == []
    assert body["busy"] is False


def test_cleanup_working_resets_preview_states_and_drops_segments_without_source(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, service = make_pipeline(make_client, env)
    job = done_job(client, "9000000100")
    job_id = job["job_id"]
    result = client.get(f"{API}/jobs/{job_id}/result").json()
    candidate_id = result["candidates"][0]["candidate_id"]
    raw_segment = write(env["data"] / "raw" / "video" / "9000000100" / "seg.mp4", 9)
    write(env["artifacts"] / "media" / "seed.mp4", 12)
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._media["med_seed"] = env["artifacts"] / "media" / "seed.mp4"  # pyright: ignore[reportPrivateUsage]
        service._segments[(job_id, candidate_id)] = _SegmentState(  # pyright: ignore[reportPrivateUsage]
            "ready",
            planned_begin_s=0.0,
            planned_end_s=360.0,
            path=raw_segment,
            begin_s=0.0,
            end_s=360.0,
            media_id="med_seed",
            preview_coverage=Interval(0.0, 360.0),
        )
        service._segments[(job_id, "missing")] = _SegmentState(  # pyright: ignore[reportPrivateUsage]
            "ready",
            planned_begin_s=0.0,
            planned_end_s=10.0,
            path=env["data"] / "raw" / "video" / "9000000100" / "gone.mp4",
            begin_s=0.0,
            end_s=10.0,
            media_id="med_gone",
            preview_coverage=Interval(0.0, 10.0),
        )

    response = client.post(f"{API}/storage/cleanup", json={"target": "working"})

    assert response.status_code == 200, response.text
    assert raw_segment.exists()
    state = service._segments[(job_id, candidate_id)]  # pyright: ignore[reportPrivateUsage]
    assert state.media_id is None
    assert state.preview_coverage is None
    assert state.path == raw_segment
    assert (job_id, "missing") not in service._segments  # pyright: ignore[reportPrivateUsage]
    assert set(service._media) == {service._preview_media_id}  # pyright: ignore[reportPrivateUsage]
    assert not (env["artifacts"] / "media" / "seed.mp4").exists()


def groups_of(body: dict[str, Any]) -> dict[str, int]:
    return {g["id"]: g["bytes"] for g in body["groups"]}


def upload(client: TestClient, payload: bytes = b"my stream") -> str:
    response = client.post(f"{API}/uploads", params={"filename": "stream.mp4"}, content=payload)
    assert response.status_code == 201, response.text
    return response.json()["upload_id"]


def test_uploaded_videos_are_freed_on_their_own(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_client(probe_video=lambda _path: True)
    upload_id = upload(client)
    folder = env["artifacts"] / "uploads"
    video = folder / f"{upload_id}.mp4"
    uploading = write(folder / ".upl_1111111111111111.ab.part.mp4", 40)
    unfinished = write(folder / "upl_2222222222222222.mp4", 50)  # its details aren't saved yet
    strays = [write(folder / "my-own.mp4", 60), write(folder / "sub" / video.name, 70)]
    job_id = client.post(f"{API}/jobs", json={"vod": "9000000001", "upload_id": upload_id}).json()[
        "job_id"
    ]
    media_url = f"{API}/jobs/{job_id}/candidates/c001/media"
    assert client.get(media_url).json()["export"]["status"] == "available"
    size = video.stat().st_size + video.with_suffix(".json").stat().st_size
    assert groups_of(client.get(f"{API}/storage").json())["uploads"] == size

    # The other cleanups leave it alone.
    for target in ("source_media", "renders", "working"):
        assert client.post(f"{API}/storage/cleanup", json={"target": target}).status_code == 200
        assert video.is_file()

    body = client.post(f"{API}/storage/cleanup", json={"target": "uploads"}).json()

    assert (body["freed_bytes"], body["deleted_files"], body["failed_files"]) == (size, 2, 0)
    assert groups_of(body["usage"])["uploads"] == 0
    assert not video.exists()
    assert all(path.exists() for path in (uploading, unfinished, *strays))
    assert client.get(f"{API}/jobs/{job_id}/result").status_code == 200
    media = client.get(media_url).json()
    assert media["preview"]["reason"] == media["export"]["reason"] == "local_file_missing"
    again = client.post(f"{API}/jobs/{job_id}/reanalyze")
    assert again.status_code == 422
    assert body_with_error(again)["code"] == "invalid_video_upload"


@pytest.mark.parametrize("state", ["queued", "running"])
def test_an_uploaded_video_a_job_uses_is_not_deleted(
    state: str,
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, service = make_client(probe_video=lambda _path: True)
    upload_id = upload(client)
    created = client.post(f"{API}/jobs", json={"vod": "9000000001", "upload_id": upload_id})
    service._jobs[created.json()["job_id"]].state = state  # pyright: ignore[reportPrivateUsage, reportAttributeAccessIssue]

    refused = client.post(f"{API}/storage/cleanup", json={"target": "uploads"})

    assert refused.status_code == 409
    assert body_with_error(refused)["code"] == "storage_in_use"
    assert (env["artifacts"] / "uploads" / f"{upload_id}.mp4").is_file()


def test_an_uploaded_video_is_kept_until_its_jobs_clips_are_queued(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, service = make_client(probe_video=lambda _path: True, auto_export_top=3)
    upload_id = upload(client)
    requests = service._default_export_requests  # pyright: ignore[reportPrivateUsage]
    answers: list[Any] = []

    def delete_first(job_id: str) -> Any:  # noqa: ANN401
        # The job is done, and its automatic clips aren't queued yet.
        assert client.get(f"{API}/jobs/{job_id}").json()["state"] == "done"
        answers.append(client.post(f"{API}/storage/cleanup", json={"target": "uploads"}))
        return requests(job_id)

    monkeypatch.setattr(service, "_default_export_requests", delete_first)
    created = client.post(f"{API}/jobs", json={"vod": "9000000001", "upload_id": upload_id})

    assert [answer.status_code for answer in answers] == [409]
    assert body_with_error(answers[0])["code"] == "storage_in_use"
    (summary,) = client.post(
        f"{API}/jobs/status", json={"job_ids": [created.json()["job_id"]]}
    ).json()
    assert [render["state"] for render in summary["exports"]] == ["done"] * 3
    assert client.get(f"{API}/storage").json()["busy"] is False


def test_an_upload_a_job_was_also_given_by_its_path_is_kept(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make_client(probe_video=lambda _path: True)
    video = env["artifacts"] / "uploads" / f"{upload(client)}.mp4"
    created = client.post(f"{API}/jobs", json={"vod": "9000000001", "video_path": str(video)})
    assert created.status_code == 201, created.text

    body = client.post(f"{API}/storage/cleanup", json={"target": "uploads"}).json()

    assert (body["deleted_files"], body["freed_bytes"]) == (0, 0)
    assert video.read_bytes() == b"my stream"


def test_a_job_is_not_queued_for_an_upload_deleted_while_it_was_checked(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, service = make_client(probe_video=lambda _path: True)
    upload_id = upload(client)

    def deleted_right_after(path: Path, **_kwargs: object) -> tuple[bool, None]:
        path.unlink()
        return True, None

    monkeypatch.setattr(service_mod, "validate_video_file", deleted_right_after)

    created = client.post(f"{API}/jobs", json={"vod": "9000000001", "upload_id": upload_id})

    assert created.status_code == 422
    assert body_with_error(created)["code"] == "invalid_video_upload"
    assert not service._jobs  # pyright: ignore[reportPrivateUsage]


def test_an_upload_that_cant_be_removed_is_still_found_after_a_restart(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = make_client(probe_video=lambda _path: True)
    upload_id = upload(client)
    video = env["artifacts"] / "uploads" / f"{upload_id}.mp4"
    original = Path.unlink

    def deny(self: Path, missing_ok: bool = False) -> None:
        if self == video:
            raise PermissionError("open in a player")
        original(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", deny)

    body = client.post(f"{API}/storage/cleanup", json={"target": "uploads"}).json()

    assert (body["deleted_files"], body["failed_files"]) == (0, 1)
    restarted, _ = make_client(probe_video=lambda _path: True)
    created = restarted.post(f"{API}/jobs", json={"vod": "9000000001", "upload_id": upload_id})
    assert created.status_code == 201, created.text


def test_a_finished_clip_waiting_to_be_copied_counts_as_busy(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, service = make_client()
    client.put(f"{API}/settings", json={"output_folder": str(env["output"])})
    job_id = done_job(client)["job_id"]
    clip = client.get(f"{API}/jobs/{job_id}/result").json()["candidates"][0]
    enqueue = service._enqueue  # pyright: ignore[reportPrivateUsage]
    answers: list[Any] = []

    def delete_first(work: Any, item: Any, run: Any) -> None:  # noqa: ANN401
        # The render is done, and its copy isn't on the queue yet.
        answers.append(client.post(f"{API}/storage/cleanup", json={"target": "renders"}))
        enqueue(work, item, run)

    monkeypatch.setattr(service, "_enqueue", delete_first)
    body = {key: clip[key] for key in ("candidate_id", "start_s", "end_s")}
    client.post(
        f"{API}/exports",
        json={"job_id": job_id, **body, "layout": "center_crop", "captions": False},
    )

    assert [answer.status_code for answer in answers] == [409]
    assert body_with_error(answers[0])["code"] == "storage_in_use"
    assert len(list(env["output"].iterdir())) == 1
    assert client.get(f"{API}/storage").json()["busy"] is False


DELETABLE_FILES = {
    "source_media": ("data", "raw/video/111/segment-0-10.mp4"),
    "uploads": ("artifacts", "uploads/upl_0123456789abcdef.json"),
    "renders": ("artifacts", "exports/app.mp4"),
    "working": ("data", "interim/transcripts/111/t.json"),
}


@pytest.mark.parametrize("target", DELETABLE_FILES)
def test_a_group_reached_through_a_link_is_neither_counted_nor_deleted(
    target: str,
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
) -> None:
    base, name = DELETABLE_FILES[target]
    top, rest = name.split("/", 1)
    outside = write(tmp_path / "outside" / rest, 25)
    env[base].mkdir(exist_ok=True)
    link_folder(env[base] / top, tmp_path / "outside")
    client, _ = make_client()

    assert groups_of(client.get(f"{API}/storage").json())[target] == 0
    body = client.post(f"{API}/storage/cleanup", json={"target": target}).json()

    assert (body["freed_bytes"], body["deleted_files"]) == (0, 0)
    assert outside.is_file()


def link_folder(link: Path, target: Path) -> None:
    if sys.platform == "win32":
        made = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True, check=False
        )
        if made.returncode != 0:
            pytest.skip(f"couldn't create a junction: {made.stderr!r}")
    else:
        link.symlink_to(target, target_is_directory=True)


@pytest.mark.parametrize("target", DELETABLE_FILES)
def test_a_group_inside_the_output_folder_is_neither_counted_nor_deleted(
    target: str,
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
    tmp_path: Path,
) -> None:
    base, name = DELETABLE_FILES[target]
    kept = write(env[base] / name, 25)
    client, _ = make_client()
    assert groups_of(client.get(f"{API}/storage").json())[target] == 25
    client.put(f"{API}/settings", json={"output_folder": str(tmp_path)})

    assert groups_of(client.get(f"{API}/storage").json())[target] == 0
    body = client.post(f"{API}/storage/cleanup", json={"target": target}).json()

    assert (body["freed_bytes"], body["deleted_files"]) == (0, 0)
    assert kept.is_file()


def test_the_demo_server_shows_sizes_but_deletes_nothing(
    env: dict[str, Path],
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    files = {
        target: write(env[base] / name, 25) for target, (base, name) in DELETABLE_FILES.items()
    }
    client, _ = make_client(job_runner="mock")

    body = client.get(f"{API}/storage").json()

    assert {target: groups_of(body)[target] for target in files} == dict.fromkeys(files, 25)
    assert not any(group["deletable"] for group in body["groups"])
    requests = [{"target": target} for target in files]
    for request in [*requests, {"target": "source_media", "video_id": "111"}]:
        refused = client.post(f"{API}/storage/cleanup", json=request)
        assert refused.status_code == 409
        assert body_with_error(refused)["code"] == "storage_read_only"
    assert all(path.is_file() for path in files.values())
