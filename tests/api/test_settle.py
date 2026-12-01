"""Settling a job's automatic clips (#313), on the real detection and facecam memory.

docs/architecture/api-contract.md § 6.1 (reuse), § 6.1a (the settle pass) and § 6.2. A local
VOD file of ten moments, the streamer's webcam top right in every one; in the first moment
the overlay runs a little past the webcam, so the first clip rendered (before the memory has
seen any other) is framed on a box that's too tall. Frames are synthetic (the facecam tests'
scenes), decoding is replaced by them and the encoder writes a stand-in file, so detection,
the memory, framing, reuse and the settle pass all run as they do for real.
"""

import json
import secrets
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import (
    MockService,
    SampleMedia,
    _RenderRecord,  # pyright: ignore[reportPrivateUsage]
)
from autoclipper.export import clip as clip_module
from autoclipper.export import facecam as facecam_module
from autoclipper.export.clip import render_clip
from autoclipper.export.encode import ExportRequest
from autoclipper.export.facecam import FaceBox, FacecamCache, GrayFrame, Region
from autoclipper.export.facecam_memory import FacecamMemory
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import ApiError

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
WIDTH, HEIGHT = 640, 360
CAM: Region = (0.74, 0.0, 0.26, 0.45)
# The first moment's overlay runs on past the webcam (a bright bar under it).
TALL_CAM: Region = (0.74, 0.0, 0.26, 0.53)
FACE: Region = (0.83, 0.08, 0.08, 0.15)
# Ten 12 s moments inside the mock VOD's 360 s.
MOMENTS = [(20.0 + 33.0 * i, 32.0 + 33.0 * i) for i in range(10)]
VOD = "9000000001"


def _px(region: Region) -> FaceBox:
    x, y, w, h = region
    return (round(x * WIDTH), round(y * HEIGHT), round(w * WIDTH), round(h * HEIGHT))


class _Scenes:
    """Each moment's frames, and the faces each frame has (a fake face detector reads them)."""

    def __init__(self) -> None:
        rng = np.random.default_rng(7)
        self.faces: dict[int, list[FaceBox]] = {}
        self.frames: list[list[GrayFrame]] = []
        for index in range(len(MOMENTS)):
            box = TALL_CAM if index == 0 else CAM
            frames: list[GrayFrame] = []
            for _ in range(7):
                blocks = rng.integers(0, 80, size=(9, 16), dtype=np.uint8)
                frame = np.kron(blocks, np.ones((40, 40), dtype=np.uint8))
                x, y, w, h = _px(box)
                frame[y : y + h, x : x + w] = 200
                fx, fy, fw, fh = _px(FACE)
                frame[fy : fy + fh, fx : fx + fw] = rng.integers(
                    140, 255, size=(fh, fw), dtype=np.uint8
                )
                self.faces[id(frame)] = [(fx, fy, fw, fh)]
                frames.append(frame)
            self.frames.append(frames)

    def detector(self, frame: GrayFrame) -> list[FaceBox]:
        return list(self.faces[id(frame)])

    def read_frames(
        self, source: Path, times: list[float], *, runner: object = None
    ) -> list[tuple[float, GrayFrame]]:
        del source, runner
        index = next(i for i, (s, e) in enumerate(MOMENTS) if s - 1 <= times[0] <= e + 1)
        frames = self.frames[index]
        return [(t, frames[i % len(frames)]) for i, t in enumerate(times)]


def _ten_moments(scenario_for: Callable[[str], mock.Scenario]) -> Callable[[str], mock.Scenario]:
    """`scenario_for` with ten moments of one webcam scene (`MOMENTS`) as the result."""

    def scenario(video_id: str) -> mock.Scenario:
        found = scenario_for(video_id)
        assert found.result is not None
        first = found.result.candidates[0]
        candidates = tuple(
            first.model_copy(
                update={"candidate_id": f"c{i + 1:03d}", "rank": i + 1, "start_s": s, "end_s": e}
            )
            for i, (s, e) in enumerate(MOMENTS)
        )
        return replace(found, result=found.result.model_copy(update={"candidates": candidates}))

    return scenario


def _fake_analyze(
    video_id: str, /, *, on_stage: Callable[[str], None], **_: object
) -> AnalysisResult:
    on_stage("resolving_vod")
    result = mock.scenario_for(video_id).result
    assert result is not None
    return result


def _no_fetch(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def memory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FacecamMemory:
    """Real detection on synthetic frames, with a facecam memory of its own."""
    scenes = _Scenes()
    store = FacecamMemory(tmp_path / "facecam")
    monkeypatch.setattr(mock, "scenario_for", _ten_moments(mock.scenario_for))
    monkeypatch.setattr(facecam_module, "read_frames", scenes.read_frames)
    monkeypatch.setattr(facecam_module, "default_face_detector", lambda: scenes.detector)
    monkeypatch.setattr(facecam_module, "default_facecam_memory", lambda: store)
    monkeypatch.setattr(facecam_module, "_DEFAULT_CACHE", FacecamCache())
    monkeypatch.setattr(facecam_module, "_PENDING", type(facecam_module._PENDING)())  # pyright: ignore[reportPrivateUsage]

    def export_clip(request: ExportRequest, **_: object) -> ExportRequest:
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(secrets.token_bytes(8))  # each render's file its own
        return request  # carries the layout it would encode, like `ExportResult`

    monkeypatch.setattr(clip_module, "export_clip", export_clip)
    return store


@pytest.fixture
def services() -> dict[int, MockService]:
    return {}


@pytest.fixture
def make(tmp_path: Path, services: dict[int, MockService]) -> Iterator[Callable[..., TestClient]]:
    samples = tmp_path / "samples" / "preview.mp4"
    samples.parent.mkdir(exist_ok=True)
    samples.write_bytes(b"preview.mp4" * 100)
    clients: list[TestClient] = []

    def build(**kwargs: object) -> TestClient:
        options: dict[str, object] = {
            "samples": SampleMedia(samples),
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": render_clip,
            "auto_export_top": 10,
            "job_runner": "pipeline",
            "data_dir": tmp_path / "data",
            "artifacts_dir": tmp_path / "artifacts",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "analyze": _fake_analyze,
            "segment_fetcher": _no_fetch,
            "captions_supported": False,
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        client = TestClient(create_app(service), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        services[id(client)] = service
        return client

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def _job(client: TestClient, video: Path) -> str:
    response = client.post(
        f"{API}/jobs", json={"vod": VOD, "video_path": str(video), "layout": "stacked"}
    )
    assert response.status_code == 201, response.text
    job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
    assert job["state"] == "done", job
    return job["job_id"]


def _page_requests(client: TestClient, job_id: str) -> list[int]:
    """The results page's ten default requests (§ 6.1a); their statuses."""
    statuses = []
    for start_s, end_s in MOMENTS:
        candidate_id = f"c{MOMENTS.index((start_s, end_s)) + 1:03d}"
        response = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": candidate_id,
                "start_s": start_s,
                "end_s": end_s,
                "layout": "stacked",
                "captions": False,
            },
        )
        statuses.append(response.status_code)
    return statuses


def _memory_file(memory: FacecamMemory) -> dict[str, object]:
    return json.loads((memory.directory / "vods" / f"{VOD}.json").read_text(encoding="utf-8"))


@pytest.fixture
def video(tmp_path: Path) -> Path:
    path = tmp_path / "vod.mp4"
    path.write_bytes(b"video")
    return path


def test_a_fresh_analysis_settles_its_clips_once_and_its_results_start_no_renders(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
) -> None:
    client = make()
    job_id = _job(client, video)
    service = services[id(client)]
    renders = service._renders  # pyright: ignore[reportPrivateUsage]

    replaced = [r for r in renders.values() if r.superseded_by is not None]
    replacements = [r for r in renders.values() if r.supersedes is not None]
    # The settle pass ran once and rendered the first clip (framed on the too-tall box before
    # the memory knew the webcam) again; the replaced render is gone from every list.
    assert service._jobs[job_id].renders_settled is True  # pyright: ignore[reportPrivateUsage]
    assert replaced, "the first clip should have been rendered again"
    assert {r.request.candidate_id for r in replaced if r.request} >= {"c001"}
    assert all(r.file is None for r in replaced)
    assert len(replacements) == len(replaced)
    summary = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
    assert len(summary["exports"]) == 10
    assert summary["automatic_renders"] == {
        "total": 10,
        "done": 10,
        "failed": 0,
        "queuing": False,
    }
    # The replaced render's ID answers with the render that replaced it.
    old = replaced[0]
    answered = client.get(f"{API}/exports/{old.render_id}").json()
    assert answered["export_id"] == old.superseded_by
    assert answered["state"] == "done"
    archive = service.export_archive(job_id, "clips")
    assert len(archive.members) == 10
    assert not archive.omitted

    # The results page opens: its ten default requests start nothing, now or later, and the
    # facecam memory isn't touched by them.
    remembered = _memory_file(memory)
    count = len(renders)
    for _ in range(3):
        assert _page_requests(client, job_id) == [200] * 10
    assert len(renders) == count
    assert _memory_file(memory) == remembered

    # At most one settle pass per job: asking again changes nothing, nor does a restart.
    service._schedule_settle(job_id)  # pyright: ignore[reportPrivateUsage]
    restarted = make()
    assert len(services[id(restarted)]._renders) == count  # pyright: ignore[reportPrivateUsage]
    assert _page_requests(restarted, job_id) == [200] * 10


def test_a_check_never_saves_a_sighting(
    make: Callable[..., TestClient], memory: FacecamMemory, video: Path
) -> None:
    """The reviewer's repro: copies of one clip's box made by checks would widen the box."""
    client = make(auto_export_top=0)
    job_id = _job(client, video)
    for start_s, end_s in MOMENTS:  # each clip rendered once, as the page would ask
        index = MOMENTS.index((start_s, end_s))
        client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": f"c{index + 1:03d}",
                "start_s": start_s,
                "end_s": end_s,
                "layout": "stacked",
                "captions": False,
            },
        )
    learned = _memory_file(memory)
    box = memory.recall(VOD, None)

    for _ in range(3):
        _page_requests(client, job_id)
        client.get(f"{API}/jobs/{job_id}/candidates/c001/framing")

    assert _memory_file(memory)["observations"] == learned["observations"]
    assert memory.recall(VOD, None) == box
    # One sighting per clip, however often a clip was rendered again.
    observations = _memory_file(memory)["observations"]
    assert isinstance(observations, list)
    sources = [o["source"] for o in observations]  # pyright: ignore[reportUnknownVariableType]
    assert len(sources) == len(set(sources))


def test_a_mock_job_with_a_segment_named_file_reads_and_saves_no_memory(
    make: Callable[..., TestClient], memory: FacecamMemory, tmp_path: Path
) -> None:
    """A file named like a downloaded segment mustn't key a memory for a mock job (#313)."""
    folder = tmp_path / "data" / "raw" / "video" / "9123456780"
    folder.mkdir(parents=True)
    video = folder / "segment-0-600.mp4"
    video.write_bytes(b"video")
    (folder / "segment-600-1200.mp4").write_bytes(b"video")
    client = make(job_runner="mock", auto_export_top=0)
    job_id = _job(client, video)

    for layout in ("stacked", "screenshare"):
        response = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": MOMENTS[0][0],
                "end_s": MOMENTS[0][1],
                "layout": layout,
                "captions": False,
            },
        )
        assert response.status_code == 201, response.text
    client.get(f"{API}/jobs/{job_id}/candidates/c001/framing")

    assert not (memory.directory / "vods").exists()
    assert not (memory.directory / "channels").exists()


def test_a_job_deleted_while_it_settles_gets_no_new_render(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pass checks without the lock; a delete can start meanwhile (#313)."""
    real_check = MockService._framing_check  # pyright: ignore[reportPrivateUsage]

    def check_while_deleting(self: MockService, *args: object) -> object:
        job_id = args[0].job_id  # pyright: ignore[reportAttributeAccessIssue]
        self._deleting.add(job_id)  # pyright: ignore[reportPrivateUsage]
        return real_check(self, *args)  # type: ignore[arg-type]

    monkeypatch.setattr(MockService, "_framing_check", check_while_deleting)
    client = make()
    job_id = _job(client, video)
    renders = services[id(client)]._renders  # pyright: ignore[reportPrivateUsage]

    assert not [r for r in renders.values() if r.supersedes is not None]
    assert len([r for r in renders.values() if r.job_id == job_id]) == 10


# --- The output folder (§ 9.9): one copy per clip, as it stands -------------------------------


def _set_folder(client: TestClient, folder: Path) -> None:
    response = client.put(f"{API}/settings", json={"output_folder": str(folder)})
    assert response.status_code == 200, response.text


def _copies(folder: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in folder.iterdir() if path.suffix == ".mp4"}


def _standing(service: MockService, job_id: str) -> dict[str, bytes]:
    """The job's finished clips that stand, by download name, and their files' bytes."""
    renders = service._renders.values()  # pyright: ignore[reportPrivateUsage]
    return {
        str(r.filename): r.file.read_bytes()
        for r in renders
        if r.job_id == job_id
        and r.kind == "export"
        and r.state == "done"
        and r.superseded_by is None
        and r.file is not None
    }


def test_the_output_folder_gets_each_settled_clip_once_as_it_stands(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
    tmp_path: Path,
) -> None:
    """A clip the settle pass renders again was copied twice (its first framing and a ``_2``)."""
    folder = tmp_path / "clips"
    client = make()
    _set_folder(client, folder)
    job_id = _job(client, video)
    service = services[id(client)]
    renders = service._renders  # pyright: ignore[reportPrivateUsage]

    assert [r for r in renders.values() if r.supersedes], "a clip should have been redone"
    copies = _copies(folder)
    assert len(copies) == 10
    assert copies == _standing(service, job_id)
    assert not [r for r in renders.values() if r.copy_held]


@pytest.mark.parametrize("fails", [False, True], ids=["redone", "redo-fails"])
def test_a_clip_being_rendered_again_is_copied_once_its_render_is_over(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fails: bool,
) -> None:
    """The pass ends with its re-renders still queued: their clips wait for them (#313)."""
    deferred: list[str] = []
    real_enqueue = MockService._enqueue_render  # pyright: ignore[reportPrivateUsage]
    real_export = MockService._run_export  # pyright: ignore[reportPrivateUsage]

    def enqueue(self: MockService, render_id: str, *, auto: bool = False) -> None:
        record = self._renders.get(render_id)  # pyright: ignore[reportPrivateUsage]
        if record is not None and record.supersedes is not None:
            deferred.append(render_id)  # as if still waiting for a render worker
            return
        real_enqueue(self, render_id, auto=auto)

    def export(self: MockService, record: _RenderRecord) -> None:
        if fails and record.supersedes is not None:
            error = ApiError(code="export_failed", message="The export failed.")
            self._finish_render(record, error=error)  # pyright: ignore[reportPrivateUsage]
            return
        real_export(self, record)

    monkeypatch.setattr(MockService, "_enqueue_render", enqueue)
    monkeypatch.setattr(MockService, "_run_export", export)
    folder = tmp_path / "clips"
    client = make()
    _set_folder(client, folder)
    job_id = _job(client, video)
    service = services[id(client)]

    assert deferred, "the pass should have queued a clip again"
    # The clips being rendered again aren't copied yet; the others are.
    assert len(_copies(folder)) == 10 - len(deferred)
    for render_id in deferred:
        service._run_render_safely(render_id)  # pyright: ignore[reportPrivateUsage]

    copies = _copies(folder)
    assert len(copies) == 10
    assert copies == _standing(service, job_id)
    renders = service._renders  # pyright: ignore[reportPrivateUsage]
    redone = [renders[render_id] for render_id in deferred]
    assert all(r.state == ("failed" if fails else "done") for r in redone)
    assert not [r for r in renders.values() if r.copy_held]


@pytest.mark.parametrize("stopped", ["_schedule_settle", "_release_held_copies"])
def test_copies_held_for_a_pass_are_made_when_the_server_starts_again(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    stopped: str,
) -> None:
    """A server stopped before its pass ran, or before the pass's copies were made (#313)."""
    real = getattr(MockService, stopped)
    monkeypatch.setattr(MockService, stopped, lambda self, job_id: None)
    folder = tmp_path / "clips"
    client = make()
    _set_folder(client, folder)
    job_id = _job(client, video)
    service = services[id(client)]
    renders = service._renders  # pyright: ignore[reportPrivateUsage]
    redone = len([r for r in renders.values() if r.supersedes])
    assert (redone > 0) == (stopped == "_release_held_copies")
    assert len(_copies(folder)) == redone  # only a re-render's own copy

    # A clip the user asks for is copied at once, while the job's clips wait.
    response = client.post(
        f"{API}/exports",
        json={
            "job_id": job_id,
            "candidate_id": "c002",
            "start_s": MOMENTS[1][0],
            "end_s": MOMENTS[1][1],
            "layout": "screenshare",
            "captions": False,
        },
    )
    assert response.status_code == 201, response.text
    assert len(_copies(folder)) == redone + 1

    monkeypatch.setattr(MockService, stopped, real)
    restarted = services[id(make())]

    copies = _copies(folder)
    assert len(copies) == 11
    assert copies == _standing(restarted, job_id)
    assert not [r for r in restarted._renders.values() if r.copy_held]  # pyright: ignore[reportPrivateUsage]


def test_a_clip_the_results_page_renders_again_replaces_its_copy(
    make: Callable[..., TestClient],
    memory: FacecamMemory,
    video: Path,
    services: dict[int, MockService],
    tmp_path: Path,
) -> None:
    """A user's clip whose framing moved renders again on request; its copy is replaced (#313)."""
    folder = tmp_path / "clips"
    client = make(auto_export_top=0)
    _set_folder(client, folder)
    job_id = _job(client, video)
    service = services[id(client)]

    assert _page_requests(client, job_id) == [201] * 10  # each copied when it finishes
    first = _copies(folder)
    assert len(first) == 10
    assert first == _standing(service, job_id)

    _page_requests(client, job_id)  # the first clip's box has moved since it was rendered
    renders = service._renders  # pyright: ignore[reportPrivateUsage]
    redone = [r for r in renders.values() if r.supersedes and r.state == "done"]
    assert redone, "the first clip should have been rendered again"

    copies = _copies(folder)
    assert len(copies) == 10
    assert copies == _standing(service, job_id)
    assert all(copies[str(r.filename)] != first[str(r.filename)] for r in redone)
