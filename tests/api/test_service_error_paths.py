"""Edge cases of error paths and background-item guards in autoclipper.api.service."""

from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from autoclipper.api import service as service_mod
from autoclipper.api.service import (
    ApiException,
    MockService,
    SampleMedia,
    ensure_sample_media,
)
from autoclipper.export.captions import CaptionLine, Word
from autoclipper.export.clip import ClipSpec
from autoclipper.ffmpeg import FFmpegCommand, FFmpegError
from autoclipper.schemas import (
    BUILTIN_PROFILES,
    CheckAiKeyRequest,
    CreateExportRequest,
    CreateJobRequest,
    Profile,
    UpdateAiHelperRequest,
    UpdateProfilesRequest,
)

VOD = "9000000001"
KEY = "sk-test-0123456789abcdef"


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
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        services.append(service)
        return service

    yield build
    for service in services:
        service.close()


def line(text: str = "hello", start: float = 0.1, end: float = 2.0) -> CaptionLine:
    return CaptionLine(text, start, end, (Word(text, start, end),))


# --- Sample media ------------------------------------------------------------------------------


def test_ensure_sample_media_regenerates_a_damaged_or_streamless_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "media"
    directory.mkdir()
    path = directory / "preview.mp4"
    path.write_bytes(b"broken")
    calls: list[Path] = []

    def fake_probe(target: Path) -> SimpleNamespace:
        calls.append(target)
        if len(calls) == 1:
            raise FFmpegError("damaged")
        return SimpleNamespace(duration_s=10.0, video_streams=[])

    def fake_run(command: FFmpegCommand, timeout_s: float | None = None) -> SimpleNamespace:
        del timeout_s
        Path(command.args[-1]).write_bytes(b"fresh")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(service_mod, "probe", fake_probe)
    monkeypatch.setattr(service_mod, "run_command", fake_run)

    first = ensure_sample_media(directory, preview_duration_s=6.0)
    assert first.preview == path
    assert path.read_bytes() == b"fresh"
    assert not (directory / "preview.part.mp4").exists()

    # The now-readable file has no video stream: it is generated again.
    second = ensure_sample_media(directory, preview_duration_s=6.0)
    assert second.preview == path
    assert len(calls) == 2


def test_ensure_sample_media_reuses_a_valid_file_and_cleans_up_failed_generation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "media"
    directory.mkdir()
    path = directory / "preview.mp4"
    path.write_bytes(b"valid")
    monkeypatch.setattr(
        service_mod,
        "probe",
        lambda target: SimpleNamespace(duration_s=10.0, video_streams=[object()]),
    )
    monkeypatch.setattr(
        service_mod,
        "run_command",
        lambda *args, **kwargs: pytest.fail("should not regenerate a valid file"),
    )

    assert ensure_sample_media(directory, preview_duration_s=6.0).preview == path

    def failing_run(command: object, timeout_s: float | None = None) -> SimpleNamespace:
        del command, timeout_s
        raise FFmpegError("no ffmpeg")

    monkeypatch.setattr(
        service_mod, "probe", lambda target: (_ for _ in ()).throw(FFmpegError("x"))
    )
    monkeypatch.setattr(service_mod, "run_command", failing_run)
    with pytest.raises(FFmpegError, match="no ffmpeg"):
        ensure_sample_media(directory, preview_duration_s=6.0)
    assert not (directory / "preview.part.mp4").exists()


# --- AI helper and profile validation ----------------------------------------------------------


def test_update_ai_helper_reports_a_failed_save_and_validates_inputs(
    make_service: Callable[..., MockService], monkeypatch: pytest.MonkeyPatch
) -> None:
    service = make_service()

    with pytest.raises(ApiException) as bad_key:
        service.update_ai_helper(
            UpdateAiHelperRequest(enabled=True, provider="deepseek", api_key="has spaces here")
        )
    assert (bad_key.value.status, bad_key.value.error.code) == (422, "invalid_api_key")

    def fail_save(path: Path, saved: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(service_mod.ai_settings, "save", fail_save)
    with pytest.raises(ApiException) as failed:
        service.update_ai_helper(
            UpdateAiHelperRequest(enabled=True, provider="deepseek", api_key=KEY)
        )
    assert (failed.value.status, failed.value.error.code) == (500, "internal_error")
    assert "couldn't save" in failed.value.error.message
    assert service.get_ai_helper().enabled is False


def test_check_ai_key_without_any_key_asks_for_one(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()

    result = service.check_ai_key(CheckAiKeyRequest(provider="deepseek"))

    assert result.ok is False
    assert result.message == "Paste an API key first."


def test_update_profiles_checks_layout_and_caption_style_fields(
    make_service: Callable[..., MockService],
) -> None:
    service = make_service()
    custom = Profile(profile_id="mine", name="Mine")
    for field, value in (("layout", "upside_down"), ("caption_style", "neon")):
        bad_profile = custom.model_copy(update={field: value})  # bypasses schema validation
        request = UpdateProfilesRequest(
            profiles=[*BUILTIN_PROFILES, bad_profile],
            default_profile_id="clips",
        )
        with pytest.raises(ApiException) as invalid:
            service.update_profiles(request)
        assert (invalid.value.status, invalid.value.error.code) == (422, "invalid_request")
        assert invalid.value.error.details == {"fields": [f"profiles.3.{field}"]}
    assert service.get_profiles().profiles == BUILTIN_PROFILES


# --- Caption caches and sources ----------------------------------------------------------------


def test_candidate_captions_prefers_the_newest_captioned_render(
    make_service: Callable[..., MockService], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Both finish in the same moment (Windows' clock can stand still for 15 ms).
    now = datetime(2026, 7, 14, tzinfo=UTC)
    service = make_service(clock=lambda: now)
    job, _ = service.create_job(CreateJobRequest(vod=VOD))
    first = service.create_export(
        CreateExportRequest(
            job_id=job.job_id,
            candidate_id="c001",
            start_s=118.0,
            end_s=148.0,
            layout="center_crop",
            captions=True,
        )
    )[0]
    second = service.create_export(
        CreateExportRequest(
            job_id=job.job_id,
            candidate_id="c001",
            start_s=119.0,
            end_s=148.0,
            layout="center_crop",
            captions=True,
        )
    )[0]
    service_mod._save_caption_lines(service._renders[first.export_id].file, [line("first")])  # pyright: ignore[reportArgumentType,reportPrivateUsage]
    service_mod._save_caption_lines(service._renders[second.export_id].file, [line("second")])  # pyright: ignore[reportArgumentType,reportPrivateUsage]

    captions = service.candidate_captions(job.job_id, "c001")

    assert captions.status == "ready"
    assert captions.export_id == second.export_id
    assert captions.lines[0].text == "second"

    # Once the newest file is gone, the older captioned render answers instead.
    service._renders[second.export_id].file.unlink()  # pyright: ignore[reportPrivateUsage,reportOptionalMemberAccess]
    fallback = service.candidate_captions(job.job_id, "c001")
    assert fallback.export_id == first.export_id
    assert fallback.lines[0].text == "first"

    # With the files gone there is nothing to read.
    service._renders[first.export_id].file.unlink()  # pyright: ignore[reportPrivateUsage,reportOptionalMemberAccess]
    assert service.candidate_captions(job.job_id, "c001").status == "none"
