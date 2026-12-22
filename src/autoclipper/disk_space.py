"""Check that a target folder's drive has room before writing a lot of data.

Every check compares a conservative size estimate plus `MARGIN_BYTES` with the free bytes
`shutil.disk_usage` reports for the drive holding the target folder (or its nearest existing
parent), so it works on Windows, macOS and Linux. `InsufficientDiskSpaceError.message` is a
plain sentence with the needed and free space in GB and no filesystem path.
"""

import logging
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
