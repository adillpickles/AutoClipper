"""Tests for reusing a clip export's saved caption words in a highlights video."""

import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.api import service as api_service
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.export.captions import CaptionLine, Stage, Transcriber, Word
from autoclipper.export.clip import ClipSpec
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.export.highlights import Stage as HighlightsStage

API = "/api/v1"


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    """A stand-in sample file: the routes only serve bytes, they never decode them."""
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 1000)
    return SampleMedia(path)


class FakeRenderer:
    """Stands in for `render_clip`: records each spec, reports stages, writes a file."""

    def __init__(self, *, caption_lines: Sequence[CaptionLine] | None = None) -> None:
        self.caption_lines = caption_lines
        self.specs: list[ClipSpec] = []

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        region: tuple[float, float, float, float] | None,
        transcriber: Transcriber | None,
        on_stage: Callable[[Stage], None],
        on_warning: object = None,
        on_framing: object = None,
        on_caption_lines: Callable[[Sequence[CaptionLine]], None] | None = None,
    ) -> object:
        del region, transcriber, on_warning, on_framing
        self.specs.append(spec)
        stages: list[Stage] = ["transcribing", "rendering"] if spec.captions else ["rendering"]
        for stage in stages:
            lines = self.caption_lines if spec.captions else None
            if stage == "rendering" and lines is not None and on_caption_lines is not None:
                on_caption_lines(lines)
            on_stage(stage)
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"rendered clip")
        return None


class FakeHighlightsRenderer:
    """Stands in for `render_highlights`: records each request, reports the stages, writes."""

    def __init__(self) -> None:
        self.requests: list[HighlightsRequest] = []
        self.stages: list[HighlightsStage] = []

    def __call__(
        self,
        request: HighlightsRequest,
        /,
        *,
        transcriber: Transcriber | None,
        on_stage: Callable[[HighlightsStage], None],
    ) -> HighlightsResult:
        del transcriber
        self.requests.append(request)
        stages: list[HighlightsStage] = (
            ["obtaining_media", "transcribing", "rendering"]
            if request.captions
            else ["obtaining_media", "rendering"]
        )
        for stage in stages:
            on_stage(stage)
            self.stages.append(stage)
            time.sleep(0.0)
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"rendered highlights")
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=sum(segment.end_s - segment.start_s for segment in request.segments),
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )


@pytest.fixture
def make_client(
    tmp_path: Path, samples: SampleMedia
) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    clients: list[TestClient] = []

    def make(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": samples,
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": FakeRenderer(),
            "highlights_render": FakeHighlightsRenderer(),
            "auto_export_top": 0,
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


def done_job(client: TestClient, vod: str = "9000000001") -> dict[str, Any]:
    response = client.post(f"{API}/jobs", json={"vod": vod})
    assert response.status_code == 201, response.text
    job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
    assert job["state"] in ("done", "failed")
    return job


# Clip-time lines for an export starting at VOD 115.5 s: "hello" at VOD 118.0-118.5,
# "later" at VOD 130.0-130.5.
SAVED_LINES = (
    CaptionLine("hello", 2.5, 3.0, (Word("hello", 2.5, 3.0),)),
    CaptionLine("later", 14.5, 15.0, (Word("later", 14.5, 15.0),)),
)


def finish_captioned_export(
    client: TestClient,
    job_id: str,
    *,
    start_s: float = 115.5,
    end_s: float = 150.0,
) -> dict[str, Any]:
    created = client.post(
        f"{API}/exports",
        json={
            "job_id": job_id,
            "candidate_id": "c001",
            "start_s": start_s,
            "end_s": end_s,
            "layout": "center_crop",
            "captions": True,
        },
    )
    assert created.status_code == 201, created.text
    export = client.get(f"{API}/exports/{created.json()['export_id']}").json()
    assert export["state"] == "done"
    return export


def make_highlights(
    client: TestClient,
    job_id: str,
    *,
    start_s: float,
    end_s: float,
    captions: bool = True,
) -> None:
    created = client.post(
        f"{API}/highlights",
        json={
            "job_id": job_id,
            "segments": [{"candidate_id": "c001", "start_s": start_s, "end_s": end_s}],
            "captions": captions,
        },
    )
    assert created.status_code == 201, created.text
    assert client.get(f"{API}/highlights/{created.json()['highlights_id']}").json()["state"] == (
        "done"
    )


def test_highlights_reuses_the_words_of_a_covering_captioned_export(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    highlights = FakeHighlightsRenderer()
    client, _ = make_client(
        render=FakeRenderer(caption_lines=SAVED_LINES), highlights_render=highlights
    )
    job = done_job(client)
    export = finish_captioned_export(client, job["job_id"])
    assert (tmp_path / "artifacts" / "exports" / f"{export['export_id']}.captions.json").is_file()

    make_highlights(client, job["job_id"], start_s=118.0, end_s=125.0)

    request = highlights.requests[-1]
    # Only "hello" (VOD 118.0) falls inside 118.0-125.0, shifted to the segment's start;
    # "later" (VOD 130.0) is outside the moment.
    assert [segment.caption_words for segment in request.segments] == [(Word("hello", 0.0, 0.5),)]


def test_a_partly_covered_moment_reuses_no_words(
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    highlights = FakeHighlightsRenderer()
    client, _ = make_client(
        render=FakeRenderer(caption_lines=SAVED_LINES), highlights_render=highlights
    )
    job = done_job(client)
    # This export covers only 118.0-125.0 of candidate c001.
    finish_captioned_export(client, job["job_id"], start_s=118.0, end_s=125.0)

    make_highlights(client, job["job_id"], start_s=115.5, end_s=120.0)
    make_highlights(client, job["job_id"], start_s=118.0, end_s=130.0)

    assert [segment.caption_words for segment in highlights.requests[0].segments] == [None]
    assert [segment.caption_words for segment in highlights.requests[1].segments] == [None]


def test_a_changed_export_file_is_not_reused(
    make_client: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    highlights = FakeHighlightsRenderer()
    client, _ = make_client(
        render=FakeRenderer(caption_lines=SAVED_LINES), highlights_render=highlights
    )
    job = done_job(client)
    export = finish_captioned_export(client, job["job_id"])
    file = tmp_path / "artifacts" / "exports" / f"{export['export_id']}.mp4"
    file.write_bytes(file.read_bytes() + b"changed after its captions were saved")

    make_highlights(client, job["job_id"], start_s=118.0, end_s=125.0)

    assert [segment.caption_words for segment in highlights.requests[-1].segments] == [None]


def test_a_highlights_video_without_captions_reuses_no_words(
    make_client: Callable[..., tuple[TestClient, MockService]],
) -> None:
    highlights = FakeHighlightsRenderer()
    client, _ = make_client(
        render=FakeRenderer(caption_lines=SAVED_LINES), highlights_render=highlights
    )
    job = done_job(client)
    finish_captioned_export(client, job["job_id"])

    make_highlights(client, job["job_id"], start_s=118.0, end_s=125.0, captions=False)

    request = highlights.requests[-1]
    assert not request.captions
    assert all(segment.caption_words is None for segment in request.segments)


def test_the_service_lock_is_not_held_while_a_saved_captions_file_is_read(
    make_client: Callable[..., tuple[TestClient, MockService]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    highlights = FakeHighlightsRenderer()
    client, service = make_client(
        render=FakeRenderer(caption_lines=SAVED_LINES), highlights_render=highlights
    )
    job = done_job(client)
    finish_captioned_export(client, job["job_id"])

    original = api_service._read_caption_cache
    reads = 0

    def checking_read(path: Path, stamp: Mapping[str, int]) -> list[CaptionLine] | None:
        nonlocal reads
        acquired = service._lock.acquire(blocking=False)
        assert acquired, "the service lock was held while reading saved caption words"
        service._lock.release()
        reads += 1
        return original(path, stamp)

    monkeypatch.setattr(api_service, "_read_caption_cache", checking_read)
    make_highlights(client, job["job_id"], start_s=118.0, end_s=125.0)

    assert reads == 1
    assert [segment.caption_words for segment in highlights.requests[-1].segments] == [
        (Word("hello", 0.0, 0.5),)
    ]
