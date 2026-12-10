"""Authentication shared by the desktop launcher and the local API."""

import hmac
import re
import threading
import time
from collections.abc import Sequence
from typing import Final

from fastapi import Request
from pydantic import SecretStr

SESSION_COOKIE: Final = "autoclipper_desktop_session"
BOOTSTRAP_PATH: Final = "/desktop-session"
CHALLENGE_HEADER: Final = "X-AutoClipper-Readiness-Challenge"
PROOF_HEADER: Final = "X-AutoClipper-Readiness-Proof"
_NONCE: Final = re.compile(r"[0-9a-f]{32}")
_TICKET: Final = re.compile(r"([0-9]{10})\.([0-9a-f]{32})\.([0-9a-f]{64})")
_MAX_TICKET_AGE_S: Final = 120
_SAFE_METHODS: Final = frozenset({"GET", "HEAD", "OPTIONS"})


def _matches(expected: bytes, value: str) -> bool:
    return hmac.compare_digest(expected, value.encode())


def _bearer(request: Request) -> str:
    """Read a bearer value without echoing any part of the header in an error."""
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    return value if scheme.lower() == "bearer" else ""


class DesktopSession:
    """Check launch credentials and redeem each short-lived browser ticket only once."""

    def __init__(self, token: SecretStr, origins: Sequence[str]) -> None:
        self._key = token.get_secret_value().encode()
        self._cookie = self._sign("cookie").encode()
        self._origins = frozenset(origin.rstrip("/") for origin in origins if origin)
        self._redeemed: dict[str, int] = {}
        self._lock = threading.Lock()

    def _sign(self, message: str) -> str:
        return hmac.digest(self._key, message.encode(), "sha256").hex()

    def valid_bearer(self, request: Request) -> bool:
        """Check the launcher or CLI's per-launch bearer credential."""
        return _matches(self._key, _bearer(request))

    def valid_cookie(self, request: Request) -> bool:
        """Check the browser credential, which is distinct from the launcher token."""
        return _matches(self._cookie, request.cookies.get(SESSION_COOKIE, ""))

    def allows_origin(self, request: Request) -> bool:
        """Whether the browser request originated from a configured app origin."""
        return request.headers.get("origin") in self._origins

    def allows_cookie_request(self, request: Request) -> bool:
        """Allow native file requests and require an explicit origin for browser writes."""
        if request.headers.get("sec-fetch-site") == "cross-site":
            return False
        if "origin" in request.headers or request.method not in _SAFE_METHODS:
            return self.allows_origin(request)
        return True

    def redeem(self, ticket: str) -> str | None:
        """Exchange an unexpired, launcher-signed ticket for the browser cookie."""
        match = _TICKET.fullmatch(ticket)
        if match is None:
            return None
        expires, nonce, signature = match.groups()
        expiry = int(expires)
        now = int(time.time())
        if not now <= expiry <= now + _MAX_TICKET_AGE_S:
            return None
        if not hmac.compare_digest(self._sign(f"bootstrap:{expires}.{nonce}"), signature):
            return None
        with self._lock:
            self._redeemed = {used: until for used, until in self._redeemed.items() if until >= now}
            if nonce in self._redeemed:
                return None
            self._redeemed[nonce] = expiry
        return self._cookie.decode()

    def readiness_proof(self, request: Request) -> str | None:
        """Prove ownership of a listening port without receiving the launch token over HTTP."""
        challenge = request.headers.get(CHALLENGE_HEADER, "")
        if not _NONCE.fullmatch(challenge):
            return None
        return self._sign(f"readiness:{challenge}")
