"""API tests for clips whose crop follows the people in them (docs/architecture/api-contract.md).

§ 6.1 (reuse: a clip rendered before following existed keeps its framing) and § 6.7
(``crop_path``). The path is made up; the encode is a stand-in, so nothing is decoded but the
generated test pattern's size.
"""

import json
import sqlite3
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.store import DEFAULT_DB_NAME
from autoclipper.export import clip as clip_module
from autoclipper.export.clip import render_clip
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.export.face_model import YuNetFaceDetector
from autoclipper.export.facecam import FacecamDetection
from autoclipper.export.reframe import CenterCrop, CropMove, FollowLayout, Layout
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


def _analyze(video_id: str, *, on_stage: Callable[[str], None], **_: object) -> AnalysisResult:
    on_stage("resolving_vod")
    result = mock.scenario_for("9000000001").result
    assert result is not None
    return result.model_copy(update={"vod": result.vod.model_copy(update={"video_id": video_id})})


def _no_fetch(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


class Studio:
    """What the fakes answer and did: whether clips are followed, and each layout encoded."""

    def __init__(self) -> None:
        self.follows = True
        self.encoded: list[Layout] = []


@pytest.fixture
def studio(monkeypatch: pytest.MonkeyPatch) -> Studio:
    studio = Studio()

    def detect(*_: object, **__: object) -> FacecamDetection:
        return FacecamDetection("not_found", None, None, 7, 0, "none for the test")

    def follow(_source: Path, interval: Interval, *_: object, **__: object) -> object:
        # The second move depends on the trim, so a test can tell whose path it got.
        half_s = round(interval.duration_s / 2, 3)
        return (CropMove(0, 0.3), CropMove(half_s, 0.7, 0.1)) if studio.follows else None

    def export_clip(request: ExportRequest, **_: object) -> ExportRequest:
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"clip")
        studio.encoded.append(request.layout)
        return request

    monkeypatch.setattr(clip_module, "detect_facecam", detect)
    monkeypatch.setattr(clip_module, "follow_people", follow)
    monkeypatch.setattr(clip_module, "export_clip", export_clip)
    monkeypatch.setattr(clip_module, "export_clip_with_captions", export_clip)
    monkeypatch.setattr(YuNetFaceDetector, "__post_init__", lambda _self: None)  # no weights
    monkeypatch.setattr(
        clip_module, "default_face_detector", lambda: YuNetFaceDetector(Path("yunet.onnx"))
    )
    # Nothing is kept between a test's "before" and "after".
    monkeypatch.setattr(
        clip_module,
        "default_facecam_cache",
        lambda: clip_module.FacecamCache(),
    )
    return studio


@pytest.fixture
def start(
    tmp_path: Path,
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
    studio: Studio,
) -> Iterator[Callable[[], TestClient]]:
    """Start the server (again) on one library; c001 of its jobs is 0.5-1.5 s."""
    del short_preview_scenario, studio
    make_test_media("vod.mp4", duration_s=3.0, video_size=(320, 180))
    sample = tmp_path / "samples" / "preview.mp4"
    sample.parent.mkdir()
    sample.write_bytes(b"preview.mp4" * 100)
    clients: list[TestClient] = []

    def build() -> TestClient:
        service = MockService(
            samples=SampleMedia(sample),
            output_dir=tmp_path / "artifacts",
            step_s=0.0,
            synchronous=True,
            probe_video=lambda path: path.suffix == ".mp4",
            render=render_clip,
            auto_export_top=0,
            job_runner="pipeline",
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            lexicon=load_lexicon(LEXICON_PATH),
            tools_for=IngestTools,
            analyze=_analyze,
            segment_fetcher=_no_fetch,
            captions_supported=True,
        )
        client = TestClient(create_app(service), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        return client

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def _job(client: TestClient, tmp_path: Path) -> str:
    body = {"vod": "9000000001", "video_path": str(tmp_path / "vod.mp4")}
    response = client.post(f"{API}/jobs", json=body)
    assert response.status_code == 201, response.text
    job_id = response.json()["job_id"]
    assert client.get(f"{API}/jobs/{job_id}").json()["state"] == "done"
    return job_id


def _export(client: TestClient, job_id: str, **changes: object) -> tuple[int, dict[str, Any]]:
    body = {
        "job_id": job_id,
        "candidate_id": "c001",
        "start_s": 0.5,
        "end_s": 1.5,
        "layout": "stacked",
        "captions": False,
        **changes,
    }
    response = client.post(f"{API}/exports", json=body)
    assert response.status_code in (200, 201), response.text
    export = client.get(f"{API}/exports/{response.json()['export_id']}").json()
    assert export["state"] == "done", export
    return response.status_code, export


def _framing(client: TestClient, job_id: str, **trim: float) -> dict[str, Any]:
    response = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing", params=trim)
    assert response.status_code == 200, response.text
    return response.json()


def _path(framing: dict[str, Any]) -> list[tuple[float, float, float]]:
    return [(p["at_s"], p["x"], p["ease_s"]) for p in framing["crop_path"]]


def _as_saved_before_following(tmp_path: Path) -> None:
    """The library as the version before this one left it: no word of following."""
    with sqlite3.connect(tmp_path / "artifacts" / DEFAULT_DB_NAME) as conn:
        for render_id, raw in conn.execute("SELECT render_id, framing_json FROM renders"):
            framing = json.loads(raw)
            del framing["followed"]
            conn.execute(
                "UPDATE renders SET framing_json = ? WHERE render_id = ?",
                (json.dumps(framing), render_id),
            )


def test_a_clip_of_people_is_followed_and_the_editor_gets_the_same_path(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    client = start()
    job_id = _job(client, tmp_path)

    before = _framing(client, job_id)
    _, export = _export(client, job_id)
    after = _framing(client, job_id)

    assert studio.encoded == [
        FollowLayout((CropMove(0, 0.3), CropMove(0.5, 0.7, 0.1)), CenterCrop())
    ]
    assert _path(before) == [(0.5, 0.3, 0), (1.0, 0.7, 0.1)]  # VOD seconds
    assert before["facecam"] is None
    (part,) = before["parts"]
    assert (part["start_s"], part["end_s"], part["kind"]) == (0.5, 1.5, "full_camera")
    assert part["crop"] is None  # the path says where the crop is
    assert after == before
    assert (export["effective_layout"], export["layout_note_kind"]) == (
        "center_crop",
        "full_camera",
    )


def test_a_followed_clip_is_reused_also_after_a_restart(
    start: Callable[[], TestClient], tmp_path: Path
) -> None:
    client = start()
    job_id = _job(client, tmp_path)
    _, first = _export(client, job_id)

    same = _export(client, job_id)
    restarted = _export(start(), job_id)

    assert (same[0], same[1]["export_id"]) == (200, first["export_id"])
    assert (restarted[0], restarted[1]["export_id"]) == (200, first["export_id"])


def test_a_clip_saved_before_keeps_the_framing_it_has(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    studio.follows = False
    client = start()
    job_id = _job(client, tmp_path)
    _, saved = _export(client, job_id)
    _as_saved_before_following(tmp_path)
    studio.follows = True
    client = start()

    status, again = _export(client, job_id)
    framing = _framing(client, job_id)
    captioned = _export(client, job_id, captions=True)

    assert (status, again["export_id"]) == (200, saved["export_id"])
    assert _path(framing) == [(0.5, 0.5, 0)]  # the editor shows the clip as it is
    # Adding captions to it doesn't move its picture either, however often.
    assert captioned[0] == 201
    _export(client, job_id, captions=True, caption_style="bold")
    assert studio.encoded == [CenterCrop(), CenterCrop(), CenterCrop()]


def test_a_clip_that_couldnt_be_followed_is_tried_again(
    start: Callable[[], TestClient],
    studio: Studio,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    def fail(*_: object, **__: object) -> object:
        raise OSError("the disk was busy")

    client = start()
    job_id = _job(client, tmp_path)
    with monkeypatch.context() as broken:
        broken.setattr(clip_module, "follow_people", fail)
        _export(client, job_id)
    client = start()

    _export(client, job_id, captions=True)

    assert studio.encoded == [
        CenterCrop(),
        FollowLayout((CropMove(0, 0.3), CropMove(0.5, 0.7, 0.1)), CenterCrop()),
    ]


def test_a_new_trim_of_a_clip_saved_before_is_a_new_clip(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    studio.follows = False
    client = start()
    job_id = _job(client, tmp_path)
    _export(client, job_id)
    _as_saved_before_following(tmp_path)
    studio.follows = True
    client = start()

    framing = _framing(client, job_id, start_s=0.5, end_s=2.5)
    _export(client, job_id, end_s=2.5)

    assert _path(framing) == [(0.5, 0.3, 0), (1.5, 0.7, 0.1)]
    assert isinstance(studio.encoded[-1], FollowLayout)


def test_the_framing_of_a_trim_is_the_one_its_export_gets(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    client = start()
    job_id = _job(client, tmp_path)

    trimmed = _framing(client, job_id, start_s=0.7, end_s=2.7)
    untrimmed = _framing(client, job_id)
    _export(client, job_id, start_s=0.7, end_s=2.7)

    assert _path(trimmed) == [(0.7, 0.3, 0), (1.7, 0.7, 0.1)]
    assert _path(untrimmed) == [(0.5, 0.3, 0), (1.0, 0.7, 0.1)]
    [encoded] = studio.encoded
    assert isinstance(encoded, FollowLayout)
    assert [round(0.7 + m.at_s, 3) for m in encoded.moves] == [0.7, 1.7]


def test_a_trim_no_export_takes_is_refused(start: Callable[[], TestClient], tmp_path: Path) -> None:
    client = start()
    job_id = _job(client, tmp_path)
    url = f"{API}/jobs/{job_id}/candidates/c001/framing"

    for trim in ({"start_s": 1.4, "end_s": 1.2}, {"end_s": 99999.0}, {"start_s": -1.0}):
        response = client.get(url, params=trim)
        assert response.status_code == 422, trim
        assert response.json()["error"]["code"] == "invalid_export_bounds"
    assert client.get(url, params={"start_s": "nan"}).status_code == 422


def test_a_crop_set_by_hand_wins_over_following(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    client = start()
    job_id = _job(client, tmp_path)
    crop = {"x": 0.1, "y": 0.0, "w": 0.3164, "h": 1.0}

    _export(client, job_id, layout="center_crop", crop=crop)
    _export(client, job_id, crop=crop)

    for layout in studio.encoded:
        assert isinstance(layout, CenterCrop)
        assert layout.crop is not None
        assert layout.crop.x == 0.1


def test_a_clip_without_people_has_no_path(
    start: Callable[[], TestClient], studio: Studio, tmp_path: Path
) -> None:
    studio.follows = False
    client = start()
    job_id = _job(client, tmp_path)

    framing = _framing(client, job_id)
    _export(client, job_id)

    assert framing["crop_path"] is None
    assert studio.encoded == [CenterCrop()]
