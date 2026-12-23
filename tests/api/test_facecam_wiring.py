"""API tests for wiring the facecam memory and caption options into renders (#313).

docs/architecture/api-contract.md § 6.1 (reuse), § 6.2 (`parts`, `facecam_remembered`,
`layout_note_kind`), § 6.6a (caption options) and § 6.7 (framing). Renders are faked unless a
test says otherwise; the media is generated test patterns, never stream footage.
"""

import contextlib
import re
import sqlite3
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import mock
from autoclipper.api import service as service_module
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.store import DEFAULT_DB_NAME
from autoclipper.export import clip as clip_module
from autoclipper.export.captions import CaptionOptions as RenderCaptionOptions
from autoclipper.export.clip import ClipSpec, LayoutWarning, render_clip
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.export.facecam import FacecamDetection, FacecamSample, FacecamStatus
from autoclipper.export.framing import ClipFraming
from autoclipper.export.framing import FramedPart as EnginePart
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.export.reframe import (
    CenterCrop,
    Layout,
    ReframePlan,
    StackedReframePlan,
    TimedLayout,
    plan_reframe,
    stacked_layout_from_region,
)
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
TOP_RIGHT = (0.74, 0.04, 0.24, 0.3)
FACE = (0.8, 0.08, 0.1, 0.16)
OTHER_BOX = (0.7, 0.02, 0.28, 0.34)
STYLED = {"text_color": "#00ff00", "stroke_color": "#FFFFFF", "highlight_color": "#ffff00"}
CAM = stacked_layout_from_region(TOP_RIGHT, face=FACE)


# --- Fakes and fixtures ---------------------------------------------------------------------


@dataclass
class _Rendered:
    """What a fake render returns: the layout it would have encoded, as `ExportResult` has."""

    layout: Layout


class _Renderer:
    """Records each spec, writes a stand-in file, and plays the framing it's given."""

    def __init__(
        self,
        framing: ClipFraming | None = None,
        warning: LayoutWarning | None = None,
    ) -> None:
        self.specs: list[ClipSpec] = []
        self.framing = framing
        self.warning = warning
        self.fail = False

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        on_warning: Callable[[LayoutWarning], None] | None = None,
        on_framing: Callable[[ClipFraming], None] | None = None,
        on_caption_lines: object = None,
        **_: object,
    ) -> object:
        self.specs.append(spec)
        if self.fail:
            from autoclipper.export.errors import ExportError

            raise ExportError("the encoder broke")
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")
        if self.framing is not None and on_framing is not None:
            on_framing(self.framing)
        if self.warning is not None and on_warning is not None:
            on_warning(self.warning)
        return _Rendered(CenterCrop())


class _Detector:
    """Plays `detect_facecam` for a whole clip: answers `detection`, which a test may change."""

    def __init__(self, detection: FacecamDetection) -> None:
        self.detection = detection
        self.calls = 0
        self.error: Exception | None = None

    def __call__(self, source: Path, interval: Interval, /) -> FacecamDetection:
        del source, interval
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.detection


def _detection(
    status: FacecamStatus,
    region: tuple[float, float, float, float] | None = None,
    face: tuple[float, float, float, float] | None = None,
    *,
    samples: tuple[FacecamSample, ...] = (),
    origin: str = "clip",
) -> FacecamDetection:
    return FacecamDetection(
        status,
        region,
        face,
        7,
        7 if region else 0,
        f"{status} for the test",
        samples=samples,
        origin=origin,  # type: ignore[arg-type]
    )


def _fake_analyze(
    video_id: str, /, *, on_stage: Callable[[str], None], **_: object
) -> AnalysisResult:
    on_stage("resolving_vod")
    result = mock.scenario_for("9000000001").result
    assert result is not None
    return result.model_copy(update={"vod": result.vod.model_copy(update={"video_id": video_id})})


def _no_fetch(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def services() -> dict[int, MockService]:
    return {}


@pytest.fixture
def make(tmp_path: Path, services: dict[int, MockService]) -> Iterator[Callable[..., TestClient]]:
    """Build pipeline-mode clients (the real export and framing paths) on one library."""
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
            "render": _Renderer(),
            "auto_export_top": 0,
            "job_runner": "pipeline",
            "data_dir": tmp_path / "data",
            "artifacts_dir": tmp_path / "artifacts",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "analyze": _fake_analyze,
            "segment_fetcher": _no_fetch,
            "captions_supported": True,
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


@pytest.fixture
def video(tmp_path: Path) -> Path:
    """A local VOD file for jobs whose renders are faked (it's never decoded)."""
    path = tmp_path / "vod.mp4"
    path.write_bytes(b"video")
    return path


@pytest.fixture
def fake_encode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Let the real `render_clip` resolve its layout, but write a stand-in file."""

    def export_clip(request: ExportRequest, **_: object) -> ExportRequest:
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"clip")
        return request  # has the `layout` it was asked to encode, like `ExportResult`

    monkeypatch.setattr(clip_module, "export_clip", export_clip)


def _job(client: TestClient, video: Path | None = None) -> str:
    body: dict[str, object] = {"vod": "9000000001"}
    if video is not None:
        body["video_path"] = str(video)
    response = client.post(f"{API}/jobs", json=body)
    assert response.status_code in (200, 201), response.text
    job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
    assert job["state"] == "done", job
    return job["job_id"]


def _export(job_id: str, layout: str = "stacked", /, **changes: object) -> dict[str, object]:
    return {
        "job_id": job_id,
        "candidate_id": "c001",
        "start_s": 0.5,
        "end_s": 1.5,
        "layout": layout,
        "captions": False,
        **changes,
    }


def _post(client: TestClient, body: dict[str, object]) -> tuple[int, dict[str, Any]]:
    response = client.post(f"{API}/exports", json=body)
    assert response.status_code in (200, 201), response.text
    export = client.get(f"{API}/exports/{response.json()['export_id']}").json()
    return response.status_code, export


# --- The VOD, the channel and the caption options reach the renderer -------------------------


def test_exports_pass_the_vod_channel_and_caption_options_to_the_renderer(
    make: Callable[..., TestClient], video: Path, services: dict[int, MockService]
) -> None:
    renderer = _Renderer()
    client = make(render=renderer)
    job_id = _job(client, video)
    services[id(client)]._jobs[job_id].broadcaster_login = " SomeStreamer "  # pyright: ignore[reportPrivateUsage]

    stacked = client.post(
        f"{API}/exports",
        json=_export(job_id, captions=True, caption_options={**STYLED, "placement": "top"}),
    )
    plain = client.post(
        f"{API}/exports", json=_export(job_id, "center_crop", caption_options=STYLED)
    )

    assert (stacked.status_code, plain.status_code) == (201, 201)
    first, second = renderer.specs
    # The facecam memory keys a facecam layout's renders by the VOD and the channel's login.
    assert (first.video_id, first.channel) == ("9000000001", "somestreamer")
    assert first.caption_options == RenderCaptionOptions(
        text_color="#00FF00", stroke_color="#FFFFFF", highlight_color="#FFFF00", placement="top"
    )
    # A layout without a facecam doesn't need the memory; options count only with captions.
    assert (second.video_id, second.channel, second.caption_options) == (None, None, None)


def test_automatic_exports_use_the_facecam_memory_too(
    make: Callable[..., TestClient], video: Path
) -> None:
    renderer = _Renderer()
    client = make(render=renderer, auto_export_top=1)
    response = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "video_path": str(video),
            "layout": "stacked",
            "caption_options": {"placement": "center"},
        },
    )
    assert response.status_code == 201, response.text

    (spec,) = renderer.specs
    assert (spec.layout, spec.video_id) == ("stacked", "9000000001")
    assert spec.caption_options == RenderCaptionOptions(placement="center")


def test_the_mock_sample_is_never_remembered_as_a_vod_s_facecam(
    make: Callable[..., TestClient],
) -> None:
    """A mock job without a file renders the shared sample video, which is no VOD's video."""
    renderer = _Renderer()
    client = make(render=renderer, job_runner="mock")
    job_id = _job(client)

    client.post(f"{API}/exports", json=_export(job_id, start_s=118.0, end_s=148.0))

    (spec,) = renderer.specs
    assert (spec.video_id, spec.channel) == ("", None)  # no VOD: not read from the path


class _HighlightsRenderer:
    """Stands in for `render_highlights`: records each request and writes a stand-in file."""

    def __init__(self) -> None:
        self.requests: list[HighlightsRequest] = []

    def __call__(self, request: HighlightsRequest, /, **_: object) -> HighlightsResult:
        self.requests.append(request)
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"highlights")
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=10.0,
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )


def test_opening_the_results_of_a_job_with_caption_options_renders_nothing_again(
    make: Callable[..., TestClient],
) -> None:
    """The server mock, with the web's default requests (`automatic-outputs.ts`, #313)."""
    renderer, reels = _Renderer(), _HighlightsRenderer()
    client = make(render=renderer, highlights_render=reels, job_runner="mock", auto_export_top=10)
    created = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "layout": "stacked",
            "caption_options": {"text_color": "#00ff00", "placement": "top"},
            "outputs": {"clips": True, "highlights": True},
        },
    ).json()
    job = client.get(f"{API}/jobs/{created['job_id']}").json()
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    rendered = (len(renderer.specs), len(reels.requests))
    options = job["options"]["caption_options"]
    assert options == {
        "text_color": "#00FF00",
        "stroke_color": None,
        "highlight_color": None,
        "placement": "top",
        "placement_y": None,
    }
    # The automatic renders applied them (#313).
    assert {spec.caption_options for spec in renderer.specs} == {
        RenderCaptionOptions(text_color="#00FF00", placement="top")
    }

    # What the results page and the highlights dialog send (captions on, the job's options).
    top = result["candidates"][:10]
    clips = [
        client.post(
            f"{API}/exports",
            json={
                "job_id": job["job_id"],
                "candidate_id": c["candidate_id"],
                "start_s": c["start_s"],
                "end_s": c["end_s"],
                "layout": "stacked",
                "captions": True,
                "caption_options": options,
            },
        )
        for c in top
    ]
    segments = sorted(top, key=lambda c: (c["start_s"], c["end_s"], c["rank"]))
    reel = client.post(
        f"{API}/highlights",
        json={
            "job_id": job["job_id"],
            "segments": [
                {"candidate_id": c["candidate_id"], "start_s": c["start_s"], "end_s": c["end_s"]}
                for c in segments
            ],
            "order": "chronological",
            "captions": True,
            "caption_options": options,
        },
    )

    assert [response.status_code for response in clips] == [200] * len(top)
    assert reel.status_code == 200
    assert (len(renderer.specs), len(reels.requests)) == rendered


# --- Caption options and reuse ------------------------------------------------------------------


def test_exports_saved_with_caption_options_before_they_rendered_render_again(
    make: Callable[..., TestClient], video: Path, services: dict[int, MockService]
) -> None:
    """Before #313 exports were saved with their options but rendered without them (§ 6.6a)."""
    renderer = _Renderer()
    client = make(render=renderer)
    job_id = _job(client, video)
    styled = _export(job_id, "center_crop", captions=True, caption_options=STYLED)
    plain = _export(job_id, "center_crop", captions=True)
    _, old_styled = _post(client, styled)
    _, old_plain = _post(client, plain)
    # As a render from before #313 was saved: its key without the caption rendering's version.
    renders = services[id(client)]._renders  # pyright: ignore[reportPrivateUsage]
    assert renders[old_styled["export_id"]].layout_key == "center_crop:captions1"
    assert renders[old_plain["export_id"]].layout_key == "center_crop"
    renders[old_styled["export_id"]].layout_key = "center_crop"

    status_styled, again_styled = _post(client, styled)
    status_plain, again_plain = _post(client, plain)

    assert status_styled == 201
    assert again_styled["export_id"] != old_styled["export_id"]
    assert again_styled["caption_options"] == {
        **{k: v.upper() for k, v in STYLED.items()},
        "placement": None,
        "placement_y": None,
    }
    # Without options nothing changed, so the render is still reused.
    assert (status_plain, again_plain["export_id"]) == (200, old_plain["export_id"])
    # And the new styled render is reused from now on.
    assert _post(client, styled) == (200, again_styled)


# --- A finished facecam render is reused while its framing holds --------------------------------


@pytest.fixture
def framed(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
    fake_encode: None,
) -> tuple[Callable[..., TestClient], Path, _Detector]:
    """The real layout resolution (`render_clip`) on a small test video, with a fake detector."""
    del short_preview_scenario, fake_encode  # c001 is 0.5-1.5 s; renders write stand-ins
    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    detector = _Detector(_detection("found", TOP_RIGHT, FACE))

    def build(**kwargs: object) -> TestClient:
        return make(render=render_clip, facecam_detector=detector, **kwargs)

    return build, media, detector


def test_a_finished_stacked_render_is_reused_while_its_framing_holds(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    build, media, _ = framed
    client = build()
    job_id = _job(client, media)

    first_status, first = _post(client, _export(job_id))
    again_status, again = _post(client, _export(job_id))

    assert (first_status, first["state"]) == (201, "done")
    assert (again_status, again["export_id"]) == (200, first["export_id"])


def test_a_render_framed_before_the_facecam_was_known_renders_once_more(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    build, media, detector = framed
    detector.detection = _detection("not_found")
    client = build()
    job_id = _job(client, media)
    _, early = _post(client, _export(job_id))
    assert early["effective_layout"] == "center_crop"

    # The memory has learned the facecam since: the same request now frames it.
    detector.detection = _detection("found", TOP_RIGHT, FACE)
    status, later = _post(client, _export(job_id))
    status_again, again = _post(client, _export(job_id))

    assert status == 201
    assert later["export_id"] != early["export_id"]
    assert (later["effective_layout"], later["layout_note"]) == (None, None)
    # Then it's stable: nothing renders a third time.
    assert (status_again, again["export_id"]) == (200, later["export_id"])


def test_a_moved_facecam_box_renders_again_but_explicit_crops_win(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    crops = {"facecam_crop": {"x": 0.7, "y": 0.0, "w": 0.3, "h": 0.3}}
    _, framed_render = _post(client, _export(job_id))
    _, cropped = _post(client, _export(job_id, **crops))
    calls = detector.calls

    detector.detection = _detection("found", OTHER_BOX, FACE)
    moved_status, moved = _post(client, _export(job_id))
    cropped_status, cropped_again = _post(client, _export(job_id, **crops))

    assert moved_status == 201
    assert moved["export_id"] != framed_render["export_id"]
    # An explicit facecam crop doesn't read detection: reused, and not even checked.
    assert (cropped_status, cropped_again["export_id"]) == (200, cropped["export_id"])
    assert detector.calls == calls + 2  # the moved one's check and its render


def test_reuse_survives_a_restart(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    build, media, _ = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))

    restarted = build()
    status, again = _post(restarted, _export(job_id))

    assert (status, again["export_id"]) == (200, first["export_id"])


def test_a_render_saved_without_a_fingerprint_renders_once_more(
    framed: tuple[Callable[..., TestClient], Path, _Detector], tmp_path: Path
) -> None:
    build, media, _ = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))
    # As a render saved before #313: no framing, so no layout fingerprint.
    with sqlite3.connect(tmp_path / "artifacts" / DEFAULT_DB_NAME) as conn:
        conn.execute("UPDATE renders SET framing_json = NULL")

    restarted = build()
    status, again = _post(restarted, _export(job_id))
    status_after, after = _post(restarted, _export(job_id))

    assert status == 201
    assert again["export_id"] != first["export_id"]
    assert (status_after, after["export_id"]) == (200, again["export_id"])


def test_a_check_that_cannot_tell_leaves_the_finished_render_in_place(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))

    detector.error = OSError("the detector broke")
    status, again = _post(client, _export(job_id))

    assert (status, again["export_id"]) == (200, first["export_id"])


# --- What the export says about its framing -----------------------------------------------------


def _framing(*kinds: str, remembered: str | None = None) -> ClipFraming:
    """A framing of c001 (118-148 s in the mock result) in equal parts of `kinds`."""
    step = 30.0 / len(kinds)
    parts = tuple(
        EnginePart(
            118.0 + i * step,
            118.0 + (i + 1) * step,
            kind,  # type: ignore[arg-type]
            CAM if kind == "facecam" else CenterCrop(focus=0.5),
        )
        for i, kind in enumerate(kinds)
    )
    return ClipFraming(
        parts=parts,
        detection=_detection("found", TOP_RIGHT, FACE),
        facecam=CAM,
        facecam_source="detected",
        remembered=remembered,  # type: ignore[arg-type]
    )


C001 = {"start_s": 118.0, "end_s": 148.0}


def _spans(answer: dict[str, Any]) -> list[dict[str, object]]:
    """The parts of an export or a framing, without what each one shows."""
    return [{key: part[key] for key in ("start_s", "end_s", "kind")} for part in answer["parts"]]


def test_a_clip_with_the_facecam_throughout_says_nothing(
    make: Callable[..., TestClient], video: Path
) -> None:
    client = make(render=_Renderer(_framing("facecam", remembered="vod")))
    job_id = _job(client, video)

    _, done = _post(client, _export(job_id, **C001))

    assert (done["effective_layout"], done["layout_note"], done["layout_note_kind"]) == (
        None,
        None,
        None,
    )
    assert _spans(done) == [{"start_s": 118.0, "end_s": 148.0, "kind": "facecam"}]
    assert done["facecam_remembered"] == "vod"


def test_a_clip_with_the_facecam_in_one_part_says_so_in_plain_words(
    make: Callable[..., TestClient], video: Path, services: dict[int, MockService]
) -> None:
    client = make(render=_Renderer(_framing("facecam", "full_camera", remembered="channel")))
    job_id = _job(client, video)

    _, done = _post(client, _export(job_id, **C001))

    assert done["effective_layout"] == "stacked"
    assert done["layout_note"] == (
        "The facecam is shown while it's on screen; the rest of the clip is framed on the "
        "streamer's camera or the gameplay."
    )
    assert done["layout_note_kind"] == "facecam_part"
    assert _spans(done) == [
        {"start_s": 118.0, "end_s": 133.0, "kind": "facecam"},
        {"start_s": 133.0, "end_s": 148.0, "kind": "full_camera"},
    ]
    assert done["facecam_remembered"] == "channel"
    # Saved with the render: a restart reads the same.
    services.clear()
    again = make(render=_Renderer())
    assert again.get(f"{API}/exports/{done['export_id']}").json() == done


@pytest.mark.parametrize(
    ("warning", "kind"),
    [
        (
            LayoutWarning(
                "camera",
                effective_layout="center_crop",
                note="The streamer's camera fills the screen in this clip, so it's framed on them.",
                kind="full_camera",
            ),
            "full_camera",
        ),
        (
            LayoutWarning(
                "none",
                effective_layout="center_crop",
                note="No facecam found in this clip, so it's framed on the middle of the picture.",
            ),
            "no_facecam",
        ),
        (
            LayoutWarning("broke", detection_failed=True, effective_layout="center_crop"),
            "detection_failed",
        ),
        (LayoutWarning("preset", effective_layout="stacked", note="Saved position."), None),
    ],
    ids=["full-camera", "no-facecam", "detection-failed", "preset"],
)
def test_each_fallback_names_its_kind(
    make: Callable[..., TestClient], video: Path, warning: LayoutWarning, kind: str | None
) -> None:
    client = make(render=_Renderer(_framing("gameplay"), warning))
    job_id = _job(client, video)

    _, done = _post(client, _export(job_id, **C001))

    assert done["effective_layout"] == warning.effective_layout
    assert done["layout_note"] == (warning.note or warning.message)
    assert done["layout_note_kind"] == kind


def test_exports_without_a_framing_report_none(
    make: Callable[..., TestClient], video: Path
) -> None:
    client = make(render=_Renderer())
    job_id = _job(client, video)

    created = client.post(f"{API}/exports", json=_export(job_id, "screenshare", **C001)).json()
    _, done = _post(client, _export(job_id, "screenshare", **C001))

    assert (created["parts"], created["facecam_remembered"]) == (None, None)  # still queued
    assert (done["parts"], done["facecam_remembered"], done["layout_note_kind"]) == (
        None,
        None,
        None,
    )


# --- Framing ------------------------------------------------------------------------------------


@pytest.fixture
def long_candidate(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make c001 the first 12 s of the VOD, long enough to frame in parts."""
    scenario_for = mock.scenario_for

    def with_long_candidate(video_id: str) -> mock.Scenario:
        scenario = scenario_for(video_id)
        assert scenario.result is not None
        first, *others = scenario.result.candidates
        first = first.model_copy(update={"start_s": 0.0, "end_s": 12.0})
        return replace(
            scenario,
            result=scenario.result.model_copy(update={"candidates": (first, *others)}),
        )

    monkeypatch.setattr(mock, "scenario_for", with_long_candidate)


@pytest.mark.usefixtures("long_candidate")
def test_framing_answers_with_the_parts_a_render_frames(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    services: dict[int, MockService],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    media = make_test_media("vod.mp4", duration_s=12.5, video_size=(320, 180), tone_hz=None)
    samples = tuple(
        FacecamSample(t + 0.5, "facecam" if t < 6 else "full_camera", FACE) for t in range(12)
    )
    detector = _Detector(
        _detection("found", TOP_RIGHT, FACE, samples=samples, origin="vod"),
    )
    seen: list[dict[str, object]] = []
    real_frame_clip = service_module.frame_clip

    def spying_frame_clip(source: Path, interval: Interval, **kwargs: object) -> ClipFraming:
        seen.append(kwargs)
        return real_frame_clip(source, interval, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(service_module, "frame_clip", spying_frame_clip)
    client = make(facecam_detector=detector)
    job_id = _job(client, media)
    services[id(client)]._jobs[job_id].broadcaster_login = "somestreamer"  # pyright: ignore[reportPrivateUsage]

    framing = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert framing["status"] == "ready", framing
    # The memory is asked with the render's keys, and answered with the VOD's facecam.
    assert (seen[0]["video_id"], seen[0]["channel"]) == ("9000000001", "somestreamer")
    assert framing["facecam_remembered"] == "vod"
    assert [part["kind"] for part in framing["parts"]] == ["facecam", "full_camera"]
    assert framing["parts"][0]["start_s"] == 0.0
    assert framing["parts"][-1]["end_s"] == 12.0
    assert framing["facecam_source"] == "detected"
    assert framing["default_layout"] == "stacked"


@pytest.mark.usefixtures("long_candidate", "fake_encode")
def test_the_editor_is_told_exactly_what_each_part_of_the_render_shows(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    media = make_test_media("vod.mp4", duration_s=12.5, video_size=(320, 180), tone_hz=None)
    big = (0.55, 0.2, 0.15, 0.3)
    samples = tuple(
        FacecamSample(t + 0.5, "facecam" if t < 6 else "full_camera", FACE if t < 6 else big)
        for t in range(12)
    )
    found = _detection("found", TOP_RIGHT, FACE, samples=samples)
    encoded: list[Layout] = []
    real_encode = clip_module.export_clip

    def encode(request: ExportRequest, **_: object) -> object:
        encoded.append(request.layout)
        return real_encode(request)

    monkeypatch.setattr(clip_module, "detect_facecam", lambda *_, **__: found)
    monkeypatch.setattr(clip_module, "export_clip", encode)
    client = make(render=clip_module.render_clip)
    job_id = _job(client, media)

    framing = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()
    _, export = _post(client, _export(job_id, start_s=0.0, end_s=12.0))

    (layout,) = encoded
    assert isinstance(layout, TimedLayout)
    cut = plan_reframe(layout, 320, 180).parts
    assert [part["kind"] for part in framing["parts"]] == ["facecam", "full_camera"]
    assert export["parts"] == framing["parts"]

    def shown(plan: ReframePlan) -> object:
        c = plan.crop
        return pytest.approx(_region((c.x / 320, c.y / 180, c.width / 320, c.height / 180)))

    (_, split_s, panes), (from_s, _, camera) = cut
    assert isinstance(panes, StackedReframePlan)
    assert isinstance(camera, ReframePlan)
    stacked, full = framing["parts"]
    assert (stacked["end_s"], full["start_s"]) == (split_s, from_s)
    assert (stacked["crop"], stacked["facecam_crop"]) == (shown(panes.bottom), shown(panes.top))
    assert stacked["facecam_fraction"] == pytest.approx(panes.top.output_height / 1920)
    assert full["crop"] == shown(camera)
    assert (full["facecam_crop"], full["facecam_fraction"]) == (None, None)

    # An export with a crop of its own shows that crop, not the parts'.
    box = {"x": 0.0, "y": 0.0, "w": 0.3, "h": 0.9}
    _, own = _post(client, _export(job_id, start_s=0.0, end_s=12.0, crop=box))
    (part,) = own["parts"]
    assert (part["crop"], part["facecam_crop"], part["facecam_fraction"]) == (None, None, None)

    # A restarted server answers from the finished clip, without looking again.
    again = make(render=clip_module.render_clip)
    monkeypatch.setattr(clip_module, "detect_facecam", None)
    assert again.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json() == framing


def test_framing_without_a_facecam_part_shows_no_facecam(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
) -> None:
    """A full-screen camera: a render frames it on the streamer, so there's no facecam."""
    del short_preview_scenario
    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    client = make(facecam_detector=_Detector(_detection("full_camera", face=FACE)))
    job_id = _job(client, media)

    framing = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert (framing["facecam"], framing["default_layout"]) == (None, "center_crop")
    assert _spans(framing) == [{"start_s": 0.5, "end_s": 1.5, "kind": "full_camera"}]


def test_the_configured_facecam_region_has_no_parts(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
) -> None:
    del short_preview_scenario
    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    client = make(export_facecam_region=TOP_RIGHT)
    job_id = _job(client, media)

    framing = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert framing["facecam_source"] == "configured"
    assert (framing["parts"], framing["facecam_remembered"]) == (None, None)


def test_the_stacked_framing_of_a_real_render_matches_its_reuse_check(
    framed: tuple[Callable[..., TestClient], Path, _Detector], services: dict[int, MockService]
) -> None:
    """The fingerprint saved with a render is the one the check computes for the same request."""
    build, media, _ = framed
    client = build()
    job_id = _job(client, media)
    _, done = _post(client, _export(job_id))

    service = services[id(client)]
    record = service._renders[done["export_id"]]  # pyright: ignore[reportPrivateUsage]
    job = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
    candidate = service._candidate(job, "c001")  # pyright: ignore[reportPrivateUsage]
    assert record.request is not None
    assert record.framing is not None
    check = service._framing_check(job, candidate, record.request)  # pyright: ignore[reportPrivateUsage]
    assert check.fingerprint is not None
    assert check.fingerprint == record.framing.fingerprint


# --- Mock jobs, replacements, the ZIP and notes (#313 review) -----------------------------------


def test_a_mock_job_with_its_own_file_never_uses_the_facecam_memory(
    make: Callable[..., TestClient], video: Path
) -> None:
    """A mock VOD's ID can be a real one's, and its channel is made up: neither keys a memory."""
    renderer = _Renderer()
    client = make(render=renderer, job_runner="mock")
    job_id = _job(client, video)

    client.post(f"{API}/exports", json=_export(job_id, **C001))
    client.post(f"{API}/exports", json=_export(job_id, "screenshare", **C001))

    assert [(spec.video_id, spec.channel) for spec in renderer.specs] == [("", None)] * 2


def test_a_replacement_that_fails_leaves_the_render_it_was_replacing(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
    monkeypatch: pytest.MonkeyPatch,
    services: dict[int, MockService],
) -> None:
    from autoclipper.export import clip as clip_module
    from autoclipper.export.errors import ExportError

    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))
    detector.detection = _detection("found", OTHER_BOX, FACE)

    def broken(request: ExportRequest, **_: object) -> ExportRequest:
        raise ExportError("the encoder broke")

    monkeypatch.setattr(clip_module, "export_clip", broken)
    created = client.post(f"{API}/exports", json=_export(job_id))

    assert created.status_code == 201
    replacement = created.json()["export_id"]
    # The failed replacement answers with the clip that stands, which every list still shows.
    assert client.get(f"{API}/exports/{replacement}").json()["export_id"] == first["export_id"]
    summary = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
    assert [e["render_id"] for e in summary["exports"]] == [first["export_id"]]
    assert client.get(f"{API}/exports/{first['export_id']}/file").status_code == 200


def test_a_replaced_render_stays_replaced_after_a_restart(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
    services: dict[int, MockService],
) -> None:
    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))
    old_file = services[id(client)]._renders[first["export_id"]].file  # pyright: ignore[reportPrivateUsage]
    detector.detection = _detection("found", OTHER_BOX, FACE)
    _, second = _post(client, _export(job_id))

    restarted = build()

    assert old_file is not None
    assert not old_file.exists()  # the replaced clip's file is removed
    answered = restarted.get(f"{API}/exports/{first['export_id']}").json()
    assert answered["export_id"] == second["export_id"]
    # The download name stays the clip's.
    assert answered["filename"] == first["filename"]
    summary = restarted.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
    assert [e["render_id"] for e in summary["exports"]] == [second["export_id"]]
    assert _post(restarted, _export(job_id)) == (200, answered)


@pytest.mark.parametrize("then", ["restart", "delete"])
def test_a_replaced_file_windows_kept_open_is_removed_later(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
    services: dict[int, MockService],
    monkeypatch: pytest.MonkeyPatch,
    then: str,
) -> None:
    """A replaced clip's file that can't be removed then (Windows: a player still has it open)
    is kept track of, and removed on the next start or when the job is deleted, instead of
    staying on disk for good."""
    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))
    old_file = services[id(client)]._renders[first["export_id"]].file  # pyright: ignore[reportPrivateUsage]
    assert old_file is not None
    real_unlink = Path.unlink

    def locked(self: Path, missing_ok: bool = False) -> None:
        if self == old_file:
            raise PermissionError(32, "The process cannot access the file")
        real_unlink(self, missing_ok=missing_ok)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", locked)
        detector.detection = _detection("found", OTHER_BOX, FACE)
        _, second = _post(client, _export(job_id))
    assert second["export_id"] != first["export_id"]
    assert old_file.exists()  # still open at that moment

    if then == "restart":
        build()
    else:
        deleted = client.delete(f"{API}/jobs/{job_id}")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["deleted_files"] == 0  # not one of the user's exports

    assert not old_file.exists()


def test_the_zip_takes_each_clip_s_newest_finished_render(
    make: Callable[..., TestClient], video: Path, services: dict[int, MockService]
) -> None:
    """A newer render of the clip that failed (or is still rendering) doesn't leave it out."""
    renderer = _Renderer()
    client = make(render=renderer)
    job_id = _job(client, video)
    _, done = _post(client, _export(job_id, "center_crop", **C001))
    renderer.fail = True
    trimmed = client.post(
        f"{API}/exports", json=_export(job_id, "center_crop", start_s=119.0, end_s=147.0)
    )
    assert client.get(f"{API}/exports/{trimmed.json()['export_id']}").json()["state"] == "failed"

    plan = services[id(client)].export_archive(job_id, "clips")

    assert [member.path.name for member in plan.members] == [f"{done['export_id']}.mp4"]
    assert not plan.omitted


def test_a_part_by_part_notice_keeps_the_job_option_note(
    make: Callable[..., TestClient], video: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The job's caption style isn't offered any more, and the clip switches framing: both."""
    renderer = _Renderer(_framing("facecam", "full_camera"))
    client = make(render=renderer, auto_export_top=1)
    created = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "video_path": str(video),
            "layout": "stacked",
            "caption_style": "bold",
            "outputs": {"clips": False, "highlights": False},
        },
    ).json()
    monkeypatch.setattr(MockService, "caption_styles", property(lambda self: ("classic",)))
    job_id = created["job_id"]
    # A reuse that adds the clips queues them now, with the style fallen back to classic.
    client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "video_path": str(video),
            "outputs": {"clips": True, "highlights": False},
        },
    )
    summary = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
    (clip,) = summary["exports"]
    done = client.get(f"{API}/exports/{clip['render_id']}").json()

    assert done["layout_note"] == (
        "The facecam is shown while it's on screen; the rest of the clip is framed on the "
        "streamer's camera or the gameplay. The caption style this analysis asked for isn't "
        "available on this server now, so this clip's captions use the classic style."
    )
    assert done["layout_note_kind"] is None  # two things said: shown whole


def test_caption_options_and_the_framing_check_reuse_a_styled_render(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
    monkeypatch: pytest.MonkeyPatch,
    services: dict[int, MockService],
) -> None:
    from autoclipper.export import clip as clip_module

    def export_clip_with_captions(request: ExportRequest, **kwargs: object) -> ExportRequest:
        assert kwargs["caption_options"] == RenderCaptionOptions(text_color="#00FF00")
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"styled clip")
        return request

    monkeypatch.setattr(clip_module, "export_clip_with_captions", export_clip_with_captions)
    build, media, _ = framed
    client = build()
    job_id = _job(client, media)
    styled = _export(job_id, captions=True, caption_options={"text_color": "#00ff00"})

    first_status, first = _post(client, styled)
    again_status, again = _post(client, styled)

    assert (first_status, again_status) == (201, 200)
    assert again["export_id"] == first["export_id"]
    record = services[id(client)]._renders[first["export_id"]]  # pyright: ignore[reportPrivateUsage]
    assert record.layout_key is not None
    assert record.layout_key.endswith(":captions1")


@pytest.mark.ffmpeg
def test_the_mock_server_reuses_a_stacked_render_on_its_real_framing(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    fake_encode: None,
    tmp_path: Path,
) -> None:
    """`--jobs mock` renders the sample with the real `render_clip` and detection (§ 11)."""
    del fake_encode
    sample = make_test_media("sample.mp4", duration_s=400.0, video_size=(320, 180), tone_hz=None)
    client = make(
        samples=SampleMedia(sample),
        job_runner="mock",
        render=render_clip,
    )
    job_id = _job(client)

    first_status, first = _post(client, _export(job_id, **C001))
    again_status, again = _post(client, _export(job_id, **C001))

    assert (first_status, again_status) == (201, 200)
    assert again["export_id"] == first["export_id"]
    # The test pattern has no webcam; the mock never keeps a facecam memory of the sample.
    assert first["layout_note_kind"] == "no_facecam"
    assert _spans(first) == [{"start_s": 118.0, "end_s": 148.0, "kind": "gameplay"}]
    assert not (tmp_path / "artifacts" / "facecam").exists()


def test_a_facecam_found_in_another_place_doesnt_replace_the_clip_s_own(
    framed: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    """The memory's place for the VOD's other scenes can be confirmed by another face in this
    clip; a clip already framed on its own webcam keeps it, and keeps showing a facecam."""
    build, media, detector = framed
    client = build()
    job_id = _job(client, media)
    _, first = _post(client, _export(job_id))

    detector.detection = _detection("found", (0.0, 0.6, 0.25, 0.35), (0.06, 0.66, 0.1, 0.16))
    elsewhere = _post(client, _export(job_id))
    detector.detection = _detection("not_found")
    gone = _post(client, _export(job_id))

    assert elsewhere == (200, first)
    assert gone == (200, first)


def test_a_guessed_box_gives_way_to_a_facecam_found_in_another_place(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
    fake_encode: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A clip's own framing stands against a facecam found elsewhere (above); but a box only
    estimated around a face (a borderless webcam) is a guess, so a facecam detected in the clip
    later replaces it even in another place, and then that framing stands. Through the
    production path (`frame_clip`, part by part), with detection itself faked."""
    del short_preview_scenario, fake_encode
    import autoclipper.export.clip as clip_module

    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    answer = {"detection": _detection("found_padded", TOP_RIGHT, FACE)}
    monkeypatch.setattr(clip_module, "detect_facecam", lambda *_, **__: answer["detection"])
    client = make(render=render_clip)
    job_id = _job(client, media)
    _, guessed = _post(client, _export(job_id))
    assert "estimated" in guessed["layout_note"]

    answer["detection"] = _detection("found", (0.0, 0.6, 0.25, 0.35), (0.06, 0.66, 0.1, 0.16))
    status, found = _post(client, _export(job_id))
    again_status, again = _post(client, _export(job_id))

    assert status == 201
    assert found["export_id"] != guessed["export_id"]
    assert (again_status, again["export_id"]) == (200, found["export_id"])


def test_a_split_that_showed_the_full_camera_renders_again_but_not_on_a_guess(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
    fake_encode: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression (demo clip 1): a render split the clip with a facecam pane, and detection now
    sees the streamer's camera filling the frame there, so that pane was the camera misread (a
    shoulder in the top pane): it renders again, as the camera. Detection that finds nothing
    (no face, a gameplay crop) isn't evidence: the split stands. Through the production path
    (`frame_clip`), with detection itself faked."""
    del short_preview_scenario, fake_encode
    import autoclipper.export.clip as clip_module

    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    answer = {"detection": _detection("found", TOP_RIGHT, FACE)}
    monkeypatch.setattr(clip_module, "detect_facecam", lambda *_, **__: answer["detection"])
    client = make(render=render_clip)
    job_id = _job(client, media)
    _, split = _post(client, _export(job_id))
    assert [part["kind"] for part in split["parts"]] == ["facecam"]

    answer["detection"] = _detection("not_found")
    unsure_status, unsure = _post(client, _export(job_id))
    answer["detection"] = _detection("full_camera", None, (0.35, 0.2, 0.2, 0.4))
    camera_status, camera = _post(client, _export(job_id))
    again_status, again = _post(client, _export(job_id))

    assert (unsure_status, unsure["export_id"]) == (200, split["export_id"])
    assert camera_status == 201
    assert camera["export_id"] != split["export_id"]
    assert [part["kind"] for part in camera["parts"]] == ["full_camera"]
    assert (again_status, again["export_id"]) == (200, camera["export_id"])


def test_a_clip_from_an_older_detector_comes_back_only_when_framed_the_same(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
    fake_encode: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """After an update, asking for the same clip makes no second copy of the same video. An old
    clip that would be framed another way now is never handed out: it stays, beside a new one."""
    del short_preview_scenario, fake_encode
    import autoclipper.export.clip as clip_module

    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    answer = {"detection": _detection("found", TOP_RIGHT, FACE)}
    monkeypatch.setattr(clip_module, "detect_facecam", lambda *_, **__: answer["detection"])
    client = make(render=render_clip)
    job_id = _job(client, media)
    _, old = _post(client, _export(job_id))
    with contextlib.closing(sqlite3.connect(tmp_path / "artifacts" / DEFAULT_DB_NAME)) as db, db:
        key = db.execute("SELECT layout_key FROM renders").fetchone()[0]
        # The detector before frames were read at the right moment and people on a stage left out.
        db.execute("UPDATE renders SET layout_key = ?", (re.sub(":v\\d+:", ":v4:", key, count=1),))

    updated = make(render=render_clip)
    same_status, same = _post(updated, _export(job_id))
    answer["detection"] = _detection("not_found")  # a clip of this version would stand
    moved_status, moved = _post(updated, _export(job_id))

    assert (same_status, same["export_id"]) == (200, old["export_id"])
    assert moved_status == 201
    assert moved["export_id"] != old["export_id"]
    assert updated.get(f"{API}/exports/{old['export_id']}").json()["export_id"] == old["export_id"]


def test_a_facecam_gives_way_only_to_the_camera_over_most_of_its_time() -> None:
    """`_framing_matches` on a saved part-by-part split: the camera seen over most of the time
    the render showed its facecam replaces it; a camera seen only beside it doesn't."""
    from autoclipper.api.service import (
        _framing_matches,  # pyright: ignore[reportPrivateUsage]
        _FramingCheck,  # pyright: ignore[reportPrivateUsage]
    )
    from autoclipper.api.store import RenderFraming

    box = {"x": 0.0, "y": 0.49, "width": 0.32, "height": 0.51}
    stacked = {"type": "StackedLayout", "facecam": box}
    crop = {"type": "CenterCrop", "focus": 0.5}
    saved = RenderFraming(
        fingerprint="old",
        layout={
            "type": "TimedLayout",
            "parts": [
                {"type": "LayoutPart", "start_s": 0.0, "end_s": 32.5, "layout": stacked},
                {"type": "LayoutPart", "start_s": 32.5, "end_s": 45.0, "layout": crop},
            ],
        },
        facecam_source="detected",
    )
    camera_now = {
        "type": "TimedLayout",
        "parts": [
            {"type": "LayoutPart", "start_s": 0.0, "end_s": 27.5, "layout": crop},
            {"type": "LayoutPart", "start_s": 27.5, "end_s": 45.0, "layout": crop},
        ],
    }

    def check(*camera: tuple[float, float]) -> _FramingCheck:
        return _FramingCheck("new", camera_now, camera_spans=camera, duration_s=45.0)

    assert not _framing_matches(saved, check((0.0, 5.0), (5.0, 27.5)))
    assert _framing_matches(saved, check((32.5, 45.0)))  # only after the facecam part
    assert _framing_matches(saved, check())  # no camera seen: inconclusive
    assert _framing_matches(saved, _FramingCheck("new", camera_now))  # saved before the spans


def test_the_guard_reads_where_a_render_s_box_came_from() -> None:
    """`_framing_matches` on saved framings: a guess (estimated, a preset) gives way to a
    detected or remembered box elsewhere; a detected or remembered box, and a render saved
    before the source was kept, stand as before."""
    from autoclipper.api.service import (
        _framing_matches,  # pyright: ignore[reportPrivateUsage]
        _FramingCheck,  # pyright: ignore[reportPrivateUsage]
    )
    from autoclipper.api.store import RenderFraming

    def signature(box: tuple[float, float, float, float]) -> dict[str, object]:
        x, y, w, h = box
        return {"kind": "stacked", "facecam": {"x": x, "y": y, "width": w, "height": h}}

    here, there = signature(TOP_RIGHT), signature((0.0, 0.6, 0.25, 0.35))

    def stands(
        source: str | None, remembered: Literal["vod", "channel"] | None, now: _FramingCheck
    ) -> bool:
        saved = RenderFraming(
            fingerprint="old", layout=here, facecam_source=source, remembered=remembered
        )
        return _framing_matches(saved, now)

    detected_there = _FramingCheck("new", there, facecam_source="detected")
    remembered_there = _FramingCheck("new", there, facecam_source="estimated", remembered="vod")
    estimated_there = _FramingCheck("new", there, facecam_source="estimated")

    assert not stands("estimated", None, detected_there)
    assert not stands("preset", None, remembered_there)
    assert stands("estimated", None, estimated_there)  # a guess doesn't replace a guess
    assert stands("detected", None, detected_there)
    assert stands("estimated", "vod", detected_there)  # remembered, not a guess
    assert stands(None, None, detected_there)  # saved before the source was kept


def test_a_saved_framing_keeps_its_facecam_source() -> None:
    from autoclipper.api.store import RenderFraming

    saved = RenderFraming(fingerprint="f", facecam_source="preset")

    assert RenderFraming.from_json(saved.to_json()) == saved
    old = '{"fingerprint":"f","note_kind":null,"parts":null,"remembered":null,"layout":null}'
    assert RenderFraming.from_json(old) == RenderFraming(fingerprint="f")


# --- The editor's framing reuses a finished render's (#356) -------------------------------------


class _FramedRenderer(_Renderer):
    """A fake render of the short c001 (0.5-1.5 s) that frames it on `CAM`, as a real one would."""

    def __init__(self) -> None:
        part = EnginePart(0.5, 1.5, "facecam", CAM)
        super().__init__(ClipFraming(parts=(part,), facecam=CAM, facecam_source="detected"))

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        on_warning: Callable[[LayoutWarning], None] | None = None,
        on_framing: Callable[[ClipFraming], None] | None = None,
        **_: object,
    ) -> object:
        super().__call__(spec, on_warning=on_warning, on_framing=on_framing)
        return _Rendered(CAM)


@pytest.fixture
def rendered(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
) -> tuple[Callable[..., TestClient], Path, _Detector]:
    """Clients whose renders frame c001 on `CAM`, and whose framing requests detect elsewhere."""
    del short_preview_scenario
    media = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    detector = _Detector(_detection("found", OTHER_BOX, FACE))

    def build(**kwargs: object) -> TestClient:
        return make(render=_FramedRenderer(), facecam_detector=detector, **kwargs)

    return build, media, detector


def _region(box: tuple[float, float, float, float]) -> dict[str, float]:
    x, y, w, h = box
    return {"x": x, "y": y, "w": w, "h": h}


def test_the_editor_opens_with_the_facecam_of_an_already_rendered_clip(
    rendered: tuple[Callable[..., TestClient], Path, _Detector],
) -> None:
    """After a restart the clip's finished render frames it: ready at once, no detection."""
    build, media, detector = rendered
    client = build()
    job_id = _job(client, media)
    _post(client, _export(job_id))  # the clip's automatic-style render, with its saved framing

    restarted = build(synchronous=False)  # its worker would answer `preparing` first
    framing = restarted.get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert framing["status"] == "ready", framing
    assert (framing["source_width"], framing["source_height"]) == (320, 180)
    assert framing["facecam"] == pytest.approx(_region(TOP_RIGHT))  # the render's box
    assert framing["face"] == pytest.approx(_region(FACE))
    assert framing["facecam_source"] == "detected"
    assert framing["default_layout"] == "stacked"
    assert _spans(framing) == [{"start_s": 0.5, "end_s": 1.5, "kind": "facecam"}]
    assert detector.calls == 0  # nothing was detected


@pytest.mark.parametrize(
    "changes",
    [
        {"start_s": 0.6},  # a trimmed render frames another interval
        {"facecam_crop": {"x": 0.7, "y": 0.0, "w": 0.3, "h": 0.3}},  # the user's own box
        {"layout": "center_crop"},
    ],
)
def test_framing_detects_when_no_render_frames_the_untrimmed_candidate(
    rendered: tuple[Callable[..., TestClient], Path, _Detector], changes: dict[str, object]
) -> None:
    build, media, detector = rendered
    client = build()
    job_id = _job(client, media)
    _post(client, _export(job_id, **changes))

    framing = build().get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert framing["status"] == "ready", framing
    assert framing["facecam"] == pytest.approx(_region(OTHER_BOX))  # detected
    assert detector.calls == 1


def test_framing_detects_when_the_render_s_layout_key_is_out_of_date(
    rendered: tuple[Callable[..., TestClient], Path, _Detector], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A render from before a detector update isn't what an export would show now: detect."""
    build, media, detector = rendered
    client = build()
    job_id = _job(client, media)
    _post(client, _export(job_id))
    monkeypatch.setattr(service_module, "DETECTOR_VERSION", 999)  # a newer detector shipped

    framing = build().get(f"{API}/jobs/{job_id}/candidates/c001/framing").json()

    assert framing["status"] == "ready", framing
    assert framing["facecam"] == pytest.approx(_region(OTHER_BOX))  # detected, not the render's
    assert detector.calls == 1


def test_a_render_s_facecam_is_read_from_its_first_stacked_part() -> None:
    from autoclipper.api.service import _stacked_facecam  # pyright: ignore[reportPrivateUsage]
    from autoclipper.export.clip import layout_signature
    from autoclipper.export.reframe import LayoutPart, TimedLayout

    other = stacked_layout_from_region(OTHER_BOX)
    timed = TimedLayout(
        (
            LayoutPart(0.0, 4.0, CenterCrop()),
            LayoutPart(4.0, 9.0, CAM),
            LayoutPart(9.0, 12.0, other),
        )
    )

    assert _stacked_facecam(layout_signature(CAM)) == (
        pytest.approx(TOP_RIGHT),
        pytest.approx(FACE),
    )
    assert _stacked_facecam(layout_signature(timed)) == _stacked_facecam(layout_signature(CAM))
    assert _stacked_facecam(layout_signature(other)) == (pytest.approx(OTHER_BOX), None)
    assert _stacked_facecam(layout_signature(CenterCrop())) is None
    assert _stacked_facecam(None) is None
