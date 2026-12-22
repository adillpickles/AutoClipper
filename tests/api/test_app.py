"""Edge cases of `autoclipper.api.app`."""

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Generator, Iterator
from pathlib import Path
from typing import cast

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Scope

from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia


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


def _request() -> Request:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/api/v1/health",
        "raw_path": b"/api/v1/health",
        "query_string": b"",
        "root_path": "",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 8000),
    }
    return Request(scope)


def _call_handler(app: FastAPI, key: type[Exception], exc: Exception) -> Response:
    handler = cast(
        Callable[[Request, Exception], Awaitable[Response]],
        app.exception_handlers[key],
    )

    async def call() -> Response:
        return await handler(_request(), exc)

    return asyncio.run(call())


def test_attachment_header_quotes_names_that_are_not_plain_ascii() -> None:
    from autoclipper.api.app import _attachment  # pyright: ignore[reportPrivateUsage]

    assert _attachment("plain-name.zip") == 'attachment; filename="plain-name.zip"'
    assert _attachment("clip é.zip") == "attachment; filename*=utf-8''clip%20%C3%A9.zip"


def test_invalid_request_message_ignores_malformed_error_entries_and_continues() -> None:
    from autoclipper.api.app import _invalid_request_message  # pyright: ignore[reportPrivateUsage]

    message, fields = _invalid_request_message(
        [
            {"type": "value_error", "loc": ()},
            "not an error dict",
            {"type": "missing", "loc": ("body", "vod")},
            {"type": "extra_forbidden", "loc": ("body", "extra")},
        ]
    )

    assert message == "The request is invalid: vod is required."
    assert fields == ["vod", "extra"]


def test_desktop_bootstrap_rejects_wrong_content_type_oversized_body_and_bad_form(
    service: MockService,
) -> None:
    origin = "http://127.0.0.1:47300"
    app = create_app(
        service,
        cors_origins=(origin,),
        desktop_session_token=SecretStr("fake-desktop-session-token-for-coverage"),
    )
    form_type = {"Content-Type": "application/x-www-form-urlencoded"}

    with TestClient(app) as client:
        wrong_type = client.post(
            "/desktop-session",
            content=b"ticket=x",
            headers={"Content-Type": "text/plain"},
        )
        too_large = client.post(
            "/desktop-session",
            content=b"a" * 513,
            headers=form_type,
        )
        missing_ticket = client.post(
            "/desktop-session",
            content=f"destination={origin}".encode(),
            headers=form_type,
        )
        two_destinations = client.post(
            "/desktop-session",
            content=f"ticket=x&destination={origin}&destination={origin}".encode(),
            headers=form_type,
        )

    for response in (wrong_type, too_large, missing_ticket, two_destinations):
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "desktop_session_required"
        assert response.headers["cache-control"] == "no-store"
        assert "set-cookie" not in response.headers


def test_unexpected_http_errors_use_the_internal_error_envelope(service: MockService) -> None:
    app = create_app(service)

    response = _call_handler(app, StarletteHTTPException, StarletteHTTPException(418, "teapot"))

    assert response.status_code == 418
    assert response.headers["content-type"] == "application/json; charset=utf-8"
    assert json.loads(bytes(response.body))["error"] == {
        "code": "internal_error",
        "message": "Something went wrong on the server. Try again.",
        "details": None,
    }


def test_the_fallback_exception_handler_logs_and_returns_a_500(
    service: MockService, caplog: pytest.LogCaptureFixture
) -> None:
    app = create_app(service)
    error = RuntimeError("kaboom")

    with caplog.at_level(logging.ERROR, logger="autoclipper.api.app"):
        response = _call_handler(app, Exception, error)

    assert response.status_code == 500
    assert json.loads(bytes(response.body)) == {
        "error": {
            "code": "internal_error",
            "message": "Something went wrong on the server. Try again.",
            "details": None,
        }
    }
    records = [record for record in caplog.records if record.name == "autoclipper.api.app"]
    assert len(records) == 1
    assert records[0].getMessage().startswith("unhandled API error: RuntimeError('kaboom')")
    assert records[0].exc_info is not None
    assert records[0].exc_info[1] is error


def test_closing_a_stream_that_is_still_running_warns(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from autoclipper.api.app import (  # pyright: ignore[reportPrivateUsage]
        _ClosingStreamingResponse,
    )

    class StuckSource:
        def close(self) -> None:
            raise ValueError("generator already executing")

    response = _ClosingStreamingResponse(
        cast(Generator[bytes], StuckSource()),
        media_type="application/zip",
        headers={},
    )
    with caplog.at_level(logging.WARNING, logger="autoclipper.api.app"):
        response._close_source()  # pyright: ignore[reportPrivateUsage]

    assert "could not close a streamed download: its generator is still running" in caplog.text
