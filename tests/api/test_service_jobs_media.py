"""Edge cases of job listing, deletion and media edge paths in autoclipper.api.service."""

from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from autoclipper.api import service as service_mod
from autoclipper.api.service import (
    ApiException,
    MockService,
    SampleMedia,
    _FileMediaState,
)
from autoclipper.export.clip import ClipSpec
from autoclipper.export.cut import Interval
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import CreateExportRequest, CreateJobRequest

VOD = "9000000001"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


class FakeRenderer:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.specs: list[ClipSpec] = []

    def __call__(
        self,
        spec: ClipSpec,
        /,
        *,
        region: object = None,
        transcriber: object = None,
        on_stage: Callable[[str], None] = lambda stage: None,
        on_warning: object = None,
        on_framing: object = None,
        on_caption_lines: object = None,
    ) -> object:
        self.specs.append(spec)
        on_stage("rendering")
        if self.error is not None:
            raise self.error
        spec.output.parent.mkdir(parents=True, exist_ok=True)
        spec.output.write_bytes(b"clip")
        return None


class FakeHighlightsRenderer:
    def __call__(
        self,
        request: HighlightsRequest,
        /,
        *,
        transcriber: object = None,
        on_stage: Callable[[str], None] = lambda stage: None,
    ) -> HighlightsResult:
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
            "auto_export_top": 0,
            "probe_video": lambda path: path.suffix == ".mp4",
            "render": FakeRenderer(),
            "highlights_render": FakeHighlightsRenderer(),
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        services.append(service)
        return service

    yield build
    for service in services:
        service.close()


def make_job(service: MockService, vod: str = VOD, **kwargs: object) -> str:
    request = CreateJobRequest(vod=vod, **kwargs)  # type: ignore[arg-type]
    job, _ = service.create_job(request)
    return job.job_id


# --- Listing and cursors -----------------------------------------------------------------------


@pytest.mark.parametrize(
    "before",
    [
        "not-a-cursor",
        "2026-10-21T12:00:00+00:00|not-int|job_a",
        "2026-10-21T12:00:00+00:00|1|bad id!",
        "2026-10-21T12:00:00|1|job_a",
    ],
)
def test_list_jobs_rejects_malformed_cursors(
    make_service: Callable[..., MockService], before: str
) -> None:
    service = make_service()

    with pytest.raises(ApiException) as caught:
        service.list_jobs(before=before)

    assert (caught.value.status, caught.value.error.code) == (422, "invalid_request")
    assert caught.value.error.details == {"fields": ["query.before"]}


def test_list_jobs_rejects_a_cursor_with_an_offset(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()

    with pytest.raises(ApiException) as caught:
        service.list_jobs(before="2026-10-21T12:00:00+00:00|1|job_a", offset=1)

    assert caught.value.status == 422
    assert caught.value.error.code == "invalid_request"


def test_list_job_channels_joins_a_login_only_row_to_the_same_channels_id(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    first = make_job(service)
    second = make_job(service, vod="9000000003")
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        a = service._jobs[first]  # pyright: ignore[reportPrivateUsage]
        b = service._jobs[second]  # pyright: ignore[reportPrivateUsage]
        a.broadcaster_id = "123"
        a.broadcaster_login = "chan"
        a.broadcaster_display_name = "Chan"
        b.broadcaster_id = None
        b.broadcaster_login = "Chan"
        b.broadcaster_display_name = "Channel Name"

    channels = service.list_job_channels(jobs_per_channel=5)

    assert len(channels.items) == 1
    channel = channels.items[0]
    assert channel.key == "123"
    assert channel.vod_count == 2
    assert channel.broadcaster_id == "123"
    assert channel.broadcaster_login == "Chan"
    assert channel.broadcaster_display_name == "Channel Name"


# --- Deleting ----------------------------------------------------------------------------------


def test_delete_job_refuses_a_job_already_being_deleted(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    job_id = make_job(service)
    service._deleting.add(job_id)  # pyright: ignore[reportPrivateUsage]

    with pytest.raises(ApiException) as caught:
        service.delete_job(job_id)

    assert (caught.value.status, caught.value.error.code) == (409, "job_in_progress")
    service._deleting.discard(job_id)  # pyright: ignore[reportPrivateUsage]


def test_delete_job_reports_a_result_file_that_cannot_be_removed(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    job_id = make_job(service)
    result_path = service._jobs[job_id].result_path  # pyright: ignore[reportPrivateUsage]
    assert result_path is not None
    assert result_path.is_file()
    result_path.unlink()
    result_path.mkdir(parents=True)  # a directory at the result path can't be unlinked

    with pytest.raises(ApiException) as caught:
        service.delete_job(job_id)

    assert (caught.value.status, caught.value.error.code) == (500, "delete_failed")
    assert job_id in service._jobs  # pyright: ignore[reportPrivateUsage]


def test_delete_job_forgets_its_media_state_and_segments(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    service = make_service()
    job_id = make_job(service)
    source = tmp_path / "segment.mp4"
    source.write_bytes(b"x")
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._file_media[job_id] = _FileMediaState("preparing")  # pyright: ignore[reportPrivateUsage]
        service._segments[(job_id, "c001")] = service_mod._SegmentState(  # pyright: ignore[reportPrivateUsage]
            "ready", 0.0, 10.0, path=source, begin_s=0.0, end_s=10.0
        )
        service._framings[(job_id, "c001", 0.0, 10.0)] = service_mod._FramingState(  # pyright: ignore[reportPrivateUsage]
            "preparing", source, Interval(0.0, 10.0)
        )

    deleted = service.delete_job(job_id)

    assert deleted.deleted is True
    assert service._file_media == {}  # pyright: ignore[reportPrivateUsage]
    assert service._segments == {}  # pyright: ignore[reportPrivateUsage]
    assert service._framings == {}  # pyright: ignore[reportPrivateUsage]


def test_a_result_file_that_became_unreadable_is_reported_missing(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    job_id = make_job(service)
    record = service._jobs[job_id]  # pyright: ignore[reportPrivateUsage]
    assert record.result_path is not None
    record.result_path.write_text("{not json", encoding="utf-8")
    record.result = None

    summary = service.job_status([job_id])[0]
    with pytest.raises(ApiException) as caught:
        service.get_result(job_id)

    assert summary.result_available is False
    assert (caught.value.status, caught.value.error.code) == (404, "result_file_missing")


# --- Media preview edge paths ------------------------------------------------------------------


def test_local_file_preview_failure_is_reported_and_retried(
    make_service: Callable[..., MockService],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = make_service()
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")
    job_id = make_job(service, video_path=str(video))

    def fail_prepare(*args: object, **kwargs: object) -> tuple[Path, Interval]:
        raise RuntimeError("cannot transcode")

    monkeypatch.setattr(service_mod, "_prepare_preview", fail_prepare)
    failed = service.candidate_media(job_id, "c001")

    assert failed.preview.status == "unavailable"
    assert failed.preview.reason == "fetch_failed"
    assert failed.preview.message == service_mod._LOCAL_PREVIEW_FAILED
    assert job_id not in service._file_media  # pyright: ignore[reportPrivateUsage]

    def succeed_prepare(
        source: Path, target: Path, *, origin_s: float, **kwargs: object
    ) -> tuple[Path, Interval]:
        del target, kwargs
        return source, Interval(origin_s, 360.0)

    monkeypatch.setattr(service_mod, "_prepare_preview", succeed_prepare)
    ready = service.candidate_media(job_id, "c001")

    assert ready.preview.status == "available"
    assert ready.preview.kind == "video_file"
    assert ready.preview.url is not None
    assert ready.preview.url.startswith("/api/v1/media/med_")
    assert ready.export.status == "available"


def test_local_file_preview_that_does_not_cover_the_candidate_is_unavailable(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    service = make_service()
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"video")
    job_id = make_job(service, video_path=str(video))
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._file_media[job_id] = _FileMediaState(  # pyright: ignore[reportPrivateUsage]
            "ready", media_id="med_short", coverage=Interval(0.0, 5.0)
        )

    media = service.candidate_media(job_id, "c001")

    assert media.preview.status == "unavailable"
    assert media.preview.reason == "fetch_failed"
    assert media.preview.message == service_mod._LOCAL_PREVIEW_UNCOVERED
    assert media.export.status == "available"


def test_automatic_render_failure_is_counted_in_the_job_summary(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service(
        auto_export_top=1,
        render=FakeRenderer(error=RuntimeError("render bug")),
    )

    job_id = make_job(service)
    job = service.get_job(job_id)
    summary = service.job_status([job_id])[0]

    assert job.state == "done"
    assert job.automatic_renders is not None
    assert job.automatic_renders.total == 1
    assert job.automatic_renders.done == 0
    assert job.automatic_renders.failed == 1
    assert summary.automatic_renders is not None
    assert summary.automatic_renders.failed == 1


def test_candidate_media_for_a_job_without_a_segment_fetcher_explains_itself(
    make_service: Callable[..., MockService], tmp_path: Path
) -> None:
    service = make_service(
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=IngestTools,
        segment_fetcher=lambda video_id, begin, end: (_ for _ in ()).throw(
            AssertionError("unused")
        ),
    )
    # The pipeline runner's synchronous mock-like analysis is not configured here: create the
    # job record directly in the finished state the media endpoint expects.
    from autoclipper.api import mock

    result = mock.scenario_for(VOD).result
    assert result is not None
    record = service_mod._JobRecord(
        "job_pipeline",
        VOD,
        None,
        service_mod._Timestamps(service_mod._utc_now(), service_mod._utc_now()),
        runner="pipeline",
        state="done",
        result=result,
    )
    with service._lock:  # pyright: ignore[reportPrivateUsage]
        service._jobs[record.job_id] = record  # pyright: ignore[reportPrivateUsage]
    service.segment_fetcher = None

    media = service.candidate_media("job_pipeline", "c001")

    assert media.preview.status == "unavailable"
    assert media.preview.reason == "fetch_failed"
    assert media.preview.message == service_mod._PIPELINE_MEDIA_IN_MOCK
    assert media.export.status == "unavailable"
    assert media.export.message == service_mod._PIPELINE_MEDIA_IN_MOCK


def test_an_export_render_can_use_the_job_and_candidate_media(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    job_id = make_job(service)
    export, created = service.create_export(
        CreateExportRequest(
            job_id=job_id,
            candidate_id="c001",
            start_s=118.0,
            end_s=148.0,
            layout="center_crop",
            captions=False,
        )
    )
    assert created is True
    assert export.state == "queued"  # the response snapshots the record as created
    assert service.get_export(export.export_id).state == "done"
    assert service.export_file(export.export_id)[1].endswith(".mp4")
