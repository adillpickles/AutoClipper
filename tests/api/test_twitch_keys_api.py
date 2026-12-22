"""API tests for ``PUT /api/v1/settings/twitch`` (`autoclipper.api.twitch_keys`, #355)."""

from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from autoclipper.api.app import API_PREFIX, create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.api.twitch_keys import TwitchKeyStore
from autoclipper.config import Settings, TwitchCredentials
from autoclipper.ingest.twitch_api import (
    TOKEN_URL,
    HelixClient,
    RetryPolicy,
    TwitchAuthError,
    TwitchUnavailableError,
)
from autoclipper.schemas import PreflightReport

URL = f"{API_PREFIX}/settings/twitch"
CLIENT_ID = "abc123clientid"
SECRET = "s3cretvalue456"


def _service(tmp_path: Path) -> MockService:
    sample = tmp_path / "sample.mp4"
    sample.write_bytes(b"fake")
    return MockService(samples=SampleMedia(sample), output_dir=tmp_path / "artifacts", step_s=0.0)


def _settings(**values: object) -> Settings:
    return Settings.model_validate(values)


class _Checker:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.seen: list[TwitchCredentials] = []

    def __call__(self, credentials: TwitchCredentials) -> None:
        self.seen.append(credentials)
        if self.error is not None:
            raise self.error


def _store(
    tmp_path: Path,
    checker: _Checker,
    *,
    settings: Settings | None = None,
    in_env: bool = False,
) -> TwitchKeyStore:
    base = settings if settings is not None else _settings()
    return TwitchKeyStore(
        lambda: base,
        env_file=tmp_path / ".env",
        check=checker,
        keys_in_environment=lambda: in_env,
    )


def _client(tmp_path: Path, store: TwitchKeyStore) -> TestClient:
    return TestClient(
        create_app(
            _service(tmp_path),
            cors_origins=("http://localhost:3000",),
            twitch_keys=store,
        )
    )


def _twitch_check(report: PreflightReport) -> str:
    return next(c.status for c in report.checks if c.name == "twitch_credentials")


def test_saves_checked_keys_and_uses_them_at_once(tmp_path: Path) -> None:
    (tmp_path / ".env").write_text(
        "# my settings\nAUTOCLIPPER_CHAT_HASH_SALT=keepme\nTWITCH_CLIENT_ID=\n", encoding="utf-8"
    )
    checker = _Checker()
    store = _store(tmp_path, checker)
    with _client(tmp_path, store) as client:
        before = PreflightReport.model_validate(client.get(f"{API_PREFIX}/preflight").json())
        response = client.put(URL, json={"client_id": f"  {CLIENT_ID} ", "client_secret": SECRET})

    assert _twitch_check(before) != "ok"
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert _twitch_check(PreflightReport.model_validate(response.json())) == "ok"
    # Neither value is echoed back.
    assert CLIENT_ID not in response.text
    assert SECRET not in response.text
    # Twitch was asked with the trimmed values.
    assert [c.client_id.get_secret_value() for c in checker.seen] == [CLIENT_ID]
    assert (tmp_path / ".env").read_text(encoding="utf-8") == (
        "# my settings\nAUTOCLIPPER_CHAT_HASH_SALT=keepme\n"
        f"TWITCH_CLIENT_ID={CLIENT_ID}\nTWITCH_CLIENT_SECRET={SECRET}\n"
    )
    creds = store.credentials()
    assert creds.client_secret.get_secret_value() == SECRET


def test_rejected_keys_are_not_saved(tmp_path: Path) -> None:
    checker = _Checker(TwitchAuthError("nope", status_code=403))
    store = _store(tmp_path, checker)
    with _client(tmp_path, store) as client:
        response = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})

    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "twitch_keys_rejected"
    assert error["details"] == {"reason": "rejected"}
    assert not (tmp_path / ".env").exists()


def test_twitch_down_is_a_502_and_saves_nothing(tmp_path: Path) -> None:
    store = _store(tmp_path, _Checker(TwitchUnavailableError("down")))
    with _client(tmp_path, store) as client:
        response = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})

    assert response.status_code == 502
    assert response.json()["error"]["code"] == "upstream_unavailable"
    assert not (tmp_path / ".env").exists()


@pytest.mark.parametrize("client_id", ["has space", 'quote"', "line\nbreak", "a=b"])
def test_values_that_arent_plain_tokens_are_refused_before_twitch(
    tmp_path: Path, client_id: str
) -> None:
    checker = _Checker()
    with _client(tmp_path, _store(tmp_path, checker)) as client:
        response = client.put(URL, json={"client_id": client_id, "client_secret": SECRET})

    assert response.status_code == 422
    assert response.json()["error"]["details"] == {"reason": "format"}
    assert checker.seen == []


def test_blank_or_missing_fields_are_invalid_requests(tmp_path: Path) -> None:
    with _client(tmp_path, _store(tmp_path, _Checker())) as client:
        blank = client.put(URL, json={"client_id": "", "client_secret": SECRET})
        missing = client.put(URL, json={"client_id": CLIENT_ID})

    assert blank.status_code == 422
    assert blank.json()["error"]["code"] == "invalid_request"
    assert missing.json()["error"]["code"] == "invalid_request"


def test_keys_set_in_the_environment_cant_be_changed(tmp_path: Path) -> None:
    checker = _Checker()
    with _client(tmp_path, _store(tmp_path, checker, in_env=True)) as client:
        response = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "twitch_keys_in_environment"
    assert checker.seen == []


def test_other_origins_are_refused(tmp_path: Path) -> None:
    checker = _Checker()
    with _client(tmp_path, _store(tmp_path, checker)) as client:
        response = client.put(
            URL,
            json={"client_id": CLIENT_ID, "client_secret": SECRET},
            headers={"Origin": "https://evil.example"},
        )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "origin_not_allowed"
    assert checker.seen == []


def test_a_write_failure_is_reported_and_keys_stay_unused(tmp_path: Path) -> None:
    # The .env "file" is a folder, so it can't be written.
    (tmp_path / ".env").mkdir()
    store = _store(tmp_path, _Checker())
    with _client(tmp_path, store) as client:
        response = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})

    assert response.status_code == 500
    assert response.json()["error"]["code"] == "twitch_keys_not_saved"
    assert store.settings().twitch_client_id is None


def test_saved_keys_override_the_starting_settings(tmp_path: Path) -> None:
    base = _settings(TWITCH_CLIENT_ID="old", TWITCH_CLIENT_SECRET="oldsecret")
    store = _store(tmp_path, _Checker(), settings=base)
    store.save(CLIENT_ID, SECRET)

    creds = store.credentials()
    assert creds.client_id.get_secret_value() == CLIENT_ID
    assert store.settings().data_dir == base.data_dir


def test_check_with_twitch_maps_a_rejected_token_request_to_an_auth_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == TOKEN_URL
        return httpx.Response(403, json={"status": 403, "message": "invalid client secret"})

    credentials = TwitchCredentials(client_id=SecretStr("a"), client_secret=SecretStr("b"))
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as http,
        HelixClient(
            credentials, http_client=http, retry_policy=RetryPolicy(max_transient_retries=0)
        ) as helix,
        pytest.raises(TwitchAuthError),
    ):
        helix.check_credentials()


def test_desktop_session_auth_guards_saving_keys(tmp_path: Path) -> None:
    checker = _Checker()
    app = create_app(
        _service(tmp_path),
        cors_origins=("http://localhost:3000",),
        twitch_keys=_store(tmp_path, checker),
        desktop_session_token=SecretStr("t" * 43),
    )
    with TestClient(app) as client:
        response = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})

    assert response.status_code == 401
    assert response.json()["error"]["code"] == "desktop_session_required"
    assert checker.seen == []
    assert not (tmp_path / ".env").exists()


@pytest.mark.parametrize("client_id", ["   ", "\t"])
def test_whitespace_only_keys_are_refused_before_twitch(tmp_path: Path, client_id: str) -> None:
    checker = _Checker()
    with _client(tmp_path, _store(tmp_path, checker)) as client:
        response = client.put(URL, json={"client_id": client_id, "client_secret": SECRET})

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "twitch_keys_rejected"
    assert response.json()["error"]["details"] == {"reason": "format"}
    assert checker.seen == []
    assert not (tmp_path / ".env").exists()


def test_secrets_are_never_logged_or_echoed_across_error_paths(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    from autoclipper.ingest.twitch_api import TwitchRateLimitError, TwitchResponseError

    overlong_secret = SECRET + "z" * 200
    cases: list[tuple[dict[str, object], Exception | None, int]] = [
        ({"client_id": CLIENT_ID, "client_secret": SECRET}, None, 200),
        (
            {"client_id": CLIENT_ID, "client_secret": SECRET},
            TwitchAuthError(f"bad {CLIENT_ID} {SECRET}", status_code=403),
            422,
        ),
        (
            {"client_id": CLIENT_ID, "client_secret": SECRET},
            TwitchRateLimitError(f"limit {CLIENT_ID} {SECRET}", status_code=429),
            502,
        ),
        (
            {"client_id": CLIENT_ID, "client_secret": SECRET},
            TwitchResponseError(f"shape {CLIENT_ID} {SECRET}"),
            502,
        ),
        ({"client_id": CLIENT_ID, "client_secret": overlong_secret}, None, 422),
        ({"client_id": f"{CLIENT_ID}=x", "client_secret": SECRET}, None, 422),
    ]
    with caplog.at_level("DEBUG"):
        for payload, err, expected_status in cases:
            caplog.clear()
            env_dir = tmp_path / f"case-{expected_status}-{len(str(payload))}"
            env_dir.mkdir(exist_ok=True)
            store = _store(env_dir, _Checker(err))
            with _client(env_dir, store) as client:
                response = client.put(URL, json=payload)
            assert response.status_code == expected_status
            for needle in (CLIENT_ID, SECRET, overlong_secret):
                assert needle not in response.text
                assert needle not in caplog.text


def test_second_save_replaces_keys_and_keeps_other_lines(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_bytes(
        b"# personal\r\n\r\n  export TWITCH_CLIENT_ID=old1\r\n"
        b"AUTOCLIPPER_LOG_LEVEL=debug\r\ntwitch_client_id=stale2\r\n"
    )
    checker = _Checker()
    store = _store(tmp_path, checker)
    new_id, new_secret = "freshid999", "freshsecret888"
    with _client(tmp_path, store) as client:
        first = client.put(URL, json={"client_id": CLIENT_ID, "client_secret": SECRET})
        second = client.put(URL, json={"client_id": new_id, "client_secret": new_secret})

    assert first.status_code == 200
    assert second.status_code == 200
    assert env_file.read_bytes() == (
        b"# personal\r\n\r\n"
        + f"  export TWITCH_CLIENT_ID={new_id}\r\n".encode()
        + b"AUTOCLIPPER_LOG_LEVEL=debug\r\n"
        + f"TWITCH_CLIENT_SECRET={new_secret}\n".encode()
    )
    creds = store.credentials()
    assert creds.client_id.get_secret_value() == new_id
    assert creds.client_secret.get_secret_value() == new_secret


def test_concurrent_saves_never_mix_id_and_secret_pairs(tmp_path: Path) -> None:
    import threading

    store = _store(tmp_path, _Checker())
    mismatches: list[tuple[str, str]] = []
    errors: list[BaseException] = []
    stop = threading.Event()

    def writer(worker: int) -> None:
        try:
            for step in range(25):
                tag = f"w{worker}s{step:02d}"
                store.save(f"id{tag}", f"sec{tag}")
        except BaseException as exc:
            errors.append(exc)

    def reader() -> None:
        while not stop.wait(0.0001):  # a pause, or the reader keeps the writers from running
            settings = store.settings()
            if settings.twitch_client_id is not None and settings.twitch_client_secret is not None:
                cid = settings.twitch_client_id.get_secret_value()
                csec = settings.twitch_client_secret.get_secret_value()
                if cid.removeprefix("id") != csec.removeprefix("sec"):
                    mismatches.append((cid, csec))

    watcher = threading.Thread(target=reader)
    threads = [threading.Thread(target=writer, args=(i,)) for i in range(4)]
    watcher.start()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    stop.set()
    watcher.join()

    assert errors == []
    assert mismatches == []
    final = store.credentials()
    saved_text = (tmp_path / ".env").read_text(encoding="utf-8")
    assert f"TWITCH_CLIENT_ID={final.client_id.get_secret_value()}\n" in saved_text
    assert f"TWITCH_CLIENT_SECRET={final.client_secret.get_secret_value()}\n" in saved_text
