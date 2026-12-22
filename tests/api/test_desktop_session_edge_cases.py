"""Edge cases of `autoclipper.api.desktop_session`."""

import hmac
import time

from pydantic import SecretStr

from autoclipper.api.desktop_session import DesktopSession

TOKEN = "fake-launch-token-for-coverage"
ORIGIN = "http://127.0.0.1:47300"


def test_redeem_rejects_a_ticket_signed_with_the_wrong_key_then_accepts_a_valid_one() -> None:
    session = DesktopSession(SecretStr(TOKEN), (ORIGIN,))
    expires = int(time.time()) + 60
    nonce = "a" * 32
    payload = f"{expires}.{nonce}"
    wrong_signature = hmac.digest(b"another-token", f"bootstrap:{payload}".encode(), "sha256").hex()
    right_signature = hmac.digest(TOKEN.encode(), f"bootstrap:{payload}".encode(), "sha256").hex()

    assert session.redeem(f"{payload}.{wrong_signature}") is None
    cookie = session.redeem(f"{payload}.{right_signature}")

    assert cookie == hmac.digest(TOKEN.encode(), b"cookie", "sha256").hex()
    assert cookie != TOKEN
    # The nonce was consumed even though the first, wrongly signed ticket was refused.
    assert session.redeem(f"{payload}.{right_signature}") is None
