"""File-system steps that ride out a file Windows briefly locks (#246).

On Windows, a file that another handle has open can't be replaced: `os.replace` onto it fails
with ``PermissionError`` ("[WinError 5] Access is denied") until that handle closes. A handle
opened without sharing makes a read fail the same way ("[WinError 32]"). Antivirus scanners
and the search indexer open freshly written files for a moment, so an atomic write (a temporary
file moved into place) can fail although nothing is wrong. Trying again a moment later is
enough. On other platforms the error means the permissions really are wrong, so it is raised
at once.
"""

import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Final

LOCK_RETRY_DELAYS_S: Final = (0.05, 0.1, 0.2, 0.4)
"""The waits before each retry of a step Windows refused: five tries within 0.75 s."""

_RETRIES_LOCKS = sys.platform == "win32"
"""Whether a ``PermissionError`` may be a brief lock worth retrying (Windows; tests patch it)."""


def retry_windows_lock[T](
    action: Callable[[], T],
    *,
    delays_s: Sequence[float] = LOCK_RETRY_DELAYS_S,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Run `action`, retrying it on Windows while it fails with ``PermissionError``.

    `action` runs once more after each of `delays_s`; when that last try fails too, its
    ``PermissionError`` is raised unchanged. Other errors, and on other platforms every error,
    are raised straight away. `action` must be safe to repeat.
    """
    if _RETRIES_LOCKS:
        for delay_s in delays_s:
            try:
                return action()
            except PermissionError:
                sleep(delay_s)
    return action()


def replace_with_retry(src: Path, dst: Path) -> None:
    """Move `src` onto `dst` (`os.replace`), waiting out a brief Windows lock on either."""
    retry_windows_lock(lambda: src.replace(dst))
