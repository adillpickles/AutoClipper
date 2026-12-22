"""Check that a target folder's drive has room before writing a lot of data.

Every check compares a conservative size estimate plus `MARGIN_BYTES` with the free bytes
`shutil.disk_usage` reports for the drive holding the target folder (or its nearest existing
parent), so it works on Windows, macOS and Linux. `InsufficientDiskSpaceError.message` is a
plain sentence with the needed and free space in GB and no filesystem path.
"""

import errno
import logging
import re
import shutil
from pathlib import Path
from typing import Final

log = logging.getLogger(__name__)

MARGIN_BYTES: Final = 256 * 1024 * 1024
"""Room left on the drive after the estimate, for everything else (256 MiB)."""


class InsufficientDiskSpaceError(Exception):
    """The target drive hasn't room for the estimated write plus `MARGIN_BYTES`.

    Attributes:
        what: The action phrase completing "Not enough disk space to {what}."
        needed_bytes: Estimated bytes plus the safety margin.
        free_bytes: Free bytes on the drive when checked.
        message: Plain sentence for the user with both sizes in GB, no path.
    """

    def __init__(self, *, what: str, needed_bytes: int, free_bytes: int) -> None:
        self.what = what
        self.needed_bytes = needed_bytes
        self.free_bytes = free_bytes
        self.message = (
            f"Not enough disk space to {what}. It needs about {_gigabytes(needed_bytes)} and "
            f"{_gigabytes(free_bytes)} is free. Free some space and try again."
        )
        super().__init__(self.message)


# ENOSPC, and Windows' ERROR_HANDLE_DISK_FULL and ERROR_DISK_FULL.
_DISK_FULL_ERRNOS: Final = frozenset({errno.ENOSPC})
_DISK_FULL_WINERRORS: Final = frozenset({39, 112})
_DISK_FULL: Final = re.compile(
    r"no space left on device|not enough space on the disk|disk (?:is )?full", re.IGNORECASE
)


def is_disk_full(exc: BaseException) -> bool:
    """Whether `exc` (or what it wraps) says the drive is full."""
    seen: list[BaseException] = []
    pending: list[BaseException] = [exc]
    while pending and len(seen) < 20:
        current = pending.pop()
        if any(current is other for other in seen):
            continue
        seen.append(current)
        if isinstance(current, OSError) and (
            current.errno in _DISK_FULL_ERRNOS
            or getattr(current, "winerror", None) in _DISK_FULL_WINERRORS
        ):
            return True
        text = str(current) + " " + str(getattr(current, "stderr_tail", ""))
        if _DISK_FULL.search(text):
            return True
        exc_info: object = getattr(current, "exc_info", None)  # yt-dlp's DownloadError
        original = exc_info[1] if isinstance(exc_info, tuple) and len(exc_info) == 3 else None
        for linked in (original, current.__cause__, current.__context__):
            if isinstance(linked, BaseException):
                pending.append(linked)
    return False


def disk_filled_up(directory: Path, needed_bytes: int, *, what: str) -> InsufficientDiskSpaceError:
    """The error to raise when writing `needed_bytes` into `directory` found the drive full."""
    free = free_bytes(directory)
    return InsufficientDiskSpaceError(
        what=what,
        needed_bytes=needed_bytes + MARGIN_BYTES,
        free_bytes=0 if free is None else free,
    )


def _gigabytes(n: int) -> str:
    return f"{max(n, 0) / 1024**3:.1f} GB"


def _nearest_existing(directory: Path) -> Path | None:
    for candidate in (directory, *directory.parents):
        try:
            if candidate.exists():
                return candidate
        except OSError:
            return None
    return Path.cwd()


def free_bytes(directory: Path) -> int | None:
    """Free bytes on the drive holding `directory` (or its nearest existing parent).

    Returns None, logging a debug line, when the drive's free space can't be read (e.g. a
    disconnected network drive or a permission error): an unknown free space never blocks work.
    """
    candidate = _nearest_existing(directory)
    if candidate is None:
        log.debug("could not read free space path=%s", directory)
        return None
    try:
        return shutil.disk_usage(candidate).free
    except OSError as exc:
        log.debug("could not read free space path=%s error=%s", candidate, exc)
        return None


def same_filesystem(a: Path, b: Path) -> bool:
    """Whether `a` and `b` are on the same filesystem/drive (False when it can't be told)."""
    first, second = _nearest_existing(a), _nearest_existing(b)
    if first is None or second is None:
        return False
    try:
        return first.stat().st_dev == second.stat().st_dev
    except OSError:
        return False


def check_free_space(directory: Path, needed_bytes: int, *, what: str) -> None:
    """Raise `InsufficientDiskSpaceError` unless `directory`'s drive has room for the estimate.

    `needed_bytes` is the estimate; `MARGIN_BYTES` is added to it. `what` completes the
    message's "Not enough disk space to {what}." When the free space can't be read, the work
    is allowed and a debug line is logged.
    """
    needed = max(needed_bytes, 0) + MARGIN_BYTES
    free = free_bytes(directory)
    if free is None:
        log.debug("disk space check skipped what=%s", what)
        return
    if free < needed:
        raise InsufficientDiskSpaceError(what=what, needed_bytes=needed, free_bytes=free)
