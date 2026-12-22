"""Limits and refusals of the backend: bounded filmstrips, browser origins and saved keys."""

import json
import os
from collections.abc import Sequence
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from autoclipper.api import ai_settings
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.timeline_media import (
    MAX_PENDING_FILMSTRIPS,
    MAX_TRACKED_FILMSTRIPS,
    Filmstrip,
    FilmstripCache,
    FilmstripRequest,
    TimelineFilmstrips,
)
from autoclipper.config import Settings, save_env_values
from autoclipper.ffmpeg import FFmpegError

API = "/api/v1"


def _service(tmp_path: Path) -> MockService:
    sample = tmp_path / "sample.mp4"
    sample.write_bytes(b"preview.mp4" * 100)
    return MockService(
        samples=SampleMedia(sample),
        output_dir=tmp_path / "artifacts",
        step_s=0.0,
        synchronous=True,
    )


def test_preparing_filmstrip_states_stay_bounded(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"fake video")
    registry = lambda path: f"med_{len(str(path))}"  # noqa: E731
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)

    for index in range(MAX_TRACKED_FILMSTRIPS + 88):
        start_s = index * 0.01
        state, key = sprites.get(video, start_s, start_s + 4.0, 2, 36)
        assert state.status == "preparing"
        assert key is not None

    assert len(sprites._states) <= MAX_TRACKED_FILMSTRIPS  # pyright: ignore[reportPrivateUsage]
    assert len(sprites._requests) <= MAX_TRACKED_FILMSTRIPS  # pyright: ignore[reportPrivateUsage]


def test_evicted_pending_filmstrips_are_not_built(tmp_path: Path) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"fake video")
    registry = lambda path: f"med_{len(str(path))}"  # noqa: E731
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)

    _, first_key = sprites.get(video, 0.0, 4.0, 2, 36)
    assert first_key is not None
    for index in range(1, MAX_PENDING_FILMSTRIPS + 1):
        _, key = sprites.get(video, index * 0.01, index * 0.01 + 4.0, 2, 36)
        assert key is not None

    assert sprites.source(first_key) is None
    sprites.build(first_key)
    assert not (tmp_path / "cache").exists()
    again, key = sprites.get(video, 0.0, 4.0, 2, 36)
    assert (again.status, key is not None) == ("preparing", True)


def test_mock_filmstrip_states_stay_bounded(tmp_path: Path) -> None:
    sample = tmp_path / "sample.mp4"
    sample.write_bytes(b"preview.mp4" * 100)

    def fake_filmstrip(
        source: Path,
        frame_times_s: Sequence[float],
        output: Path,
        /,
        *,
        tile_width: int,
        tile_height: int,
    ) -> None:
        del source, frame_times_s, tile_width, tile_height
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(b"jpeg")

    service = MockService(
        samples=SampleMedia(sample),
        output_dir=tmp_path / "artifacts",
        step_s=0.0,
        synchronous=True,
        auto_export_top=0,
        filmstrip_builder=fake_filmstrip,
    )
    with TestClient(create_app(service)) as client:
        job = client.post(f"{API}/jobs", json={"vod": "9000000001"}).json()
        for index in range(MAX_TRACKED_FILMSTRIPS + 88):
            start_s = index * 0.01
            timeline = service.candidate_timeline(job["job_id"], "c001", start_s, start_s + 4.0)
            assert timeline.status == "ready"

    assert len(service._filmstrips) <= MAX_TRACKED_FILMSTRIPS  # pyright: ignore[reportPrivateUsage]


def _evict_and_recreate(sprites: TimelineFilmstrips, video: Path) -> None:
    for index in range(MAX_PENDING_FILMSTRIPS):
        _, key = sprites.get(video, 1.0 + index * 0.01, 5.0 + index * 0.01, 2, 36)
        assert key is not None
    state, key = sprites.get(video, 0.0, 4.0, 2, 36)
    assert (state.status, key is not None) == ("preparing", True)


def test_recreated_filmstrip_keeps_request_after_predecessor_build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"fake video")
    registry = lambda path: f"med_{len(str(path))}"  # noqa: E731
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)
    _, key_a = sprites.get(video, 0.0, 4.0, 2, 36)
    assert key_a is not None

    def fake_build(request: FilmstripRequest) -> Filmstrip:
        del request
        _evict_and_recreate(sprites, video)
        return Filmstrip(
            path=video,
            frame_times_s=(1.0, 3.0),
            tile_width=160,
            tile_height=90,
            sampling="decoded",
        )

    monkeypatch.setattr(sprites.cache, "build", fake_build)
    sprites.build(key_a)

    assert sprites.source(key_a) is not None
    state, queued = sprites.get(video, 0.0, 4.0, 2, 36)
    assert (state.status, queued) == ("preparing", None)


def test_recreated_filmstrip_keeps_request_after_predecessor_build_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    video = tmp_path / "v.mp4"
    video.write_bytes(b"fake video")
    registry = lambda path: f"med_{len(str(path))}"  # noqa: E731
    sprites = TimelineFilmstrips(FilmstripCache(tmp_path / "cache"), registry)
    _, key_a = sprites.get(video, 0.0, 4.0, 2, 36)
    assert key_a is not None

    def fake_build(request: FilmstripRequest) -> Filmstrip:
        del request
        _evict_and_recreate(sprites, video)
        raise FFmpegError("boom")

    monkeypatch.setattr(sprites.cache, "build", fake_build)
    sprites.build(key_a)

    assert sprites.source(key_a) is not None
    state, queued = sprites.get(video, 0.0, 4.0, 2, 36)
    assert (state.status, queued) == ("preparing", None)


def test_empty_cors_origins_config_cannot_open_origin_checked_routes(
    tmp_path: Path,
) -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"AUTOCLIPPER_CORS_ORIGINS": ","})
    app = create_app(_service(tmp_path), cors_origins=())
    with TestClient(app) as client:
        response = client.put(
            f"{API}/settings",
            json={"output_folder": None},
            headers={"Origin": "https://evil.example"},
        )

    assert response.status_code == 403


@pytest.mark.parametrize("value", ["", "   ", "\t\n"])
def test_empty_or_whitespace_cors_origins_uses_the_default(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    default = ("http://localhost:3000", "http://127.0.0.1:3000")

    assert Settings.model_validate({"AUTOCLIPPER_CORS_ORIGINS": value}).cors_origins == default

    monkeypatch.setenv("AUTOCLIPPER_CORS_ORIGINS", value)
    assert Settings().cors_origins == default


@pytest.mark.parametrize("value", [" , ", ",,,", "  ,  "])
def test_cors_origins_with_separators_but_no_origins_is_rejected(value: str) -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"AUTOCLIPPER_CORS_ORIGINS": value})


def test_empty_allowlist_does_not_allow_browser_origins(tmp_path: Path) -> None:
    app = create_app(_service(tmp_path), cors_origins=())
    with TestClient(app) as client:
        settings_response = client.put(
            f"{API}/settings",
            json={"output_folder": None},
            headers={"Origin": "https://evil.example"},
        )
        local_response = client.put(f"{API}/settings", json={"output_folder": None})
        upload_response = client.post(
            f"{API}/uploads?filename=vod.mp4",
            content=b"video-bytes",
            headers={"Origin": "https://evil.example"},
        )

    assert (
        settings_response.status_code,
        settings_response.json()["error"]["code"],
    ) == (403, "origin_not_allowed")
    assert local_response.status_code == 200
    assert (
        upload_response.status_code,
        upload_response.json()["error"]["code"],
    ) == (403, "origin_not_allowed")


def test_ai_settings_load_rejects_key_with_trailing_newline(tmp_path: Path) -> None:
    path = tmp_path / ai_settings.FILE_NAME
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "enabled": True,
                "provider": "deepseek",
                "api_key": "sk-test-12345678\n",
            }
        ),
        encoding="utf-8",
    )

    saved = ai_settings.load(path)

    assert saved.enabled is False
    assert saved.api_key is None


def test_ai_settings_save_rejects_key_with_trailing_newline(tmp_path: Path) -> None:
    path = tmp_path / ai_settings.FILE_NAME

    with pytest.raises(ValueError, match="API key"):
        ai_settings.save(
            path,
            ai_settings.SavedAiHelper(
                enabled=True,
                provider="deepseek",
                api_key=SecretStr("sk-test-12345678\n"),
            ),
        )

    assert not path.exists()


def test_ai_key_api_normalizes_outer_newlines_and_rejects_inner_ones(
    tmp_path: Path,
) -> None:
    service = _service(tmp_path)
    with TestClient(create_app(service)) as client:
        normalized = client.put(
            f"{API}/ai-helper",
            json={
                "enabled": True,
                "provider": "deepseek",
                "api_key": "sk-test-12345678\n",
            },
        )
        raw = json.loads(
            (tmp_path / "artifacts" / ai_settings.FILE_NAME).read_text(encoding="utf-8")
        )
        rejected = client.put(
            f"{API}/ai-helper",
            json={
                "enabled": True,
                "provider": "deepseek",
                "api_key": "sk-test-1234\n5678",
            },
        )

    assert normalized.status_code == 200, normalized.text
    assert raw["api_key"] == "sk-test-12345678"
    assert rejected.status_code == 422
    assert rejected.json()["error"]["code"] == "invalid_api_key"
    assert "sk-test" not in rejected.text


def test_save_env_values_does_not_clobber_a_predictable_temp_path(tmp_path: Path) -> None:
    path = tmp_path / ".env"
    sentinel = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    sentinel.write_text("do not touch", encoding="utf-8")

    save_env_values({"TWITCH_CLIENT_ID": "fake-client-id-4f1d"}, path)

    assert sentinel.read_text(encoding="utf-8") == "do not touch"
    assert path.read_text(encoding="utf-8") == "TWITCH_CLIENT_ID=fake-client-id-4f1d\n"
