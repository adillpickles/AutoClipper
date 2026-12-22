"""Edge cases of `autoclipper.api.uploads`."""

import asyncio
import json
import logging
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import pytest
from fastapi import FastAPI
from starlette.types import Message, Scope

from autoclipper.api import uploads
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.uploads import create_uploads_router

API = "/api/v1"


@dataclass(frozen=True, slots=True)
class SentResponse:
    status: int
    headers: dict[str, str]
    body: bytes


@pytest.fixture
def service(tmp_path: Path) -> Iterator[MockService]:
    sample = tmp_path / "samples" / "preview.mp4"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_bytes(b"preview")
    svc = MockService(
        samples=SampleMedia(sample),
        output_dir=tmp_path / "artifacts",
        step_s=0.0,
        synchronous=True,
        probe_video=lambda path: path.suffix == ".mp4",
    )
    yield svc
    svc.close()


def _upload(
    service: MockService,
    *,
    query: bytes = b"filename=vod.mp4",
    headers: Sequence[tuple[bytes, bytes]] = (),
    messages: Sequence[Message],
) -> SentResponse:
    app = FastAPI()
    app.include_router(create_uploads_router(service, prefix=API, allowed_origins=()))
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": f"{API}/uploads",
        "raw_path": f"{API}/uploads".encode("ascii"),
        "query_string": query,
        "root_path": "",
        "headers": [
            (b"host", b"testserver"),
            (b"content-type", b"application/octet-stream"),
            *headers,
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 8000),
    }
    remaining = list(messages)
    sent: list[Message] = []

    async def run() -> None:
        never = asyncio.Event()

        async def receive() -> Message:
            if remaining:
                return remaining.pop(0)
            await never.wait()
            return {"type": "http.disconnect"}

        async def send(message: Message) -> None:
            sent.append(message)

        await app(scope, receive, send)

    asyncio.run(run())
    start = next(m for m in sent if m["type"] == "http.response.start")
    response_headers = {
        key.decode("latin-1").lower(): value.decode("latin-1")
        for key, value in start.get("headers", [])
    }
    body = b"".join(
        message.get("body", b"") for message in sent if message["type"] == "http.response.body"
    )
    return SentResponse(int(start["status"]), response_headers, body)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, None),
        ("vod.mp4", "vod.mp4"),
        ("C:\\Users\\Stream\\Videos\\my vod.mp4", "my vod.mp4"),
        ("C:/Users/Stream/Videos/my vod.mp4", "my vod.mp4"),
        (".", None),
        ("..", None),
        ("folder/", None),
        ("folder\\..", None),
        ("   ", None),
        ("vod\x07.mp4", None),
        ("vod\x7f.mp4", None),
    ],
    ids=[
        "none",
        "plain",
        "windows-path",
        "posix-path",
        "dot",
        "dot-dot",
        "folder-slash",
        "folder-backslash",
        "blank",
        "bell",
        "delete",
    ],
)
def test_sanitize_upload_filename_keeps_only_a_safe_basename(
    raw: str | None, expected: str | None
) -> None:
    assert uploads.sanitize_upload_filename(raw) == expected


def test_parse_content_length_accepts_trimmed_digits_and_rejects_garbage() -> None:
    parse_content_length = uploads._parse_content_length  # pyright: ignore[reportPrivateUsage]

    assert parse_content_length(None) is None
    assert parse_content_length(" 42 ") == 42
    assert parse_content_length("0") == 0
    for raw in ("", "   ", "-3", "1.5", "12x", "abc"):
        with pytest.raises(ValueError, match="invalid Content-Length"):
            parse_content_length(raw)


def test_validate_video_file_reports_unreadable_files_as_invalid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing = tmp_path / "missing.mp4"
    not_video = tmp_path / "notes.txt"
    not_video.write_bytes(b"text")
    empty = tmp_path / "empty.mp4"
    empty.write_bytes(b"")
    unreadable = tmp_path / "locked.mp4"
    unreadable.write_bytes(b"video")
    good = tmp_path / "good.mp4"
    good.write_bytes(b"video")
    real_open = Path.open

    def open_file(path: Path, *args: object, **kwargs: object) -> object:
        if path == unreadable:
            raise PermissionError("denied")
        return real_open(path, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "open", open_file)

    assert uploads.validate_video_file(missing) == (False, None)
    assert uploads.validate_video_file(not_video) == (False, None)
    assert uploads.validate_video_file(empty) == (False, None)
    assert uploads.validate_video_file(unreadable) == (False, None)
    assert uploads.validate_video_file(good, probe_video=lambda _: True) == (True, None)
    assert uploads.validate_video_file(good, probe_video=lambda _: False) == (False, None)


def test_upload_rejects_a_non_numeric_content_length(service: MockService) -> None:
    response = _upload(
        service,
        headers=[(b"content-length", b"not-a-number")],
        messages=[{"type": "http.request", "body": b"x", "more_body": False}],
    )

    assert response.status == 422
    assert json.loads(response.body)["error"] == {
        "code": "invalid_request",
        "message": "The request is invalid: Content-Length must be a non-negative integer.",
        "details": {"fields": ["content-length"]},
    }
    assert list(service.uploads_dir.glob("*")) == []


def test_upload_rejects_a_filename_that_sanitizes_to_nothing(service: MockService) -> None:
    response = _upload(
        service,
        query=b"filename=..",
        messages=[{"type": "http.request", "body": b"video", "more_body": False}],
    )

    assert response.status == 422
    assert json.loads(response.body)["error"] == {
        "code": "invalid_video_upload",
        "message": "That filename isn't valid. Choose a video file and try again.",
        "details": None,
    }
    assert list(service.uploads_dir.glob("*")) == []


def test_upload_rejects_an_empty_stream_without_a_content_length(service: MockService) -> None:
    response = _upload(
        service,
        messages=[{"type": "http.request", "body": b"", "more_body": False}],
    )

    assert response.status == 422
    assert json.loads(response.body)["error"] == {
        "code": "invalid_video_upload",
        "message": "The uploaded video file is empty.",
        "details": None,
    }
    assert list(service.uploads_dir.glob("*")) == []


def test_upload_flushes_a_chunk_that_fills_the_buffer_exactly(
    service: MockService, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("autoclipper.api.uploads._WRITE_BUFFER_BYTES", 4)

    response = _upload(
        service,
        messages=[{"type": "http.request", "body": b"abcd", "more_body": False}],
    )

    assert response.status == 201, response.body
    uploaded = json.loads(response.body)
    assert uploaded["filename"] == "vod.mp4"
    assert uploaded["size_bytes"] == 4
    assert (service.uploads_dir / f"{uploaded['upload_id']}.mp4").read_bytes() == b"abcd"


def test_upload_succeeds_when_a_non_disconnect_event_arrives_before_probing_ends(
    service: MockService,
) -> None:
    """Only ``http.disconnect`` cancels an already-finished body; another event is ignored."""
    response = _upload(
        service,
        messages=[
            {"type": "http.request", "body": b"video", "more_body": False},
            {"type": "http.request", "body": b"", "more_body": False},
        ],
    )

    assert response.status == 201, response.body
    uploaded = json.loads(response.body)
    assert uploaded["size_bytes"] == 5
    assert (service.uploads_dir / f"{uploaded['upload_id']}.mp4").read_bytes() == b"video"


def test_upload_logs_when_a_partial_file_cannot_be_removed(
    service: MockService,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    real_unlink = Path.unlink

    def unlink(path: Path, missing_ok: bool = False) -> None:
        if path.name.endswith(".part.mp4"):
            raise OSError("file is locked")
        real_unlink(path, missing_ok=missing_ok)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", unlink)
        with caplog.at_level(logging.ERROR, logger="autoclipper.api.uploads"):
            response = _upload(
                service,
                messages=[{"type": "http.request", "body": b"video", "more_body": False}],
            )

    assert response.status == 201, response.body
    uploaded = json.loads(response.body)
    assert (service.uploads_dir / f"{uploaded['upload_id']}.mp4").read_bytes() == b"video"
    assert "could not remove upload file" in caplog.text
    # The partial file had already been renamed into place, so only the finished file remains.
    assert list(service.uploads_dir.glob("*.part.mp4")) == []
