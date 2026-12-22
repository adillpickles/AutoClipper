"""Edge cases of upload sidecar storage and local-source resolution in service.py."""

import json
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from autoclipper.api import service as service_mod
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.schemas import CreateJobRequest

SAMPLE_ID = "upl_" + "a" * 16


@pytest.fixture
def make_service(tmp_path: Path) -> Iterator[Callable[..., MockService]]:
    services: list[MockService] = []
    sample = tmp_path / "samples" / "preview.mp4"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_bytes(b"preview.mp4" * 100)

    def build(**kwargs: object) -> MockService:
        options: dict[str, object] = {
            "samples": SampleMedia(sample),
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "auto_export_top": 0,
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        services.append(service)
        return service

    yield build
    for service in services:
        service.close()


def register(service: MockService, upload_id: str = SAMPLE_ID, name: str = "vod.mp4") -> Path:
    uploads = service.uploads_dir
    uploads.mkdir(parents=True, exist_ok=True)
    path = uploads / f"{upload_id}.mp4"
    path.write_bytes(b"video")
    service.register_upload(
        upload_id=upload_id,
        filename=name,
        path=path,
        size_bytes=path.stat().st_size,
        duration_s=12.5,
    )
    return path


def test_register_upload_writes_its_sidecar_and_returns_the_model(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()

    path = register(service, name="my stream.mp4")

    sidecar = service.uploads_dir / f"{SAMPLE_ID}.json"
    assert json.loads(sidecar.read_text(encoding="utf-8")) == {
        "upload_id": SAMPLE_ID,
        "filename": "my stream.mp4",
        "stored_name": path.name,
        "size_bytes": 5,
        "duration_s": 12.5,
    }
    assert not list(service.uploads_dir.glob("*.part"))
    model = service.register_upload(
        upload_id=SAMPLE_ID,
        filename="my stream.mp4",
        path=path,
        size_bytes=5,
        duration_s=12.5,
    )
    assert model.model_dump() == {
        "upload_id": SAMPLE_ID,
        "filename": "my stream.mp4",
        "size_bytes": 5,
        "duration_s": 12.5,
    }


def test_register_upload_rejects_a_bad_id_or_a_path_outside_uploads(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    service = make_service()
    outside = tmp_path / "outside.mp4"
    outside.write_bytes(b"video")
    service.uploads_dir.mkdir(parents=True, exist_ok=True)

    with pytest.raises(ValueError, match="invalid upload_id"):
        service.register_upload(
            upload_id="../escape",
            filename="vod.mp4",
            path=service.uploads_dir / "vod.mp4",
            size_bytes=5,
            duration_s=1.0,
        )
    with pytest.raises(ValueError, match="inside uploads_dir"):
        service.register_upload(
            upload_id=SAMPLE_ID,
            filename="vod.mp4",
            path=outside,
            size_bytes=5,
            duration_s=1.0,
        )
    assert not list(service.uploads_dir.glob("*.json"))


def test_read_upload_path_rejects_bad_ids_and_malformed_sidecars(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    uploads = service.uploads_dir
    uploads.mkdir(parents=True, exist_ok=True)

    assert service._read_upload_path("not-an-id") is None
    assert service._read_upload_path(SAMPLE_ID) is None  # no sidecar yet

    sidecar = uploads / f"{SAMPLE_ID}.json"
    for raw in ("{not json", "[]", "{}", json.dumps({"stored_name": ""})):
        sidecar.write_text(raw, encoding="utf-8")
        assert service._read_upload_path(SAMPLE_ID) is None, raw
    for stored_name in ("../escape.mp4", "sub/vod.mp4", ".."):
        sidecar.write_text(json.dumps({"stored_name": stored_name}), encoding="utf-8")
        assert service._read_upload_path(SAMPLE_ID) is None, stored_name

    video = uploads / "vod.mp4"
    video.write_bytes(b"video")
    sidecar.write_text(json.dumps({"stored_name": "vod.mp4"}), encoding="utf-8")
    assert service._read_upload_path(SAMPLE_ID) == video.resolve()


def test_read_upload_path_rejects_a_sidecar_pointing_outside_uploads(
    make_service: Callable[..., MockService], monkeypatch: pytest.MonkeyPatch
) -> None:
    service = make_service()
    uploads = service.uploads_dir
    uploads.mkdir(parents=True, exist_ok=True)
    (uploads / "vod.mp4").write_bytes(b"video")
    (uploads / f"{SAMPLE_ID}.json").write_text(
        json.dumps({"stored_name": "vod.mp4"}), encoding="utf-8"
    )
    # The stored name is a bare filename, so containment is what rejects it.
    monkeypatch.setattr(service_mod, "_is_within", lambda path, root: False)

    assert service._read_upload_path(SAMPLE_ID) is None


def test_resolve_upload_path_caches_the_sidecar_and_checks_the_file(
    make_service: Callable[..., MockService], monkeypatch: pytest.MonkeyPatch
) -> None:
    service = make_service()
    path = register(service)
    service._uploads.clear()
    calls: list[str] = []
    read = service._read_upload_path

    def counted(upload_id: str) -> Path | None:
        calls.append(upload_id)
        return read(upload_id)

    monkeypatch.setattr(service, "_read_upload_path", counted)

    assert service._resolve_upload_path(SAMPLE_ID) == path.resolve()
    # The sidecar is read once; the second lookup answers from the cache even without it.
    (service.uploads_dir / f"{SAMPLE_ID}.json").unlink()
    assert service._resolve_upload_path(SAMPLE_ID) == path.resolve()
    assert calls == [SAMPLE_ID]

    path.unlink()
    assert service._resolve_upload_path(SAMPLE_ID) is None
    assert service._resolve_upload_path("upl_" + "b" * 16) is None
    assert calls == [SAMPLE_ID, "upl_" + "b" * 16]


def test_a_job_for_an_upload_resolves_its_local_source(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    path = register(service)

    job, created = service.create_job(CreateJobRequest(vod="9000000001", upload_id=SAMPLE_ID))

    assert created is True
    record = service._jobs[job.job_id]
    assert record.video_source == "upload"
    assert service._has_local_source(record)
    assert service._user_video_path_locked(record) == path.resolve()
    assert service._source_video_path_locked(record) == path
    assert service._source_video_path(record) == path.resolve()

    # The locked helpers read the cache; the unlocked one checks the file still exists.
    path.unlink()
    assert service._source_video_path(record) is None
    assert service._source_video_path_locked(record) == path.resolve()


def test_local_file_jobs_report_their_file_source(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    service = make_service()
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")

    job, _ = service.create_job(CreateJobRequest(vod="9000000001", video_path=str(video)))

    record = service._jobs[job.job_id]
    assert record.video_source == "file"
    assert service._user_video_path_locked(record) == video
    assert service._source_video_path_locked(record) == video
    assert service._source_video_path(record) == video


def test_youtube_source_only_applies_to_pipeline_youtube_jobs_without_a_file(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    mock_service = make_service()
    record = service_mod._JobRecord(
        "job_x",
        "yt-dQw4w9WgXcQ",
        None,
        service_mod._Timestamps(service_mod._utc_now(), service_mod._utc_now()),
        runner="pipeline",
    )
    # A mock runner or missing data dir has no downloaded YouTube video.
    assert mock_service._youtube_video_path(record) is None
    record.runner = "mock"
    mock_service.data_dir = tmp_path / "data"
    assert mock_service._youtube_video_path(record) is None
    record.runner = "pipeline"
    record.video_id = "9000000001"
    assert mock_service._youtube_video_path(record) is None
    record.video_path = str(tmp_path / "vod.mp4")
    record.video_id = "yt-dQw4w9WgXcQ"
    assert mock_service._youtube_video_path(record) is None
    record.video_path = None
    record.upload_id = SAMPLE_ID
    assert mock_service._youtube_video_path(record) is None
    record.upload_id = None
    expected = service_mod.youtube_video_path(tmp_path / "data", "yt-dQw4w9WgXcQ")
    assert mock_service._youtube_video_path(record) == expected
    assert mock_service._has_local_source(record)
