"""API tests for crop overrides, the fit and screenshare layouts and framing (#260).

docs/architecture/api-contract.md § 6.1 (crops and layouts on exports, reuse), § 6.7 (framing)
and § 9.5 (health). Renders are faked unless a test says otherwise; the framing tests probe
small generated videos (test patterns, never stream footage).
"""

import shutil
import sqlite3
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.store import DEFAULT_DB_NAME, JobStore
from autoclipper.export import facecam as facecam_module
from autoclipper.export.clip import ClipSpec, LayoutWarning, choose_facecam, render_clip
from autoclipper.export.cut import Interval
from autoclipper.export.encode import ExportRequest
from autoclipper.export.facecam import (
    DETECTOR_VERSION,
    FacecamDetection,
    FacecamStatus,
    FaceDetector,
    GrayFrame,
    haar_face_detector,
)
from autoclipper.export.reframe import FixedRegion, StackedLayout, stacked_layout_from_region
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment, VodUnavailableError
from autoclipper.ingest.vod import IngestTools

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
CROP = {"x": 0.3, "y": 0.0, "w": 0.3164, "h": 1.0}
OTHER_CROP = {"x": 0.5, "y": 0.0, "w": 0.3164, "h": 1.0}
FACECAM = {"x": 0.02, "y": 0.64, "w": 0.25, "h": 0.32}
PRESET = stacked_layout_from_region((0.76, 0.04, 0.22, 0.28), facecam_fraction=0.38)
OTHER_PRESET = stacked_layout_from_region((0.0, 0.7, 0.25, 0.3))
BOTTOM_LEFT = (0.02, 0.64, 0.25, 0.32)
FACE = (0.08, 0.7, 0.1, 0.15)


def _broadcaster_id() -> str:
    result = mock.scenario_for("9000000001").result
    assert result is not None
    return result.vod.broadcaster_id


class _Renderer:
    """Records each export spec and writes a stand-in file."""

    def __init__(self) -> None:
        self.specs: list[ClipSpec] = []

    def __call__(self, spec: ClipSpec, /, **_: object) -> object:
        self.specs.append(spec)
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")
        return None


class _Detector:
    """Plays `detect_facecam`: records each call and answers `detection` (or raises)."""

    def __init__(
        self,
        detection: FacecamDetection | None = None,
        *,
        error: Exception | None = None,
        gate: threading.Event | None = None,
    ) -> None:
        self.detection = detection or _detection("not_found")
        self.error = error
        self.gate = gate
        self.calls: list[tuple[Path, Interval]] = []

    def __call__(self, source: Path, interval: Interval, /) -> FacecamDetection:
        self.calls.append((source, interval))
        if self.gate is not None:
            self.gate.wait(timeout=10.0)
        if self.error is not None:
            raise self.error
        return self.detection


def _detection(
    status: FacecamStatus,
    region: tuple[float, float, float, float] | None = None,
    face: tuple[float, float, float, float] | None = None,
) -> FacecamDetection:
    return FacecamDetection(status, region, face, 7, 7 if region else 0, f"{status} for the test")


def _fake_analyze(
    video_id: str, /, *, on_stage: Callable[[str], None], **_: object
) -> AnalysisResult:
    """Stands in for `analyze_vod`: the first mock scenario's result, for `video_id`."""
    on_stage("resolving_vod")
    result = mock.scenario_for("9000000001").result
    assert result is not None
    return result.model_copy(update={"vod": result.vod.model_copy(update={"video_id": video_id})})


@pytest.fixture
def services() -> dict[int, MockService]:
    """The service behind each client `make` built, by the client's `id`."""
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


def _no_fetch(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def video(tmp_path: Path) -> Path:
    """A local VOD file for jobs that don't need to decode it (renders are faked)."""
    path = tmp_path / "vod.mp4"
    path.write_bytes(b"video")
    return path


def _job(client: TestClient, video: Path | None = None) -> str:
    body: dict[str, object] = {"vod": "9000000001"}
    if video is not None:
        body["video_path"] = str(video)
    response = client.post(f"{API}/jobs", json=body)
    assert response.status_code in (200, 201), response.text
    job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
    assert job["state"] == "done", job
    return job["job_id"]


def _export(job_id: str, layout: str, **changes: object) -> dict[str, object]:
    return {
        "job_id": job_id,
        "candidate_id": "c001",
        "start_s": 118.0,
        "end_s": 148.0,
        "layout": layout,
        "captions": False,
        **changes,
    }


def _framing(client: TestClient, job_id: str) -> dict[str, Any]:
    response = client.get(f"{API}/jobs/{job_id}/candidates/c001/framing")
    assert response.status_code == 200, response.text
    return response.json()


# --- Layouts ------------------------------------------------------------------------------------


def test_the_pipeline_lists_fit_and_screenshare(
    make: Callable[..., TestClient], video: Path
) -> None:
    client = make()
    job_id = _job(client, video)

    health = client.get(f"{API}/health").json()
    media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media").json()

    expected = ["center_crop", "stacked", "fit", "screenshare"]
    assert health["layouts"] == expected
    assert media["export"]["layouts"] == expected
    # Jobs and profiles may now ask for them too (§ 3.1, § 9.10).
    job = client.post(f"{API}/jobs", json={"vod": "9000000002", "layout": "screenshare"})
    assert job.status_code == 201, job.text


# --- Pass-through -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("layout", "overrides"),
    [
        ("center_crop", {"crop": CROP}),
        ("stacked", {"crop": CROP, "facecam_crop": FACECAM}),
        ("screenshare", {"crop": CROP, "facecam_crop": FACECAM}),
        ("screenshare", {}),
        ("fit", {}),
    ],
)
def test_crops_and_layouts_reach_the_renderer_and_are_echoed(
    make: Callable[..., TestClient],
    video: Path,
    layout: str,
    overrides: dict[str, dict[str, float]],
) -> None:
    renderer = _Renderer()
    client = make(render=renderer, channel_layouts={_broadcaster_id(): PRESET})
    job_id = _job(client, video)

    created = client.post(f"{API}/exports", json=_export(job_id, layout, **overrides))

    assert created.status_code == 201, created.text
    done = client.get(f"{API}/exports/{created.json()['export_id']}").json()
    assert done["state"] == "done"
    assert (done["layout"], done["crop"], done["facecam_crop"]) == (
        layout,
        overrides.get("crop"),
        overrides.get("facecam_crop"),
    )
    (spec,) = renderer.specs
    assert spec.layout == layout

    def rect(value: dict[str, float] | None) -> tuple[float, ...] | None:
        return None if value is None else (value["x"], value["y"], value["w"], value["h"])

    assert spec.crop == rect(overrides.get("crop"))
    assert spec.facecam_crop == rect(overrides.get("facecam_crop"))
    # Both facecam layouts fall back to the channel's preset; the others don't need one.
    assert spec.stacked_fallback == (PRESET if layout in ("stacked", "screenshare") else None)
    # The real renderer reports a fallback itself; nothing is rendered as a stand-in any more.
    assert (done["effective_layout"], done["layout_note"]) == (None, None)


def test_screenshare_uses_the_configured_facecam_region(
    make: Callable[..., TestClient], video: Path
) -> None:
    renderer = _Renderer()
    client = make(render=renderer, export_facecam_region=BOTTOM_LEFT)
    job_id = _job(client, video)

    client.post(f"{API}/exports", json=_export(job_id, "screenshare"))

    assert renderer.specs[0].stacked_layout == stacked_layout_from_region(BOTTOM_LEFT)


def test_fit_takes_no_crop_in_the_pipeline_either(
    make: Callable[..., TestClient], video: Path
) -> None:
    client = make()
    job_id = _job(client, video)

    fit = client.post(f"{API}/exports", json=_export(job_id, "fit", crop=CROP))
    cam = client.post(f"{API}/exports", json=_export(job_id, "fit", facecam_crop=FACECAM))

    assert (fit.status_code, fit.json()["error"]["code"]) == (422, "invalid_request")
    assert fit.json()["error"]["details"] == {"fields": ["crop"]}
    assert (cam.status_code, cam.json()["error"]["details"]) == (422, {"fields": ["facecam_crop"]})


@pytest.fixture
def fake_encode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Let the real `render_clip` resolve its layout, but write a stand-in file."""
    from autoclipper.export import clip as clip_module

    def export_clip(request: ExportRequest, **_: object) -> ExportRequest:
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"clip")
        return request

    monkeypatch.setattr(clip_module, "export_clip", export_clip)


@pytest.mark.usefixtures("fake_encode")
def test_screenshare_falls_back_to_fit_and_says_so(
    make: Callable[..., TestClient], video: Path
) -> None:
    def render(
        spec: ClipSpec, /, *, on_warning: Callable[[LayoutWarning], None], **_: object
    ) -> object:
        # The real layout resolution, with a detector that finds no facecam.
        return render_clip(
            spec, facecam_detector=lambda *_: _detection("not_found"), on_warning=on_warning
        )

    client = make(render=render)
    job_id = _job(client, video)

    created = client.post(f"{API}/exports", json=_export(job_id, "screenshare"))

    done = client.get(f"{API}/exports/{created.json()['export_id']}").json()
    assert done["state"] == "done", done
    assert done["effective_layout"] == "fit"
    assert done["layout_note"] == (
        "No facecam found in this part of the stream, so this clip shows the whole frame."
    )


# --- Reuse --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("layout", "overrides", "changed"),
    [
        ("center_crop", {"crop": CROP}, {"crop": OTHER_CROP}),
        ("configured_region", {"crop": CROP}, {"crop": OTHER_CROP}),
        ("stacked", {"crop": CROP}, {"crop": OTHER_CROP}),
        ("stacked", {"facecam_crop": FACECAM}, {"facecam_crop": {**FACECAM, "x": 0.1}}),
        ("screenshare", {"facecam_crop": FACECAM}, {"facecam_crop": {**FACECAM, "y": 0.5}}),
        ("screenshare", {"crop": CROP}, {"crop": OTHER_CROP}),
        ("fit", {}, {"start_s": 119.0}),
    ],
)
def test_an_identical_request_is_reused_and_a_different_crop_renders_anew(
    make: Callable[..., TestClient],
    video: Path,
    layout: str,
    overrides: dict[str, object],
    changed: dict[str, object],
) -> None:
    renderer = _Renderer()
    client = make(render=renderer, export_region=(0.25, 0.0, 0.5, 1.0))
    job_id = _job(client, video)

    first = client.post(f"{API}/exports", json=_export(job_id, layout, **overrides))
    same = client.post(f"{API}/exports", json=_export(job_id, layout, **overrides))
    other = client.post(f"{API}/exports", json=_export(job_id, layout, **changed))
    plain = client.post(f"{API}/exports", json=_export(job_id, layout))

    assert (first.status_code, same.status_code) == (201, 200), first.text
    assert same.json()["export_id"] == first.json()["export_id"]
    assert other.status_code == 201
    if overrides:
        assert plain.status_code == 201  # the layout's own framing is another render
    assert len(renderer.specs) == (3 if overrides else 2)


@pytest.mark.parametrize(
    ("layout", "overrides", "reused"),
    [
        # A facecam crop replaces detection, the env region and the preset: none of them count.
        ("stacked", {"facecam_crop": FACECAM}, True),
        ("screenshare", {"facecam_crop": FACECAM}, True),
        # Without one the preset is still the fallback, so changing it renders anew.
        ("stacked", {"crop": CROP}, False),
        ("screenshare", {"crop": CROP}, False),
        ("stacked", {}, False),
        ("screenshare", {}, False),
        # Layouts that never read the facecam don't care.
        ("center_crop", {"crop": CROP}, True),
        ("fit", {}, True),
    ],
)
def test_only_what_the_layout_reads_decides_reuse(
    make: Callable[..., TestClient],
    video: Path,
    layout: str,
    overrides: dict[str, object],
    reused: bool,
) -> None:
    broadcaster = _broadcaster_id()
    client = make(channel_layouts={broadcaster: PRESET})
    job_id = _job(client, video)
    first = client.post(f"{API}/exports", json=_export(job_id, layout, **overrides)).json()

    changed = make(channel_layouts={broadcaster: OTHER_PRESET}, export_facecam_region=BOTTOM_LEFT)
    again = changed.post(f"{API}/exports", json=_export(job_id, layout, **overrides))

    assert again.status_code == (200 if reused else 201)
    assert (again.json()["export_id"] == first["export_id"]) is reused


@pytest.mark.parametrize(("layout", "reused"), [("screenshare", True), ("stacked", False)])
def test_screenshare_reads_only_the_presets_facecam(
    make: Callable[..., TestClient], video: Path, layout: str, reused: bool
) -> None:
    """A preset's gameplay region and split are never shown in `screenshare`."""
    broadcaster = _broadcaster_id()
    client = make(channel_layouts={broadcaster: PRESET})
    job_id = _job(client, video)
    first = client.post(f"{API}/exports", json=_export(job_id, layout)).json()

    regameplayed = replace(
        PRESET, gameplay=FixedRegion(0.0, 0.0, 0.7, 1.0, fit="crop"), facecam_fraction=0.3
    )
    changed = make(channel_layouts={broadcaster: regameplayed})
    again = changed.post(f"{API}/exports", json=_export(job_id, layout))

    assert again.status_code == (200 if reused else 201)
    assert (again.json()["export_id"] == first["export_id"]) is reused


def test_crops_are_kept_at_4_decimals_so_a_nudged_box_is_reused(
    make: Callable[..., TestClient], video: Path
) -> None:
    renderer = _Renderer()
    client = make(render=renderer)
    job_id = _job(client, video)
    crop = {"x": 0.300004, "y": 0.0, "w": 0.3164, "h": 1.0}

    first = client.post(f"{API}/exports", json=_export(job_id, "center_crop", crop=crop))
    nudged = client.post(
        f"{API}/exports",
        json=_export(job_id, "center_crop", crop={**crop, "x": 0.3 + 1e-9}),
    )
    moved = client.post(
        f"{API}/exports", json=_export(job_id, "center_crop", crop={**crop, "x": 0.3002})
    )

    assert first.status_code == 201
    # Stored, echoed and rendered rounded.
    assert first.json()["crop"] == {"x": 0.3, "y": 0.0, "w": 0.3164, "h": 1.0}
    assert renderer.specs[0].crop == (0.3, 0.0, 0.3164, 1.0)
    assert (nudged.status_code, nudged.json()["export_id"]) == (200, first.json()["export_id"])
    assert moved.status_code == 201


def test_a_rounded_crop_stays_inside_the_frame_and_reloads(
    make: Callable[..., TestClient], video: Path
) -> None:
    """Rounding x and w both up would reach past the edge; the box moves in, keeping its size."""
    client = make()
    job_id = _job(client, video)
    edge = {"x": 0.6836501, "y": 0.0, "w": 0.3163505, "h": 1.0}

    first = client.post(f"{API}/exports", json=_export(job_id, "center_crop", crop=edge))
    restarted = make()  # reads the stored request back, validating it
    again = restarted.post(f"{API}/exports", json=_export(job_id, "center_crop", crop=edge))

    assert first.status_code == 201, first.text
    assert first.json()["crop"] == {"x": 0.6836, "y": 0.0, "w": 0.3164, "h": 1.0}
    assert (again.status_code, again.json()["export_id"]) == (200, first.json()["export_id"])


@pytest.mark.parametrize(("crop", "reused"), [(CROP, True), (None, False)])
def test_a_configured_region_crop_replaces_the_region_in_reuse(
    make: Callable[..., TestClient], video: Path, crop: dict[str, float] | None, reused: bool
) -> None:
    client = make(export_region=(0.25, 0.0, 0.5, 1.0))
    job_id = _job(client, video)
    first = client.post(f"{API}/exports", json=_export(job_id, "configured_region", crop=crop))

    moved = make(export_region=(0.4, 0.0, 0.5, 1.0))
    again = moved.post(f"{API}/exports", json=_export(job_id, "configured_region", crop=crop))

    assert first.status_code == 201
    assert again.status_code == (200 if reused else 201)


# What renders made before #260 saved as their layout key (`MockService._layout_key`), with
# the current detector version (a newer detector re-renders on purpose).
_PRE_260_PRESET_KEY = (
    f"stacked:v{DETECTOR_VERSION}:plan2:None:"
    "StackedLayout(facecam=FixedRegion(x=0.76, y=0.04, width=0.22, "
    "height=0.28, fit='crop'), gameplay=FixedRegion(x=0.0, y=0.0, width=1.0, height=1.0, "
    "fit='crop'), facecam_fraction=0.38, face=None)"
)


@pytest.mark.parametrize(
    ("layout", "key", "settings"),
    [
        ("center_crop", None, {}),  # saved before #191, without a key
        ("center_crop", "center_crop", {}),
        ("stacked", f"stacked:v{DETECTOR_VERSION}:plan2:None:None", {}),
        ("stacked", _PRE_260_PRESET_KEY, {"channel_layouts": {"9100000001": PRESET}}),
        (
            "configured_region",
            "configured_region:(0.25, 0.0, 0.5, 1.0)",
            {"export_region": (0.25, 0.0, 0.5, 1.0)},
        ),
    ],
)
def test_renders_saved_before_crops_are_still_reused_without_overrides(
    make: Callable[..., TestClient],
    video: Path,
    tmp_path: Path,
    layout: str,
    key: str | None,
    settings: dict[str, object],
) -> None:
    assert _broadcaster_id() == "9100000001"
    client = make(**settings)
    job_id = _job(client, video)
    export_id = client.post(f"{API}/exports", json=_export(job_id, layout)).json()["export_id"]
    _set_layout_key(tmp_path, export_id, key)

    restarted = make(**settings)
    again = restarted.post(f"{API}/exports", json=_export(job_id, layout))

    assert again.status_code == 200, again.text
    assert again.json()["export_id"] == export_id


def test_the_mocks_stand_in_renders_of_the_new_layouts_are_not_reused(
    make: Callable[..., TestClient], video: Path, tmp_path: Path
) -> None:
    """Before #260 the mock rendered fit and screenshare as a center crop, keyed by name."""
    client = make()
    job_id = _job(client, video)
    stand_ins = {
        layout: client.post(f"{API}/exports", json=_export(job_id, layout)).json()["export_id"]
        for layout in ("fit", "screenshare")
    }
    for layout, export_id in stand_ins.items():
        _set_layout_key(tmp_path, export_id, layout)

    restarted = make()
    for layout, export_id in stand_ins.items():
        again = restarted.post(f"{API}/exports", json=_export(job_id, layout))
        assert again.status_code == 201
        assert again.json()["export_id"] != export_id


def _set_layout_key(tmp_path: Path, export_id: str, key: str | None) -> None:
    """Rewrite a saved render's layout key, as an older server would have saved it."""
    connection = sqlite3.connect(tmp_path / "artifacts" / DEFAULT_DB_NAME)
    try:
        with connection:
            updated = connection.execute(
                "UPDATE renders SET layout_key = ? WHERE render_id = ?", (key, export_id)
            ).rowcount
    finally:
        connection.close()
    assert updated == 1
    store = JobStore(tmp_path / "artifacts" / DEFAULT_DB_NAME)
    try:
        (render,) = [r for r in store.load_all()[1] if r.render_id == export_id]
        assert render.layout_key == key
    finally:
        store.close()


# --- Framing ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("detection", "preset", "facecam", "source"),
    [
        pytest.param(
            _detection("found", BOTTOM_LEFT, FACE), None, BOTTOM_LEFT, "detected", id="detected"
        ),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT, FACE),
            None,
            BOTTOM_LEFT,
            "estimated",
            id="estimated",
        ),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT, (0.8, 0.1, 0.05, 0.08)),
            PRESET,
            (0.76, 0.04, 0.22, 0.28),
            "preset",
            id="estimate-inside-the-preset",
        ),
        pytest.param(
            _detection("not_found"), PRESET, (0.76, 0.04, 0.22, 0.28), "preset", id="preset"
        ),
        pytest.param(_detection("full_camera"), PRESET, None, None, id="full-camera"),
        pytest.param(_detection("inconsistent"), None, None, None, id="none"),
    ],
)
def test_framing_reports_the_facecam_a_render_would_use(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    detection: FacecamDetection,
    preset: StackedLayout | None,
    facecam: tuple[float, float, float, float] | None,
    source: str | None,
) -> None:
    video = make_test_media("vod.mp4", video_size=(320, 180))
    detector = _Detector(detection)
    layouts = {} if preset is None else {_broadcaster_id(): preset}
    client = make(facecam_detector=detector, channel_layouts=layouts)
    job_id = _job(client, video)

    framing = _framing(client, job_id)

    expected = None if facecam is None else dict(zip("xywh", facecam, strict=True))
    assert framing["status"] == "ready"
    assert (framing["source_width"], framing["source_height"]) == (320, 180)
    assert framing["facecam"] == (None if expected is None else pytest.approx(expected))
    assert framing["facecam_source"] == source
    assert framing["default_layout"] == ("center_crop" if facecam is None else "stacked")
    assert framing["stacked_facecam_fraction"] == 0.35
    assert framing["message"] is None
    # Looked for over the candidate itself, in the job's own file.
    assert detector.calls == [(video, Interval(118.0, 148.0))]


@pytest.mark.parametrize(
    ("detection", "preset", "face"),
    [
        pytest.param(_detection("found", BOTTOM_LEFT, FACE), None, FACE, id="detected"),
        pytest.param(_detection("found", BOTTOM_LEFT), None, None, id="detected-without-a-face"),
        pytest.param(_detection("found_padded", BOTTOM_LEFT, FACE), None, FACE, id="estimated"),
        pytest.param(
            _detection("found_padded", BOTTOM_LEFT, (0.8, 0.1, 0.05, 0.08)),
            PRESET,
            (0.8, 0.1, 0.05, 0.08),
            id="estimate-inside-the-preset",
        ),
        pytest.param(_detection("not_found"), PRESET, None, id="preset"),
        pytest.param(_detection("full_camera"), PRESET, None, id="full-camera"),
    ],
)
def test_framing_reports_the_face_a_render_trims_the_facecam_pane_around(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    detection: FacecamDetection,
    preset: StackedLayout | None,
    face: tuple[float, float, float, float] | None,
) -> None:
    video = make_test_media("vod.mp4", video_size=(320, 180))
    layouts = {} if preset is None else {_broadcaster_id(): preset}
    client = make(facecam_detector=_Detector(detection), channel_layouts=layouts)
    job_id = _job(client, video)

    framing = _framing(client, job_id)

    # The face `choose_facecam` gives the render, which `_crop_to_aspect` centres the pane on.
    chosen, _ = choose_facecam(detection, preset)
    assert (chosen and chosen.face) == face
    expected = None if face is None else pytest.approx(dict(zip("xywh", face, strict=True)))
    assert framing["face"] == expected


def test_a_configured_facecam_region_needs_no_detection(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4")
    detector = _Detector(_detection("found", (0.7, 0.0, 0.3, 0.3)))
    client = make(facecam_detector=detector, export_facecam_region=BOTTOM_LEFT)
    job_id = _job(client, video)

    framing = _framing(client, job_id)

    assert framing["facecam"] == pytest.approx(dict(zip("xywh", BOTTOM_LEFT, strict=True)))
    assert framing["facecam_source"] == "configured"
    assert framing["face"] is None  # a render of the configured region centres its pane
    assert detector.calls == []


def test_a_detected_box_past_the_frame_is_clamped(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4")
    loose = (0.8, 0.75, 0.3, 0.3)  # reaches past the right and bottom edges
    client = make(facecam_detector=_Detector(_detection("found", loose, (0.85, 0.8, 0.1, 0.1))))
    job_id = _job(client, video)

    framing = _framing(client, job_id)

    assert framing["status"] == "ready"
    assert framing["facecam"] == pytest.approx({"x": 0.8, "y": 0.75, "w": 0.2, "h": 0.25})


def test_framing_is_found_once_and_then_served_from_the_cache(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4")
    detector = _Detector(_detection("found", BOTTOM_LEFT, FACE))
    client = make(facecam_detector=detector)
    job_id = _job(client, video)

    first = _framing(client, job_id)
    second = _framing(client, job_id)

    assert first == second
    assert len(detector.calls) == 1


def test_framing_is_preparing_while_the_facecam_is_looked_for(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4")
    gate = threading.Event()
    detector = _Detector(_detection("found", BOTTOM_LEFT, FACE), gate=gate)
    client = make(facecam_detector=detector, synchronous=False)
    job_id = _job_when_done(client, video)

    first = _framing(client, job_id)
    gate.set()
    ready = _wait_for_framing(client, job_id)

    assert first == {
        "status": "preparing",
        "source_width": None,
        "source_height": None,
        "facecam": None,
        "facecam_source": None,
        "face": None,
        "default_layout": "center_crop",
        "stacked_facecam_fraction": 0.35,
        "message": None,
        "parts": None,
        "facecam_remembered": None,
        "crop_path": None,
    }
    assert ready["facecam_source"] == "detected"
    assert len(detector.calls) == 1  # polling while preparing doesn't start another search


def _job_when_done(client: TestClient, video: Path) -> str:
    job_id = client.post(f"{API}/jobs", json={"vod": "9000000001", "video_path": str(video)})
    job_id = job_id.json()["job_id"]
    deadline = time.monotonic() + 10.0
    while client.get(f"{API}/jobs/{job_id}").json()["state"] != "done":
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)
    return job_id


def _wait_for_framing(client: TestClient, job_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 10.0
    framing = _framing(client, job_id)
    while framing["status"] == "preparing":
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)
        framing = _framing(client, job_id)
    return framing


def test_a_failed_detection_reports_the_preset_once_then_looks_again(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path]
) -> None:
    video = make_test_media("vod.mp4")
    detector = _Detector(error=RuntimeError("couldn't load the face cascade"))
    client = make(facecam_detector=detector, channel_layouts={_broadcaster_id(): PRESET})
    job_id = _job(client, video)

    first = _framing(client, job_id)
    second = _framing(client, job_id)

    assert first["status"] == "ready"
    assert first["facecam_source"] == "preset"
    assert second == first
    assert len(detector.calls) == 2


@pytest.mark.parametrize(
    ("setup", "message"),
    [
        ("missing", "this analysis's video file is missing"),
        ("unreadable", "this moment's video couldn't be read"),
    ],
)
def test_framing_is_unavailable_without_a_readable_video(
    make: Callable[..., TestClient], tmp_path: Path, setup: str, message: str
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not a video")
    detector = _Detector()
    client = make(facecam_detector=detector)
    job_id = _job(client, video)
    if setup == "missing":
        video.unlink()

    framing = _framing(client, job_id)

    assert (framing["status"], framing["facecam"], framing["source_width"]) == (
        "unavailable",
        None,
        None,
    )
    assert framing["default_layout"] == "center_crop"
    assert message in framing["message"]
    assert detector.calls == []


def test_a_failed_framing_looks_again_once_the_file_can_be_read(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    """An unreadable file is reported once, like a failed preview; a fixed one is framed."""
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not a video")
    detector = _Detector(_detection("found", BOTTOM_LEFT, FACE))
    client = make(facecam_detector=detector)
    job_id = _job(client, video)

    failed = _framing(client, job_id)
    shutil.copyfile(make_test_media("fixed/vod.mp4", video_size=(320, 180)), video)
    ready = _framing(client, job_id)

    assert failed["status"] == "unavailable"
    assert "this moment's video couldn't be read" in failed["message"]
    assert ready["status"] == "ready"
    assert (ready["source_width"], ready["source_height"]) == (320, 180)
    assert ready["facecam_source"] == "detected"
    assert detector.calls == [(video, Interval(118.0, 148.0))]


class _Fetcher:
    """Plays the segment fetcher: copies a generated video, or raises `error`."""

    def __init__(self, source: Path, output_dir: Path, error: Exception | None = None) -> None:
        self.source = source
        self.output_dir = output_dir
        self.error = error
        self.calls: list[tuple[float, float]] = []

    def __call__(self, video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        self.calls.append((begin_s, end_s))
        if self.error is not None:
            raise self.error
        self.output_dir.mkdir(parents=True, exist_ok=True)
        path = self.output_dir / f"{video_id}-{begin_s:g}-{end_s:g}.mp4"
        shutil.copyfile(self.source, path)
        return VideoSegment(path, begin_s, end_s)


def test_framing_fetches_the_candidates_segment_and_frames_it(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    # As long as the span fetched, so the preview's measured coverage holds the candidate.
    video = make_test_media("segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5)
    fetcher = _Fetcher(video, tmp_path / "raw")
    detector = _Detector(_detection("found", BOTTOM_LEFT, FACE))
    client = make(segment_fetcher=fetcher, facecam_detector=detector)
    job_id = _job(client)

    framing = _framing(client, job_id)
    media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media").json()

    assert framing["status"] == "ready"
    assert (framing["source_width"], framing["source_height"]) == (64, 36)
    assert framing["facecam_source"] == "detected"
    # One download, shared with the preview; the facecam is looked for in the segment's own
    # time (it starts at VOD time 88 s).
    assert fetcher.calls == [(88.0, 178.0)]
    assert media["preview"]["status"] == "available"
    ((source, interval),) = detector.calls
    assert source.parent == tmp_path / "raw"
    assert interval == Interval(30.0, 60.0)


def test_framing_reserves_the_segment_while_it_reads_it(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    tmp_path: Path,
    services: dict[int, MockService],
) -> None:
    """A short segment invalidated mid-framing waits, as it does for renders and previews."""
    video = make_test_media("segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5)
    fetcher = _Fetcher(video, tmp_path / "raw")
    during: list[tuple[int, bool]] = []
    service: MockService | None = None

    def detector(source: Path, interval: Interval, /) -> FacecamDetection:
        assert service is not None
        if not during:  # the segment turns out short while the first framing reads it
            active = service._active_segment_paths  # pyright: ignore[reportPrivateUsage]
            service._invalidate_short_segment(source)  # pyright: ignore[reportPrivateUsage]
            during.append((active.get(source, 0), source.exists()))
        return _detection("found", BOTTOM_LEFT, FACE)

    client = make(segment_fetcher=fetcher, facecam_detector=detector)
    service = services[id(client)]
    job_id = _job(client)
    downloaded = tmp_path / "raw" / "9000000001-88-178.mp4"

    _framing(client, job_id)

    # Reserved while detection read it, so the invalidation waited instead of moving the file
    # away mid-read; it ran once the framing let go, moving the file aside for the preview.
    assert during == [(1, True)]
    assert not service._active_segment_paths  # pyright: ignore[reportPrivateUsage]
    assert not service._pending_invalidations  # pyright: ignore[reportPrivateUsage]
    assert not downloaded.exists()
    # The file moved, so the next request frames it where it is now.
    framing = _framing(client, job_id)
    assert (framing["status"], framing["facecam_source"]) == ("ready", "detected")


def test_framing_is_preparing_while_the_segment_downloads(
    make: Callable[..., TestClient], tmp_path: Path
) -> None:
    gate = threading.Event()

    def fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        gate.wait(timeout=10.0)
        raise VodUnavailableError(video_id, "gone")

    client = make(segment_fetcher=fetcher, synchronous=False)
    job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
    deadline = time.monotonic() + 10.0
    while client.get(f"{API}/jobs/{job_id}").json()["state"] != "done":
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)

    first = _framing(client, job_id)
    gate.set()
    final = _wait_for_framing(client, job_id)

    assert first["status"] == "preparing"
    assert final["status"] == "unavailable"
    assert final["message"] == mock.NO_FRAMING_MESSAGE


def test_deleting_a_job_forgets_its_framing(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    services: dict[int, MockService],
) -> None:
    video = make_test_media("vod.mp4")
    client = make(facecam_detector=_Detector())
    job_id = _job(client, video)
    _framing(client, job_id)
    framings = services[id(client)]._framings  # pyright: ignore[reportPrivateUsage]
    assert [key[:2] for key in framings] == [(job_id, "c001")]

    assert client.delete(f"{API}/jobs/{job_id}").status_code == 200

    assert client.get(f"{API}/jobs/{job_id}/candidates/c001/framing").status_code == 404
    assert not [key for key in framings if key[0] == job_id]


@pytest.mark.ffmpeg
def test_a_render_reuses_the_detection_framing_made(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    monkeypatch: pytest.MonkeyPatch,
    short_preview_scenario: None,
) -> None:
    """Framing and renders share `detect_facecam`'s cache: the clip isn't searched twice."""
    del short_preview_scenario  # c001 is 0.5-1.5 s, inside the generated video
    video = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    searches: list[int] = []
    locate = facecam_module.locate_facecam

    def counting_locate(
        frames: Sequence[GrayFrame], *, face_detector: FaceDetector = haar_face_detector
    ) -> FacecamDetection:
        searches.append(1)
        return locate(frames, face_detector=face_detector)

    monkeypatch.setattr(facecam_module, "locate_facecam", counting_locate)
    monkeypatch.setattr(facecam_module, "_DEFAULT_CACHE", facecam_module.FacecamCache())
    client = make(render=render_clip)
    job_id = _job(client, video)

    framing = _framing(client, job_id)
    export = client.post(
        f"{API}/exports",
        json={**_export(job_id, "stacked"), "start_s": 0.5, "end_s": 1.5},
    ).json()

    assert framing["status"] == "ready"
    assert (framing["facecam"], framing["default_layout"]) == (None, "center_crop")
    done = client.get(f"{API}/exports/{export['export_id']}").json()
    assert done["state"] == "done", done
    assert done["effective_layout"] == "center_crop"  # no webcam in a test pattern
    assert len(searches) == 1


@pytest.mark.ffmpeg
def test_renders_find_the_facecam_with_the_framings_detector(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    short_preview_scenario: None,
) -> None:
    """Framing and renders always agree, also with a detector a test (or mock) passes."""
    del short_preview_scenario  # c001 is 0.5-1.5 s, inside the test video
    video = make_test_media("vod.mp4", duration_s=2.0, video_size=(320, 180))
    detector = _Detector(_detection("found", BOTTOM_LEFT, FACE))
    client = make(render=render_clip, facecam_detector=detector)
    job_id = _job(client, video)

    framing = _framing(client, job_id)
    export = client.post(
        f"{API}/exports",
        json={**_export(job_id, "stacked"), "start_s": 0.5, "end_s": 1.5},
    ).json()

    assert framing["facecam_source"] == "detected"
    done = client.get(f"{API}/exports/{export['export_id']}").json()
    assert done["state"] == "done", done
    # The test pattern has no webcam: only the passed detector finds one.
    assert (done["effective_layout"], done["layout_note"]) == (None, None)
    assert len(detector.calls) == 2


def test_replacing_a_framing_source_looks_again(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    services: dict[int, MockService],
) -> None:
    """A state for another file (a re-downloaded segment) isn't served for the new one."""
    video = make_test_media("vod.mp4")
    detector = _Detector()
    client = make(facecam_detector=detector)
    job_id = _job(client, video)
    _framing(client, job_id)
    service = services[id(client)]
    [key] = service._framings  # pyright: ignore[reportPrivateUsage]
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        state = service._framings[key]  # pyright: ignore[reportPrivateUsage]
        service._framings[key] = replace(  # pyright: ignore[reportPrivateUsage]
            state, source=state.source.with_name("old.mp4")
        )

    _framing(client, job_id)

    assert len(detector.calls) == 2
