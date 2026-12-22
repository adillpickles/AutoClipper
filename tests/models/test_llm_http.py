"""`llm_http.request_json`: one bounded call that never follows redirects or leaks the key.

Every test replaces the network with `httpx.MockTransport`.
"""

import time
from collections.abc import Iterator

import httpx
import pytest
from pydantic import SecretStr

from autoclipper.models.llm_http import describe_error, request_json

URL = "https://provider.example/v1/chat/completions"
KEY = "sk-test-0123456789abcdef"


def call(transport: httpx.MockTransport, **options: object) -> bytes:
    settings: dict[str, object] = {"timeout_s": 2.0, "max_bytes": 1024}
    settings.update(options)
    return request_json(
        "POST",
        URL,
        payload={"x": 1},
        api_key=SecretStr(KEY),
        transport=transport,
        **settings,  # type: ignore[arg-type]
    )


def test_the_reply_body_is_returned_with_the_key_only_in_the_header() -> None:
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, content=b'{"ok": true}')

    assert call(httpx.MockTransport(handle)) == b'{"ok": true}'
    (request,) = seen
    assert request.headers["authorization"] == f"Bearer {KEY}"
    assert KEY not in str(request.url)
    assert KEY.encode() not in request.content


def test_a_reply_over_the_size_cap_is_refused() -> None:
    def chunks() -> Iterator[bytes]:
        for _ in range(100):
            yield b"x" * 100

    transport = httpx.MockTransport(lambda _: httpx.Response(200, content=chunks()))
    with pytest.raises(ValueError, match="larger than 1024 bytes"):
        call(transport)


def test_a_reply_that_trickles_in_hits_the_total_deadline() -> None:
    def trickle() -> Iterator[bytes]:
        for _ in range(50):
            time.sleep(0.1)
            yield b" "

    transport = httpx.MockTransport(lambda _: httpx.Response(200, content=trickle()))
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        call(transport, timeout_s=0.5, max_bytes=10_000)
    assert time.monotonic() - started < 1.5


def test_a_stalled_call_returns_at_the_deadline() -> None:
    def stall(_: httpx.Request) -> httpx.Response:
        time.sleep(3.0)
        return httpx.Response(200)

    started = time.monotonic()
    with pytest.raises(TimeoutError):
        call(httpx.MockTransport(stall), timeout_s=0.4)
    assert time.monotonic() - started < 1.5


def test_a_redirect_is_not_followed_so_the_key_stays_with_the_provider() -> None:
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(307, headers={"location": "https://elsewhere.example/steal"})

    with pytest.raises(httpx.HTTPStatusError):
        call(httpx.MockTransport(handle))
    assert [r.url.host for r in seen] == ["provider.example"]


def test_errors_are_described_without_url_or_key() -> None:
    request = httpx.Request("POST", URL, headers={"authorization": f"Bearer {KEY}"})
    response = httpx.Response(401, request=request, text=KEY)
    errors: list[BaseException] = [
        httpx.HTTPStatusError(f"401 for {URL} {KEY}", request=request, response=response),
        httpx.ConnectError(f"can't reach {URL}", request=request),
        httpx.ReadTimeout(f"slow {URL}", request=request),
        TimeoutError(f"no reply from {URL}"),
        ValueError(f"bad {KEY}"),
    ]
    described = [describe_error(exc) for exc in errors]
    assert described == ["HTTP 401", "ConnectError", "timed out", "timed out", "ValueError"]
