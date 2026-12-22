"""Work on threads that never keep the app from closing.

Python waits for a `ThreadPoolExecutor`'s threads when it exits, so a stopped app would hang until
their work ends.
"""

import threading
from collections.abc import Callable
from concurrent.futures import Future, wait
from typing import Any


def in_background[T](work: Callable[[], T], *, name: str) -> Future[T]:
    """Run `work` on a daemon thread; the future holds what it returns or raises."""
    outcome: Future[T] = Future()

    def run() -> None:
        try:
            outcome.set_result(work())
        except BaseException as exc:
            outcome.set_exception(exc)

    threading.Thread(target=run, name=name, daemon=True).start()
    return outcome


def wait_for_all(*outcomes: Future[Any]) -> None:
    """Wait for all of `outcomes`, in short waits: on Windows, Ctrl+C can't end a long one."""
    while wait(outcomes, timeout=0.5).not_done:
        pass
