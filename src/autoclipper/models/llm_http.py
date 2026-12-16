"""One bounded HTTP call to an LLM provider, shared by the title polisher and the AI helper.

`request_json` makes a single request and returns the reply body, all within a hard deadline,
with a cap on the reply's size. It never follows redirects (the key must not be sent on to
another host). `describe_error` turns a failure into a short, log-safe phrase that names neither
the URL nor the key.
"""

import threading
import time
from collections.abc import Mapping
from typing import Any, Literal

import httpx
from pydantic import SecretStr


def request_json(
    method: Literal["GET", "POST"],
    url: str,
    *,
    payload: Mapping[str, Any] | None = None,
    api_key: SecretStr | None,
    timeout_s: float,
    max_bytes: int,
    transport: httpx.BaseTransport | None = None,
) -> bytes:
    """Send one request and return the reply body, all within `timeout_s` in total.

    The request runs on a daemon thread that this call waits for at most `timeout_s`. Nothing
    inside it can extend that: name resolution (``getaddrinfo``, which can't be interrupted and
    can stall for tens of seconds on a dead DNS server or a captive portal) happens on that
    thread, and a thread still running at the deadline is abandoned. It ends by itself once its
    own timeouts expire and never keeps the process alive.

    Args:
        method: ``GET`` or ``POST``.
        url: The full endpoint URL.
        payload: The JSON body for ``POST``.
        api_key: Sent as a bearer token when set.
        timeout_s: The total time the call may take.
        max_bytes: The largest reply body accepted.
        transport: Replaces the network (tests).

    Raises:
        TimeoutError: No complete reply within the deadline.
        httpx.HTTPError, ValueError: The request failed, or the reply was too large.
    """
    headers = {"Accept": "application/json"}
    if api_key is not None:
        headers["Authorization"] = f"Bearer {api_key.get_secret_value()}"
    deadline = time.monotonic() + timeout_s
    outcome: list[bytes | Exception] = []

    def request() -> None:
        try:
            with (
                httpx.Client(transport=transport, timeout=timeout_s, follow_redirects=False) as c,
                c.stream(
                    method,
                    url,
                    json=dict(payload) if payload is not None else None,
                    headers=headers,
                ) as response,
            ):
                response.raise_for_status()
                body = bytearray()
                for chunk in response.iter_bytes():
                    body += chunk
                    if len(body) > max_bytes:
                        raise ValueError(f"the reply is larger than {max_bytes} bytes")
                    if time.monotonic() > deadline:
                        raise TimeoutError("the reply arrived too slowly")
                outcome.append(bytes(body))
        except Exception as exc:  # handed to the caller, which logs it
            outcome.append(exc)

    worker = threading.Thread(target=request, name="llm-request", daemon=True)
    worker.start()
    worker.join(max(0.0, deadline - time.monotonic()))
    if worker.is_alive() or not outcome:
        raise TimeoutError(f"no reply within {timeout_s} s")
    result = outcome[0]
    if isinstance(result, Exception):
        raise result
    return result


def describe_error(exc: BaseException) -> str:
    """A log-safe summary: the exception type and HTTP status, never its URL-bearing message."""
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    if isinstance(exc, TimeoutError | httpx.TimeoutException):
        return "timed out"
    return type(exc).__name__


__all__ = ["describe_error", "request_json"]
