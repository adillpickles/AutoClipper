"""Tests for the UI overhaul's API additions (#259, docs/architecture/api-contract.md).

Job options, progress estimates and queue positions, VOD lookup, profiles, export and
highlights overrides, caption styles, framing, the clip timeline and `signal_strength`.
"""

import json
import sqlite3
import threading
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote
from xml.etree import ElementTree

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from autoclipper.analysis import AnalysisResult, AnalysisWarning, Candidate
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.store import JobStore, StoredJobRecord
from autoclipper.config import MissingSettingError, TwitchCredentials
from autoclipper.export.clip import ClipSpec
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ffmpeg import FFmpegError
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.twitch_api import HelixClient, RetryPolicy
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import (
    BUILTIN_PROFILES,
    FrameRegion,
    JobOptions,
    JobOutputs,
    filmstrip_frame_times,
    timeline_step_s,
)

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
FIXTURES = Path(__file__).parent.parent / "ingest" / "fixtures"
ZERO_RETRY = RetryPolicy(
    max_rate_limit_retries=0,
    max_transient_retries=0,
    backoff_base_s=0.0,
    backoff_max_s=0.0,
)


# --- Fixtures ----------------------------------------------------------------------------------


class _Renderer:
    """Records each export spec and writes a stand-in file."""

    def __init__(self) -> None:
        self.specs: list[ClipSpec] = []

    def __call__(self, spec: ClipSpec, /, **_: object) -> object:
        self.specs.append(spec)
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")
        return None


def _highlights(request: HighlightsRequest, /, **_: object) -> HighlightsResult:
    """Stands in for `render_highlights`: writes a file and reports the planned duration."""
    request.output.parent.mkdir(parents=True, exist_ok=True)
    request.output.write_bytes(b"highlights")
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


class _Filmstrips:
    """Stands in for `mock.build_filmstrip`: records each call and writes a stand-in JPEG."""

    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.calls: list[tuple[Path, tuple[float, ...], int, int]] = []

    def __call__(
        self,
        source: Path,
        frame_times_s: Sequence[float],
        output: Path,
        /,
        *,
        tile_width: int,
        tile_height: int,
    ) -> None:
        self.calls.append((source, tuple(frame_times_s), tile_width, tile_height))
        if self.error is not None:
            raise self.error
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"\xff\xd8\xff\xe0 filmstrip")


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


@pytest.fixture
def make(tmp_path: Path, samples: SampleMedia) -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []

    def build(**kwargs: object) -> TestClient:
        options: dict[str, object] = {
            "samples": samples,
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": _Renderer(),
            "highlights_render": _highlights,
            "auto_export_top": 0,
            "filmstrip_builder": _Filmstrips(),
        }
        options.update(kwargs)
        helix_factory = options.pop("helix_factory", None)
        cors_origins = options.pop("cors_origins", None)
        service = MockService(**options)  # type: ignore[arg-type]
        app_options: dict[str, Any] = {"helix_factory": helix_factory}
        if cors_origins is not None:
            app_options["cors_origins"] = cors_origins
        client = TestClient(create_app(service, **app_options), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        return client

    yield build
    for client in clients:
        client.__exit__(None, None, None)


@pytest.fixture
def client(make: Callable[..., TestClient]) -> TestClient:
    return make()


def _fake_analyze(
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
    **options: object,
) -> AnalysisResult:
    del data_dir, artifacts_dir, tools, lexicon, video_file, baseline, clock, on_warnings, options
    on_stage("resolving_vod")
    result = mock.scenario_for("9000000001").result
    assert result is not None
    return result.model_copy(update={"vod": result.vod.model_copy(update={"video_id": video_id})})


def _unused_fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


@pytest.fixture
def pipeline(make: Callable[..., TestClient], tmp_path: Path) -> Callable[..., TestClient]:
    def build(**kwargs: object) -> TestClient:
        return make(
            job_runner="pipeline",
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            lexicon=load_lexicon(LEXICON_PATH),
            tools_for=IngestTools,
            analyze=_fake_analyze,
            segment_fetcher=_unused_fetcher,
            **kwargs,
        )

    return build


def _fake_helix(*responses: httpx.Response) -> HelixClient:
    queue = list(responses)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "id.twitch.tv":
            return httpx.Response(
                200, json={"access_token": "t", "expires_in": 3600, "token_type": "bearer"}
            )
        return queue.pop(0)

    return HelixClient(
        TwitchCredentials(SecretStr("fake-client-id"), SecretStr("fake-client-secret")),
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
        clock=lambda: datetime(2026, 10, 21, 12, 0, tzinfo=UTC),
        sleep=lambda _: None,
        retry_policy=ZERO_RETRY,
    )


def _fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def _done_job(client: TestClient, vod: str = "9000000001", **options: object) -> dict[str, Any]:
    response = client.post(f"{API}/jobs", json={"vod": vod, **options})
    assert response.status_code in (200, 201), response.text
    return client.get(f"{API}/jobs/{response.json()['job_id']}").json()


def _stored_job(job_id: str, **changes: object) -> StoredJobRecord:
    now = datetime(2026, 11, 1, tzinfo=UTC)
    fields: dict[str, Any] = {
        "job_id": job_id,
        "seq": 1,
        "video_id": "9000000001",
        "video_path": None,
        "state": "failed",
        "title": None,
        "broadcaster_id": None,
        "broadcaster_display_name": None,
        "duration_s": None,
        "thumbnail_url": None,
        "candidate_count": None,
        "result_path": None,
        "progress": None,
        "warnings": (),
        "error": None,
        "created_at": now,
        "started_at": None,
        "updated_at": now,
        "finished_at": now,
        **changes,
    }
    return StoredJobRecord(**fields)


DEFAULT_OPTIONS = {
    "range_start_s": None,
    "range_end_s": None,
    "clip_length": "auto",
    "clip_count": None,
    "outputs": {"clips": True, "highlights": False},
    "layout": None,
    "caption_style": None,
    "captions": None,
    "caption_options": None,
}


# --- Job options -------------------------------------------------------------------------------


def test_a_job_without_options_echoes_the_defaults(client: TestClient) -> None:
    job = _done_job(client)

    assert job["options"] == DEFAULT_OPTIONS
    assert job["queue_position"] is None
    (summary,) = client.get(f"{API}/jobs").json()["items"]
    assert summary["options"] == DEFAULT_OPTIONS


def test_job_options_are_echoed_listed_and_persisted(make: Callable[..., TestClient]) -> None:
    options = {
        "range_start_s": 0,  # an open start, written as null
        "range_end_s": 240.0,
        "clip_length": "long",
        "outputs": {"clips": False, "highlights": True},
        "layout": "screenshare",
        "caption_style": "karaoke",
        "captions": False,
    }
    client = make()
    job = _done_job(client, **options)
    expected = {
        **options,
        "range_start_s": None,
        "clip_count": None,
        "caption_options": None,
    }
    assert job["options"] == expected
    assert client.get(f"{API}/jobs").json()["items"][0]["options"] == expected
    status = client.post(f"{API}/jobs/status", json={"job_ids": [job["job_id"]]}).json()
    assert status[0]["options"] == expected

    restarted = make()  # same artifacts directory, so the same library database
    assert restarted.get(f"{API}/jobs/{job['job_id']}").json()["options"] == expected


def test_partial_outputs_fill_in_the_other_default(client: TestClient) -> None:
    job = _done_job(client, outputs={"highlights": True})

    assert job["options"]["outputs"] == {"clips": True, "highlights": True}


@pytest.mark.parametrize(
    ("range_start_s", "range_end_s"),
    [(-1.0, None), (120.0, 100.0), (120.0, 120.0), (100.0, 159.0), (None, 59.0), (0, 30)],
)
def test_a_range_shorter_than_a_minute_or_backwards_is_invalid_range(
    client: TestClient, range_start_s: float | None, range_end_s: float | None
) -> None:
    response = client.post(
        f"{API}/jobs",
        json={"vod": "9000000001", "range_start_s": range_start_s, "range_end_s": range_end_s},
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_range"
    assert response.json()["error"]["details"] == {"min_range_s": 60.0}
    assert client.get(f"{API}/jobs").json()["total"] == 0


@pytest.mark.parametrize(
    ("range_start_s", "range_end_s"), [(100.0, 160.0), (None, 60.0), (3600.0, None)]
)
def test_a_range_of_at_least_a_minute_is_accepted(
    client: TestClient, range_start_s: float | None, range_end_s: float | None
) -> None:
    response = client.post(
        f"{API}/jobs",
        json={"vod": "9000000001", "range_start_s": range_start_s, "range_end_s": range_end_s},
    )

    assert response.status_code == 201


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("clip_length", "huge"),
        ("layout", "sideways"),
        ("caption_style", "comic"),
        ("captions", "yes"),
        ("outputs", {"clips": "yes"}),
        ("outputs", {"reel": True}),
        ("range_start_s", "10"),
    ],
)
def test_option_values_are_strictly_validated(
    client: TestClient, field: str, value: object
) -> None:
    response = client.post(f"{API}/jobs", json={"vod": "9000000001", field: value})

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_request"
    assert any(f.startswith(field) for f in response.json()["error"]["details"]["fields"])


def test_reuse_depends_on_range_and_clip_length_but_not_outputs(client: TestClient) -> None:
    first = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()

    same = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "outputs": {"clips": True, "highlights": True},
            "layout": "fit",
            "caption_style": "bold",
        },
    )
    assert same.status_code == 200
    assert same.json()["job_id"] == first["job_id"]
    # A reused job keeps its layout and captions; its outputs gain the ones asked for now.
    assert same.json()["options"] == {
        **DEFAULT_OPTIONS,
        "outputs": {"clips": True, "highlights": True},
    }

    ranged = client.post(f"{API}/jobs", json={"vod": "9000000001", "range_end_s": 200.0})
    longer = client.post(f"{API}/jobs", json={"vod": "9000000001", "clip_length": "long"})
    assert (ranged.status_code, longer.status_code) == (201, 201)
    assert len({first["job_id"], ranged.json()["job_id"], longer.json()["job_id"]}) == 3
    # Each is its own analysis, so each is its own Library row.
    assert client.get(f"{API}/jobs").json()["total"] == 3

    again = client.post(f"{API}/jobs", json={"vod": "9000000001", "range_end_s": 200})
    assert (again.status_code, again.json()["job_id"]) == (200, ranged.json()["job_id"])


def test_reanalyze_keeps_the_jobs_options(client: TestClient) -> None:
    job = _done_job(client, range_start_s=60.0, clip_length="short", layout="stacked")

    again = client.post(f"{API}/jobs/{job['job_id']}/reanalyze")

    assert again.status_code == 201
    assert again.json()["options"] == job["options"]


def test_the_pipeline_accepts_every_caption_style_and_lists_them(
    pipeline: Callable[..., TestClient],
) -> None:
    client = pipeline()

    bold = client.post(f"{API}/jobs", json={"vod": "9000000001", "caption_style": "bold"})
    unknown = client.post(f"{API}/jobs", json={"vod": "9000000002", "caption_style": "neon"})

    assert bold.status_code == 201
    assert bold.json()["options"]["caption_style"] == "bold"
    assert unknown.status_code == 422
    assert unknown.json()["error"]["code"] == "invalid_request"
    assert unknown.json()["error"]["details"]["fields"] == ["caption_style"]
    health = client.get(f"{API}/health").json()
    assert health["caption_styles"] == ["classic", "bold", "karaoke", "boxed", "minimal"]


def test_jobs_saved_before_options_existed_load_with_the_defaults(tmp_path: Path) -> None:
    path = tmp_path / "library.db"
    store = JobStore(path)
    store.upsert_job(
        _stored_job("job_old", options=JobOptions(clip_length="long"), broadcaster_login="x")
    )
    store.close()
    with sqlite3.connect(path) as conn:  # a store from before #259
        for column in ("options_json", "broadcaster_login", "profile_image_url"):
            conn.execute(f"ALTER TABLE jobs DROP COLUMN {column}")
        conn.execute("ALTER TABLE renders DROP COLUMN caption_style")

    reopened = JobStore(path)
    jobs, _ = reopened.load_all()
    reopened.close()

    (job,) = jobs
    assert job.options == JobOptions()
    assert (job.broadcaster_login, job.profile_image_url) == (None, None)
    with sqlite3.connect(path) as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(jobs)")}
        render_columns = {row[1] for row in conn.execute("PRAGMA table_info(renders)")}
    assert {"options_json", "broadcaster_login", "profile_image_url"} <= columns
    assert "caption_style" in render_columns


def test_unreadable_options_skip_only_that_job(tmp_path: Path) -> None:
    store = JobStore(tmp_path / "library.db")
    store.upsert_job(_stored_job("job_a"))
    store.upsert_job(_stored_job("job_b", seq=2))
    with store._conn:
        store._conn.execute("UPDATE jobs SET options_json = '{' WHERE job_id = 'job_a'")

    jobs, _ = store.load_all()
    store.close()

    assert [job.job_id for job in jobs] == ["job_b"]


# --- Progress, queue positions and channel fields ----------------------------------------------


def test_mock_progress_estimates_rise_while_the_eta_falls(
    make: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[float | None, float | None]] = []

    def record_progress(self: MockService) -> None:
        for record in self._jobs.values():
            if record.progress is not None:
                seen.append((record.progress.overall_fraction, record.progress.eta_s))

    def record_part(self: MockService, share: float) -> None:
        del share
        record_progress(self)

    monkeypatch.setattr(MockService, "_sleep", record_progress)
    monkeypatch.setattr(MockService, "_sleep_part", record_part)
    client = make(step_s=1.0)

    job = _done_job(client)

    # The audio stage moves through its made-up fractions (0, 0.35, 0.71 of the stage, #302).
    assert seen == [
        (0.0, 6.0),
        (0.167, 5.0),
        (0.333, 4.0),
        (0.5, 3.0),
        (0.558, 3.0),
        (0.618, 2.0),
        (0.667, 2.0),
        (0.833, 1.0),
    ]
    assert job["progress"] is None


def test_queued_jobs_report_their_place_in_line(
    make: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    started = threading.Event()
    release = threading.Event()

    def hold(self: MockService) -> None:
        del self
        started.set()
        release.wait(timeout=10)

    monkeypatch.setattr(MockService, "_sleep", hold)
    client = make(step_s=0.01, synchronous=False)
    try:
        running = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()
        assert started.wait(timeout=5)
        second = client.post(f"{API}/jobs", json={"vod": "9000000002"}).json()
        third = client.post(f"{API}/jobs", json={"vod": "9000000003"}).json()

        assert (second["state"], second["queue_position"]) == ("queued", 1)
        assert (third["state"], third["queue_position"]) == ("queued", 2)
        assert client.get(f"{API}/jobs/{running['job_id']}").json()["queue_position"] is None
        listed = {
            item["job_id"]: item["queue_position"]
            for item in client.get(f"{API}/jobs").json()["items"]
        }
        assert listed == {running["job_id"]: None, second["job_id"]: 1, third["job_id"]: 2}
    finally:
        release.set()


def test_mock_jobs_know_their_vod_and_channel_from_the_start(client: TestClient) -> None:
    response = client.post(f"{API}/jobs", json={"vod": "9000000003"})
    (summary,) = client.post(
        f"{API}/jobs/status", json={"job_ids": [response.json()["job_id"]]}
    ).json()

    assert summary["title"] == "Synthetic stream 3"
    assert summary["broadcaster_login"] == "user_001"
    assert summary["broadcaster_display_name"] == "user_001"
    assert summary["profile_image_url"].startswith("data:image/svg+xml,")
    assert summary["thumbnail_url"].startswith("data:image/svg+xml,")
    assert summary["duration_s"] == 300.0

    missing = _done_job(client, "9000000004")  # Twitch has no such VOD
    (failed,) = client.post(f"{API}/jobs/status", json={"job_ids": [missing["job_id"]]}).json()
    assert (failed["title"], failed["broadcaster_login"], failed["profile_image_url"]) == (
        None,
        None,
        None,
    )


def test_mock_thumbnails_draw_the_title_clear_of_the_status_pill() -> None:
    url = mock.mock_thumbnail_url("9000000006", "Synthetic stream 6 & co")
    assert url.startswith("data:image/svg+xml,")
    svg = ElementTree.fromstring(unquote(url.removeprefix("data:image/svg+xml,")))
    ns = "{http://www.w3.org/2000/svg}"
    text = svg.find(f"{ns}text")
    assert text is not None
    assert text.text == "Synthetic stream 6 & co"
    baseline = float(text.attrib["y"])
    size = float(text.attrib["font-size"])
    height = float(svg.attrib["height"])
    # The whole line sits in the top third: above the middle, where tiles draw their progress
    # or status pill, and well above the facecam box along the bottom.
    assert size < baseline <= height / 3
    facecam_top = min(
        float(rect.attrib["y"]) for rect in svg.iter(f"{ns}rect") if "y" in rect.attrib
    )
    assert baseline < facecam_top


# --- signal_strength ---------------------------------------------------------------------------


def test_mock_candidates_carry_signal_strength(client: TestClient) -> None:
    job = _done_job(client, "9000000003")

    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()

    assert [c["signal_strength"] for c in result["candidates"]] == [
        {"chat_z": None, "audio_z": 2.1},
        {"chat_z": None, "audio_z": 0.7},
    ]


def test_results_without_signal_strength_load_and_omit_it() -> None:
    result = mock.scenario_for("9000000001").result
    assert result is not None
    saved = json.loads(result.model_dump_json())
    for candidate in saved["candidates"]:
        del candidate["signal_strength"]

    loaded = AnalysisResult.model_validate(saved)

    assert all(c.signal_strength is None for c in loaded.candidates)
    assert "signal_strength" not in loaded.model_dump_json()
    with pytest.raises(ValueError, match="finite"):
        Candidate.model_validate(
            {**saved["candidates"][0], "signal_strength": {"chat_z": float("inf")}}
        )


# --- VOD lookup --------------------------------------------------------------------------------


def test_the_mock_looks_up_any_valid_vod(client: TestClient) -> None:
    response = client.get(f"{API}/vods/lookup", params={"vod": "twitch.tv/videos/9000000123"})

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    info = response.json()
    assert {k: v for k, v in info.items() if not k.endswith("_url")} == {
        "video_id": "9000000123",
        "title": "Synthetic stream 1",
        "broadcaster_id": "9100000001",
        "broadcaster_login": "user_001",
        "broadcaster_display_name": "user_001",
        "created_at": "2026-10-12T18:00:00Z",
        "duration_s": 360.0,
        "existing_job_id": None,
        "existing_job_finished_at": None,
        "active_job_id": None,
    }
    assert info["profile_image_url"].startswith("data:image/svg+xml,")
    assert info["thumbnail_url"].startswith("data:image/svg+xml,")
    assert "#" not in info["thumbnail_url"]
    assert " " not in info["thumbnail_url"]


def test_the_lookup_reports_the_newest_finished_job(client: TestClient) -> None:
    job = _done_job(client, "9000000002")

    info = client.get(f"{API}/vods/lookup", params={"vod": "9000000002"}).json()

    assert info["existing_job_id"] == job["job_id"]
    assert info["title"] == "Synthetic stream 2"


@pytest.mark.parametrize(
    ("vod", "status", "code"),
    [
        ("twitch.tv/user_001", 422, "invalid_vod_link"),
        ("9000000004", 404, "vod_unavailable"),
        ("9000000090", 503, "twitch_credentials_missing"),
        ("9000000091", 502, "upstream_unavailable"),
        ("9000000092", 422, "vod_unsupported"),
    ],
)
def test_mock_lookup_error_scenarios(client: TestClient, vod: str, status: int, code: str) -> None:
    response = client.get(f"{API}/vods/lookup", params={"vod": vod})

    assert response.status_code == status
    assert response.json()["error"]["code"] == code


def test_the_lookup_query_is_strict(client: TestClient) -> None:
    missing = client.get(f"{API}/vods/lookup")
    extra = client.get(f"{API}/vods/lookup", params={"vod": "9000000001", "x": "1"})

    assert (missing.status_code, extra.status_code) == (422, 422)
    assert missing.json()["error"]["code"] == "invalid_request"


def _videos(video_type: str = "archive") -> httpx.Response:
    body = _fixture("helix_videos_by_id.json")
    body["data"][0]["type"] = video_type
    return httpx.Response(200, json=body)


def test_the_pipeline_lookup_asks_twitch_and_prefills_the_next_job(
    pipeline: Callable[..., TestClient],
) -> None:
    client = pipeline(
        helix_factory=lambda: _fake_helix(
            _videos(),
            httpx.Response(200, json={"data": []}),  # Get Streams: the channel isn't live
            httpx.Response(200, json=_fixture("helix_users.json")),
        )
    )

    response = client.get(f"{API}/vods/lookup", params={"vod": "9100000001"})

    assert response.status_code == 200
    assert response.json() == {
        "video_id": "9100000001",
        "title": "Synthetic stream one",
        "broadcaster_id": "9000000001",
        "broadcaster_login": "user_001",
        "broadcaster_display_name": "User_001",
        "profile_image_url": "https://example.invalid/profile.png",
        "created_at": "2026-10-01T18:00:05Z",
        "duration_s": 11313.0,
        "thumbnail_url": "https://example.invalid/thumb-320x180.jpg",
        "existing_job_id": None,
        "existing_job_finished_at": None,
        "active_job_id": None,
    }
    job = client.post(f"{API}/jobs", json={"vod": "9100000001"}).json()
    (summary,) = client.post(f"{API}/jobs/status", json={"job_ids": [job["job_id"]]}).json()
    assert summary["broadcaster_login"] == "user_001"
    assert summary["profile_image_url"] == "https://example.invalid/profile.png"
    assert summary["thumbnail_url"] == "https://example.invalid/thumb-320x180.jpg"


def _missing_credentials() -> HelixClient:
    raise MissingSettingError(
        ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"],
        needed_for="calling the Twitch API",
        docs="docs/development/setup.md",
    )


@pytest.mark.parametrize(
    ("factory", "status", "code"),
    [
        (lambda: _fake_helix(httpx.Response(404, json={"data": []})), 404, "vod_unavailable"),
        (lambda: _fake_helix(httpx.Response(200, json={"data": []})), 404, "vod_unavailable"),
        (lambda: _fake_helix(_videos("highlight")), 422, "vod_unsupported"),
        (_missing_credentials, 503, "twitch_credentials_missing"),
        (
            lambda: _fake_helix(
                httpx.Response(401, json={"message": "bad"}),
                httpx.Response(401, json={"message": "bad"}),
            ),
            502,
            "twitch_auth_failed",
        ),
        (lambda: _fake_helix(httpx.Response(429, json={})), 503, "upstream_unavailable"),
        (lambda: _fake_helix(httpx.Response(503, json={})), 502, "upstream_unavailable"),
    ],
    ids=["404", "empty", "highlight", "no-credentials", "auth", "rate-limit", "outage"],
)
def test_pipeline_lookup_error_paths(
    pipeline: Callable[..., TestClient],
    factory: Callable[[], HelixClient],
    status: int,
    code: str,
) -> None:
    client = pipeline(helix_factory=factory)

    response = client.get(f"{API}/vods/lookup", params={"vod": "9100000001"})

    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    if code == "twitch_credentials_missing":
        assert response.json()["error"]["details"] == {
            "missing": ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]
        }


# --- Profiles ----------------------------------------------------------------------------------


def _profiles_body(client: TestClient) -> dict[str, Any]:
    body = client.get(f"{API}/profiles").json()
    return {"profiles": body["profiles"], "default_profile_id": body["default_profile_id"]}


def test_a_fresh_library_has_the_three_builtin_profiles(client: TestClient) -> None:
    response = client.get(f"{API}/profiles")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["default_profile_id"] == "clips"
    assert [(p["profile_id"], p["name"], p["builtin"]) for p in body["profiles"]] == [
        ("clips", "Clips", True),
        ("clips_highlights", "Clips + highlights", True),
        ("highlights", "Highlights", True),
    ]
    assert body["profiles"][2] == {
        "profile_id": "highlights",
        "name": "Highlights",
        "builtin": True,
        "outputs": {"clips": False, "highlights": True},
        "layout": "stacked",
        "caption_style": "classic",
        "captions": True,
        "clip_length": "auto",
        "caption_options": None,
    }


def test_profiles_are_replaced_and_survive_a_restart(make: Callable[..., TestClient]) -> None:
    client = make()
    body = _profiles_body(client)
    body["profiles"][0]["name"] = "  Shorts  "
    body["profiles"].append(
        {
            "profile_id": "prf_bold",
            "name": "Bold long clips",
            "outputs": {"clips": True, "highlights": False},
            "layout": "fit",
            "caption_style": "bold",
            "captions": True,
            "clip_length": "long",
        }
    )
    body["default_profile_id"] = "prf_bold"

    saved = client.put(f"{API}/profiles", json=body)

    assert saved.status_code == 200
    assert saved.json()["default_profile_id"] == "prf_bold"
    assert saved.json()["profiles"][0]["name"] == "Shorts"
    assert saved.json()["profiles"][3]["builtin"] is False
    assert make().get(f"{API}/profiles").json() == saved.json()


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (lambda b: b["profiles"].append(dict(b["profiles"][0])), "duplicate_profile_id"),
        (lambda b: b["profiles"].pop(1), "builtin_profile_missing"),
        (lambda b: b["profiles"][0].update(builtin=False), "builtin_mismatch"),
        (
            lambda b: b["profiles"].append({"profile_id": "mine", "name": "Mine", "builtin": True}),
            "builtin_mismatch",
        ),
        (lambda b: b.update(default_profile_id="nope"), "unknown_default_profile"),
    ],
    ids=["duplicate", "builtin-deleted", "builtin-unmarked", "custom-marked", "default"],
)
def test_profile_rules_are_invalid_profiles(
    client: TestClient, change: Callable[[dict[str, Any]], object], reason: str
) -> None:
    body = _profiles_body(client)
    change(body)

    response = client.put(f"{API}/profiles", json=body)

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_profiles"
    assert response.json()["error"]["details"] == {"reason": reason}
    assert client.get(f"{API}/profiles").json()["default_profile_id"] == "clips"


@pytest.mark.parametrize(
    "change",
    [
        lambda b: b["profiles"][0].update(name=" "),
        lambda b: b["profiles"][0].update(name="x" * 41),
        lambda b: b["profiles"][0].update(profile_id="has space"),
        lambda b: b["profiles"][0].update(layout="upside_down"),
        lambda b: b["profiles"][0].update(extra=True),
        lambda b: b["profiles"].extend({"profile_id": f"p{i}", "name": f"P{i}"} for i in range(6)),
        lambda b: b.update(profiles=[]),
    ],
    ids=["blank-name", "long-name", "bad-id", "bad-layout", "extra-field", "too-many", "empty"],
)
def test_profile_shapes_are_invalid_requests(
    client: TestClient, change: Callable[[dict[str, Any]], object]
) -> None:
    body = _profiles_body(client)
    change(body)

    response = client.put(f"{API}/profiles", json=body)

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_request"


def test_profile_changes_from_another_origin_are_refused(
    make: Callable[..., TestClient],
) -> None:
    client = make(cors_origins=("http://localhost:3000",))
    body = _profiles_body(client)

    response = client.put(f"{API}/profiles", json=body, headers={"Origin": "https://evil.example"})

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "origin_not_allowed"
    allowed = client.put(f"{API}/profiles", json=body, headers={"Origin": "http://localhost:3000"})
    assert allowed.status_code == 200


def test_unreadable_saved_profiles_fall_back_to_the_builtins(
    tmp_path: Path, samples: SampleMedia
) -> None:
    store = JobStore(tmp_path / "artifacts" / "library-mock.db")
    store.set_setting("profiles", {"profiles": "garbage", "default_profile_id": 3})
    store.close()
    service = MockService(
        samples=samples, output_dir=tmp_path / "artifacts", step_s=0.0, synchronous=True
    )
    try:
        settings = service.get_profiles()
    finally:
        service.close()

    assert settings.profiles == BUILTIN_PROFILES
    assert settings.default_profile_id == "clips"


# --- Exports and highlights --------------------------------------------------------------------


def _export(job_id: str, **changes: object) -> dict[str, object]:
    return {
        "job_id": job_id,
        "candidate_id": "c001",
        "start_s": 118.0,
        "end_s": 148.0,
        "layout": "stacked",
        "captions": False,
        **changes,
    }


CROP = {"x": 0.3, "y": 0.0, "w": 0.3164, "h": 1.0}
FACECAM = {"x": 0.02, "y": 0.64, "w": 0.25, "h": 0.32}


def test_export_overrides_are_echoed_and_part_of_reuse(client: TestClient) -> None:
    job = _done_job(client)

    plain = client.post(f"{API}/exports", json=_export(job["job_id"]))
    cropped = client.post(
        f"{API}/exports",
        json=_export(job["job_id"], crop=CROP, facecam_crop=FACECAM, caption_style="boxed"),
    )
    again = client.post(
        f"{API}/exports",
        json=_export(job["job_id"], crop=CROP, facecam_crop=FACECAM, caption_style="boxed"),
    )

    assert (plain.status_code, cropped.status_code, again.status_code) == (201, 201, 200)
    assert (plain.json()["crop"], plain.json()["facecam_crop"]) == (None, None)
    assert plain.json()["caption_style"] is None
    created = cropped.json()
    assert (created["crop"], created["facecam_crop"]) == (CROP, FACECAM)
    assert created["caption_style"] == "boxed"
    assert again.json()["export_id"] == created["export_id"]
    fetched = client.get(f"{API}/exports/{created['export_id']}").json()
    assert (fetched["crop"], fetched["caption_style"]) == (CROP, "boxed")


@pytest.mark.parametrize(
    "crop",
    [
        {"x": 0.9, "y": 0.0, "w": 0.2, "h": 1.0},
        {"x": 0.0, "y": 0.0, "w": 0.01, "h": 1.0},
        {"x": -0.1, "y": 0.0, "w": 0.5, "h": 1.0},
        {"x": 0.0, "y": 0.0, "w": 0.5},
        {"x": "0", "y": 0.0, "w": 0.5, "h": 1.0},
    ],
)
def test_crops_outside_the_frame_are_invalid_requests(
    client: TestClient, crop: dict[str, object]
) -> None:
    job = _done_job(client)

    response = client.post(f"{API}/exports", json=_export(job["job_id"], crop=crop))

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_request"
    assert any(f.startswith("crop") for f in response.json()["error"]["details"]["fields"])


def test_a_facecam_crop_needs_a_facecam_layout(client: TestClient) -> None:
    job = _done_job(client)

    response = client.post(
        f"{API}/exports",
        json=_export(job["job_id"], layout="center_crop", facecam_crop=FACECAM),
    )
    fit = client.post(f"{API}/exports", json=_export(job["job_id"], layout="fit", crop=CROP))

    assert response.status_code == 422
    assert response.json()["error"]["details"] == {"fields": ["facecam_crop"]}
    assert fit.status_code == 422
    assert fit.json()["error"]["details"] == {"fields": ["crop"]}


class _HighlightsRenderer:
    """Records each highlights request and renders it like `_highlights`."""

    def __init__(self) -> None:
        self.requests: list[HighlightsRequest] = []

    def __call__(self, request: HighlightsRequest, /, **kwargs: object) -> HighlightsResult:
        self.requests.append(request)
        return _highlights(request, **kwargs)


@pytest.fixture(params=["pipeline", "mock"])
def styled(
    request: pytest.FixtureRequest,
    make: Callable[..., TestClient],
    pipeline: Callable[..., TestClient],
    tmp_path: Path,
) -> tuple[TestClient, str, _Renderer, _HighlightsRenderer]:
    """A client of either runner, a finished job with a video file, and both renderers."""
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")
    renderer, highlights = _Renderer(), _HighlightsRenderer()
    build = pipeline if request.param == "pipeline" else make
    client = build(render=renderer, highlights_render=highlights)
    job = _done_job(client, "9000000001", video_path=str(video))
    assert job["state"] == "done", job
    return client, job["job_id"], renderer, highlights


@pytest.mark.parametrize("style", ["classic", "bold", "karaoke", "boxed", "minimal"])
def test_each_caption_style_reaches_the_renderers(
    styled: tuple[TestClient, str, _Renderer, _HighlightsRenderer], style: str
) -> None:
    client, job_id, renderer, highlights = styled

    export = client.post(f"{API}/exports", json=_export(job_id, captions=True, caption_style=style))
    reel = client.post(
        f"{API}/highlights", json={"job_id": job_id, "captions": True, "caption_style": style}
    )

    assert (export.status_code, reel.status_code) == (201, 201)
    assert (renderer.specs[-1].captions, renderer.specs[-1].caption_style) == (True, style)
    assert (highlights.requests[-1].captions, highlights.requests[-1].caption_style) == (
        True,
        style,
    )
    assert client.get(f"{API}/exports/{export.json()['export_id']}").json()["state"] == "done"
    assert client.get(f"{API}/highlights/{reel.json()['highlights_id']}").json()["state"] == "done"


def test_a_null_caption_style_renders_classic(
    styled: tuple[TestClient, str, _Renderer, _HighlightsRenderer],
) -> None:
    client, job_id, renderer, highlights = styled

    export = client.post(f"{API}/exports", json=_export(job_id, captions=True))
    reel = client.post(f"{API}/highlights", json={"job_id": job_id, "captions": True})

    assert (export.json()["caption_style"], reel.json()["caption_style"]) == (None, None)
    assert renderer.specs[-1].caption_style == "classic"
    assert highlights.requests[-1].caption_style == "classic"


def test_an_unknown_caption_style_is_still_an_invalid_request(
    styled: tuple[TestClient, str, _Renderer, _HighlightsRenderer],
) -> None:
    client, job_id, renderer, highlights = styled

    export = client.post(
        f"{API}/exports", json=_export(job_id, captions=True, caption_style="neon")
    )
    reel = client.post(
        f"{API}/highlights", json={"job_id": job_id, "captions": True, "caption_style": "neon"}
    )

    for response in (export, reel):
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "invalid_request"
        assert response.json()["error"]["details"] == {"fields": ["caption_style"]}
    assert (renderer.specs, highlights.requests) == ([], [])


def test_highlights_caption_style_is_echoed_reused_and_persisted(
    make: Callable[..., TestClient],
) -> None:
    client = make()
    job = _done_job(client)

    first = client.post(
        f"{API}/highlights",
        json={"job_id": job["job_id"], "captions": True, "caption_style": "karaoke"},
    )
    same = client.post(
        f"{API}/highlights",
        json={"job_id": job["job_id"], "captions": True, "caption_style": "karaoke"},
    )
    other = client.post(f"{API}/highlights", json={"job_id": job["job_id"], "captions": True})

    assert (first.status_code, same.status_code, other.status_code) == (201, 200, 201)
    assert first.json()["caption_style"] == "karaoke"
    assert other.json()["caption_style"] is None
    highlights_id = first.json()["highlights_id"]
    restarted = make()
    assert restarted.get(f"{API}/highlights/{highlights_id}").json()["caption_style"] == "karaoke"


# --- Framing -----------------------------------------------------------------------------------


def test_mock_framing_has_a_bottom_left_facecam(client: TestClient) -> None:
    job = _done_job(client)

    response = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/framing")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "status": "ready",
        "source_width": 1920,
        "source_height": 1080,
        "facecam": {"x": 0.02, "y": 0.64, "w": 0.25, "h": 0.32},
        "facecam_source": "detected",
        "face": {"x": 0.09, "y": 0.67, "w": 0.11, "h": 0.16},
        "default_layout": "stacked",
        "stacked_facecam_fraction": 0.35,
        "message": None,
        # On screen throughout the candidate, found in the clip (#313).
        "parts": [
            {
                "start_s": 118.0,
                "end_s": 148.0,
                "kind": "facecam",
                "crop": None,
                "facecam_crop": None,
                "facecam_fraction": None,
            }
        ],
        "facecam_remembered": None,
        "crop_path": None,
    }


def test_mock_framing_is_unavailable_without_video(client: TestClient) -> None:
    no_media = _done_job(client, "9000000007")
    framing = client.get(f"{API}/jobs/{no_media['job_id']}/candidates/c001/framing").json()
    assert (framing["status"], framing["facecam"], framing["default_layout"]) == (
        "unavailable",
        None,
        "center_crop",
    )
    assert framing["message"]


def test_framing_and_timeline_check_the_job_and_candidate(client: TestClient) -> None:
    job = _done_job(client)
    failed = _done_job(client, "9000000004")

    for endpoint in ("framing", "timeline"):
        unknown_job = client.get(f"{API}/jobs/job_0000000000000000/candidates/c001/{endpoint}")
        not_done = client.get(f"{API}/jobs/{failed['job_id']}/candidates/c001/{endpoint}")
        unknown = client.get(f"{API}/jobs/{job['job_id']}/candidates/c999/{endpoint}")
        assert (unknown_job.status_code, unknown_job.json()["error"]["code"]) == (
            404,
            "job_not_found",
        )
        assert (not_done.status_code, not_done.json()["error"]["code"]) == (409, "job_not_done")
        assert (unknown.status_code, unknown.json()["error"]["code"]) == (
            404,
            "candidate_not_found",
        )


# --- Clip timeline -----------------------------------------------------------------------------


def test_the_timeline_defaults_to_the_candidate_plus_margins(
    make: Callable[..., TestClient], samples: SampleMedia
) -> None:
    filmstrips = _Filmstrips()
    client = make(filmstrip_builder=filmstrips)
    job = _done_job(client)

    response = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    timeline = response.json()
    assert (timeline["status"], timeline["message"]) == ("ready", None)
    assert (timeline["start_s"], timeline["end_s"], timeline["step_s"]) == (88.0, 178.0, 0.1)
    assert len(timeline["waveform"]) == len(timeline["chat"]) == 900
    assert all(0 <= peak <= 1 for peak in timeline["waveform"])
    assert all(rate is None or rate >= 0 for rate in timeline["chat"])
    filmstrip = timeline["filmstrip"]
    assert filmstrip["status"] == "ready"  # synchronous: built inside the request
    assert filmstrip["frame_count"] == 23
    assert filmstrip["frame_times_s"] == list(filmstrip_frame_times(88.0, 178.0))
    assert (filmstrip["tile_width"], filmstrip["tile_height"]) == (160, 90)
    assert filmstrip["url"].startswith(f"{API}/media/med_")
    sprite = client.get(filmstrip["url"])
    assert sprite.status_code == 200
    assert sprite.headers["content-type"] == "image/jpeg"
    assert filmstrips.calls == [(samples.preview, tuple(filmstrip["frame_times_s"]), 160, 90)]

    client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline")
    assert len(filmstrips.calls) == 1  # cached per span


def test_the_timeline_uses_the_requested_span(client: TestClient) -> None:
    job = _done_job(client)
    url = f"{API}/jobs/{job['job_id']}/candidates/c001/timeline"

    timeline = client.get(url, params={"start_s": 0, "end_s": 100}).json()
    assert (timeline["start_s"], timeline["end_s"], timeline["step_s"]) == (0.0, 100.0, 0.1)
    assert len(timeline["waveform"]) == 1000
    assert timeline["filmstrip"]["frame_count"] == 25


def test_the_timeline_serves_at_most_180_s_around_the_clip(client: TestClient) -> None:
    job = _done_job(client)
    url = f"{API}/jobs/{job['job_id']}/candidates/c001/timeline"

    # c001 is 118-148 s: the whole 360 s VOD is cut to 180 s centred on its middle (133 s).
    wide = client.get(url, params={"start_s": 0, "end_s": 360}).json()
    assert (wide["start_s"], wide["end_s"], wide["step_s"]) == (43.0, 223.0, 0.25)
    assert len(wide["waveform"]) == len(wide["chat"]) == 720
    assert wide["filmstrip"]["frame_count"] == 30
    assert wide["filmstrip"]["frame_times_s"] == list(filmstrip_frame_times(43.0, 223.0))

    # A span that can't be centred on the clip keeps the 180 s nearest it.
    later = client.get(url, params={"start_s": 120, "end_s": 360}).json()
    assert (later["start_s"], later["end_s"]) == (120.0, 300.0)
    away = client.get(url, params={"start_s": 160, "end_s": 360}).json()
    assert (away["start_s"], away["end_s"]) == (160.0, 340.0)


def test_the_timeline_reports_preparing_until_the_filmstrip_is_built(
    make: Callable[..., TestClient],
) -> None:
    release = threading.Event()
    built = threading.Event()

    def slow(source: Path, times: Sequence[float], output: Path, /, **_: int) -> None:
        release.wait(timeout=5)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"jpeg")
        built.set()

    client = make(synchronous=False, filmstrip_builder=slow)
    created = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()
    for _ in range(500):
        if client.get(f"{API}/jobs/{created['job_id']}").json()["state"] == "done":
            break
        built.wait(timeout=0.01)
    url = f"{API}/jobs/{created['job_id']}/candidates/c001/timeline"

    first = client.get(url).json()["filmstrip"]
    assert (first["status"], first["url"], first["frame_count"]) == ("preparing", None, 23)
    release.set()
    assert built.wait(timeout=5)
    later = first
    for _ in range(500):
        later = client.get(url).json()["filmstrip"]
        if later["status"] == "ready":
            break
        built.wait(timeout=0.01)
    assert later["status"] == "ready"
    assert later["url"] is not None


def test_a_failed_filmstrip_is_unavailable_but_the_lanes_still_come(
    make: Callable[..., TestClient],
) -> None:
    client = make(filmstrip_builder=_Filmstrips(FFmpegError("no ffmpeg")))
    job = _done_job(client)

    timeline = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline").json()

    assert timeline["status"] == "ready"
    assert timeline["waveform"]
    assert timeline["filmstrip"] == {
        "status": "unavailable",
        "url": None,
        "frame_count": 0,
        "frame_times_s": [],
        "tile_width": None,
        "tile_height": None,
        "reason": "fetch_failed",
        "message": "The frame thumbnails couldn't be made from this video.",
    }


def test_a_vod_without_video_has_no_filmstrip_and_says_why(client: TestClient) -> None:
    job = _done_job(client, "9000000007")

    timeline = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline").json()

    assert timeline["waveform"]
    filmstrip = timeline["filmstrip"]
    assert (filmstrip["status"], filmstrip["reason"]) == ("unavailable", "source_unavailable")
    assert filmstrip["message"].startswith("Preview isn't available")


def test_a_vod_without_chat_has_no_chat_lane(client: TestClient) -> None:
    job = _done_job(client, "9000000003")

    timeline = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline").json()

    assert timeline["chat"] is None
    assert timeline["waveform"]


@pytest.mark.parametrize(
    "params",
    [
        {"start_s": 200, "end_s": 100},
        {"start_s": -1, "end_s": 100},
        {"start_s": 0, "end_s": 361},
        {"start_s": 300},
        {"start_s": "soon"},
    ],
)
def test_timeline_bounds_are_checked(client: TestClient, params: dict[str, int | str]) -> None:
    job = _done_job(client)

    response = client.get(f"{API}/jobs/{job['job_id']}/candidates/c001/timeline", params=params)

    assert response.status_code == 422
    expected = "invalid_request" if params.get("start_s") == "soon" else "invalid_timeline_bounds"
    assert response.json()["error"]["code"] == expected


@pytest.mark.parametrize(
    ("span_s", "step_s"),
    [(10, 0.1), (100, 0.1), (100.1, 0.25), (250, 0.25), (500, 0.5), (600, 1.0)],
)
def test_timeline_steps_keep_at_most_1000_points(span_s: float, step_s: float) -> None:
    assert timeline_step_s(span_s) == step_s


def test_filmstrip_frames_sit_in_the_middle_of_equal_slices() -> None:
    assert filmstrip_frame_times(10.0, 14.0) == (11.0, 13.0)
    assert len(filmstrip_frame_times(0.0, 3600.0)) == 30


def test_job_outputs_default_to_clips_only() -> None:
    assert JobOutputs() == JobOutputs(clips=True, highlights=False)


# --- Review follow-ups -------------------------------------------------------------------------


def test_reuse_adds_new_outputs_and_keeps_them_after_a_restart(
    make: Callable[..., TestClient],
) -> None:
    client = make()
    first = _done_job(client, outputs={"clips": True, "highlights": False}, layout="stacked")

    again = client.post(
        f"{API}/jobs",
        json={
            "vod": "9000000001",
            "outputs": {"clips": False, "highlights": True},
            "layout": "fit",
            "caption_style": "bold",
            "captions": False,
        },
    )

    assert (again.status_code, again.json()["job_id"]) == (200, first["job_id"])
    assert again.json()["options"] == {
        **DEFAULT_OPTIONS,
        "outputs": {"clips": True, "highlights": True},
        "layout": "stacked",
    }
    restarted = make()
    assert restarted.get(f"{API}/jobs/{first['job_id']}").json()["options"]["outputs"] == {
        "clips": True,
        "highlights": True,
    }


def test_job_and_profile_layouts_must_be_ones_the_server_renders(
    pipeline: Callable[..., TestClient],
) -> None:
    client = pipeline()

    # configured_region is rendered only with AUTOCLIPPER_EXPORT_REGION set.
    job = client.post(f"{API}/jobs", json={"vod": "9000000001", "layout": "configured_region"})
    body = _profiles_body(client)
    body["profiles"][0]["layout"] = "configured_region"
    profile = client.put(f"{API}/profiles", json=body)
    body["profiles"][0]["layout"] = "stacked"
    body["profiles"][1]["caption_style"] = "neon"
    unknown_style = client.put(f"{API}/profiles", json=body)
    body["profiles"][1]["caption_style"] = "karaoke"
    styled = client.put(f"{API}/profiles", json=body)

    assert job.status_code == 422
    assert job.json()["error"]["details"] == {"fields": ["layout"]}
    assert profile.status_code == 422
    assert profile.json()["error"]["details"] == {"fields": ["profiles.0.layout"]}
    assert unknown_style.status_code == 422
    assert unknown_style.json()["error"]["details"] == {"fields": ["profiles.1.caption_style"]}
    assert styled.status_code == 200, styled.text  # every caption style renders (#261)
    assert client.get(f"{API}/health").json()["layouts"] == [
        "center_crop",
        "stacked",
        "fit",
        "screenshare",
    ]
    region = pipeline(export_region=(0.25, 0.0, 0.5, 1.0))
    assert region.get(f"{API}/health").json()["layouts"] == [
        "center_crop",
        "configured_region",
        "stacked",
        "fit",
        "screenshare",
    ]


def test_ranges_are_rounded_to_milliseconds_for_reuse(client: TestClient) -> None:
    first = client.post(f"{API}/jobs", json={"vod": "9000000001", "range_end_s": 300})
    again = client.post(f"{API}/jobs", json={"vod": "9000000001", "range_end_s": 300.0000001})

    assert first.json()["options"]["range_end_s"] == 300.0
    assert (again.status_code, again.json()["job_id"]) == (200, first.json()["job_id"])


def test_a_mock_range_past_the_vod_fails_with_invalid_range(client: TestClient) -> None:
    job = _done_job(client, "9000000003", range_start_s=250.0)  # a 300 s VOD

    assert job["state"] == "failed"
    assert job["error"]["code"] == "invalid_range"
    assert job["progress"]["stage"] == "resolving_vod"
    assert _done_job(client, "9000000003", range_start_s=240.0)["state"] == "done"


def test_mock_renders_estimate_their_progress_by_stage(
    tmp_path: Path, samples: SampleMedia
) -> None:
    seen: list[float | None] = []
    services: list[MockService] = []

    class Watching(_Renderer):
        def __call__(self, spec: ClipSpec, /, **kwargs: object) -> object:
            on_stage = kwargs["on_stage"]
            assert callable(on_stage)
            for stage in ("transcribing", "rendering"):
                on_stage(stage)
                (export,) = services[0]._renders.values()
                assert export.progress is not None
                seen.append(export.progress.overall_fraction)
            return super().__call__(spec, **kwargs)

    service = MockService(
        samples=samples,
        output_dir=tmp_path / "artifacts",
        step_s=0.0,
        synchronous=True,
        render=Watching(),
        auto_export_top=0,
    )
    services.append(service)
    with TestClient(create_app(service)) as client:
        job = _done_job(client)
        client.post(f"{API}/exports", json=_export(job["job_id"], captions=True))

    assert seen == [0.333, 0.667]


def test_export_reuse_ignores_the_caption_style_without_captions(client: TestClient) -> None:
    job = _done_job(client)

    plain = client.post(f"{API}/exports", json=_export(job["job_id"], captions=False))
    styled = client.post(
        f"{API}/exports", json=_export(job["job_id"], captions=False, caption_style="bold")
    )
    captioned = client.post(
        f"{API}/exports", json=_export(job["job_id"], captions=True, caption_style="bold")
    )
    other_style = client.post(
        f"{API}/exports", json=_export(job["job_id"], captions=True, caption_style="boxed")
    )

    assert (styled.status_code, styled.json()["export_id"]) == (200, plain.json()["export_id"])
    # A reused render returns the style it was made with, not the request's (§ 6.6).
    assert styled.json()["caption_style"] is None
    assert (captioned.status_code, other_style.status_code) == (201, 201)


def test_highlights_reuse_ignores_the_caption_style_without_captions(client: TestClient) -> None:
    job = _done_job(client)
    body = {"job_id": job["job_id"], "captions": False}

    plain = client.post(f"{API}/highlights", json=body)
    styled = client.post(f"{API}/highlights", json={**body, "caption_style": "karaoke"})
    captioned = client.post(
        f"{API}/highlights", json={**body, "captions": True, "caption_style": "karaoke"}
    )
    other_style = client.post(
        f"{API}/highlights", json={**body, "captions": True, "caption_style": "boxed"}
    )

    assert (styled.status_code, styled.json()["highlights_id"]) == (
        200,
        plain.json()["highlights_id"],
    )
    assert styled.json()["caption_style"] is None  # the reused render's own style (§ 6.6)
    assert (captioned.status_code, other_style.status_code) == (201, 201)


def test_captioned_renders_without_a_style_are_reused_as_classic(
    make: Callable[..., TestClient],
) -> None:
    # Renders made before #261 stored no caption style; they were classic, so after a restart
    # a request for classic (or null) gets them, and any other style renders anew.
    client = make()
    job = _done_job(client)
    export = client.post(f"{API}/exports", json=_export(job["job_id"], captions=True))
    reel = client.post(f"{API}/highlights", json={"job_id": job["job_id"], "captions": True})
    assert (export.status_code, reel.status_code) == (201, 201)

    restarted = make()
    for style in (None, "classic"):
        again = restarted.post(
            f"{API}/exports", json=_export(job["job_id"], captions=True, caption_style=style)
        )
        reel_again = restarted.post(
            f"{API}/highlights",
            json={"job_id": job["job_id"], "captions": True, "caption_style": style},
        )
        assert (again.status_code, again.json()["export_id"]) == (
            200,
            export.json()["export_id"],
        )
        assert (reel_again.status_code, reel_again.json()["highlights_id"]) == (
            200,
            reel.json()["highlights_id"],
        )
    bold = restarted.post(
        f"{API}/exports", json=_export(job["job_id"], captions=True, caption_style="bold")
    )
    bold_reel = restarted.post(
        f"{API}/highlights",
        json={"job_id": job["job_id"], "captions": True, "caption_style": "bold"},
    )
    assert (bold.status_code, bold_reel.status_code) == (201, 201)


def test_a_classic_render_is_reused_for_a_null_request(client: TestClient) -> None:
    job = _done_job(client)

    classic = client.post(
        f"{API}/exports", json=_export(job["job_id"], captions=True, caption_style="classic")
    )
    null = client.post(f"{API}/exports", json=_export(job["job_id"], captions=True))
    reel = client.post(
        f"{API}/highlights",
        json={"job_id": job["job_id"], "captions": True, "caption_style": "classic"},
    )
    reel_null = client.post(f"{API}/highlights", json={"job_id": job["job_id"], "captions": True})

    assert (null.status_code, null.json()["export_id"]) == (200, classic.json()["export_id"])
    assert (reel_null.status_code, reel_null.json()["highlights_id"]) == (
        200,
        reel.json()["highlights_id"],
    )
    # A reused render returns the style it was made with, not the request's null (§ 6.6).
    assert null.json()["caption_style"] == reel_null.json()["caption_style"] == "classic"


def test_profile_names_are_limited_after_trimming(client: TestClient) -> None:
    body = _profiles_body(client)
    body["profiles"][0]["name"] = "   " + "x" * 40 + "   "

    saved = client.put(f"{API}/profiles", json=body)

    assert saved.status_code == 200
    assert saved.json()["profiles"][0]["name"] == "x" * 40


def test_a_detected_facecam_is_clamped_into_the_frame() -> None:
    region = FrameRegion.clamped(-0.01, 0.7, 0.02, 0.4)

    assert (region.x, region.y, region.w) == (0.0, 0.7, 0.01)
    assert region.h == pytest.approx(0.3)
    assert FrameRegion.clamped(float("nan"), 0.0, 0.5, 0.5).x == 0.0


@pytest.mark.parametrize("value", ["nan", "inf", "-inf"])
def test_a_timeline_bound_that_isnt_finite_is_an_invalid_request(
    client: TestClient, value: str
) -> None:
    job = _done_job(client)

    response = client.get(
        f"{API}/jobs/{job['job_id']}/candidates/c001/timeline", params={"start_s": value}
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_request"


def test_channel_vods_report_active_jobs_and_prefill_queued_jobs(
    make: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    started = threading.Event()
    release = threading.Event()

    def hold(self: MockService) -> None:
        del self
        started.set()
        release.wait(timeout=10)

    monkeypatch.setattr(MockService, "_sleep", hold)
    client = make(step_s=0.01, synchronous=False)
    try:
        running = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()
        assert started.wait(timeout=5)
        listing = client.get(f"{API}/channels/vods", params={"channel": "user_001"}).json()
        by_id = {vod["video_id"]: vod for vod in listing["vods"]}
        assert by_id["9000000001"]["active_job_id"] == running["job_id"]
        assert by_id["9000000003"]["active_job_id"] is None
    finally:
        release.set()


def test_pipeline_channel_listing_remembers_its_vods(
    pipeline: Callable[..., TestClient],
) -> None:
    client = pipeline(
        helix_factory=lambda: _fake_helix(
            httpx.Response(200, json=_fixture("helix_users.json")),
            httpx.Response(200, json={"data": []}),
            httpx.Response(200, json=_fixture("helix_videos_archive_page1.json")),
            httpx.Response(200, json=_fixture("helix_videos_archive_page2.json")),
        )
    )
    listing = client.get(f"{API}/channels/vods", params={"channel": "user_001"}).json()
    first = listing["vods"][0]

    job = client.post(f"{API}/jobs", json={"vod": first["video_id"]}).json()
    (summary,) = client.post(f"{API}/jobs/status", json={"job_ids": [job["job_id"]]}).json()

    assert first["active_job_id"] is None
    assert summary["broadcaster_login"] == "user_001"
    assert summary["profile_image_url"] == "https://example.invalid/profile.png"
    assert summary["thumbnail_url"] == first["thumbnail_url"]


def test_a_failed_recording_check_does_not_fail_the_lookup(
    pipeline: Callable[..., TestClient],
) -> None:
    client = pipeline(
        helix_factory=lambda: _fake_helix(
            _videos(),
            httpx.Response(400, json={"error": "Bad Request", "status": 400, "message": "x"}),
            httpx.Response(200, json=_fixture("helix_users.json")),
        )
    )

    response = client.get(f"{API}/vods/lookup", params={"vod": "9100000001"})

    assert response.status_code == 200
    assert response.json()["video_id"] == "9100000001"


def test_a_vod_that_is_still_recording_is_unsupported(
    pipeline: Callable[..., TestClient], client: TestClient
) -> None:
    live = pipeline(
        helix_factory=lambda: _fake_helix(
            _videos(),
            httpx.Response(200, json={"data": [{"id": "9200000001", "type": "live"}]}),
        )
    )

    response = live.get(f"{API}/vods/lookup", params={"vod": "9100000001"})
    mocked = client.get(f"{API}/vods/lookup", params={"vod": "9000000093"})

    for answer in (response, mocked):
        assert answer.status_code == 422
        assert answer.json()["error"]["code"] == "vod_unsupported"
        assert answer.json()["error"]["details"] == {"reason": "live"}
