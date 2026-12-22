"""Focused tests for `HelixClient.check_credentials` and credential redaction (#355)."""

from urllib.parse import parse_qs

import httpx
import pytest
from pydantic import SecretStr

from autoclipper.config import TwitchCredentials
from autoclipper.ingest.twitch_api import (
    TOKEN_URL,
    HelixClient,
    RetryPolicy,
    TwitchAPIError,
    TwitchAuthError,
    TwitchRateLimitError,
    TwitchUnavailableError,
)

CLIENT_ID = "fakeclientid0099"
CLIENT_SECRET = "fakeclientsecret8877"
TOKEN = "fakeapptoken6655"


def _creds() -> TwitchCredentials:
    return TwitchCredentials(client_id=SecretStr(CLIENT_ID), client_secret=SecretStr(CLIENT_SECRET))


def _fast_retries() -> RetryPolicy:
    return RetryPolicy(
        max_rate_limit_retries=0,
        max_transient_retries=1,
        backoff_base_s=0.0,
        backoff_max_s=0.0,
    )


def test_check_credentials_sends_form_body_and_never_logs_or_prints_secrets(
    caplog: pytest.LogCaptureFixture,
) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"access_token": TOKEN, "expires_in": 3600})

    with (
        caplog.at_level("DEBUG"),
        httpx.Client(transport=httpx.MockTransport(handler)) as http,
        HelixClient(_creds(), http_client=http, retry_policy=_fast_retries()) as helix,
    ):
        helix.check_credentials()
        rendering = repr(helix)

    assert len(seen) == 1
    req = seen[0]
    assert str(req.url) == TOKEN_URL
    assert req.method == "POST"
    assert CLIENT_ID not in str(req.url)
    assert CLIENT_SECRET not in str(req.url)
    form = parse_qs(req.content.decode("utf-8"))
    assert form == {
        "client_id": [CLIENT_ID],
        "client_secret": [CLIENT_SECRET],
        "grant_type": ["client_credentials"],
    }
    for secret in (CLIENT_ID, CLIENT_SECRET, TOKEN):
        assert secret not in rendering
        assert secret not in caplog.text


@pytest.mark.parametrize("status", [400, 401, 403])
def test_check_credentials_redacts_secrets_even_past_truncation_limit(
    status: int, caplog: pytest.LogCaptureFixture
) -> None:
    echo = "x" * 192 + f" {CLIENT_ID} {CLIENT_SECRET}"

    def handler(request: httpx.Request) -> httpx.Response:
        del request
        return httpx.Response(status, json={"status": status, "message": echo})

    with (
        caplog.at_level("DEBUG"),
        httpx.Client(transport=httpx.MockTransport(handler)) as http,
        HelixClient(_creds(), http_client=http, retry_policy=_fast_retries()) as helix,
        pytest.raises(TwitchAuthError) as excinfo,
    ):
        helix.check_credentials()

    assert excinfo.value.status_code == status
    # The secret is replaced before the 200-char slice, so the placeholder itself may be clipped.
    assert "[redact" in str(excinfo.value)
    for secret in (CLIENT_ID, CLIENT_SECRET):
        assert secret not in str(excinfo.value)
        assert secret not in caplog.text


@pytest.mark.parametrize(
    ("status", "expected_type"),
    [(429, TwitchRateLimitError), (500, TwitchUnavailableError), (503, TwitchUnavailableError)],
)
def test_check_credentials_maps_outages_and_limits_to_non_auth_errors(
    status: int, expected_type: type[TwitchAPIError]
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        del request
        return httpx.Response(status, json={"message": f"oops {CLIENT_SECRET}"})

    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as http,
        HelixClient(
            _creds(), http_client=http, sleep=lambda _s: None, retry_policy=_fast_retries()
        ) as helix,
        pytest.raises(expected_type) as excinfo,
    ):
        helix.check_credentials()

    assert not isinstance(excinfo.value, TwitchAuthError)
    assert CLIENT_SECRET not in str(excinfo.value)
    assert CLIENT_ID not in str(excinfo.value)


def test_check_credentials_retries_one_transient_failure_then_succeeds() -> None:
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        del request
        attempts += 1
        if attempts == 1:
            raise httpx.ConnectError("temporary drop")
        return httpx.Response(200, json={"access_token": TOKEN, "expires_in": 3600})

    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as http,
        HelixClient(
            _creds(), http_client=http, sleep=lambda _s: None, retry_policy=_fast_retries()
        ) as helix,
    ):
        helix.check_credentials()

    assert attempts == 2
