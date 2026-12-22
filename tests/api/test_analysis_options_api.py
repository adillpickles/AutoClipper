"""Pipeline jobs analyze the range and clip length they were created with (#265).

The worker hands a job's options to `analyze_vod`, fails `invalid_range` when the range leaves
under a minute of the VOD, and fills the Library's channel login and avatar from the analysis's
Get Users call where no VOD lookup did. The end-to-end tests run the real `analyze_vod` on the
synthetic dataset, which is an ingested data dir, so no network is involved.
"""

import json
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import polars as pl
import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.analyze import AnalyzeError
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.twitch_api import Broadcaster
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import CreateJobRequest, VodInfo
from autoclipper.synthetic import generate_dataset

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
VIDEO_ID = "9100000001"  # the synthetic dataset's first VOD: 256 s, six viewer clips
NOW = datetime(2026, 10, 10, 12, 0, 0, tzinfo=UTC)


def _no_segments(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


class FakeAnalysis:
    """Stands in for `analyze_vod`: records what it was asked and returns a scenario result."""

    def __init__(
        self,
        *,
        broadcaster: Broadcaster | None = None,
        error: AnalyzeError | None = None,
        result: AnalysisResult | None = None,
    ) -> None:
        self.broadcaster = broadcaster
        self.error = error
        self.result = result
        self.calls: list[dict[str, object]] = []

    def __call__(
        self,
        video_id: str,
        *,
        on_stage: Callable[[str], None],
        on_broadcaster: Callable[[Broadcaster], None],
        **options: object,
    ) -> AnalysisResult:
        self.calls.append({"video_id": video_id, **options})
        on_stage("resolving_vod")
        if self.error is not None:
            raise self.error
        if self.broadcaster is not None:
            on_broadcaster(self.broadcaster)
        branching = self.result
        result = branching if branching is not None else mock.scenario_for("9000000001").result
        assert result is not None
        return result.model_copy(
            update={"vod": result.vod.model_copy(update={"video_id": video_id})}
        )


@pytest.fixture
def make(tmp_path: Path) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    clients: list[TestClient] = []
    sample = tmp_path / "samples" / "preview.mp4"
    sample.parent.mkdir()
    sample.write_bytes(b"preview.mp4" * 100)

    def build(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": SampleMedia(sample),
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "auto_export_top": 0,
            "job_runner": "pipeline",
            "data_dir": tmp_path / "data",
            "artifacts_dir": tmp_path / "artifacts",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "segment_fetcher": _no_segments,
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        client = TestClient(create_app(service), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        return client, service

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def _summary(client: TestClient, job_id: str) -> dict[str, Any]:
    response = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]})
    assert response.status_code == 200, response.text
    (item,) = response.json()
    return item


# --- The options reach the analysis -------------------------------------------------------------


def test_the_job_s_range_and_clip_length_reach_the_analysis(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    analysis = FakeAnalysis()
    client, _ = make(analyze=analysis)

    ranged = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "range_start_s": 600.0004,
            "range_end_s": 1800,
            "clip_length": "short",
            "clip_count": 12,
        },
    )
    plain = client.post(f"{API}/jobs", json={"vod": "9000000002"})

    assert ranged.status_code == 201, ranged.text
    assert plain.status_code == 201, plain.text
    first, second = analysis.calls
    # The options as the job stores them: rounded to milliseconds (§ 3.1).
    assert (first["range_start_s"], first["range_end_s"]) == (600.0, 1800.0)
    assert first["clip_length"] == "short"
    assert first["clip_count"] == 12
    assert (second["range_start_s"], second["range_end_s"]) == (None, None)
    assert second["clip_length"] == "auto"
    assert second["clip_count"] is None


@pytest.mark.parametrize("value", [0, 21, -1, "3", True, 2.5])
def test_an_invalid_clip_count_is_rejected_with_invalid_request(
    make: Callable[..., tuple[TestClient, MockService]], value: object
) -> None:
    analysis = FakeAnalysis()
    client, _ = make(analyze=analysis)

    response = client.post(f"{API}/jobs", json={"vod": "9000000001", "clip_count": value})

    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "invalid_request"
    assert error["details"]["fields"] == ["clip_count"]
    assert analysis.calls == []


def test_an_invalid_range_from_the_analysis_fails_the_job_with_its_code(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    error = AnalyzeError("invalid_range", "The range leaves only 0:20 of the VOD (5:00 long).")
    client, _ = make(analyze=FakeAnalysis(error=error))

    job = client.post(f"{API}/jobs", json={"vod": "9000000001", "range_start_s": 280}).json()

    job = client.get(f"{API}/jobs/{job['job_id']}").json()
    assert job["state"] == "failed"
    assert job["error"] == {"code": "invalid_range", "message": error.message, "details": None}
    assert job["progress"]["stage"] == "resolving_vod"


# --- The Library's channel fields ---------------------------------------------------------------

CHANNEL = Broadcaster(
    broadcaster_id="9100000001",
    login="Streamer_001",
    display_name="Streamer_001",
    broadcaster_type="",
    fetched_at=NOW,
    profile_image_url="https://static-cdn.example/avatar.png",
)


def test_a_job_without_a_lookup_gets_the_channel_from_the_analysis(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make(analyze=FakeAnalysis(broadcaster=CHANNEL))

    job = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()

    summary = _summary(client, job["job_id"])
    assert summary["state"] == "done"
    assert summary["broadcaster_login"] == "streamer_001"
    assert summary["profile_image_url"] == "https://static-cdn.example/avatar.png"


def test_a_lookup_s_channel_fields_are_kept_and_only_gaps_are_filled(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, service = make(analyze=FakeAnalysis(broadcaster=CHANNEL))
    service.remember_vod_info(
        VodInfo(
            video_id="9000000001",
            title="A looked-up stream",
            broadcaster_id="9100000001",
            broadcaster_login="looked_up",
            broadcaster_display_name="Looked_Up",
            profile_image_url=None,
            created_at=NOW,
            duration_s=300.0,
            thumbnail_url=None,
            existing_job_id=None,
        )
    )

    job = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()

    summary = _summary(client, job["job_id"])
    assert summary["broadcaster_login"] == "looked_up"  # the lookup's, not overwritten
    assert summary["profile_image_url"] == "https://static-cdn.example/avatar.png"  # a gap


# --- The real analysis on the synthetic dataset -------------------------------------------------


@pytest.fixture
def synthetic(tmp_path: Path) -> Path:
    """The synthetic dataset as an ingested data dir, with VIDEO_ID's clip snapshot."""
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    ).filter(pl.col("video_id") == VIDEO_ID)
    snapshot_id = f"{VIDEO_ID}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    captured = "2026-10-10T12:00:00Z"
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": VIDEO_ID,
        "broadcaster_id": str(clips["broadcaster_id"][0]),
        "file": parquet.name,
        "capture_started_at": captured,
        "capture_ended_at": captured,
        "search_started_at": captured,
        "search_ended_at": captured,
        "n_ranges_queried": 1,
        "saturated_ranges": [],
        "complete": True,
        "n_clips": clips.height,
        "n_without_vod_offset": int(clips.filter(pl.col("vod_offset_s").is_null()).height),
        "vod_created_at": captured,
        "vod_age_days": 9.0,
        "mature": True,
        "stage_version": "1",
    }
    parquet.with_suffix(".json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")
    return root


def test_a_pipeline_job_analyzes_only_its_range_at_its_clip_length(
    make: Callable[..., tuple[TestClient, MockService]], synthetic: Path
) -> None:
    client, _ = make(data_dir=synthetic)

    job = client.post(
        f"{API}/jobs",
        json={
            "vod": VIDEO_ID,
            "range_start_s": 100,
            "range_end_s": 10_000,  # past the VOD's end: clamped to its 256 s
            "clip_length": "medium",
            "clip_count": 2,
        },
    ).json()

    job = client.get(f"{API}/jobs/{job['job_id']}").json()
    assert job["state"] == "done", job["error"]
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    assert result["analysis_range"] == {"start_s": 100.0, "end_s": 256.0}
    assert result["clip_count"] == 2
    assert result["candidates"]
    for candidate in result["candidates"]:
        assert 100.0 <= candidate["start_s"] < candidate["end_s"] <= 256.0
        assert 30.0 <= candidate["end_s"] - candidate["start_s"] <= 60.0
        assert candidate["signal_strength"]["chat_z"] is not None
    # No Helix client here: the login comes from the channel row cached on disk (no avatar).
    summary = _summary(client, job["job_id"])
    assert summary["broadcaster_login"] is not None
    assert summary["profile_image_url"] is None


def test_a_reuse_during_the_final_result_write_keeps_the_latest_clip_count(
    make: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.api import service as service_module

    base = mock.scenario_for("9000000001").result
    assert base is not None
    base = base.model_copy(update={"clip_count": 2})
    client, service = make(analyze=FakeAnalysis(result=base))
    original_write = service_module.write_result_json
    triggered = threading.Event()
    reuse_threads: list[threading.Thread] = []

    def write_triggering_reuse(*args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        if not triggered.is_set():
            triggered.set()

            def reuse() -> None:
                service.create_job(CreateJobRequest(vod=VIDEO_ID, clip_count=7))

            thread = threading.Thread(target=reuse)
            reuse_threads.append(thread)
            thread.start()
            time.sleep(0.2)
        original_write(*args, **kwargs)

    monkeypatch.setattr(service_module, "write_result_json", write_triggering_reuse)

    job = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": 2}).json()
    job = client.get(f"{API}/jobs/{job['job_id']}").json()
    assert job["state"] == "done", job["error"]
    for thread in reuse_threads:
        thread.join(timeout=10)
        assert not thread.is_alive()
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    assert result["clip_count"] == 7


def test_a_different_clip_count_reuses_the_analysis_and_updates_the_job_choice(
    make: Callable[..., tuple[TestClient, MockService]], synthetic: Path
) -> None:
    client, _ = make(data_dir=synthetic)

    first = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": 2}).json()
    assert first["options"]["clip_count"] == 2
    assert client.get(f"{API}/jobs/{first['job_id']}").json()["state"] == "done"

    same = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": 7})
    assert same.status_code == 200, same.text
    assert same.json()["job_id"] == first["job_id"]
    assert same.json()["options"]["clip_count"] == 7
    result = client.get(f"{API}/jobs/{first['job_id']}/result").json()
    assert result["clip_count"] == 7

    # Pasting the link again without picking a number keeps the one picked before.
    unpicked = client.post(f"{API}/jobs", json={"vod": VIDEO_ID})
    assert unpicked.status_code == 200, unpicked.text
    assert unpicked.json()["job_id"] == first["job_id"]
    assert unpicked.json()["options"]["clip_count"] == 7
    assert client.get(f"{API}/jobs/{first['job_id']}/result").json()["clip_count"] == 7

    auto = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": None})
    assert auto.status_code == 200, auto.text
    assert auto.json()["job_id"] == first["job_id"]
    assert auto.json()["options"]["clip_count"] is None
    assert client.get(f"{API}/jobs/{first['job_id']}/result").json()["clip_count"] == 5


def test_a_new_clip_count_applies_even_when_it_cannot_be_saved(
    make: Callable[..., tuple[TestClient, MockService]],
    synthetic: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autoclipper.api import service as service_module

    client, _ = make(data_dir=synthetic)
    first = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": 2}).json()

    def full_disk(*args: object, **kwargs: object) -> None:
        raise OSError("No space left on device")

    monkeypatch.setattr(service_module, "write_result_json", full_disk)
    again = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "clip_count": 7})

    assert again.status_code == 200, again.text
    assert again.json()["options"]["clip_count"] == 7
    assert client.get(f"{API}/jobs/{first['job_id']}/result").json()["clip_count"] == 7


@pytest.mark.parametrize("start", [200, 256, 400])
def test_a_range_leaving_under_a_minute_fails_invalid_range_at_resolving_vod(
    make: Callable[..., tuple[TestClient, MockService]], synthetic: Path, start: int
) -> None:
    client, _ = make(data_dir=synthetic)

    job = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, "range_start_s": start}).json()

    job = client.get(f"{API}/jobs/{job['job_id']}").json()
    assert job["state"] == "failed"
    assert job["error"]["code"] == "invalid_range"
    assert "at least a minute" in job["error"]["message"]
    assert job["progress"]["stage"] == "resolving_vod"
