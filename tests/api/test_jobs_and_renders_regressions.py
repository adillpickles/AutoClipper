"""Regression tests for jobs, renders and their saved state: deletes, restarts, copies and reuse."""

import os
import sqlite3
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.analyze import result_path
from autoclipper.api import mock
from autoclipper.api import service as service_mod
from autoclipper.api.app import create_app
from autoclipper.api.service import (
    MockService,
    SampleMedia,
    _RenderRecord,
    _Timestamps,
)
from autoclipper.export.captions import Transcriber
from autoclipper.export.clip import ClipSpec
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.export.output_folder import CopyCancelled
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import CreateJobRequest, VodInfo

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


class _FakeClock:
    def __init__(self, start: datetime | None = None, step_s: float = 1.0) -> None:
        self._current = start or datetime(2026, 11, 1, 12, 0, 0, tzinfo=UTC)
        self._step = step_s

    def __call__(self) -> datetime:
        now = self._current
        self._current += timedelta(seconds=self._step)
        return now


class _FakeClipRenderer:
    def __init__(self) -> None:
        self.fail: Exception | None = None

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        region: tuple[float, float, float, float] | None,
        transcriber: Transcriber | None,
        on_stage: object,
        on_warning: object = None,
        on_framing: object = None,
        on_caption_lines: object = None,
    ) -> object:
        del region, transcriber, on_warning, on_framing, on_caption_lines
        if self.fail is not None:
            raise self.fail
        if callable(on_stage):
            on_stage("rendering")
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"rendered-clip-bytes")
        return None


class _FakeHighlightsRenderer:
    def __call__(
        self,
        request: HighlightsRequest,
        /,
        *,
        transcriber: Transcriber | None,
        on_stage: object,
    ) -> HighlightsResult:
        del transcriber
        if callable(on_stage):
            on_stage("rendering")
        request.output.parent.mkdir(parents=True, exist_ok=True)
        request.output.write_bytes(b"rendered-highlights-bytes")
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


def _sample_media(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(b"preview-bytes" * 64)
    return SampleMedia(path)


def _make_service(
    tmp_path: Path,
    *,
    synchronous: bool = True,
    step_s: float = 0.0,
    clock: _FakeClock | None = None,
    **kwargs: object,
) -> MockService:
    options: dict[str, object] = {
        "samples": _sample_media(tmp_path),
        "output_dir": tmp_path / "artifacts",
        "step_s": step_s,
        "synchronous": synchronous,
        "probe_video": lambda p: p.suffix == ".mp4",
        "render": _FakeClipRenderer(),
        "highlights_render": _FakeHighlightsRenderer(),
        "auto_export_top": 0,
    }
    if clock is not None:
        options["clock"] = clock
    options.update(kwargs)
    return MockService(**options)  # type: ignore[arg-type]


def _set_channel(
    service: MockService,
    job_id: str,
    *,
    broadcaster_id: str | None,
    login: str | None,
    name: str | None = None,
) -> None:
    record = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
    record.broadcaster_id = broadcaster_id
    record.broadcaster_login = login
    record.broadcaster_display_name = name


def _wait_until(predicate: Callable[[], bool], timeout_s: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def test_channel_filter_lists_every_row_of_the_channel(tmp_path: Path) -> None:
    service = _make_service(tmp_path)
    with TestClient(create_app(service)) as client:
        with_login = client.post(f"{API}/jobs", json={"vod": "9300000001"}).json()["job_id"]
        id_only = client.post(f"{API}/jobs", json={"vod": "9300000002"}).json()["job_id"]
        _set_channel(service, with_login, broadcaster_id="111", login="alpha", name="Alpha")
        # A row that knows its channel's broadcaster ID but not its login (e.g. a job saved
        # before #259, or a failed pipeline job whose Get Videos call filled the ID only).
        _set_channel(service, id_only, broadcaster_id="111", login=None, name="Alpha")

        channels = client.get(f"{API}/jobs/channels").json()["items"]
        assert len(channels) == 1
        alpha = channels[0]
        assert (alpha["channel"], alpha["vod_count"]) == ("alpha", 2)

        listed = client.get(f"{API}/jobs", params={"channel": alpha["channel"]}).json()
        assert listed["total"] == alpha["vod_count"]


def test_delete_keeps_the_vod_analysis_of_a_job_created_mid_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fake_analyze(
        video_id: str, /, *, artifacts_dir: Path, on_stage: Callable[[str], None], **_: object
    ) -> AnalysisResult:
        on_stage("resolving_vod")
        scenario = mock.scenario_for("9000000001").result
        assert scenario is not None
        result = scenario.model_copy(
            update={"vod": scenario.vod.model_copy(update={"video_id": video_id})}
        )
        # `analyze_vod` always writes the VOD's own copy (`<artifacts>/analysis/<video>.json`).
        vod_copy = result_path(artifacts_dir, video_id)
        vod_copy.parent.mkdir(parents=True, exist_ok=True)
        vod_copy.write_text("{}", encoding="utf-8")
        return result

    service = _make_service(
        tmp_path,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=IngestTools,
        segment_fetcher=lambda _vid, _b, _e: (_ for _ in ()).throw(AssertionError("unused")),
        analyze=fake_analyze,
    )
    vod_copy = tmp_path / "artifacts" / "analysis" / "9000000001.json"
    with TestClient(create_app(service)) as client:
        old = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        assert vod_copy.is_file()
        created: list[str] = []
        real_is_within = service_mod._is_within

        def is_within(path: Path, root: Path) -> bool:
            # Outside the delete's lock, during its file cleanup: a new analysis of the VOD.
            if not created and root.name == "analysis" and not service._lock.locked():
                job, _ = service.create_job(CreateJobRequest(vod="9000000001", clip_length="short"))
                created.append(job.job_id)
            return real_is_within(path, root)

        monkeypatch.setattr(service_mod, "_is_within", is_within)
        deleted = client.delete(f"{API}/jobs/{old}")
        assert deleted.status_code == 200, deleted.text
        assert created
        new = client.get(f"{API}/jobs/{created[0]}").json()
        assert new["state"] == "done"
        # A job of this VOD is still in the library, so the VOD's saved analysis stays.
        assert vod_copy.is_file()


def test_a_waiting_output_folder_copy_is_made_after_a_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    folder = tmp_path / "clips"
    real_copy = service_mod.copy_into_folder
    started = threading.Event()

    def blocking_copy(
        source: Path,
        folder: Path,
        filename: str,
        *,
        stop: threading.Event | None = None,
        replacing: Path | None = None,
    ) -> Path:
        if not started.is_set():
            started.set()
            if stop is not None:
                stop.wait(timeout=5)
            raise CopyCancelled()
        return real_copy(source, folder, filename, stop=stop, replacing=replacing)

    monkeypatch.setattr(service_mod, "copy_into_folder", blocking_copy)
    body = {
        "candidate_id": "c001",
        "start_s": 118.0,
        "end_s": 148.0,
        "layout": "center_crop",
        "captions": False,
    }
    service1 = _make_service(tmp_path, synchronous=False, render_workers=1)
    with TestClient(create_app(service1)) as client1:
        assert (
            client1.put(f"{API}/settings", json={"output_folder": str(folder)}).status_code == 200
        )
        job_id = client1.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        assert _wait_until(lambda: client1.get(f"{API}/jobs/{job_id}").json()["state"] == "done")
        first = client1.post(f"{API}/exports", json={"job_id": job_id, **body})
        assert first.status_code == 201, first.text
        assert started.wait(timeout=5)
        second = client1.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                **body,
                "candidate_id": "c002",
                "start_s": 251.5,
                "end_s": 276.5,
            },
        )
        assert second.status_code == 201, second.text
        second_id = second.json()["export_id"]
        assert _wait_until(
            lambda: (
                service1._renders[second_id].state == "done"  # pyright: ignore[reportPrivateUsage]
                and service1._copy_queue.qsize() >= 1
            )  # pyright: ignore[reportPrivateUsage]
        )

    # The server restarted with the second copy still waiting: § 9.9 says it is made now.
    service2 = _make_service(tmp_path, synchronous=False, render_workers=1)
    with TestClient(create_app(service2)) as client2:
        export = client2.get(f"{API}/exports/{second_id}").json()
        assert export["state"] == "done"
        assert export["filename"] is not None
        copied = folder / export["filename"]
        _wait_until(copied.is_file, timeout_s=1.0)
        assert copied.is_file()


def test_a_completed_copy_is_not_made_again_on_restart(tmp_path: Path) -> None:
    folder = tmp_path / "clips"
    body = {
        "job_id": "",
        "candidate_id": "c001",
        "start_s": 118.0,
        "end_s": 148.0,
        "layout": "center_crop",
        "captions": False,
    }
    service1 = _make_service(tmp_path)
    with TestClient(create_app(service1)) as client1:
        assert (
            client1.put(f"{API}/settings", json={"output_folder": str(folder)}).status_code == 200
        )
        job_id = client1.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        body["job_id"] = job_id
        created = client1.post(f"{API}/exports", json=body)
        assert created.status_code == 201, created.text
    copied = sorted(p.name for p in folder.iterdir())
    assert len(copied) == 1

    service2 = _make_service(tmp_path)
    with TestClient(create_app(service2)) as client2:
        export = client2.get(f"{API}/exports/{created.json()['export_id']}").json()
        assert export["state"] == "done"

    assert sorted(p.name for p in folder.iterdir()) == copied


def test_a_replacement_that_raises_answers_with_the_render_it_replaces(
    tmp_path: Path,
) -> None:
    renderer = _FakeClipRenderer()
    service = _make_service(tmp_path, render=renderer)
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        created = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": 118.0,
                "end_s": 148.0,
                "layout": "center_crop",
                "captions": False,
            },
        )
        assert created.status_code == 201, created.text
        first_id = created.json()["export_id"]
        first = service._renders[first_id]  # pyright: ignore[reportPrivateUsage]
        assert first.request is not None
        now = service.clock()
        replacement = _RenderRecord(
            "export",
            "exp_replacement1",
            first.job_id,
            first.video_id,
            first.captions,
            _Timestamps(now, now),
            request=first.request,
            layout_key=first.layout_key,
            auto=False,
            automatic=first.automatic,
            supersedes=first.render_id,
        )
        service._persist_render(replacement)  # pyright: ignore[reportPrivateUsage]
        service._renders[replacement.render_id] = replacement  # pyright: ignore[reportPrivateUsage]
        renderer.fail = RuntimeError("a bug in the renderer")
        service._run_render_safely(replacement.render_id)  # pyright: ignore[reportPrivateUsage]

        answered = client.get(f"{API}/exports/{replacement.render_id}")
        assert answered.status_code == 200
        assert answered.json()["export_id"] == first_id
        assert client.get(f"{API}/exports/{replacement.render_id}/file").status_code == 200
        summary = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
        assert [e["render_id"] for e in summary["exports"]] == [first_id]


def test_a_raised_replacement_answers_with_the_old_render_after_restart(tmp_path: Path) -> None:
    renderer = _FakeClipRenderer()
    service = _make_service(tmp_path, render=renderer)
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        created = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": 118.0,
                "end_s": 148.0,
                "layout": "center_crop",
                "captions": False,
            },
        )
        assert created.status_code == 201, created.text
        first_id = created.json()["export_id"]
        first = service._renders[first_id]  # pyright: ignore[reportPrivateUsage]
        assert first.request is not None
        now = service.clock()
        replacement = _RenderRecord(
            "export",
            "exp_replacement2",
            first.job_id,
            first.video_id,
            first.captions,
            _Timestamps(now, now),
            request=first.request,
            layout_key=first.layout_key,
            auto=False,
            automatic=first.automatic,
            supersedes=first.render_id,
        )
        service._persist_render(replacement)  # pyright: ignore[reportPrivateUsage]
        service._renders[replacement.render_id] = replacement  # pyright: ignore[reportPrivateUsage]
        renderer.fail = RuntimeError("a bug in the renderer")
        service._run_render_safely(replacement.render_id)  # pyright: ignore[reportPrivateUsage]

    restarted = _make_service(tmp_path)
    with TestClient(create_app(restarted)) as client:
        assert client.get(f"{API}/exports/exp_replacement2").json()["export_id"] == first_id
        assert client.get(f"{API}/exports/exp_replacement2/file").status_code == 200


def test_a_failed_delete_keeps_queued_replacement_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = _make_service(tmp_path)
    with TestClient(create_app(service), raise_server_exceptions=False) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        created = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": 118.0,
                "end_s": 148.0,
                "layout": "center_crop",
                "captions": False,
            },
        )
        assert created.status_code == 201, created.text
        first_id = created.json()["export_id"]
        first = service._renders[first_id]  # pyright: ignore[reportPrivateUsage]
        assert first.request is not None
        now = service.clock()
        replacement = _RenderRecord(
            "export",
            "exp_queuedreplacement",
            first.job_id,
            first.video_id,
            first.captions,
            _Timestamps(now, now),
            request=first.request,
            layout_key=first.layout_key,
            auto=False,
            automatic=first.automatic,
            supersedes=first.render_id,
        )
        service._persist_render(replacement)  # pyright: ignore[reportPrivateUsage]
        service._renders[replacement.render_id] = replacement  # pyright: ignore[reportPrivateUsage]
        result_path = service._jobs[job_id].result_path  # pyright: ignore[reportPrivateUsage]
        assert result_path is not None
        assert result_path.is_file()
        real_unlink = Path.unlink

        def fail_result_unlink(self: Path, missing_ok: bool = False) -> None:
            if self == result_path:
                raise PermissionError("simulated locked result file")
            real_unlink(self, missing_ok=missing_ok)

        monkeypatch.setattr(Path, "unlink", fail_result_unlink)
        failed = client.delete(f"{API}/jobs/{job_id}")
        assert failed.status_code == 500
        assert failed.json()["error"]["code"] == "delete_failed"

        answered = client.get(f"{API}/exports/{replacement.render_id}")
        assert answered.status_code == 200, answered.text
        assert answered.json()["state"] == "queued"
        assert client.get(f"{API}/exports/{first_id}").json()["export_id"] == first_id

        monkeypatch.setattr(Path, "unlink", real_unlink)
        retried = client.delete(f"{API}/jobs/{job_id}")
        assert retried.status_code == 200, retried.text
        assert client.get(f"{API}/exports/{replacement.render_id}").status_code == 404


def test_a_failed_delete_renders_the_clips_it_had_stopped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    release = threading.Event()
    rendering = threading.Event()

    class SlowRenderer(_FakeClipRenderer):
        def __call__(self, spec: ClipSpec, /, **kwargs: object) -> object:
            rendering.set()
            release.wait(timeout=10)
            return super().__call__(spec, **kwargs)  # type: ignore[arg-type]

    service = _make_service(tmp_path, synchronous=False, render_workers=1, render=SlowRenderer())
    with TestClient(create_app(service), raise_server_exceptions=False) as client:
        busy = client.post(f"{API}/jobs", json={"vod": "9000000002"}).json()["job_id"]
        doomed = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        for job_id in (busy, doomed):
            assert _wait_until(
                lambda job_id=job_id: (
                    client.get(f"{API}/jobs/{job_id}").json()["state"] == "done"
                )
            )

        def export(job_id: str) -> str:
            created = client.post(
                f"{API}/exports",
                json={
                    "job_id": job_id,
                    "candidate_id": "c001",
                    "start_s": 118.0,
                    "end_s": 148.0,
                    "layout": "center_crop",
                    "captions": False,
                },
            )
            assert created.status_code == 201, created.text
            return created.json()["export_id"]

        export(busy)  # keeps the only worker busy, so the next one waits in the queue
        assert rendering.wait(timeout=5)
        waiting = export(doomed)

        saved = service._jobs[doomed].result_path  # pyright: ignore[reportPrivateUsage]
        assert saved is not None
        real_unlink = Path.unlink

        def fail_result_unlink(self: Path, missing_ok: bool = False) -> None:
            if self == saved:
                # The worker gets to the stopped render while its job is still being deleted.
                release.set()
                time.sleep(0.2)
                raise PermissionError("simulated locked result file")
            real_unlink(self, missing_ok=missing_ok)

        monkeypatch.setattr(Path, "unlink", fail_result_unlink)
        assert client.delete(f"{API}/jobs/{doomed}").status_code == 500

        assert _wait_until(
            lambda: client.get(f"{API}/exports/{waiting}").json()["state"] == "done"
        ), "the render stayed queued after the failed delete"


def test_a_failed_replacement_survives_a_save_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    renderer = _FakeClipRenderer()
    service = _make_service(tmp_path, render=renderer)
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        first_id = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": 118.0,
                "end_s": 148.0,
                "layout": "center_crop",
                "captions": False,
            },
        ).json()["export_id"]
        first = service._renders[first_id]  # pyright: ignore[reportPrivateUsage]
        now = service.clock()
        replacement = _RenderRecord(
            "export",
            "exp_unsavedreplacement",
            first.job_id,
            first.video_id,
            first.captions,
            _Timestamps(now, now),
            request=first.request,
            layout_key=first.layout_key,
            auto=False,
            automatic=first.automatic,
            supersedes=first.render_id,
        )
        service._persist_render(replacement)  # pyright: ignore[reportPrivateUsage]
        service._renders[replacement.render_id] = replacement  # pyright: ignore[reportPrivateUsage]
        renderer.fail = RuntimeError("a bug in the renderer")

        def full_disk(record: _RenderRecord) -> None:
            raise sqlite3.OperationalError("database or disk is full")

        with monkeypatch.context() as patched:
            patched.setattr(service, "_persist_render", full_disk)
            service._run_render_safely(replacement.render_id)  # pyright: ignore[reportPrivateUsage]

        # The clip it would have replaced still answers, as if the save had worked.
        assert client.get(f"{API}/exports/{replacement.render_id}").json()["export_id"] == first_id


def test_copy_completed_but_unpersisted_is_not_copied_again_on_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    folder = tmp_path / "clips"
    service = _make_service(tmp_path)
    with TestClient(create_app(service)) as client:
        assert client.put(f"{API}/settings", json={"output_folder": str(folder)}).status_code == 200
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        real_upsert = service._store.upsert_render  # pyright: ignore[reportPrivateUsage]

        def fail_copy_persist(record: service_mod.StoredRenderRecord) -> None:
            if record.copied_to is not None:
                raise sqlite3.OperationalError("simulated crash before the copy persist")
            real_upsert(record)

        with monkeypatch.context() as patch:
            patch.setattr(service._store, "upsert_render", fail_copy_persist)
            created = client.post(
                f"{API}/exports",
                json={
                    "job_id": job_id,
                    "candidate_id": "c001",
                    "start_s": 118.0,
                    "end_s": 148.0,
                    "layout": "center_crop",
                    "captions": False,
                },
            )
            assert created.status_code == 201, created.text
        export_id = created.json()["export_id"]
    assert len(list(folder.iterdir())) == 1

    restarted = _make_service(tmp_path)
    with TestClient(create_app(restarted)) as client:
        export = client.get(f"{API}/exports/{export_id}").json()
        assert export["state"] == "done"
        record = restarted._renders[export_id]  # pyright: ignore[reportPrivateUsage]
        assert record.copied_to == folder / export["filename"]
        assert not record.copy_pending

    names = sorted(p.name for p in folder.iterdir())
    assert len(names) == 1, f"copy was made twice after restart: {names}"


def test_export_file_gone_before_send_is_export_file_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = _make_service(tmp_path)
    with TestClient(create_app(service), raise_server_exceptions=False) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        created = client.post(
            f"{API}/exports",
            json={
                "job_id": job_id,
                "candidate_id": "c001",
                "start_s": 118.0,
                "end_s": 148.0,
                "layout": "center_crop",
                "captions": False,
            },
        )
        assert created.status_code == 201, created.text
        export_id = created.json()["export_id"]
        real_export_file = service.export_file

        def vanishing_export_file(render_id: str) -> tuple[Path, str]:
            path, name = real_export_file(render_id)
            path.unlink()  # e.g. a concurrent DELETE ?delete_exports=true or a replacement
            return path, name

        monkeypatch.setattr(service, "export_file", vanishing_export_file)
        response = client.get(f"{API}/exports/{export_id}/file")
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "export_file_missing"


def test_highlights_file_gone_before_send_is_highlights_file_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = _make_service(tmp_path)
    with TestClient(create_app(service), raise_server_exceptions=False) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        created = client.post(f"{API}/highlights", json={"job_id": job_id})
        assert created.status_code == 201, created.text
        highlights_id = created.json()["highlights_id"]
        real_highlights_file = service.highlights_file

        def vanishing_highlights_file(render_id: str) -> tuple[Path, str]:
            path, name = real_highlights_file(render_id)
            path.unlink()
            return path, name

        monkeypatch.setattr(service, "highlights_file", vanishing_highlights_file)
        response = client.get(f"{API}/highlights/{highlights_id}/file")
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "highlights_file_missing"


def test_media_file_gone_before_send_is_media_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.export.cut import Interval

    def fake_prepare_preview(
        source: Path, target: Path, *, origin_s: float, max_end_s: float | None = None
    ) -> tuple[Path, Interval]:
        del source, max_end_s
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"playable-copy")
        return target, Interval(origin_s, origin_s + 360.0)

    monkeypatch.setattr(service_mod, "_prepare_preview", fake_prepare_preview)
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video-bytes")
    service = _make_service(tmp_path)
    with TestClient(create_app(service), raise_server_exceptions=False) as client:
        job_id = client.post(
            f"{API}/jobs", json={"vod": "9000000001", "video_path": str(video)}
        ).json()["job_id"]
        media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media").json()
        url = media["preview"]["url"]
        assert url is not None
        real_media_path = service.media_path

        def vanishing_media_path(requested: str) -> Path:
            path = real_media_path(requested)
            path.unlink()
            return path

        monkeypatch.setattr(service, "media_path", vanishing_media_path)
        response = client.get(url)
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "media_not_found"


def test_filling_vod_fields_updates_the_jobs_updated_at(tmp_path: Path) -> None:
    clock = _FakeClock()
    service = _make_service(tmp_path, clock=clock)
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000004"}).json()["job_id"]
        before = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
        assert before["state"] == "failed"
        assert before["title"] is None

        service.remember_vod_info(
            VodInfo(
                video_id="9000000004",
                title="Filled in later",
                broadcaster_id="9100000009",
                broadcaster_login="filled",
                broadcaster_display_name="Filled",
                profile_image_url=None,
                created_at=datetime(2026, 10, 12, 18, 0, tzinfo=UTC),
                duration_s=360.0,
                thumbnail_url=None,
                existing_job_id=None,
            )
        )
        after = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
        assert after["title"] == "Filled in later"
        assert after["updated_at"] != before["updated_at"]


def test_reuse_prefill_updates_the_jobs_updated_at(tmp_path: Path) -> None:
    clock = _FakeClock()
    service = _make_service(tmp_path, clock=clock)
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        service._jobs[job_id].title = None  # pyright: ignore[reportPrivateUsage]
        before = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
        assert before["title"] is None
        reused = client.post(f"{API}/jobs", json={"vod": "9000000001"})
        assert reused.status_code == 200, reused.text
        after = client.post(f"{API}/jobs/status", json={"job_ids": [job_id]}).json()[0]
        assert after["title"] is not None
        assert after["updated_at"] != before["updated_at"]


def test_preview_media_copies_do_not_accumulate_each_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.export.cut import Interval

    def fake_prepare_preview(
        source: Path, target: Path, *, origin_s: float, max_end_s: float | None = None
    ) -> tuple[Path, Interval]:
        del source, max_end_s
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"playable-copy")
        return target, Interval(origin_s, origin_s + 360.0)

    monkeypatch.setattr(service_mod, "_prepare_preview", fake_prepare_preview)
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video-bytes")
    media_dir = tmp_path / "artifacts" / "media"
    for session in range(2):
        service = _make_service(tmp_path)
        with TestClient(create_app(service)) as client:
            job_id = client.post(
                f"{API}/jobs", json={"vod": "9000000001", "video_path": str(video)}
            ).json()["job_id"]
            media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media")
            assert media.status_code == 200, media.text
        if session == 0:  # the next startup only prunes copies past the age grace
            old = time.time() - 2 * 60 * 60
            for path in media_dir.glob("*.mp4"):
                os.utime(path, (old, old))
    # One candidate's preview copy: re-making it each session must not leave the old ones.
    assert len(list(media_dir.glob("*.mp4"))) == 1


def test_startup_prunes_preview_media_only_inside_the_media_folder(tmp_path: Path) -> None:
    media_dir = tmp_path / "artifacts" / "media"
    strips = media_dir / "filmstrips"
    exports = tmp_path / "artifacts" / "exports"
    strips.mkdir(parents=True, exist_ok=True)
    exports.mkdir(parents=True, exist_ok=True)
    stale_mp4 = media_dir / "med_stale00000001.mp4"
    stale_jpg = media_dir / "med_stale00000002.jpg"
    stale_part = media_dir / "med_stale00000003.part.mp4"
    keep_note = media_dir / "notes.txt"
    keep_strip = strips / "fs_keep.jpg"
    keep_export = exports / "med_outside.mp4"
    for path in (stale_mp4, stale_jpg, stale_part, keep_note, keep_strip, keep_export):
        path.write_bytes(b"x")
    old = time.time() - 2 * 60 * 60
    for path in (stale_mp4, stale_jpg, stale_part):
        os.utime(path, (old, old))

    _make_service(tmp_path)

    assert not stale_mp4.exists()
    assert not stale_jpg.exists()
    assert stale_part.is_file()  # partial copies are never pruned
    assert keep_note.is_file()
    assert keep_strip.is_file()
    assert keep_export.is_file()


def test_deleting_a_job_removes_only_its_preview_media(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.export.cut import Interval

    def fake_prepare_preview(
        source: Path, target: Path, *, origin_s: float, max_end_s: float | None = None
    ) -> tuple[Path, Interval]:
        del source, max_end_s
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"playable-copy")
        return target, Interval(origin_s, origin_s + 360.0)

    monkeypatch.setattr(service_mod, "_prepare_preview", fake_prepare_preview)
    videos: list[Path] = []
    for index in range(2):
        video = tmp_path / f"vod{index}.mp4"
        video.write_bytes(b"video-bytes")
        videos.append(video)
    exports_dir = tmp_path / "artifacts" / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)
    user_export = exports_dir / "keep.mp4"
    user_export.write_bytes(b"user-export")
    media_dir = tmp_path / "artifacts" / "media"
    service = _make_service(tmp_path)
    with TestClient(create_app(service)) as client:
        jobs: list[str] = []
        for index, video in enumerate(videos):
            job_id = client.post(
                f"{API}/jobs",
                json={"vod": f"900000000{index + 1}", "video_path": str(video)},
            ).json()["job_id"]
            jobs.append(job_id)
            media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media")
            assert media.status_code == 200, media.text
        assert len(list(media_dir.glob("med_*.mp4"))) == 2
        first_state = service._file_media[jobs[0]]  # pyright: ignore[reportPrivateUsage]
        assert first_state.media_id is not None
        first_path = service._media[first_state.media_id]  # pyright: ignore[reportPrivateUsage]
        assert first_path.parent == media_dir
        old = time.time() - 2 * 60 * 60
        for preview in media_dir.glob("med_*.mp4"):
            os.utime(preview, (old, old))

        deleted = client.delete(f"{API}/jobs/{jobs[0]}")
        assert deleted.status_code == 200, deleted.text

        assert not first_path.exists()
        remaining = list(media_dir.glob("med_*.mp4"))
        assert [p.name for p in remaining] != [first_path.name]
        assert len(remaining) == 1
        assert user_export.is_file()
        assert all(video.is_file() for video in videos)


def test_delete_does_not_prune_a_preview_still_being_prepared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.export.cut import Interval

    service = _make_service(tmp_path)
    other_video = tmp_path / "other.mp4"
    other_video.write_bytes(b"other-video")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video-bytes")
    release = threading.Event()
    reached = threading.Event()
    targets: list[Path] = []

    def blocking_prepare(
        source: Path, target: Path, *, origin_s: float, max_end_s: float | None = None
    ) -> tuple[Path, Interval]:
        del source, max_end_s
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"playable-copy")  # in place, but not registered in `_media` yet
        targets.append(target)
        reached.set()
        assert release.wait(timeout=5)
        return target, Interval(origin_s, origin_s + 360.0)

    monkeypatch.setattr(service_mod, "_prepare_preview", blocking_prepare)
    with TestClient(create_app(service)) as client:
        other = client.post(
            f"{API}/jobs", json={"vod": "9000000001", "video_path": str(other_video)}
        ).json()["job_id"]
        job_id = client.post(
            f"{API}/jobs", json={"vod": "9000000002", "video_path": str(video)}
        ).json()["job_id"]
        worker = threading.Thread(
            target=service._prepare_file_media,
            args=(job_id,),
            daemon=True,  # pyright: ignore[reportPrivateUsage]
        )
        worker.start()
        assert reached.wait(timeout=5)
        target = targets[0]

        deleted = client.delete(f"{API}/jobs/{other}")
        assert deleted.status_code == 200, deleted.text
        assert target.is_file(), "an in-flight preview was pruned by another job's delete"

        release.set()
        worker.join(timeout=5)
        media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media")
        assert media.status_code == 200, media.text
        url = media.json()["preview"]["url"]
        assert url is not None
        assert client.get(url).status_code == 200


def test_delete_prunes_only_old_unreferenced_preview_copies(tmp_path: Path) -> None:
    service = _make_service(tmp_path)
    media_dir = tmp_path / "artifacts" / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    fresh = media_dir / "med_fresh00000001.mp4"
    old = media_dir / "med_old000000001.mp4"
    old_part = media_dir / "med_old000000002.part.mp4"
    for path in (fresh, old, old_part):
        path.write_bytes(b"preview")
    old_time = time.time() - 20 * 60
    for path in (old, old_part):
        os.utime(path, (old_time, old_time))
    with TestClient(create_app(service)) as client:
        job_id = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        deleted = client.delete(f"{API}/jobs/{job_id}")
        assert deleted.status_code == 200, deleted.text

    assert fresh.is_file(), "a fresh unreferenced preview is inside the grace period"
    assert not old.exists()
    assert old_part.is_file(), "a .part file is never pruned"


def test_startup_prune_keeps_a_running_instances_live_previews(tmp_path: Path) -> None:
    service1 = _make_service(tmp_path)
    media_dir = tmp_path / "artifacts" / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    live = media_dir / "med_live00000001.mp4"
    part = media_dir / "med_live00000002.part.mp4"
    live.write_bytes(b"live-preview")
    part.write_bytes(b"partial")
    service1._media["med_live00000001"] = live  # pyright: ignore[reportPrivateUsage]
    old = time.time() - 30 * 60  # younger than the startup grace, in use by instance 1
    for path in (live, part):
        os.utime(path, (old, old))

    _make_service(tmp_path)  # a second instance starts on the same artifacts folder

    assert live.is_file(), "startup prune deleted a running instance's live preview"
    assert part.is_file()


def test_a_vanished_upload_fails_with_a_contract_job_error_code(tmp_path: Path) -> None:
    started = threading.Event()
    release = threading.Event()
    calls: list[str] = []

    def slow_analyze(
        video_id: str,
        /,
        *,
        on_stage: Callable[[str], None],
        **_: object,
    ) -> AnalysisResult:
        calls.append(video_id)
        if len(calls) == 1:
            on_stage("resolving_vod")
            started.set()
            release.wait(timeout=5)
        scenario = mock.scenario_for("9000000001").result
        assert scenario is not None
        return scenario.model_copy(
            update={"vod": scenario.vod.model_copy(update={"video_id": video_id})}
        )

    def unused_fetcher(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        raise AssertionError(f"unused ({video_id} {begin_s}-{end_s})")

    service = _make_service(
        tmp_path,
        synchronous=False,
        analysis_workers=1,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=IngestTools,
        segment_fetcher=unused_fetcher,
        analyze=slow_analyze,
    )
    with TestClient(create_app(service)) as client:
        first = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()["job_id"]
        assert started.wait(timeout=5)
        uploads = service.uploads_dir
        uploads.mkdir(parents=True, exist_ok=True)
        upload_path = uploads / "upl_0123456789abcdef.mp4"
        upload_path.write_bytes(b"video")
        service.register_upload(
            upload_id="upl_0123456789abcdef",
            filename="vod.mp4",
            path=upload_path,
            size_bytes=5,
            duration_s=10.0,
        )
        second = client.post(
            f"{API}/jobs",
            json={"vod": "9000000002", "upload_id": "upl_0123456789abcdef"},
        )
        assert second.status_code == 201, second.text
        second_id = second.json()["job_id"]
        upload_path.unlink()
        release.set()
        assert _wait_until(
            lambda: client.get(f"{API}/jobs/{second_id}").json()["state"] == "failed"
        )
        job = client.get(f"{API}/jobs/{second_id}").json()
        assert job["error"]["code"] in {
            "vod_unavailable",
            "vod_unsupported",
            "video_mismatch",
            "invalid_range",
            "no_usable_signals",
            "upstream_unavailable",
            "interrupted",
            "internal_error",
        }
        assert client.get(f"{API}/jobs/{first}").json()["state"] == "done"
