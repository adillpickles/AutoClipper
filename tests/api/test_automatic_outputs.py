"""Automatic outputs follow each job's options (#268, api-contract.md § 6.1a, § 3.1).

A finished job renders its top clips with its own layout, captions and caption style, and a
highlights video when it asked for one; the results page's default requests reuse them. These
run in the mock runner (`autoclipper serve --jobs mock`); the pipeline runner queues its
outputs through the same code when its analysis finishes.
"""

import dataclasses
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.export.clip import ClipSpec
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult

API = "/api/v1"
VOD = "9000000001"
SCENARIO_FOR = mock.scenario_for
# The scenario's candidates (§ 4.7), by rank, with their own bounds.
TOP = [("c001", 118.0, 148.0), ("c002", 251.5, 276.5), ("c003", 40.0, 62.0)]
STREAM_ORDER = [
    {"candidate_id": cid, "start_s": start, "end_s": end}
    for cid, start, end in sorted(TOP, key=lambda c: c[1])
]


class Renders:
    """Stands in for both renderers, logging every render in one order.

    With `gate`, the first render (of either kind) waits for `release`, so what comes after it
    stays queued and the order the workers pick shows.
    """

    def __init__(self, *, gate: bool = False) -> None:
        self.order: list[str] = []
        self.clips: list[ClipSpec] = []
        self.reels: list[HighlightsRequest] = []
        self.started = threading.Event()
        self.release = threading.Event()
        if not gate:
            self.release.set()
        self._lock = threading.Lock()

    def _wait_if_first(self) -> None:
        with self._lock:
            first = not self.started.is_set()
            self.started.set()
        if first:
            assert self.release.wait(timeout=10)

    def clip(self, spec: ClipSpec, /, **_: object) -> object:
        self._wait_if_first()
        with self._lock:
            self.clips.append(spec)
            self.order.append(spec.output.stem)
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")
        return None

    def reel(self, request: HighlightsRequest, /, **_: object) -> HighlightsResult:
        self._wait_if_first()
        with self._lock:
            self.reels.append(request)
            self.order.append(request.output.stem)
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"highlights")
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=sum(s.end_s - s.start_s for s in request.segments),
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


@pytest.fixture
def make(
    tmp_path: Path, samples: SampleMedia
) -> Iterator[Callable[..., tuple[TestClient, Renders]]]:
    clients: list[TestClient] = []

    def build(renders: Renders | None = None, **kwargs: object) -> tuple[TestClient, Renders]:
        renders = renders or Renders()
        options: dict[str, object] = {
            "samples": samples,
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": renders.clip,
            "highlights_render": renders.reel,
            "captions_supported": True,
        }
        options.update(kwargs)
        client = TestClient(create_app(MockService(**options)), raise_server_exceptions=False)  # type: ignore[arg-type]
        client.__enter__()
        clients.append(client)
        return client, renders

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def wait_until(check: Callable[[], bool], timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while not check():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


def post_job(client: TestClient, **options: object) -> dict[str, Any]:
    response = client.post(f"{API}/jobs", json={"vod": VOD, **options})
    assert response.status_code in (200, 201), response.text
    return response.json()


def finished_job(client: TestClient, **options: object) -> str:
    job_id = post_job(client, **options)["job_id"]
    wait_until(lambda: client.get(f"{API}/jobs/{job_id}").json()["state"] == "done")
    return job_id


def summary(client: TestClient, job_id: str) -> dict[str, Any]:
    return client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]


def default_export_requests(client: TestClient, job_id: str, top: int = 10) -> list[dict[str, Any]]:
    """The results page's default export requests, as § 6.1a documents them.

    From the job's `options` and `/health`: the job's layout when the candidate's export
    offers it (else `center_crop`, else `configured_region`); captions unless the job turned
    them off, when `/health` says the server can caption; the job's caption style when captions
    are on and `/health` lists it (else none); the candidate's own bounds.
    """
    health = client.get(f"{API}/health").json()
    options = client.get(f"{API}/jobs/{job_id}").json()["options"]
    captions = options["captions"] is not False and health["captions_available"]
    style = options["caption_style"]
    if not captions or style not in health["caption_styles"]:
        style = None
    result = client.get(f"{API}/jobs/{job_id}/result").json()
    bodies: list[dict[str, Any]] = []
    for candidate in result["candidates"][:top]:
        export = client.get(
            f"{API}/jobs/{job_id}/candidates/{candidate['candidate_id']}/media"
        ).json()["export"]
        if export["status"] != "available":
            continue
        layouts = export["layouts"]
        layout = (
            options["layout"]
            if options["layout"] in layouts
            else "center_crop"
            if "center_crop" in layouts
            else "configured_region"
        )
        body: dict[str, Any] = {
            "job_id": job_id,
            "candidate_id": candidate["candidate_id"],
            "start_s": candidate["start_s"],
            "end_s": candidate["end_s"],
            "layout": layout,
            "captions": captions,
        }
        if style is not None:
            body["caption_style"] = style
        bodies.append(body)
    return bodies


def default_highlights_request(client: TestClient, job_id: str, top: int = 10) -> dict[str, Any]:
    """The highlights dialog's default request (§ 6.1a): the top 10 as generated, in stream
    order, with the job's captions and caption style (`top`: the server's `auto_export_top`)."""
    clips = default_export_requests(client, job_id, top)
    body: dict[str, Any] = {
        "job_id": job_id,
        "segments": [
            {"candidate_id": c["candidate_id"], "start_s": c["start_s"], "end_s": c["end_s"]}
            for c in clips
        ],
        "order": "chronological",
        "captions": clips[0]["captions"],
    }
    if "caption_style" in clips[0]:
        body["caption_style"] = clips[0]["caption_style"]
    return body


# --- Which outputs ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("clips", "highlights"), [(True, False), (True, True), (False, True), (False, False)]
)
def test_a_finished_job_makes_the_outputs_it_asked_for(
    make: Callable[..., tuple[TestClient, Renders]], clips: bool, highlights: bool
) -> None:
    client, renders = make()

    job_id = finished_job(client, outputs={"clips": clips, "highlights": highlights})

    found = summary(client, job_id)
    assert sorted(r["candidate_id"] for r in found["exports"]) == (
        ["c001", "c002", "c003"] if clips else []
    )
    assert len(found["highlights"]) == (1 if highlights else 0)
    assert len(renders.clips) == (3 if clips else 0)
    if highlights:
        (reel,) = renders.reels
        video = client.get(f"{API}/highlights/{found['highlights'][0]['render_id']}").json()
        # The top moments as generated, in stream order, captioned like the clips.
        assert video["segments"] == STREAM_ORDER
        assert (video["order"], video["captions"], video["caption_style"]) == (
            "chronological",
            True,
            None,
        )
        assert (reel.order, reel.captions) == ("chronological", True)
        if clips:  # queued after the clips, so it renders after them
            assert renders.order[-1] == video["highlights_id"]
    else:
        assert renders.reels == []


def test_automatic_renders_use_the_jobs_clip_count_and_implicit_highlights_follow_it(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()

    job_id = finished_job(client, clip_count=2, outputs={"clips": True, "highlights": True})

    found = summary(client, job_id)
    assert sorted(r["candidate_id"] for r in found["exports"]) == ["c001", "c002"]
    assert len(renders.clips) == 2
    assert len(found["highlights"]) == 1
    assert found["automatic_renders"] == {"total": 3, "done": 3, "failed": 0, "queuing": False}
    video = client.get(f"{API}/highlights/{found['highlights'][0]['render_id']}").json()
    assert [s["candidate_id"] for s in video["segments"]] == ["c001", "c002"]

    # POST /highlights without segments or count uses the job's clip count (2, not 10).
    response = client.post(f"{API}/highlights", json={"job_id": job_id})
    assert response.status_code in (200, 201), response.text
    implicit = response.json()
    assert [s["candidate_id"] for s in implicit["segments"]] == ["c001", "c002"]

    explicit = client.post(f"{API}/highlights", json={"job_id": job_id, "count": 1})
    assert explicit.status_code in (200, 201), explicit.text
    assert [s["candidate_id"] for s in explicit.json()["segments"]] == ["c001"]


def test_a_reused_job_with_another_clip_count_uses_the_latest_choice_for_renders(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()

    job_id = finished_job(client, clip_count=1)
    assert len(renders.clips) == 1

    response = post_job(client, clip_count=3)
    # Same job (clip_count is not part of the analysis key); the latest choice is stored.
    assert response["job_id"] == job_id
    assert response["options"]["clip_count"] == 3
    assert sorted(r["candidate_id"] for r in summary(client, job_id)["exports"]) == [
        "c001",
        "c002",
        "c003",
    ]
    assert len(renders.clips) == 3


def test_a_reused_job_with_another_clip_count_queues_the_merged_outputs(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()

    job_id = finished_job(client, clip_count=1, outputs={"clips": True, "highlights": True})
    assert [len(r.segments) for r in renders.reels] == [1]

    # The request omits outputs (default clips only), but the job's merged outputs keep
    # highlights on, so the automatic highlights video is queued again for the new count.
    reused = post_job(client, clip_count=3)
    assert reused["job_id"] == job_id
    assert reused["options"]["outputs"] == {"clips": True, "highlights": True}
    assert [len(r.segments) for r in renders.reels] == [1, 3]

    # Symmetric case: the stored job asks for clips and the request drops them.
    clips_job = finished_job(
        client, vod="9000000011", clip_count=1, outputs={"clips": True, "highlights": False}
    )
    clips_before = len(renders.clips)
    reused_clips = post_job(
        client,
        vod="9000000011",
        clip_count=3,
        outputs={"clips": False, "highlights": False},
    )
    assert reused_clips["job_id"] == clips_job
    assert reused_clips["options"]["outputs"] == {"clips": True, "highlights": False}
    assert len(renders.clips) == clips_before + 2


def test_implicit_highlights_default_skips_moments_over_15_minutes(
    make: Callable[..., tuple[TestClient, Renders]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base = mock.scenario_for("9000000001").result
    assert base is not None
    template = base.candidates[0]
    candidates = tuple(
        template.model_copy(
            update={
                "candidate_id": f"c{i:03d}",
                "rank": i,
                "score": float(21 - i),
                "start_s": float((i - 1) * 60),
                "end_s": float(i * 60),
            }
        )
        for i in range(1, 21)
    )
    result = base.model_copy(
        update={
            "clip_count": 20,
            "candidates": candidates,
            "vod": base.vod.model_copy(update={"duration_s": 1200.0}),
        }
    )
    monkeypatch.setattr(
        "autoclipper.api.service.mock.scenario_for",
        lambda video_id: mock.Scenario(result=result),
    )
    client, renders = make()

    job_id = finished_job(
        client, vod="9000000999", clip_count=20, outputs={"clips": False, "highlights": False}
    )
    response = client.post(f"{API}/highlights", json={"job_id": job_id})

    assert response.status_code in (200, 201), response.text
    body = response.json()
    assert len(body["segments"]) == 15
    assert sum(s["end_s"] - s["start_s"] for s in body["segments"]) == 900.0
    assert len(renders.reels) == 1  # only the requested highlights video


def test_lowering_the_clip_count_hides_the_extra_automatic_renders(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, _ = make()

    job_id = finished_job(client, clip_count=3, outputs={"clips": True, "highlights": True})
    assert summary(client, job_id)["automatic_renders"]["total"] == 4

    reused = post_job(client, clip_count=1)
    assert reused["job_id"] == job_id

    found = summary(client, job_id)
    assert [r["candidate_id"] for r in found["exports"]] == ["c001"]
    assert found["export_count"] == 1
    assert len(found["highlights"]) == 1
    video = client.get(f"{API}/highlights/{found['highlights'][0]['render_id']}").json()
    assert len(video["segments"]) == 1
    assert found["automatic_renders"]["total"] == 2


def test_a_job_with_no_exportable_media_makes_no_highlights_video(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()

    job_id = post_job(client, vod=mock.NO_MEDIA_VIDEO_ID, outputs={"highlights": True})["job_id"]

    assert client.get(f"{API}/jobs/{job_id}").json()["state"] == "done"
    assert summary(client, job_id)["highlights"] == []
    assert renders.reels == renders.clips == []


# --- Layout, captions and caption style ---------------------------------------------------------


def test_automatic_renders_use_the_jobs_layout_and_caption_style(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()

    job_id = finished_job(
        client, layout="stacked", caption_style="bold", outputs={"highlights": True}
    )

    assert {(s.layout, s.captions, s.caption_style) for s in renders.clips} == {
        ("stacked", True, "bold")
    }
    exports = [
        client.get(f"{API}/exports/{r['render_id']}").json()
        for r in summary(client, job_id)["exports"]
    ]
    assert {(e["layout"], e["captions"], e["caption_style"]) for e in exports} == {
        ("stacked", True, "bold")
    }
    # Rendered as asked: no fallback note (the stand-in renderer finds a facecam).
    assert {(e["effective_layout"], e["layout_note"]) for e in exports} == {(None, None)}
    (reel,) = renders.reels
    assert (reel.captions, reel.caption_style) == (True, "bold")


@pytest.mark.parametrize(
    ("job_captions", "server_can", "expected"),
    [(None, True, True), (True, True, True), (False, True, False), (None, False, False)],
)
def test_automatic_captions_follow_the_job_and_the_server(
    make: Callable[..., tuple[TestClient, Renders]],
    job_captions: bool | None,
    server_can: bool,
    expected: bool,
) -> None:
    client, renders = make(captions_supported=server_can)

    finished_job(
        client, captions=job_captions, caption_style="karaoke", outputs={"highlights": True}
    )

    # The style counts only with captions on (§ 6.6): uncaptioned renders carry none.
    style = "karaoke" if expected else "classic"
    assert {(s.captions, s.caption_style) for s in renders.clips} == {(expected, style)}
    assert [(r.captions, r.caption_style) for r in renders.reels] == [(expected, style)]


# --- Reuse by the results page -------------------------------------------------------------------


@pytest.mark.parametrize(
    "options",
    [
        {},
        {"layout": "stacked", "caption_style": "bold"},
        {"layout": "fit", "captions": False},
        {"layout": "screenshare", "caption_style": "minimal", "captions": True},
    ],
)
def test_the_results_pages_default_requests_reuse_the_automatic_renders(
    make: Callable[..., tuple[TestClient, Renders]], options: dict[str, object]
) -> None:
    client, renders = make()
    job_id = finished_job(client, outputs={"clips": True, "highlights": True}, **options)
    made = summary(client, job_id)

    clips = [client.post(f"{API}/exports", json=b) for b in default_export_requests(client, job_id)]
    reel = client.post(f"{API}/highlights", json=default_highlights_request(client, job_id))

    assert [r.status_code for r in clips] == [200, 200, 200]
    assert {r.json()["export_id"] for r in clips} == {r["render_id"] for r in made["exports"]}
    assert reel.status_code == 200
    assert reel.json()["highlights_id"] == made["highlights"][0]["render_id"]
    # Nothing rendered twice.
    assert (len(renders.clips), len(renders.reels)) == (3, 1)
    assert len(summary(client, job_id)["exports"]) == 3


# --- Priority and cap ---------------------------------------------------------------------------


def test_the_automatic_highlights_video_waits_behind_user_work_until_asked_for(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    renders = Renders(gate=True)
    client, _ = make(renders, synchronous=False, step_s=0.01, auto_export_top=2)
    first = finished_job(client, outputs={"clips": True, "highlights": True})
    assert renders.started.wait(timeout=10)  # the first job's top clip is rendering
    second = finished_job(client, vod="9000000003")
    wait_until(lambda: len(summary(client, second)["exports"]) == 2)
    made = summary(client, first)
    auto = {r["candidate_id"]: r["render_id"] for r in made["exports"]}
    reel_id = made["highlights"][0]["render_id"]

    # A user export goes first; then opening the first job's highlights video moves it up.
    trim = client.post(
        f"{API}/exports",
        json={
            "job_id": second,
            "candidate_id": "c002",
            "start_s": 191.0,
            "end_s": 214.0,
            "layout": "center_crop",
            "captions": False,
        },
    )
    assert trim.status_code == 201
    opened = client.post(f"{API}/highlights", json=default_highlights_request(client, first, top=2))
    assert (opened.status_code, opened.json()["highlights_id"]) == (200, reel_id)

    renders.release.set()
    wait_until(lambda: len(renders.order) == 6)
    assert renders.order[:4] == [
        auto["c001"],  # was already rendering
        trim.json()["export_id"],
        reel_id,  # moved up when it was asked for
        auto["c002"],  # then the waiting automatic clips, oldest first
    ]
    assert len(set(renders.order)) == 6


def test_a_waiting_automatic_highlights_video_counts_toward_the_cap(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    renders = Renders(gate=True)
    # One clip and a video per job, and two may wait. Each job queues no more than the cap, so
    # nothing is dropped before the worker has taken the first job's clip, whatever the timing.
    client, _ = make(
        renders,
        synchronous=False,
        step_s=0.01,
        auto_export_top=1,
        max_queued_auto_exports=2,
    )
    both = {"clips": True, "highlights": True}
    first = finished_job(client, outputs=both)
    assert renders.started.wait(timeout=10)  # the first job's clip is rendering
    wait_until(lambda: len(summary(client, first)["highlights"]) == 1)
    assert [r["candidate_id"] for r in summary(client, first)["exports"]] == ["c001"]

    # The newer job's clip and video wait: three in all, so the oldest, the first job's video,
    # is dropped.
    second = finished_job(client, vod="9000000003", outputs=both)
    wait_until(lambda: len(summary(client, second)["highlights"]) == 1)
    assert len(summary(client, second)["exports"]) == 1
    assert summary(client, first)["highlights"] == []
    assert [r["candidate_id"] for r in summary(client, first)["exports"]] == ["c001"]
    second_reel = summary(client, second)["highlights"][0]["render_id"]

    renders.release.set()
    wait_until(lambda: len(renders.order) == 3)
    assert [reel.output.stem for reel in renders.reels] == [second_reel]
    # The dropped video renders when the highlights dialog asks for it.
    again = client.post(f"{API}/highlights", json=default_highlights_request(client, first, top=1))
    assert again.status_code == 201


def test_two_long_streams_in_a_row_both_keep_all_their_clips(
    make: Callable[..., tuple[TestClient, Renders]], monkeypatch: pytest.MonkeyPatch
) -> None:
    def long_stream(video_id: str) -> mock.Scenario:
        scenario = SCENARIO_FOR(video_id)
        assert scenario.result is not None
        first = scenario.result.candidates[0]
        candidates = tuple(
            first.model_copy(
                update={
                    "candidate_id": f"c{rank:03d}",
                    "rank": rank,
                    "start_s": 10.0 * rank,
                    "end_s": 10.0 * rank + 8.0,
                }
            )
            for rank in range(1, 21)
        )
        result = scenario.result.model_copy(update={"candidates": candidates})
        return dataclasses.replace(scenario, result=result)

    monkeypatch.setattr(mock, "scenario_for", long_stream)
    renders = Renders(gate=True)
    client, _ = make(renders, synchronous=False, step_s=0.01)
    asked = {"clip_count": 20, "outputs": {"clips": True, "highlights": True}}

    jobs = [finished_job(client, vod=vod, **asked) for vod in (VOD, "9000000003")]
    for job_id in jobs:
        wait_until(lambda job_id=job_id: len(summary(client, job_id)["highlights"]) == 1)

    # The renderer is still on the very first clip: the rest wait, and none was dropped.
    assert [len(summary(client, job_id)["exports"]) for job_id in jobs] == [20, 20]
    renders.release.set()


def test_lowering_the_clip_count_drops_the_extra_clips_still_waiting(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    renders = Renders(gate=True)
    client, _ = make(renders, synchronous=False, step_s=0.01)
    busy = finished_job(client, vod="9000000003", clip_count=1)
    assert renders.started.wait(timeout=10)
    job_id = finished_job(client, clip_count=3)
    wait_until(lambda: len(summary(client, job_id)["exports"]) == 3)

    post_job(client, clip_count=1)
    renders.release.set()
    wait_until(lambda: summary(client, job_id)["automatic_renders"]["done"] == 1)

    assert summary(client, busy)["export_count"] == 1
    assert len(renders.clips) == 2  # the busy job's clip and this job's one
    # Raising the count again makes the two it had dropped.
    post_job(client, clip_count=3)
    wait_until(lambda: summary(client, job_id)["automatic_renders"]["done"] == 3)
    assert len(renders.clips) == 4


def test_a_clip_asked_for_beyond_the_clip_count_is_listed(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()
    job_id = finished_job(client, clip_count=3)
    third = default_export_requests(client, job_id)[2]
    post_job(client, clip_count=1)
    assert [r["candidate_id"] for r in summary(client, job_id)["exports"]] == ["c001"]

    asked = client.post(f"{API}/exports", json=third)

    assert asked.status_code == 200  # the clip it had already made
    assert len(renders.clips) == 3
    listed = {r["candidate_id"] for r in summary(client, job_id)["exports"]}
    assert listed == {"c001", "c003"}


def test_deleting_a_job_cancels_its_waiting_highlights_video(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    renders = Renders(gate=True)
    client, _ = make(renders, synchronous=False, step_s=0.01, auto_export_top=1)
    first = finished_job(client)
    assert renders.started.wait(timeout=10)
    second = finished_job(client, vod="9000000003", outputs={"highlights": True})
    wait_until(lambda: len(summary(client, second)["highlights"]) == 1)
    reel_id = summary(client, second)["highlights"][0]["render_id"]

    assert client.delete(f"{API}/jobs/{second}").status_code == 200

    assert client.get(f"{API}/highlights/{reel_id}").status_code == 404
    renders.release.set()
    wait_until(lambda: summary(client, first)["exports"][0]["state"] == "done")
    assert renders.reels == []


# --- Reuse union (§ 3.1) ------------------------------------------------------------------------


def test_reusing_a_finished_job_queues_the_outputs_it_hadnt_made(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()
    job_id = finished_job(client, outputs={"clips": False, "highlights": False})
    assert summary(client, job_id)["exports"] == []

    highlights = client.post(f"{API}/jobs", json={"vod": VOD, "outputs": {"highlights": True}})

    assert highlights.status_code == 200
    assert highlights.json()["job_id"] == job_id
    assert highlights.json()["options"]["outputs"] == {"clips": True, "highlights": True}
    # Asking for highlights (with clips by default) made both, once.
    found = summary(client, job_id)
    assert (len(found["exports"]), len(found["highlights"])) == (3, 1)
    assert (len(renders.clips), len(renders.reels)) == (3, 1)

    # Asking again changes nothing, and nothing renders twice.
    again = client.post(
        f"{API}/jobs", json={"vod": VOD, "outputs": {"clips": True, "highlights": True}}
    )
    assert again.status_code == 200
    assert (len(renders.clips), len(renders.reels)) == (3, 1)


def test_reusing_a_finished_job_for_highlights_alone_leaves_its_clips_as_they_were(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make()
    job_id = finished_job(client)  # clips only
    clips_before = len(renders.clips)

    response = client.post(
        f"{API}/jobs", json={"vod": VOD, "outputs": {"clips": False, "highlights": True}}
    )

    assert response.json()["options"]["outputs"] == {"clips": True, "highlights": True}
    assert len(renders.clips) == clips_before == 3
    assert len(renders.reels) == 1
    assert len(summary(client, job_id)["highlights"]) == 1


def test_a_running_job_makes_the_outputs_a_reuse_added_when_it_finishes(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    client, renders = make(synchronous=False, step_s=0.05)
    job = post_job(client)
    assert job["state"] in ("queued", "running")

    reused = post_job(client, outputs={"highlights": True})

    assert reused["job_id"] == job["job_id"]
    wait_until(lambda: len(summary(client, job["job_id"])["highlights"]) == 1)
    wait_until(lambda: len(renders.order) == 4)
    assert (len(renders.clips), len(renders.reels)) == (3, 1)


# --- Fallbacks ---------------------------------------------------------------------------------


def test_a_layout_the_server_no_longer_lists_falls_back_with_a_note(
    make: Callable[..., tuple[TestClient, Renders]],
) -> None:
    # Analyzed while a configured region was set, with nothing rendered yet...
    before, _ = make(export_region=(0.2, 0.0, 0.3, 1.0))
    job_id = finished_job(
        before, layout="configured_region", outputs={"clips": False, "highlights": False}
    )
    before.__exit__(None, None, None)

    # ...then the server restarts without it, and the clips are asked for.
    client, renders = make()
    assert "configured_region" not in client.get(f"{API}/health").json()["layouts"]
    reused = client.post(f"{API}/jobs", json={"vod": VOD, "outputs": {"clips": True}})
    assert reused.json()["options"]["layout"] == "configured_region"

    assert {s.layout for s in renders.clips} == {"center_crop"}
    exports = [
        client.get(f"{API}/exports/{r['render_id']}").json()
        for r in summary(client, job_id)["exports"]
    ]
    assert {e["layout"] for e in exports} == {"center_crop"}
    assert {e["effective_layout"] for e in exports} == {"center_crop"}
    notes = {e["layout_note"] for e in exports}
    assert len(notes) == 1
    assert "layout this analysis asked for" in str(next(iter(notes)))
    # The results page falls back the same way, so its requests reuse them.
    responses = [
        client.post(f"{API}/exports", json=b) for b in default_export_requests(client, job_id)
    ]
    assert [r.status_code for r in responses] == [200, 200, 200]
    assert len(renders.clips) == 3


def test_a_caption_style_the_server_no_longer_lists_falls_back_with_a_note(
    make: Callable[..., tuple[TestClient, Renders]], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, renders = make()
    job_id = finished_job(
        client, caption_style="bold", outputs={"clips": False, "highlights": False}
    )
    monkeypatch.setattr(MockService, "caption_styles", property(lambda _: ("classic",)))

    client.post(f"{API}/jobs", json={"vod": VOD, "outputs": {"clips": True, "highlights": True}})

    assert {(s.captions, s.caption_style) for s in renders.clips} == {(True, "classic")}
    assert [(r.captions, r.caption_style) for r in renders.reels] == [(True, "classic")]
    exports = [
        client.get(f"{API}/exports/{r['render_id']}").json()
        for r in summary(client, job_id)["exports"]
    ]
    assert {(e["caption_style"], e["effective_layout"]) for e in exports} == {(None, "center_crop")}
    assert all("caption style" in str(e["layout_note"]) for e in exports)
