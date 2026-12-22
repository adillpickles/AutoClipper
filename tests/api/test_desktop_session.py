"""Desktop session authentication (#364): tickets, cookies, origins and their limits (§ 9.4)."""

import hmac
import logging
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr
from starlette.requests import Request

from autoclipper.api import desktop_session as desktop_session_mod
from autoclipper.api.app import API_PREFIX, create_app
from autoclipper.api.desktop_session import (
    BOOTSTRAP_PATH,
    CHALLENGE_HEADER,
    PROOF_HEADER,
    SESSION_COOKIE,
    DesktopSession,
)
from autoclipper.api.service import MockService, SampleMedia

TOKEN = "desktop-session-test-token-" + "7" * 37
WEB_ORIGIN = "http://127.0.0.1:3843"
API_HOST = "127.0.0.1:8043"
API_ORIGIN = f"http://{API_HOST}"
# Another program listening on a different loopback port of the same host (M1).
OTHER_PORT_ORIGIN = "http://127.0.0.1:9555"


def _sign(token: str, message: str) -> str:
    return hmac.digest(token.encode(), message.encode(), "sha256").hex()


def _ticket(expiry: int, nonce: str = "a" * 32, token: str = TOKEN) -> str:
    payload = f"{expiry}.{nonce}"
    return f"{payload}.{_sign(token, f'bootstrap:{payload}')}"


def _request(
    method: str = "GET",
    path: str = f"{API_PREFIX}/jobs",
    headers: dict[str, str] | None = None,
) -> Request:
    raw = [(name.lower().encode(), value.encode()) for name, value in (headers or {}).items()]
    return Request({"type": "http", "method": method, "path": path, "headers": raw})


def _session(token: str = TOKEN) -> DesktopSession:
    return DesktopSession(SecretStr(token), (WEB_ORIGIN + "/",))


# --- DesktopSession unit checks ------------------------------------------------------------------


def test_a_ticket_redeems_once_for_a_cookie_that_is_not_the_token() -> None:
    session = _session()
    ticket = _ticket(int(time.time()) + 90)

    cookie = session.redeem(ticket)

    assert cookie is not None
    assert cookie == _sign(TOKEN, "cookie")
    assert TOKEN not in cookie
    assert session.redeem(ticket) is None
    # A second ticket of the same launch gives the same cookie (a second app window).
    assert session.redeem(_ticket(int(time.time()) + 90, nonce="b" * 32)) == cookie


@pytest.mark.parametrize(
    ("offset_s", "accepted"),
    [(-1, False), (0, True), (90, True), (120, True), (121, False), (10**6, False)],
)
def test_ticket_expiry_must_be_now_to_two_minutes_ahead(
    monkeypatch: pytest.MonkeyPatch, offset_s: int, accepted: bool
) -> None:
    now = 1_900_000_000
    monkeypatch.setattr(desktop_session_mod.time, "time", lambda: float(now))

    assert (_session().redeem(_ticket(now + offset_s)) is not None) is accepted


@pytest.mark.parametrize(
    "ticket",
    [
        "",
        "not-a-ticket",
        # Signed with another launch's token.
        _ticket(int(time.time()) + 60, token="another-launch-token-" + "9" * 40),
        # Upper-case hex: the launcher writes lower case, so anything else was made elsewhere.
        _ticket(int(time.time()) + 60).upper(),
        # A nonce of the wrong length, or a signature over a different nonce.
        _ticket(int(time.time()) + 60, nonce="a" * 31),
        _ticket(int(time.time()) + 60, nonce="c" * 32).replace("c" * 32, "d" * 32),
        # Surrounding whitespace or a trailing newline isn't trimmed into a match.
        _ticket(int(time.time()) + 60) + "\n",
        " " + _ticket(int(time.time()) + 60),
    ],
    # Fixed IDs: the tickets hold the current time, and parallel workers must collect the same
    # test names.
    ids=[
        "empty",
        "not-a-ticket",
        "other-token",
        "upper-case",
        "short-nonce",
        "other-nonce",
        "trailing-newline",
        "leading-space",
    ],
)
def test_malformed_or_forged_tickets_are_refused(ticket: str) -> None:
    assert _session().redeem(ticket) is None


def test_a_readiness_proof_is_not_a_ticket_signature_or_cookie() -> None:
    session = _session()
    expiry = int(time.time()) + 60
    nonce = "e" * 32
    proof = session.readiness_proof(_request(headers={CHALLENGE_HEADER: nonce}))

    assert proof == _sign(TOKEN, f"readiness:{nonce}")
    assert session.redeem(f"{expiry}.{nonce}.{proof}") is None
    assert proof != session.redeem(_ticket(expiry))


@pytest.mark.parametrize("challenge", ["", "1" * 31, "1" * 33, "A" * 32, "g" * 32, "1" * 32 + "\n"])
def test_readiness_proofs_need_a_32_hex_digit_challenge(challenge: str) -> None:
    headers = {CHALLENGE_HEADER: challenge} if challenge else {}
    assert _session().readiness_proof(_request(headers=headers)) is None


def test_concurrent_redemptions_of_one_ticket_give_one_cookie() -> None:
    session = _session()
    ticket = _ticket(int(time.time()) + 90)
    start = threading.Barrier(16)
    results: list[str | None] = []
    lock = threading.Lock()

    def redeem() -> None:
        start.wait()
        cookie = session.redeem(ticket)
        with lock:
            results.append(cookie)

    threads = [threading.Thread(target=redeem) for _ in range(16)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert sum(result is not None for result in results) == 1


def test_used_ticket_nonces_are_forgotten_once_they_expire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_900_000_000.0]
    monkeypatch.setattr(desktop_session_mod.time, "time", lambda: clock[0])
    session = _session()
    for index in range(50):
        assert session.redeem(_ticket(int(clock[0]) + 5, nonce=f"{index:032x}")) is not None
    clock[0] += 6
    assert session.redeem(_ticket(int(clock[0]) + 5, nonce="f" * 32)) is not None

    assert list(session._redeemed) == ["f" * 32]  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize(
    ("authorization", "valid"),
    [
        (f"Bearer {TOKEN}", True),
        (f"bearer {TOKEN}", True),
        (f"BEARER {TOKEN}", True),
        (f"Basic {TOKEN}", False),
        ("Bearer", False),
        ("Bearer ", False),
        (f"Bearer  {TOKEN}", False),
        (f"Bearer {TOKEN[:-1]}", False),
        (f"Bearer {TOKEN}x", False),
        (TOKEN, False),
        # The browser cookie isn't a bearer credential.
        (f"Bearer {_sign(TOKEN, 'cookie')}", False),
        ("Bearer \u00e9" + TOKEN[1:], False),
    ],
)
def test_bearer_credentials(authorization: str, valid: bool) -> None:
    request = _request(headers={"Authorization": authorization})
    assert _session().valid_bearer(request) is valid


def test_the_token_is_not_a_cookie_credential() -> None:
    session = _session()
    assert not session.valid_cookie(_request(headers={"Cookie": f"{SESSION_COOKIE}={TOKEN}"}))
    cookie = _sign(TOKEN, "cookie")
    assert session.valid_cookie(_request(headers={"Cookie": f"{SESSION_COOKIE}={cookie}"}))
    assert not session.valid_cookie(_request(headers={"Cookie": f"other={cookie}"}))


@pytest.mark.parametrize(
    ("method", "headers", "allowed"),
    [
        # Native media and download requests: no Origin header.
        ("GET", {}, True),
        ("GET", {"Sec-Fetch-Site": "same-site"}, True),
        ("GET", {"Sec-Fetch-Site": "none"}, True),
        ("HEAD", {}, True),
        ("GET", {"Sec-Fetch-Site": "cross-site"}, False),
        ("GET", {"Origin": WEB_ORIGIN, "Sec-Fetch-Site": "cross-site"}, False),
        # Credentialed fetches name the app's origin.
        ("GET", {"Origin": WEB_ORIGIN}, True),
        ("POST", {"Origin": WEB_ORIGIN}, True),
        ("DELETE", {"Origin": WEB_ORIGIN, "Sec-Fetch-Site": "same-site"}, True),
        ("GET", {"Origin": OTHER_PORT_ORIGIN}, False),
        ("GET", {"Origin": "null"}, False),
        ("POST", {}, False),
        ("PUT", {"Origin": OTHER_PORT_ORIGIN}, False),
        ("POST", {"Origin": "null"}, False),
        ("POST", {"Origin": WEB_ORIGIN + "/"}, False),
        ("POST", {"Origin": "http://localhost:3843"}, False),
    ],
)
def test_cookie_requests_must_come_from_the_app(
    method: str, headers: dict[str, str], allowed: bool
) -> None:
    assert _session().allows_cookie_request(_request(method, headers=headers)) is allowed


# --- Through the app ------------------------------------------------------------------------------


def _service(tmp_path: Path) -> MockService:
    sample = tmp_path / "sample.mp4"
    sample.write_bytes(b"fake")
    return MockService(
        samples=SampleMedia(sample),
        output_dir=tmp_path / "artifacts",
        step_s=0.0,
        synchronous=True,
        auto_export_top=0,
    )


@pytest.fixture
def api(tmp_path: Path) -> Iterator[TestClient]:
    app = create_app(
        _service(tmp_path),
        cors_origins=(WEB_ORIGIN,),
        allowed_hosts=(API_HOST,),
        desktop_session_token=SecretStr(TOKEN),
    )
    with TestClient(app, base_url=API_ORIGIN) as client:
        yield client


def _sign_in(client: TestClient) -> str:
    response = client.post(
        BOOTSTRAP_PATH,
        data={"ticket": _ticket(int(time.time()) + 90), "destination": WEB_ORIGIN},
        follow_redirects=False,
    )
    assert response.status_code == 303
    return response.cookies[SESSION_COOKIE]


def test_bearer_requests_need_no_origin(api: TestClient) -> None:
    """The launcher and scripts authenticate with the token, without browser headers."""
    headers = {"Authorization": f"Bearer {TOKEN}"}
    response = api.post(f"{API_PREFIX}/jobs", json={"vod": "9000000001"}, headers=headers)

    assert response.status_code == 201
    assert response.headers["cache-control"] == "no-store"


def test_a_cookie_from_an_earlier_launch_is_refused(tmp_path: Path) -> None:
    earlier = _sign("an-earlier-launch-token-" + "2" * 40, "cookie")
    app = create_app(
        _service(tmp_path), cors_origins=(WEB_ORIGIN,), desktop_session_token=SecretStr(TOKEN)
    )
    with TestClient(app, base_url=API_ORIGIN) as client:
        client.cookies.set(SESSION_COOKIE, earlier)
        response = client.get(f"{API_PREFIX}/jobs")

    assert response.status_code == 401
    assert response.json()["error"]["code"] == "desktop_session_required"


def test_unauthorized_responses_and_logs_never_carry_credentials(
    api: TestClient, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    cookie = _sign_in(api)
    api.cookies.clear()
    responses = [
        api.get(f"{API_PREFIX}/jobs", headers={"Authorization": f"Bearer {TOKEN[:-1]}"}),
        api.get(
            f"{API_PREFIX}/health",
            headers={"Authorization": f"Basic {TOKEN}", CHALLENGE_HEADER: "3" * 32},
        ),
        api.post(BOOTSTRAP_PATH, data={"ticket": "x", "destination": WEB_ORIGIN}),
    ]

    for response in responses:
        text = response.text + repr(dict(response.headers))
        assert response.status_code == 401
        assert TOKEN[:-1] not in text
        assert cookie not in text
    assert TOKEN[:-1] not in caplog.text
    assert cookie not in caplog.text


def test_docs_and_schema_stay_public_but_do_not_list_the_bootstrap(api: TestClient) -> None:
    schema = api.get("/openapi.json")

    assert schema.status_code == 200
    assert BOOTSTRAP_PATH not in schema.json()["paths"]
    assert PROOF_HEADER not in schema.text


def test_readiness_proofs_are_only_on_the_health_check(api: TestClient) -> None:
    headers = {CHALLENGE_HEADER: "4" * 32}

    assert PROOF_HEADER in api.get(f"{API_PREFIX}/health", headers=headers).headers
    for method, path in (("GET", "/jobs"), ("POST", "/health"), ("HEAD", "/health")):
        response = api.request(method, API_PREFIX + path, headers=headers)
        assert PROOF_HEADER not in response.headers


def test_without_a_token_the_api_is_open_and_never_credentialed(tmp_path: Path) -> None:
    """`autoclipper serve` for development: no session, no cookie route, no credentialed CORS."""
    app = create_app(_service(tmp_path), cors_origins=(WEB_ORIGIN,))
    with TestClient(app, base_url=API_ORIGIN) as client:
        assert client.get(f"{API_PREFIX}/jobs").status_code == 200
        bootstrap = client.post(
            BOOTSTRAP_PATH,
            data={"ticket": _ticket(int(time.time()) + 90), "destination": WEB_ORIGIN},
            follow_redirects=False,
        )
        preflight = client.options(
            f"{API_PREFIX}/jobs",
            headers={
                "Origin": WEB_ORIGIN,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Authorization",
            },
        )

    assert bootstrap.status_code == 404
    assert "set-cookie" not in bootstrap.headers
    assert "access-control-allow-credentials" not in preflight.headers


@pytest.mark.xfail(
    strict=True,
    reason="Known limit (api-contract § 9.4): a host-only cookie on 127.0.0.1 reaches every port, "
    "so another local program can capture it and replay it with any headers. Fixing it needs a "
    "credential the browser doesn't send to other ports.",
)
def test_a_cookie_captured_on_another_port_cannot_be_replayed(api: TestClient) -> None:
    cookie = _sign_in(api)
    api.cookies.clear()
    # What a listener on 127.0.0.1:9555 sees after any same-site page requests
    # http://127.0.0.1:9555/api/v1/... from the signed-in browser profile, replayed with the
    # headers the real app window would send.
    replayed = api.post(
        f"{API_PREFIX}/jobs",
        json={"vod": "9000000001"},
        headers={"Cookie": f"{SESSION_COOKIE}={cookie}", "Origin": WEB_ORIGIN},
    )

    assert replayed.status_code in {401, 403}
