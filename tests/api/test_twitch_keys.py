"""Edge cases of `autoclipper.api.twitch_keys`."""

from typing import Self

import pytest
from pydantic import SecretStr

from autoclipper.api import twitch_keys
from autoclipper.config import TwitchCredentials
from autoclipper.ingest.twitch_api import RetryPolicy, TwitchAuthError


def test_check_with_twitch_checks_the_credentials_in_a_helix_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    credentials = TwitchCredentials(
        client_id=SecretStr("fakeclientid"), client_secret=SecretStr("fakesecretvalue")
    )
    events: list[str] = []
    seen: list[tuple[TwitchCredentials, RetryPolicy]] = []

    class FakeHelix:
        def __init__(self, creds: TwitchCredentials, *, retry_policy: RetryPolicy) -> None:
            seen.append((creds, retry_policy))
            events.append("init")

        def __enter__(self) -> Self:
            events.append("enter")
            return self

        def __exit__(self, *exc: object) -> None:
            events.append("exit")

        def check_credentials(self) -> None:
            events.append("check")

    monkeypatch.setattr(twitch_keys, "HelixClient", FakeHelix)

    twitch_keys.check_with_twitch(credentials)

    assert seen == [(credentials, twitch_keys._CHECK_RETRIES)]  # pyright: ignore[reportPrivateUsage]
    assert events == ["init", "enter", "check", "exit"]
    policy = seen[0][1]
    assert (policy.max_rate_limit_retries, policy.max_transient_retries) == (0, 1)
    assert (policy.backoff_base_s, policy.backoff_max_s) == (1.0, 1.0)


def test_check_with_twitch_lets_a_rejection_propagate(monkeypatch: pytest.MonkeyPatch) -> None:
    class RejectingHelix:
        def __init__(self, creds: TwitchCredentials, *, retry_policy: RetryPolicy) -> None:
            self.creds = creds
            self.retry_policy = retry_policy

        def __enter__(self) -> Self:
            return self

        def __exit__(self, *exc: object) -> None:
            return None

        def check_credentials(self) -> None:
            raise TwitchAuthError("rejected", status_code=401)

    monkeypatch.setattr(twitch_keys, "HelixClient", RejectingHelix)
    credentials = TwitchCredentials(
        client_id=SecretStr("fakeclientid"), client_secret=SecretStr("fakesecretvalue")
    )

    with pytest.raises(TwitchAuthError):
        twitch_keys.check_with_twitch(credentials)
