"""Direct unit tests for the ``Origin`` allowlist and its 403 envelope."""

import json

import pytest
from fastapi import Request

from autoclipper.api.origins import OriginCheck, origin_forbidden
from autoclipper.schemas import ErrorResponse


def _request(origin: str | None = None) -> Request:
    headers = [] if origin is None else [(b"origin", origin.encode("utf-8"))]
    return Request(
        {
            "type": "http",
            "method": "PUT",
            "path": "/api/v1/settings",
            "headers": headers,
            "query_string": b"",
        }
    )


def test_requests_without_an_origin_header_are_allowed() -> None:
    check = OriginCheck(["http://localhost:3000"])
    assert check.allows(_request(None))


def test_an_empty_allowlist_rejects_every_browser_origin() -> None:
    check = OriginCheck([])
    assert not check.allows(_request("https://evil.example"))
    assert not check.allows(_request("null"))
    assert not check.allows(_request("http://localhost:3000"))
    assert check.allows(_request(None))


def test_blank_allowlist_entries_are_ignored() -> None:
    check = OriginCheck(["", "  ", "http://localhost:3000"])
    assert check.allows(_request("http://localhost:3000"))
    assert not check.allows(_request("https://evil.example"))


@pytest.mark.parametrize(
    ("allowlist", "origin", "allowed"),
    [
        pytest.param(["http://localhost:3000"], "http://localhost:3000", True, id="exact"),
        pytest.param(
            ["http://localhost:3000"], "HTTP://LOCALHOST:3000", True, id="case-insensitive"
        ),
        pytest.param(
            ["http://localhost:3000"], "http://localhost:3000/", True, id="trailing-slash"
        ),
        pytest.param(
            ["http://localhost:3000"], "  http://localhost:3000  ", True, id="surrounding-space"
        ),
        pytest.param(
            ["  HTTP://LocalHost:3000/ "], "http://localhost:3000", True, id="allowlist-cleaned"
        ),
        pytest.param(["http://localhost:3000"], "http://localhost:3001", False, id="other-port"),
        pytest.param(["http://localhost:3000"], "https://localhost:3000", False, id="other-scheme"),
        pytest.param(["http://localhost:3000"], "http://127.0.0.1:3000", False, id="other-host"),
        pytest.param(
            ["http://localhost:3000"], "http://localhost:3000.evil.example", False, id="lookalike"
        ),
        pytest.param(
            ["http://localhost:3000"], "http://localhost:3000/path", False, id="with-path"
        ),
        pytest.param(["http://[::1]:3000"], "http://[::1]:3000", True, id="ipv6-allowed"),
        pytest.param(["http://localhost:3000"], "http://[::1]:3000", False, id="ipv6-denied"),
        pytest.param(["http://localhost:3000"], "null", False, id="opaque-null-origin"),
        pytest.param(["http://localhost:3000"], "", False, id="empty-origin-header"),
    ],
)
def test_allows_checks_the_normalized_origin(
    allowlist: list[str], origin: str, allowed: bool
) -> None:
    assert OriginCheck(allowlist).allows(_request(origin)) is allowed


def test_multiple_allowed_origins_are_all_accepted() -> None:
    check = OriginCheck(["http://localhost:3000", "http://127.0.0.1:3000"])
    assert check.allows(_request("http://localhost:3000"))
    assert check.allows(_request("http://127.0.0.1:3000"))
    assert not check.allows(_request("http://localhost:4000"))


def test_origin_forbidden_builds_the_403_envelope() -> None:
    response = origin_forbidden("Settings changes from this browser origin are not allowed.")
    assert response.status_code == 403
    assert response.headers["content-type"] == "application/json; charset=utf-8"
    assert response.headers["cache-control"] == "no-store"
    payload = json.loads(bytes(response.body))
    parsed = ErrorResponse.model_validate(payload)
    assert parsed.error.code == "origin_not_allowed"
    assert parsed.error.message == "Settings changes from this browser origin are not allowed."
    assert parsed.error.details is None


def test_origin_forbidden_keeps_unicode_messages() -> None:
    message = "Origine refusée: 不允许的来源"
    response = origin_forbidden(message)
    payload = json.loads(bytes(response.body).decode("utf-8"))
    assert payload["error"]["message"] == message
