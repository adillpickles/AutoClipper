"""Tests for the UI and clip-quality pass's API fields (#302, #287).

Caption options on jobs, exports, highlights videos and profiles; a done job's automatic render
progress; a job's VOD thumbnail without a lookup; the VOD lookup's earlier-job fields; deleting a
Library row; and the audio download's measured stage fraction.
"""

import json
import re
import sqlite3
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from autoclipper.analysis import AnalysisResult, AnalysisWarning
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.store import LEGACY_PLACEMENT_MARK, JobStore
from autoclipper.config import TwitchCredentials
from autoclipper.export.captions import CaptionOptions as RenderCaptionOptions
from autoclipper.export.clip import ClipSpec
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.twitch_api import Broadcaster, HelixClient, RetryPolicy
from autoclipper.ingest.vod import IngestTools

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
FIXTURES = Path(__file__).parent.parent / "ingest" / "fixtures"
ZERO_RETRY = RetryPolicy(
    max_rate_limit_retries=0, max_transient_retries=0, backoff_base_s=0.0, backoff_max_s=0.0
)
OPTIONS = {"text_color": "#00ff7f", "stroke_color": "#000000", "highlight_color": "#FFd700"}
STORED_OPTIONS = {
    "text_color": "#00FF7F",
    "stroke_color": "#000000",
    "highlight_color": "#FFD700",
    "placement": None,
    "placement_y": None,
}
CLIP = {"candidate_id": "c001", "start_s": 118.0, "end_s": 148.0, "layout": "center_crop"}


# --- Fixtures ----------------------------------------------------------------------------------


def _render(spec: ClipSpec, /, **_: object) -> object:
    spec.output.parent.mkdir(parents=True, exist_ok=True)
    spec.output.write_bytes(b"clip")
    return None


def _highlights(request: HighlightsRequest, /, **_: object) -> HighlightsResult:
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


def _unused_fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


type Make = Callable[..., tuple[TestClient, MockService]]


@pytest.fixture
def make(tmp_path: Path) -> Iterator[Make]:
    preview = tmp_path / "samples" / "preview.mp4"
    preview.parent.mkdir()
    preview.write_bytes(b"preview.mp4" * 100)
    clients: list[TestClient] = []

    def build(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": SampleMedia(preview),
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": _render,
            "highlights_render": _highlights,
            "auto_export_top": 0,
            "captions_supported": True,
        }
        options.update(kwargs)
        helix_factory = options.pop("helix_factory", None)
        service = MockService(**options)  # type: ignore[arg-type]
        client = TestClient(
            create_app(service, helix_factory=helix_factory),  # type: ignore[arg-type]
            raise_server_exceptions=False,
        )
        client.__enter__()
        clients.append(client)
        return client, service

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def _restart(client: TestClient) -> None:
    client.__exit__(None, None, None)


class FakeAnalysis:
    """Stands in for `analyze_vod`: drives the stage callbacks, returns a scenario result."""

    def __init__(self, *, audio_fractions: Sequence[float] = ()) -> None:
        self.audio_fractions = audio_fractions
        self.service: MockService | None = None
        self.seen: list[dict[str, Any]] = []

    def __call__(
        self,
        video_id: str,
        *,
        on_stage: Callable[[str], None],
        on_stage_fraction: Callable[[str, float], None],
        on_broadcaster: Callable[[Broadcaster], None],
        on_warnings: Callable[[Sequence[AnalysisWarning]], None],
        **options: object,
    ) -> AnalysisResult:
        del on_broadcaster, on_warnings, options
        on_stage("resolving_vod")
        on_stage("fetching_clips")
        on_stage_fraction("downloading_audio", 0.5)  # not the current stage: ignored
        self._look()
        on_stage("downloading_chat")
        on_stage("downloading_audio")
        for fraction in self.audio_fractions:
            on_stage_fraction("downloading_audio", fraction)
            self._look()
        on_stage("computing_features")
        on_stage("ranking")
        result = mock.scenario_for("9000000001").result
        assert result is not None
        return result.model_copy(
            update={"vod": result.vod.model_copy(update={"video_id": video_id})}
        )

    def _look(self) -> None:
        if self.service is not None:
            (job,) = self.service.list_jobs().items
            assert job.progress is not None
            self.seen.append(job.progress.model_dump())


def _pipeline(make: Make, tmp_path: Path, **kwargs: object) -> tuple[TestClient, MockService]:
    options: dict[str, object] = {
        "job_runner": "pipeline",
        "data_dir": tmp_path / "data",
        "artifacts_dir": tmp_path / "artifacts",
        "lexicon": load_lexicon(LEXICON_PATH),
        "tools_for": IngestTools,
        "analyze": FakeAnalysis(),
        "segment_fetcher": _unused_fetcher,
    }
    options.update(kwargs)
    return make(**options)


def _fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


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


def _lookup_helix() -> HelixClient:
    return _fake_helix(
        httpx.Response(200, json=_fixture("helix_videos_by_id.json")),
        httpx.Response(200, json={"data": []}),  # Get Streams: not live
        httpx.Response(200, json=_fixture("helix_users.json")),
    )


def _job(client: TestClient, vod: str = "9000000001", **fields: object) -> dict[str, Any]:
    response = client.post(f"{API}/jobs", json={"vod": vod, **fields})
    assert response.status_code in (200, 201), response.text
    return client.get(f"{API}/jobs/{response.json()['job_id']}").json()


def _summary(client: TestClient, job_id: str) -> dict[str, Any]:
    (summary,) = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()
    return summary


# --- Caption options ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("options", "field"),
    [
        ({"text_color": "red"}, "caption_options.text_color"),
        ({"stroke_color": "#12345"}, "caption_options.stroke_color"),
        ({"highlight_color": "#GGGGGG"}, "caption_options.highlight_color"),
        ({"placement": "middle"}, "caption_options.placement"),
        ({"font": "serif"}, "caption_options.font"),
    ],
)
def test_a_bad_caption_option_is_a_422_naming_the_field(
    make: Make, options: dict[str, object], field: str
) -> None:
    client, _ = make()
    job = _job(client)

    requests = (
        ("jobs", {"vod": "9000000002", "caption_options": options}),
        (
            "exports",
            {"job_id": job["job_id"], **CLIP, "captions": True, "caption_options": options},
        ),
        ("highlights", {"job_id": job["job_id"], "captions": True, "caption_options": options}),
    )
    for path, body in requests:
        response = client.post(f"{API}/{path}", json=body)
        assert response.status_code == 422, path
        error = response.json()["error"]
        assert (error["code"], error["details"]["fields"]) == ("invalid_request", [field]), path


def test_job_caption_options_are_upper_cased_echoed_and_kept_after_a_restart(make: Make) -> None:
    client, _ = make()
    job = _job(client, caption_options={**OPTIONS, "placement": "top"})
    plain = _job(client, "9000000002", caption_options={})  # changes nothing: null

    expected = {**STORED_OPTIONS, "placement": "top"}
    assert job["options"]["caption_options"] == expected
    assert plain["options"]["caption_options"] is None
    assert _summary(client, job["job_id"])["options"]["caption_options"] == expected
    _restart(client)
    again, _ = make()
    assert again.get(f"{API}/jobs/{job['job_id']}").json()["options"]["caption_options"] == expected
    # Caption options are an output option: they never stop a reuse, and the job keeps its own.
    reused = again.post(f"{API}/jobs", json={"vod": "9000000001", "caption_options": None})
    assert reused.status_code == 200
    assert reused.json()["options"]["caption_options"] == expected


def test_export_caption_options_are_echoed_kept_and_part_of_reuse(make: Make) -> None:
    client, _ = make()
    job_id = _job(client)["job_id"]
    body = {"job_id": job_id, **CLIP, "captions": True, "caption_options": OPTIONS}

    created = client.post(f"{API}/exports", json=body)
    same = client.post(f"{API}/exports", json=body)
    other = client.post(f"{API}/exports", json={**body, "caption_options": {"placement": "center"}})
    plain = client.post(f"{API}/exports", json={**body, "caption_options": None})

    assert created.status_code == 201
    assert created.json()["caption_options"] == STORED_OPTIONS
    assert (same.status_code, same.json()["export_id"]) == (200, created.json()["export_id"])
    assert other.status_code == 201
    assert plain.status_code == 201
    assert plain.json()["caption_options"] is None
    # Without captions the options don't matter, like the style (§ 6.6).
    off = {**body, "captions": False}
    first_off = client.post(f"{API}/exports", json=off)
    second_off = client.post(f"{API}/exports", json={**off, "caption_options": None})
    assert first_off.status_code == 201
    assert (second_off.status_code, second_off.json()["export_id"]) == (
        200,
        first_off.json()["export_id"],
    )
    _restart(client)
    again, _ = make()
    export_id = created.json()["export_id"]
    assert again.get(f"{API}/exports/{export_id}").json()["caption_options"] == STORED_OPTIONS
    assert again.post(f"{API}/exports", json=body).json()["export_id"] == export_id


def test_highlights_caption_options_are_echoed_kept_and_part_of_reuse(make: Make) -> None:
    client, _ = make()
    job_id = _job(client)["job_id"]
    body = {"job_id": job_id, "captions": True, "caption_options": OPTIONS}

    created = client.post(f"{API}/highlights", json=body)
    same = client.post(f"{API}/highlights", json=body)
    other = client.post(f"{API}/highlights", json={**body, "caption_options": None})

    assert created.status_code == 201
    assert created.json()["caption_options"] == STORED_OPTIONS
    assert (same.status_code, same.json()["highlights_id"]) == (
        200,
        created.json()["highlights_id"],
    )
    assert other.status_code == 201
    _restart(client)
    again, _ = make()
    highlights_id = created.json()["highlights_id"]
    got = again.get(f"{API}/highlights/{highlights_id}").json()
    assert got["caption_options"] == STORED_OPTIONS
    assert again.post(f"{API}/highlights", json=body).json()["highlights_id"] == highlights_id


def test_a_highlights_videos_caption_options_reach_the_renderer(make: Make) -> None:
    seen: list[HighlightsRequest] = []

    def recording(request: HighlightsRequest, /, **kwargs: object) -> HighlightsResult:
        seen.append(request)
        return _highlights(request, **kwargs)

    client, _ = make(highlights_render=recording)
    job_id = _job(client)["job_id"]

    client.post(
        f"{API}/highlights",
        json={"job_id": job_id, "captions": True, "caption_options": {"placement": "top"}},
    )
    client.post(f"{API}/highlights", json={"job_id": job_id, "captions": True})

    assert [request.caption_options for request in seen] == [
        RenderCaptionOptions(placement="top"),
        None,
    ]


def test_a_dragged_caption_height_is_validated_echoed_and_reused(make: Make) -> None:
    client, _ = make()
    job_id = _job(client)["job_id"]
    body = {"job_id": job_id, "captions": True, "caption_options": {"placement_y": 0.25}}

    created = client.post(f"{API}/highlights", json=body)
    same = client.post(f"{API}/highlights", json=body)
    moved = client.post(
        f"{API}/highlights", json={**body, "caption_options": {"placement_y": 0.75}}
    )
    bad = client.post(f"{API}/highlights", json={**body, "caption_options": {"placement_y": 1.5}})

    expected = {
        "text_color": None,
        "stroke_color": None,
        "highlight_color": None,
        "placement": None,
        "placement_y": 0.25,
    }
    assert created.status_code == 201
    assert created.json()["caption_options"] == expected
    assert (same.status_code, same.json()["highlights_id"]) == (
        200,
        created.json()["highlights_id"],
    )
    assert moved.status_code == 201
    assert moved.json()["captions"] is True
    assert bad.status_code == 422
    assert bad.json()["error"]["details"]["fields"] == ["caption_options.placement_y"]


def test_a_dragged_caption_height_reaches_the_renderer(make: Make) -> None:
    seen: list[HighlightsRequest] = []

    def recording(request: HighlightsRequest, /, **kwargs: object) -> HighlightsResult:
        seen.append(request)
        return _highlights(request, **kwargs)

    client, _ = make(highlights_render=recording)
    job_id = _job(client)["job_id"]

    client.post(
        f"{API}/highlights",
        json={"job_id": job_id, "captions": True, "caption_options": {"placement_y": 0.3}},
    )

    assert [request.caption_options for request in seen] == [RenderCaptionOptions(placement_y=0.3)]


def test_captioned_highlights_with_the_old_default_height_are_rendered_again(make: Make) -> None:
    client, service = make()
    job_id = _job(client)["job_id"]
    default = {"job_id": job_id, "captions": True}

    first = client.post(f"{API}/highlights", json=default)
    assert first.status_code == 201
    renders = service._renders  # pyright: ignore[reportPrivateUsage]
    renders[first.json()["highlights_id"]].layout_key = None
    again = client.post(f"{API}/highlights", json=default)
    assert again.status_code == 201
    assert again.json()["highlights_id"] != first.json()["highlights_id"]

    # An explicit placement renders as it did before, so that render is still reused.
    placed = {"job_id": job_id, "captions": True, "caption_options": {"placement": "top"}}
    old = client.post(f"{API}/highlights", json=placed)
    assert old.status_code == 201
    renders[old.json()["highlights_id"]].layout_key = None
    reused = client.post(f"{API}/highlights", json=placed)
    assert reused.status_code == 200
    assert reused.json()["highlights_id"] == old.json()["highlights_id"]


def test_profiles_carry_caption_options_and_the_builtins_have_none(make: Make) -> None:
    client, _ = make()
    body = client.get(f"{API}/profiles").json()
    assert [p["caption_options"] for p in body["profiles"]] == [None, None, None]
    custom = {
        "profile_id": "green",
        "name": "Green captions",
        "caption_style": "karaoke",
        "caption_options": {**OPTIONS, "placement": "center"},
    }
    profiles = [*body["profiles"], custom]

    bad = client.put(
        f"{API}/profiles",
        json={
            "profiles": [*body["profiles"], {**custom, "caption_options": {"text_color": "green"}}],
            "default_profile_id": "clips",
        },
    )
    saved = client.put(
        f"{API}/profiles", json={"profiles": profiles, "default_profile_id": "green"}
    )

    assert bad.status_code == 422
    assert bad.json()["error"]["details"]["fields"] == ["profiles.3.caption_options.text_color"]
    assert saved.status_code == 200
    expected = {**STORED_OPTIONS, "placement": "center"}
    assert saved.json()["profiles"][3]["caption_options"] == expected
    _restart(client)
    again, _ = make()
    assert again.get(f"{API}/profiles").json()["profiles"][3]["caption_options"] == expected


def test_automatic_renders_follow_the_jobs_caption_options(make: Make) -> None:
    client, _ = make(auto_export_top=2)
    job = _job(
        client,
        outputs={"clips": True, "highlights": True},
        caption_options={"placement": "top"},
    )
    summary = _summary(client, job["job_id"])
    renders = [*summary["exports"], *summary["highlights"]]
    assert len(renders) == 3

    for render in summary["exports"]:
        export = client.get(f"{API}/exports/{render['render_id']}").json()
        assert export["caption_options"]["placement"] == "top"
    (reel,) = summary["highlights"]
    assert client.get(f"{API}/highlights/{reel['render_id']}").json()["caption_options"] == {
        "text_color": None,
        "stroke_color": None,
        "highlight_color": None,
        "placement": "top",
        "placement_y": None,
    }
    # The results page's default request with the job's options gets the automatic render back.
    first = client.get(f"{API}/exports/{summary['exports'][-1]['render_id']}").json()
    request = {
        key: first[key]
        for key in ("job_id", "candidate_id", "start_s", "end_s", "layout", "captions")
    }
    reuse = client.post(f"{API}/exports", json={**request, "caption_options": {"placement": "top"}})
    assert (reuse.status_code, reuse.json()["export_id"]) == (200, first["export_id"])


def test_automatic_renders_without_captions_carry_no_caption_options(make: Make) -> None:
    client, _ = make(auto_export_top=1)
    job = _job(client, captions=False, caption_options={"placement": "top"})

    (render,) = _summary(client, job["job_id"])["exports"]
    export = client.get(f"{API}/exports/{render['render_id']}").json()
    assert (export["captions"], export["caption_options"]) == (False, None)


def test_null_caption_options_are_left_out_of_saved_rows(make: Make, tmp_path: Path) -> None:
    """So a build from before #302 can still read the rows it knows (its models are strict)."""
    client, _ = make()
    plain = _job(client)["job_id"]
    styled = _job(client, "9000000002", caption_options={"placement": "center"})["job_id"]
    export = client.post(
        f"{API}/exports", json={"job_id": plain, **CLIP, "captions": False}
    ).json()["export_id"]

    with sqlite3.connect(tmp_path / "artifacts" / "library-mock.db") as conn:
        options = dict(conn.execute("SELECT job_id, options_json FROM jobs").fetchall())
        (request,) = conn.execute(
            "SELECT request_json FROM renders WHERE render_id = ?", (export,)
        ).fetchone()
    assert "caption_options" not in json.loads(options[plain])
    assert json.loads(options[styled])["caption_options"]["placement"] == "center"
    assert "caption_options" not in json.loads(request)


# --- The `bottom` placement, dropped in #353 -------------------------------------------------


def _saved_before_353(db: Path) -> None:
    """Make every saved ``center`` placement ``bottom``, as a build before #353 could save it."""
    columns = (
        ("jobs", "job_id", "options_json"),
        ("renders", "render_id", "request_json"),
        ("renders", "render_id", "caption_options_json"),
        ("settings", "key", "value"),
    )
    with sqlite3.connect(db) as conn:
        for table, key, column in columns:
            rows = conn.execute(f"SELECT {key}, {column} FROM {table}").fetchall()
            for row_key, value in rows:
                if value is None:
                    continue
                legacy = re.sub(r'"placement":\s*"center"', '"placement": "bottom"', value)
                conn.execute(
                    f"UPDATE {table} SET {column} = ? WHERE {key} = ?",
                    (legacy, row_key),
                )


def test_a_bottom_placement_is_the_style_s_own_place(make: Make) -> None:
    client, _ = make()
    job = _job(client, caption_options={"placement": "bottom"})
    body = {"job_id": job["job_id"], **CLIP, "captions": True}

    styled = client.post(
        f"{API}/exports", json={**body, "caption_options": {**OPTIONS, "placement": "bottom"}}
    )
    plain = client.post(f"{API}/exports", json=body)
    bottom = client.post(
        f"{API}/exports", json={**body, "caption_options": {"placement": "bottom"}}
    )

    assert job["options"]["caption_options"] is None
    assert (styled.status_code, styled.json()["caption_options"]) == (201, STORED_OPTIONS)
    # The same request as the style's own look, so it gets that render.
    assert (bottom.status_code, bottom.json()["export_id"]) == (200, plain.json()["export_id"])
    assert bottom.json()["caption_options"] is None


def test_settings_saved_with_bottom_still_load(make: Make, tmp_path: Path) -> None:
    client, _ = make()
    builtins = client.get(f"{API}/profiles").json()["profiles"]
    custom = {
        "profile_id": "low",
        "name": "Low captions",
        "caption_style": "minimal",
        "caption_options": {**OPTIONS, "placement": "center"},
    }
    saved = client.put(
        f"{API}/profiles", json={"profiles": [*builtins, custom], "default_profile_id": "low"}
    )
    job_id = _job(client, caption_options={"placement": "center"})["job_id"]
    assert saved.status_code == 200
    _restart(client)
    _saved_before_353(tmp_path / "artifacts" / "library-mock.db")

    again, _ = make()
    profiles = again.get(f"{API}/profiles").json()

    # Kept, not swapped for the built-ins as unreadable, with Default's placement.
    assert profiles["default_profile_id"] == "low"
    assert profiles["profiles"][3]["caption_options"] == STORED_OPTIONS
    assert again.get(f"{API}/jobs/{job_id}").json()["options"]["caption_options"] is None


def test_a_render_made_with_bottom_is_not_reused_for_the_style_s_own_place(
    make: Make, tmp_path: Path
) -> None:
    """It doesn't look like Default on every style and layout, so the download would differ."""
    db = tmp_path / "artifacts" / "library-mock.db"
    client, _ = make()
    job_id = _job(client)["job_id"]
    # The same colours, so only the placement tells the renders apart.
    clip = {"job_id": job_id, **CLIP, "captions": True, "caption_options": OPTIONS}
    video = {"job_id": job_id, "captions": True, "caption_options": OPTIONS}
    center = {"caption_options": {**OPTIONS, "placement": "center"}}
    old_clip = client.post(f"{API}/exports", json={**clip, **center}).json()["export_id"]
    old_video = client.post(f"{API}/highlights", json={**video, **center}).json()["highlights_id"]
    # Without captions the options never counted, so this one stays reusable.
    off = {**clip, "captions": False}
    old_off = client.post(f"{API}/exports", json={**off, **center}).json()["export_id"]
    _restart(client)
    _saved_before_353(db)

    again, _ = make()
    # Still listed, its placement read as the style's own...
    assert again.get(f"{API}/exports/{old_clip}").json()["caption_options"] == STORED_OPTIONS
    assert again.get(f"{API}/highlights/{old_video}").json()["caption_options"] == STORED_OPTIONS
    # ...but a request for that look renders anew, and then reuses the new render.
    new_clip = again.post(f"{API}/exports", json=clip)
    new_video = again.post(f"{API}/highlights", json=video)
    assert new_clip.status_code == 201
    assert new_video.status_code == 201
    assert again.post(f"{API}/exports", json=off).json()["export_id"] == old_off
    assert (
        again.post(f"{API}/exports", json=clip).json()["export_id"] == new_clip.json()["export_id"]
    )
    assert (
        again.post(f"{API}/highlights", json=video).json()["highlights_id"]
        == new_video.json()["highlights_id"]
    )
    _restart(again)

    # Saved again (its options now without `bottom`), it keeps its mark.
    store = JobStore(db)
    try:
        _, renders = store.load_all()
        old = {r.render_id: r for r in renders if r.render_id in (old_clip, old_video)}
        assert all((r.layout_key or "").endswith(LEGACY_PLACEMENT_MARK) for r in old.values())
        for record in old.values():
            store.upsert_render(record)
        _, renders = store.load_all()
    finally:
        store.close()
    reloaded = [r for r in renders if r.render_id in old]
    assert [r.layout_key == old[r.render_id].layout_key for r in reloaded] == [True, True]
    third, _ = make()
    assert (
        third.post(f"{API}/exports", json=clip).json()["export_id"] == new_clip.json()["export_id"]
    )


def test_health_says_whether_renders_apply_caption_options(make: Make, tmp_path: Path) -> None:
    mock_client, _ = make()
    pipeline_client, _ = _pipeline(make, tmp_path, store_path=tmp_path / "pipeline.db")

    # Both runners render them in clip exports (#313) and highlights videos (#305).
    assert mock_client.get(f"{API}/health").json()["caption_options"] is True
    assert pipeline_client.get(f"{API}/health").json()["caption_options"] is True


# --- A done job's automatic renders ------------------------------------------------------------


def test_a_done_job_counts_its_automatic_renders(make: Make) -> None:
    client, _ = make(auto_export_top=2)
    job = _job(client, outputs={"clips": True, "highlights": True})

    assert job["automatic_renders"] == {"total": 3, "done": 3, "failed": 0, "queuing": False}
    summary = _summary(client, job["job_id"])
    assert summary["automatic_renders"] == job["automatic_renders"]
    assert all(r["automatic"] for r in [*summary["exports"], *summary["highlights"]])
    # A render the user asks for isn't one of the job's own.
    user = client.post(
        f"{API}/exports",
        json={"job_id": job["job_id"], **CLIP, "start_s": 120.0, "captions": False},
    )
    assert user.status_code == 201
    summary = _summary(client, job["job_id"])
    (mine,) = [r for r in summary["exports"] if r["render_id"] == user.json()["export_id"]]
    assert mine["automatic"] is False
    assert summary["automatic_renders"]["total"] == 3


def test_automatic_renders_are_null_until_done_and_queuing_while_they_are_queued(
    make: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[dict[str, Any] | None] = []
    queue_outputs = MockService._queue_automatic_outputs  # pyright: ignore[reportPrivateUsage]
    run_job = MockService._run_job  # pyright: ignore[reportPrivateUsage]
    hold = [True]

    def watching(self: MockService, job_id: str, **kwargs: bool | None) -> None:
        progress = self.get_job(job_id).automatic_renders
        seen.append(None if progress is None else progress.model_dump())
        queue_outputs(self, job_id, **kwargs)

    def held(self: MockService, job_id: str) -> None:
        if not hold[0]:
            run_job(self, job_id)

    monkeypatch.setattr(MockService, "_queue_automatic_outputs", watching)
    monkeypatch.setattr(MockService, "_run_job", held)
    client, _ = make(auto_export_top=1)
    queued = client.post(f"{API}/jobs", json={"vod": "9000000002"}).json()
    assert queued["state"] == "queued"
    assert queued["automatic_renders"] is None

    hold[0] = False
    job = _job(client)

    assert seen == [{"total": 0, "done": 0, "failed": 0, "queuing": True}]
    assert job["automatic_renders"] == {"total": 1, "done": 1, "failed": 0, "queuing": False}


# --- The VOD's thumbnail -----------------------------------------------------------------------


def test_a_lookup_gives_earlier_jobs_of_the_vod_their_thumbnail(make: Make, tmp_path: Path) -> None:
    client, _ = _pipeline(make, tmp_path, helix_factory=_lookup_helix)
    old = _job(client, "9100000001")
    assert _summary(client, old["job_id"])["thumbnail_url"] is None  # no lookup, no Twitch

    info = client.get(f"{API}/vods/lookup", params={"vod": "9100000001"}).json()

    summary = _summary(client, old["job_id"])
    assert summary["thumbnail_url"] == info["thumbnail_url"] is not None
    assert summary["profile_image_url"] == info["profile_image_url"]
    reused = client.post(f"{API}/jobs", json={"vod": "9100000001"})
    assert (reused.status_code, reused.json()["job_id"]) == (200, old["job_id"])


def test_a_pipeline_job_without_a_lookup_gets_its_thumbnail_from_twitch(
    make: Make, tmp_path: Path
) -> None:
    def tools() -> IngestTools:
        videos = _fixture("helix_videos_by_id.json")
        return IngestTools(helix=_fake_helix(httpx.Response(200, json=videos)))

    client, _ = _pipeline(make, tmp_path, tools_for=tools)

    job = _job(client, "9100000001")

    summary = _summary(client, job["job_id"])
    assert summary["thumbnail_url"] == "https://example.invalid/thumb-320x180.jpg"
    assert summary["duration_s"] is not None


def test_a_reanalysis_after_a_restart_keeps_what_the_earlier_job_knew(
    make: Make, tmp_path: Path
) -> None:
    client, service = _pipeline(make, tmp_path, helix_factory=_lookup_helix)
    client.get(f"{API}/vods/lookup", params={"vod": "9100000001"})
    first = _summary(client, _job(client, "9100000001")["job_id"])
    assert first["thumbnail_url"] is not None

    # A restarted server remembers its jobs, not its lookups. No Twitch here either, as for a
    # YouTube video.
    service._vod_infos.clear()  # pyright: ignore[reportPrivateUsage]
    again = client.post(f"{API}/jobs/{first['job_id']}/reanalyze")

    assert again.status_code == 201
    second = _summary(client, again.json()["job_id"])
    assert second["job_id"] != first["job_id"]
    for name in ("title", "duration_s", "thumbnail_url", "profile_image_url", "broadcaster_login"):
        assert second[name] == first[name]


def test_a_failed_twitch_call_leaves_the_job_to_its_analysis(make: Make, tmp_path: Path) -> None:
    def tools() -> IngestTools:
        return IngestTools(helix=_fake_helix(httpx.Response(500, json={})))

    client, _ = _pipeline(make, tmp_path, tools_for=tools)

    job = _job(client, "9100000001")

    assert job["state"] == "done"
    assert _summary(client, job["job_id"])["thumbnail_url"] is None


# --- The VOD lookup's earlier jobs ---------------------------------------------------------------


def test_the_lookup_names_the_vods_finished_and_running_jobs(
    make: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = make()
    before = client.get(f"{API}/vods/lookup", params={"vod": "9000000001"}).json()
    assert (before["existing_job_id"], before["existing_job_finished_at"]) == (None, None)
    assert before["active_job_id"] is None

    done = _job(client)
    monkeypatch.setattr(MockService, "_run_job", lambda self, job_id: None)
    running = client.post(f"{API}/jobs", json={"vod": "9000000001", "clip_length": "long"})
    assert running.json()["state"] == "queued"

    after = client.get(f"{API}/vods/lookup", params={"vod": "9000000001"}).json()
    assert after["existing_job_id"] == done["job_id"]
    assert after["existing_job_finished_at"] == done["finished_at"]
    assert after["active_job_id"] == running.json()["job_id"]


# --- Deleting --------------------------------------------------------------------------------


def test_deleting_the_last_job_of_a_vod_removes_its_saved_analysis(
    make: Make, tmp_path: Path
) -> None:
    client, _ = _pipeline(make, tmp_path)
    whole = _job(client, "9000000001")
    ranged = _job(client, "9000000001", range_end_s=120.0)
    # What `analyze_vod` writes next to each job's own copy, and the channel list reads.
    saved = tmp_path / "artifacts" / "analysis" / "9000000001.json"
    saved.write_text("{}", encoding="utf-8")

    assert client.delete(f"{API}/jobs/{whole['job_id']}").status_code == 200
    assert saved.is_file()  # another analysis of the VOD is left
    assert client.delete(f"{API}/jobs/{ranged['job_id']}").status_code == 200
    assert not saved.exists()
    fresh = client.post(f"{API}/jobs", json={"vod": "9000000001"})
    assert fresh.status_code == 201  # a new analysis, not an old one


def test_a_row_with_a_running_analysis_is_not_deleted(
    make: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = make()
    done = _job(client)
    monkeypatch.setattr(MockService, "_run_job", lambda self, job_id: None)
    again = client.post(f"{API}/jobs", json={"vod": "9000000001", "reanalyze": True}).json()
    assert again["state"] == "queued"

    response = client.delete(f"{API}/jobs/{done['job_id']}")

    assert (response.status_code, response.json()["error"]["code"]) == (409, "job_in_progress")
    assert client.get(f"{API}/jobs/{done['job_id']}").status_code == 200


# --- The audio download's progress -------------------------------------------------------------


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        self.now += 1.0
        return self.now


def test_a_pipeline_job_reports_the_audio_downloads_fraction(make: Make, tmp_path: Path) -> None:
    analysis = FakeAnalysis(audio_fractions=(0.1, 0.4, 0.4, 0.71))
    client, service = _pipeline(make, tmp_path, analyze=analysis, monotonic=_Clock())
    analysis.service = service
    service.remember_vod_info(
        mock.vod_lookup_for("9000000001", existing_job_id=None).info  # type: ignore[arg-type]
    )

    job = _job(client)

    assert job["state"] == "done"
    early, *audio = analysis.seen
    assert early["stage"] == "fetching_clips"
    assert early["stage_fraction"] is None  # another stage's fraction is ignored
    assert [p["stage"] for p in audio] == ["downloading_audio"] * 4
    assert [p["stage_fraction"] for p in audio] == [0.1, 0.4, 0.4, 0.71]
    fractions = [p["overall_fraction"] for p in audio]
    assert all(f is not None for f in fractions)
    assert fractions == sorted(fractions)
    assert all(p["eta_s"] is not None for p in audio)


def test_a_stage_fraction_for_a_job_thats_gone_is_dropped(make: Make, tmp_path: Path) -> None:
    analysis = FakeAnalysis(audio_fractions=(0.5,))
    client, service = _pipeline(make, tmp_path, analyze=analysis)

    def vanish(*_: object) -> None:
        service._jobs.clear()  # pyright: ignore[reportPrivateUsage]

    analysis._look = vanish  # type: ignore[method-assign]
    response = client.post(f"{API}/jobs", json={"vod": "9000000001"})

    assert response.status_code == 201


def test_deleting_two_rows_of_a_vod_at_once_removes_its_saved_analysis(
    make: Make, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each delete counts the other's jobs as gone, so the VOD's saved analysis isn't left."""
    client, service = _pipeline(make, tmp_path)
    whole = _job(client, "9000000001")
    ranged = _job(client, "9000000001", range_end_s=120.0)
    saved = tmp_path / "artifacts" / "analysis" / "9000000001.json"
    saved.write_text("{}", encoding="utf-8")
    unlink = Path.unlink
    nested: list[object] = []

    def unlink_and_delete_the_other_row(self: Path, missing_ok: bool = False) -> None:
        # While the first delete removes its files, the second row is deleted.
        if not nested and self.name == f"{whole['job_id']}.json":
            nested.append(service.delete_job(ranged["job_id"]))
        unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", unlink_and_delete_the_other_row)
    service.delete_job(whole["job_id"])

    assert len(nested) == 1
    assert not saved.exists()
    assert client.get(f"{API}/jobs").json()["items"] == []


def test_the_mock_runner_reports_made_up_audio_fractions(
    make: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, float | None]] = []

    def look(self: MockService, share: float | None = None) -> None:
        del share
        for job in self.list_jobs().items:
            if job.state == "running" and job.progress is not None:
                seen.append((job.progress.stage, job.progress.stage_fraction))

    monkeypatch.setattr(MockService, "_sleep", look)
    monkeypatch.setattr(MockService, "_sleep_part", look)
    client, _ = make()

    _job(client)

    audio = [fraction for stage, fraction in seen if stage == "downloading_audio"]
    assert audio == list(mock.MOCK_AUDIO_FRACTIONS)
    assert all(fraction is None for stage, fraction in seen if stage != "downloading_audio")
    # A scenario that fails in the audio stage keeps the § 3.6 progress, with no fraction.
    failed = _job(client, "9000000005")
    assert failed["state"] == "failed"
    assert failed["progress"]["stage"] == "downloading_audio"
    assert failed["progress"]["stage_fraction"] is None
    assert seen[-1] == ("downloading_audio", None)


def test_automatic_renders_survive_a_restart_and_are_unknown_for_older_jobs(
    make: Make, tmp_path: Path
) -> None:
    client, _ = make(auto_export_top=1)
    new = _job(client)
    old = _job(client, "9000000002")
    assert old["automatic_renders"]["total"] == 1
    _restart(client)
    # As a job and its renders saved before #302 read: nothing marked.
    with sqlite3.connect(tmp_path / "artifacts" / "library-mock.db") as conn:
        conn.execute("UPDATE jobs SET renders_tracked = NULL WHERE job_id = ?", (old["job_id"],))
        conn.execute("UPDATE renders SET automatic = NULL WHERE job_id = ?", (old["job_id"],))

    again, _ = make(auto_export_top=1)

    assert again.get(f"{API}/jobs/{new['job_id']}").json()["automatic_renders"] == {
        "total": 1,
        "done": 1,
        "failed": 0,
        "queuing": False,
    }
    # Unknown, not "nothing to render".
    assert again.get(f"{API}/jobs/{old['job_id']}").json()["automatic_renders"] is None
    assert _summary(again, old["job_id"])["automatic_renders"] is None


@pytest.mark.parametrize("video_id", ["9000000001", "9000000002", "9000000003"])
def test_the_mocks_scores_follow_the_documented_scale(video_id: str) -> None:
    """The scenario candidates' grades and display scores are what #303's scale gives."""
    from autoclipper.models.explain import (
        clip_points,
        display_score_for,
        grade_for_points,
        z_points,
    )

    result = mock.scenario_for(video_id).result
    assert result is not None
    for candidate in result.candidates:
        if candidate.grades is None:  # a candidate as saved before #303
            assert candidate.display_score is None
            continue
        strength = candidate.signal_strength
        assert strength is not None
        readings = {
            "chat": strength.chat_z,
            "audio": strength.audio_z,
            "viewer_clips": candidate.n_viewer_clips,
        }
        points: dict[str, float | None] = {}
        for family, reading in readings.items():
            grade = getattr(candidate.grades, family)
            if grade.grade is None:
                points[family] = None
                continue
            assert reading is not None
            value = (
                clip_points(int(reading)) if family == "viewer_clips" else z_points(float(reading))
            )
            points[family] = value
            assert grade.grade == grade_for_points(value), (candidate.candidate_id, family)
        assert candidate.display_score == display_score_for(points)  # type: ignore[arg-type]
        assert not any(ch.isdigit() for ch in candidate.reason or "")


# --- Saved results with chat a download lost (#304) --------------------------------------------


def _gappy_result(video_id: str) -> AnalysisResult:
    """An hour at 30 s points, chat at 2 a second except minutes 5-30, saved as zeros (#304)."""
    from autoclipper.analysis import Activity, ScorerInfo, VodSummary

    chat = tuple(0.0 if 300.0 <= i * 30.0 < 1800.0 else 2.0 for i in range(120))
    return AnalysisResult(
        generated_at=datetime(2026, 11, 28, 12, tzinfo=UTC),
        vod=VodSummary(
            video_id=video_id,
            title="Synthetic stream",
            broadcaster_id="9100000001",
            broadcaster_display_name="user_001",
            duration_s=3600.0,
            created_at=datetime(2026, 11, 27, 18, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        candidates=(),
        activity=Activity(step_s=30.0, chat=chat, loudness=None),
    )


def test_a_saved_result_with_lost_chat_loads_with_it_marked_missing(tmp_path: Path) -> None:
    from autoclipper.api.store import read_result_json, write_result_json

    path = tmp_path / "job_x.json"
    write_result_json(path, _gappy_result("9000000001"))

    loaded = read_result_json(path)

    assert loaded is not None
    assert loaded.activity is not None
    assert loaded.activity.chat is not None
    assert loaded.activity.chat[10:60] == (None,) * 50  # minutes 5-30: missing, not quiet
    assert loaded.activity.chat[:10] == (2.0,) * 10
    assert [w.code for w in loaded.warnings] == ["chat_partly_missing"]
    assert "Re-analyze" in loaded.warnings[0].message


def test_a_job_and_its_saved_result_agree_on_lost_chat_after_a_restart(
    make: Make, tmp_path: Path
) -> None:
    """Contract § 4.5: a done job's warnings are its result's, also once a load adds one."""
    from autoclipper.api.store import write_result_json

    client, _ = make()
    job = _job(client)
    assert job["warnings"] == []
    _restart(client)
    # As a result saved before #304: lost chat drawn as zeros, and no warning.
    write_result_json(
        tmp_path / "artifacts" / "analysis" / f"{job['job_id']}.json", _gappy_result("9000000001")
    )

    again, _ = make()

    codes = ["chat_partly_missing"]
    got = again.get(f"{API}/jobs/{job['job_id']}").json()
    assert [w["code"] for w in got["warnings"]] == codes
    result = again.get(f"{API}/jobs/{job['job_id']}/result").json()
    assert [w["code"] for w in result["warnings"]] == codes
    assert _summary(again, job["job_id"])["warning_count"] == 1
    # And the job's record was saved with them: a second restart agrees without loading anew.
    _restart(again)
    third, _ = make()
    assert [w["code"] for w in third.get(f"{API}/jobs/{job['job_id']}").json()["warnings"]] == (
        codes
    )


# --- The audio stage of a job with its own video file (#302) -----------------------------------


def test_a_pipeline_job_with_its_own_file_says_it_converts_the_audio(
    make: Make, tmp_path: Path
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")
    analysis = FakeAnalysis(audio_fractions=(0.5,))
    client, service = _pipeline(make, tmp_path, analyze=analysis)
    analysis.service = service

    _job(client, video_path=str(video))

    audio = [p for p in analysis.seen if p["stage"] == "downloading_audio"]
    assert audio
    assert {p["message"] for p in audio} == {mock.LOCAL_AUDIO_MESSAGE}


def test_a_link_jobs_audio_stage_says_it_downloads(make: Make, tmp_path: Path) -> None:
    analysis = FakeAnalysis(audio_fractions=(0.5,))
    client, service = _pipeline(make, tmp_path, analyze=analysis)
    analysis.service = service

    _job(client)

    audio = [p for p in analysis.seen if p["stage"] == "downloading_audio"]
    assert {p["message"] for p in audio} == {"Downloading audio"}


def test_the_mock_runner_says_a_local_file_is_converted_without_a_fraction(
    make: Make, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, str, float | None]] = []

    def look(self: MockService, share: float | None = None) -> None:
        del share
        for job in self.list_jobs().items:
            if job.state == "running" and job.progress is not None:
                progress = job.progress
                seen.append((progress.stage, progress.message, progress.stage_fraction))

    monkeypatch.setattr(MockService, "_sleep", look)
    monkeypatch.setattr(MockService, "_sleep_part", look)
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")
    client, _ = make()

    _job(client, video_path=str(video))

    audio = [entry for entry in seen if entry[0] == "downloading_audio"]
    assert audio == [("downloading_audio", mock.LOCAL_AUDIO_MESSAGE, None)]


def test_an_older_job_starts_counting_when_a_reuse_adds_outputs(make: Make, tmp_path: Path) -> None:
    client, _ = make(auto_export_top=1)
    old = _job(client)
    _restart(client)
    # As a job and its renders saved before #302 read: nothing marked.
    with sqlite3.connect(tmp_path / "artifacts" / "library-mock.db") as conn:
        conn.execute("UPDATE jobs SET renders_tracked = NULL WHERE job_id = ?", (old["job_id"],))
        conn.execute("UPDATE renders SET automatic = NULL WHERE job_id = ?", (old["job_id"],))
    again, _ = make(auto_export_top=1)
    assert again.get(f"{API}/jobs/{old['job_id']}").json()["automatic_renders"] is None

    reused = again.post(f"{API}/jobs", json={"vod": "9000000001", "outputs": {"highlights": True}})

    assert reused.status_code == 200
    # Only the highlights video it queued now counts: the older clips were never marked.
    assert again.get(f"{API}/jobs/{old['job_id']}").json()["automatic_renders"] == {
        "total": 1,
        "done": 1,
        "failed": 0,
        "queuing": False,
    }
