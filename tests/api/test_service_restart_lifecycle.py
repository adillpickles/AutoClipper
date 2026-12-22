"""Edge cases of restart loading, job listing helpers and deletion edge paths."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from autoclipper.api import mock
from autoclipper.api import service as service_mod
from autoclipper.api.service import MockService, SampleMedia, _JobRecord, _Timestamps
from autoclipper.api.store import JobStore
from autoclipper.export.clip import ClipSpec
from autoclipper.export.reframe import stacked_layout_from_region
from autoclipper.schemas import CreateExportRequest, CreateJobRequest, VodInfo

VOD = "9000000001"
NOW = datetime(2026, 10, 21, 12, 0, tzinfo=UTC)


class QuietRenderer:
    def __call__(self, spec: ClipSpec, /, **kwargs: object) -> None:
        del kwargs
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")


def build_service(tmp_path: Path, samples: SampleMedia, **kwargs: object) -> MockService:
    options: dict[str, object] = {
        "samples": samples,
        "output_dir": tmp_path / "artifacts",
        "step_s": 0.0,
        "synchronous": True,
        "auto_export_top": 0,
        "probe_video": lambda path: path.suffix == ".mp4",
        "render": QuietRenderer(),
    }
    options.update(kwargs)
    return MockService(**options)  # type: ignore[arg-type]


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


def make_done_job(service: MockService) -> str:
    job, _ = service.create_job(CreateJobRequest(vod=VOD))
    return job.job_id


def make_export(service: MockService, job_id: str, start_s: float = 118.0) -> str:
    export, _ = service.create_export(
        CreateExportRequest(
            job_id=job_id,
            candidate_id="c001",
            start_s=start_s,
            end_s=start_s + 30.0,
            layout="center_crop",
            captions=False,
        )
    )
    return export.export_id


# --- Startup loading ---------------------------------------------------------------------------


def test_load_persisted_restores_a_done_job_without_a_result_path_and_skips_orphan_renders(
    tmp_path: Path,
    samples: SampleMedia,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = build_service(tmp_path, samples)
    job_id = make_done_job(service)
    export_id = make_export(service, job_id)
    jobs, renders = service._store.load_all()  # pyright: ignore[reportPrivateUsage]
    service.close()
    done_without_path = replace(jobs[0], state="done", result_path=None)
    orphan = replace(renders[0], render_id="exp_orphan", job_id="job_missing")

    monkeypatch.setattr(JobStore, "load_all", lambda self: ([done_without_path], [orphan]))
    restarted = build_service(tmp_path, samples)
    try:
        assert restarted.get_job(job_id).state == "done"
        assert export_id not in restarted._renders  # pyright: ignore[reportPrivateUsage]
    finally:
        restarted.close()


def _count_result_reads(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    reads: list[Path] = []
    real = service_mod.read_result_json

    def read(path: Path) -> object:
        reads.append(path)
        return real(path)

    monkeypatch.setattr(service_mod, "read_result_json", read)
    return reads


def test_a_start_reads_no_saved_result_until_something_needs_it(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = build_service(tmp_path, samples)
    job_id = make_done_job(service)
    before = service.list_jobs()
    result = service.get_result(job_id)
    service.close()
    reads = _count_result_reads(monkeypatch)

    restarted = build_service(tmp_path, samples)
    try:
        assert reads == []
        assert restarted.list_jobs() == before
        assert restarted.get_result(job_id) == result
        assert len(reads) == 1
    finally:
        restarted.close()


def test_a_row_of_repeated_analyses_reads_only_the_result_it_shows(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = build_service(tmp_path, samples)
    make_done_job(service)
    middle, _ = service.create_job(CreateJobRequest(vod=VOD, reanalyze=True))
    newest, _ = service.create_job(CreateJobRequest(vod=VOD, reanalyze=True))
    service.close()
    reads = _count_result_reads(monkeypatch)

    restarted = build_service(tmp_path, samples)
    try:
        assert [row.job_id for row in restarted.list_jobs().items] == [newest.job_id]
        assert [path.stem for path in reads] == [newest.job_id]
        reads[0].unlink()  # the newest result is gone: the row falls back to the one before it
        assert [row.job_id for row in restarted.list_jobs().items] == [middle.job_id]
    finally:
        restarted.close()


def test_saved_results_are_read_in_the_background_after_a_start(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples)
    kept = make_done_job(service)
    other, _ = service.create_job(CreateJobRequest(vod="9000000002"))
    service.close()

    restarted = build_service(tmp_path, samples)
    try:
        jobs = restarted._jobs  # pyright: ignore[reportPrivateUsage]
        gone = jobs[other.job_id].result_path
        assert gone is not None
        gone.unlink()
        restarted._read_results_ahead()  # pyright: ignore[reportPrivateUsage]
        assert jobs[kept].result is not None
        assert jobs[other.job_id].result is None
        assert [row.result_available for row in restarted.list_jobs().items] == [False, True]
    finally:
        restarted.close()


def test_a_result_loaded_while_the_background_reads_it_is_kept(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = build_service(tmp_path, samples)
    job_id = make_done_job(service)
    service.close()
    restarted = build_service(tmp_path, samples)
    real = service_mod.read_result_json
    served: list[object] = []

    def read(path: Path) -> object:
        loaded = real(path)
        if not served:  # a request needs the same result while the background parses it
            served.append(None)
            served[0] = restarted.get_result(job_id)
        return loaded

    monkeypatch.setattr(service_mod, "read_result_json", read)
    try:
        restarted._read_results_ahead()  # pyright: ignore[reportPrivateUsage]
        assert restarted.get_result(job_id) is served[0]
    finally:
        restarted.close()


def test_an_export_right_after_a_restart_reuses_the_clip_framed_with_the_channels_layout(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The layout is keyed by the channel's login, which its display name doesn't spell.
    monkeypatch.setattr("autoclipper.ingest.vod.read_broadcaster_login", lambda *_: "some_login")
    layout = stacked_layout_from_region((0.76, 0.04, 0.22, 0.28))
    options = {"channel_layouts": {"some_login": layout}, "data_dir": tmp_path / "data"}
    service = build_service(tmp_path, samples, **options)
    request = CreateExportRequest(
        job_id=make_done_job(service),
        candidate_id="c001",
        start_s=118.0,
        end_s=148.0,
        layout="stacked",
        captions=False,
    )
    clip, _ = service.create_export(request)
    service.close()

    restarted = build_service(tmp_path, samples, **options)
    try:
        again, created = restarted.create_export(request)
        assert (again.export_id, created) == (clip.export_id, False)
    finally:
        restarted.close()


def test_load_persisted_resolves_failed_and_done_replacements(
    tmp_path: Path,
    samples: SampleMedia,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = build_service(tmp_path, samples)
    job_id = make_done_job(service)
    original_id = make_export(service, job_id)
    jobs, renders = service._store.load_all()  # pyright: ignore[reportPrivateUsage]
    service.close()
    original = renders[0]
    assert original.file is not None
    assert original.file.is_file()

    failed = replace(
        original,
        render_id="exp_failed_replacement",
        state="failed",
        file=None,
        filename=None,
        supersedes=original_id,
        superseded_by=None,
    )
    monkeypatch.setattr(JobStore, "load_all", lambda self: (jobs, [original, failed]))
    restarted = build_service(tmp_path, samples)
    try:
        assert restarted._renders["exp_failed_replacement"].superseded_by == original_id  # pyright: ignore[reportPrivateUsage]
        assert restarted._renders[original_id].superseded_by is None  # pyright: ignore[reportPrivateUsage]
    finally:
        restarted.close()

    done = replace(
        original,
        render_id="exp_done_replacement",
        state="done",
        file=None,
        filename=None,
        supersedes=original_id,
        superseded_by=None,
    )
    monkeypatch.setattr(JobStore, "load_all", lambda self: (jobs, [original, done]))
    restarted = build_service(tmp_path, samples)
    try:
        assert restarted._renders[original_id].superseded_by == "exp_done_replacement"  # pyright: ignore[reportPrivateUsage]
        assert original.file is not None
        assert not original.file.exists()
    finally:
        restarted.close()


# --- VOD info, reuse and listing ---------------------------------------------------------------


def test_remember_vod_info_keeps_only_the_latest_entries_and_fills_jobs(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples)
    try:
        job_id = make_done_job(service)
        record = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
        record.title = None
        record.thumbnail_url = None
        for index in range(service_mod._MAX_VOD_INFOS + 1):  # pyright: ignore[reportPrivateUsage]
            info = VodInfo(
                video_id=VOD if index == 0 else f"80{index:08d}",
                title="Filled title",
                broadcaster_id="123",
                broadcaster_login="login",
                broadcaster_display_name="Channel",
                profile_image_url=None,
                created_at=NOW,
                duration_s=3600.0,
                thumbnail_url=f"https://example.invalid/{index}.jpg",
                existing_job_id=None,
            )
            service.remember_vod_info(info)

        assert len(service._vod_infos) == service_mod._MAX_VOD_INFOS  # pyright: ignore[reportPrivateUsage]
        assert VOD not in service._vod_infos  # pyright: ignore[reportPrivateUsage]
        assert record.title == "Filled title"
        assert record.thumbnail_url == "https://example.invalid/0.jpg"
    finally:
        service.close()


def test_reusing_a_job_fills_missing_vod_fields_and_persists_them(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples)
    try:
        job_id = make_done_job(service)
        record = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
        record.title = None
        record.broadcaster_display_name = None

        reused, created = service.create_job(CreateJobRequest(vod=VOD))

        assert created is False
        assert reused.job_id == job_id
        assert record.title is not None
        assert record.broadcaster_display_name is not None
        persisted = {stored.job_id: stored for stored in service._store.load_all()[0]}  # pyright: ignore[reportPrivateUsage]
        assert persisted[job_id].title == record.title
    finally:
        service.close()


def test_queue_positions_for_a_job_already_taken_by_a_worker(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples, synchronous=False)
    try:
        record = _JobRecord(
            "job_taken",
            VOD,
            None,
            _Timestamps(NOW, NOW),
            state="queued",
        )
        with service._lock:  # pyright: ignore[reportPrivateUsage]
            service._jobs[record.job_id] = record  # pyright: ignore[reportPrivateUsage]
            service._analyzing[VOD] = record.job_id  # pyright: ignore[reportPrivateUsage]
            assert service._queue_positions_locked() == {record.job_id: 1}  # pyright: ignore[reportPrivateUsage]
            service._analyzing.clear()  # pyright: ignore[reportPrivateUsage]
            service._jobs.pop(record.job_id)  # pyright: ignore[reportPrivateUsage]
            assert service._queue_positions_locked() == {}  # pyright: ignore[reportPrivateUsage]
    finally:
        service.close()


def test_job_counts_and_status_for_missing_or_done_jobs(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = build_service(tmp_path, samples)
    try:
        job_id = make_done_job(service)
        assert service.get_job_counts().model_dump() == {"running": 0, "queued": 0}
        assert service.job_status(["job_missing"]) == ()

        monkeypatch.setattr(
            service._store,  # pyright: ignore[reportPrivateUsage]
            "render_ids_for_jobs",
            lambda job_ids: ["exp_ghost"],
        )
        assert service.job_status([job_id])[0].job_id == job_id
    finally:
        service.close()


def test_active_and_done_job_maps_choose_the_newest_record(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples, synchronous=False)
    try:
        result = mock.scenario_for(VOD).result
        assert result is not None

        def add(job_id: str, *, state: str, seq: int, finished: datetime | None = None) -> None:
            times = _Timestamps(NOW, NOW, finished_at=finished)
            service._jobs[job_id] = _JobRecord(  # pyright: ignore[reportPrivateUsage]
                job_id,
                VOD,
                None,
                times,
                seq=seq,
                state=state,  # type: ignore[arg-type]
                result=result if state == "done" else None,
            )

        add("job_new", state="queued", seq=2)
        add("job_old", state="queued", seq=1)
        add("job_older", state="queued", seq=0)
        assert service.active_jobs_by_video() == {VOD: "job_new"}

        service._jobs.clear()  # pyright: ignore[reportPrivateUsage]
        add("job_done_new", state="done", seq=2, finished=NOW + timedelta(minutes=5))
        add("job_done_old", state="done", seq=1, finished=NOW)
        assert service.done_jobs_by_video() == {VOD: "job_done_new"}
    finally:
        service.close()


def test_result_reloads_from_disk_when_memory_was_cleared(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples)
    try:
        job_id = make_done_job(service)
        record = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
        record.result = None

        result = service.get_result(job_id)

        assert result.vod.video_id == VOD
        assert record.result is result
    finally:
        service.close()


# --- Deletion edge paths -----------------------------------------------------------------------


def test_delete_job_ignores_replaced_or_outside_files_and_missing_files(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = build_service(tmp_path, samples)
    try:
        outside_leftover = tmp_path / "outside-leftover.mp4"
        outside_leftover.write_bytes(b"x")
        job_id = make_done_job(service)
        first = make_export(service, job_id)
        record = service._renders[first]  # pyright: ignore[reportPrivateUsage]
        record.superseded_by = "exp_next"
        record.file = outside_leftover
        deleted = service.delete_job(job_id)
        assert deleted.deleted is True
        assert outside_leftover.exists()

        outside_render = tmp_path / "outside-render.mp4"
        outside_render.write_bytes(b"x")
        job2 = make_done_job(service)
        second = make_export(service, job2)
        service._renders[second].file = outside_render  # pyright: ignore[reportPrivateUsage]
        deleted2 = service.delete_job(job2, delete_exports=True)
        assert deleted2.deleted is True
        assert deleted2.deleted_files == 0
        assert outside_render.exists()

        job3 = make_done_job(service)
        third = make_export(service, job3)
        record3 = service._renders[third]  # pyright: ignore[reportPrivateUsage]
        assert record3.file is not None
        record3.file.unlink()
        deleted3 = service.delete_job(job3, delete_exports=True)
        assert deleted3.deleted_files == 0
    finally:
        service.close()


def test_delete_job_waits_while_the_background_has_its_result_open(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("autoclipper.fsutil._RETRIES_LOCKS", True)
    service = build_service(tmp_path, samples)
    try:
        job_id = make_done_job(service)
        result_path = service._jobs[job_id].result_path  # pyright: ignore[reportPrivateUsage]
        assert result_path is not None
        real = Path.unlink
        tries: list[Path] = []

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if path == result_path:
                tries.append(path)
                if len(tries) == 1:
                    raise PermissionError(32, "being used by another process")
            real(path, missing_ok=missing_ok)

        monkeypatch.setattr(Path, "unlink", unlink)
        assert service.delete_job(job_id).deleted is True
        assert not result_path.exists()
    finally:
        service.close()


def test_vod_result_path_ignores_invalid_video_ids(
    tmp_path: Path, samples: SampleMedia, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = build_service(tmp_path, samples)
    try:
        service.job_runner = "pipeline"
        service.artifacts_dir = tmp_path / "artifacts"

        def reject(artifacts_dir: Path, video_id: str) -> Path:
            raise ValueError("bad video id")

        monkeypatch.setattr(service_mod, "analysis_result_path", reject)
        assert service._vod_result_path("../bad") is None  # pyright: ignore[reportPrivateUsage]
    finally:
        service.close()
