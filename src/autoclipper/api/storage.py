"""Disk-use accounting and safe cleanup for the API (docs/architecture/api-contract.md § 9.13).

Only files inside AutoClipper's own ``data/`` and ``artifacts/`` folders are counted or
removed. The output folder, analysis results, the library database, the facecam memory, model
runs and the rest of the kept set are never touched. Symlinks and junctions are never followed,
and only regular files are deleted; directories that end up empty under a cleaned root are
removed afterwards (the roots themselves stay). Each group's size and its cleanup go through the
same file listing, so a size shown is what a cleanup removes.
"""

import contextlib
import logging
import os
import shutil
import stat
from collections.abc import Collection, Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal

from autoclipper.api.uploads import ALLOWED_VIDEO_EXTENSIONS, UPLOAD_ID_PATTERN
from autoclipper.ingest.media import (
    InvalidVideoIdError,
    video_id_from_path_key,
    video_path_key,
)

log = logging.getLogger(__name__)

type GroupId = Literal["source_media", "uploads", "renders", "working", "kept", "output_folder"]

GROUP_ORDER: Final[tuple[GroupId, ...]] = (
    "source_media",
    "uploads",
    "renders",
    "working",
    "kept",
    "output_folder",
)
DELETABLE: Final[frozenset[GroupId]] = frozenset({"source_media", "uploads", "renders", "working"})

_RENDER_DIRS: Final = ("exports", "highlights")
_WORKING_ARTIFACT_DIRS: Final = ("media", "cache", "mock-media")
_WORKING_DATA_DIRS: Final = ("interim/transcripts", "raw/chat")

# File names beside the library database that belong to it (WAL mode sidecars).
_LIBRARY_FILES: Final = (
    "library.db",
    "library.db-wal",
    "library.db-shm",
    "library.db-journal",
    "library-mock.db",
    "library-mock.db-wal",
    "library-mock.db-shm",
    "library-mock.db-journal",
    "ai-helper.json",
)
# `facecam` is the learned webcam positions: tiny, and slow to learn again.
_KEPT_ARTIFACT_DIRS: Final = ("analysis", "facecam", "models", "reports", "features")
_KEPT_DATA_DIRS: Final = ("processed", "splits")
_KEPT_DATA_FILES: Final = ("catalog.parquet",)


@dataclass(frozen=True, slots=True)
class CleanupCount:
    """What one cleanup removed; files that couldn't be removed count in `failed_files`."""

    freed_bytes: int = 0
    deleted_files: int = 0
    failed_files: int = 0


@dataclass(frozen=True, slots=True)
class StorageScan:
    """Group sizes and per-video source sizes from a filesystem scan."""

    groups: dict[GroupId, int]
    vods: dict[str, int]


def _absolute(path: Path) -> Path:
    return path.absolute()


def _real(path: Path) -> Path:
    with contextlib.suppress(OSError, ValueError):
        return Path(os.path.realpath(os.fspath(path)))
    return _absolute(path)


def _is_within(path: Path, root: Path) -> bool:
    """Whether `path` is `root` or inside it, compared lexically (both absolute)."""
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _is_link(path: Path) -> bool:
    """Whether `path` itself is a symbolic link or a Windows junction/reparse point."""
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        if is_junction is not None and is_junction():
            return True
        # A Windows directory junction is a reparse point; `lstat` exposes it as a directory
        # with the reparse attribute, which `is_junction` covers on 3.12+. Never trust `exists`
        # for a broken link either: lstat says file type without following it.
        info = os.lstat(path)
    except OSError:
        return False
    attributes = getattr(info, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return bool(reparse_flag and attributes & reparse_flag)


def _blocked_by_link(root: Path, base: Path) -> bool:
    """Whether `root` or a path between `base` and `root` is a symlink/junction."""
    root = _absolute(root)
    base = _absolute(base)
    if not _is_within(root, base):
        return _is_link(root)
    current = base
    if _is_link(current):
        return True
    for part in root.relative_to(base).parts:
        current = current / part
        if _is_link(current):
            return True
    return False


def _exclude_checker(output_folder: Path | None):  # noqa: ANN202 - small local predicate
    """Predicate telling whether a path lies inside the user's output folder."""
    if output_folder is None:
        return lambda _path: False
    folder_abs = _absolute(output_folder)
    folder_real = _real(output_folder)
    cache: dict[str, bool] = {}

    def excluded(path: Path) -> bool:
        key = os.fspath(path)
        hit = cache.get(key)
        if hit is not None:
            return hit
        absolute = _absolute(path)
        result = _is_within(absolute, folder_abs)
        if not result:
            real = _real(absolute)
            result = _is_within(real, folder_real) or _is_within(real, folder_abs)
        cache[key] = result
        return result

    return excluded


def _root_has_excluded(root: Path, output_folder: Path | None) -> bool:
    if output_folder is None:
        return False
    root_abs = _absolute(root)
    folder_abs = _absolute(output_folder)
    if _is_within(folder_abs, root_abs):
        return True
    root_real = _real(root)
    folder_real = _real(output_folder)
    return _is_within(folder_real, root_real) or _is_within(folder_real, root_abs)


def _iter_files(root: Path, output_folder: Path | None = None) -> Iterator[tuple[Path, int]]:
    """Yield `(path, size)` of regular files under `root`, never following links.

    Missing roots, unreadable directories and symlinks/junctions are skipped silently; a
    directory that is itself a link (or below one) is not entered.
    """
    root = _absolute(root)
    if _is_link(root) or not root.is_dir():
        return
    excluded = _exclude_checker(output_folder)
    if excluded(root):  # the whole folder is inside the output folder
        return
    check = _root_has_excluded(root, output_folder)
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            path = Path(entry.path)
            try:
                link = entry.is_symlink() or _is_link(path)
                if link:
                    continue
                if entry.is_dir(follow_symlinks=False):
                    stack.append(path)
                elif entry.is_file(follow_symlinks=False):
                    if check and excluded(path):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISREG(info.st_mode):
                        yield path, int(info.st_size)
            except OSError:
                continue


def _dir_bytes(root: Path, output_folder: Path | None = None) -> int:
    return sum(size for _path, size in _iter_files(root, output_folder))


def _open_roots(base: Path, names: Iterable[str]) -> Iterator[Path]:
    """The folders `names` of `base`, without any that is reached through a link."""
    for name in names:
        root = base / name
        if not _blocked_by_link(root, base):
            yield root


def _roots_bytes(base: Path, names: Iterable[str], output_folder: Path | None) -> int:
    return sum(_dir_bytes(root, output_folder) for root in _open_roots(base, names))


def _file_size(path: Path) -> int | None:
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return int(info.st_size)


def _copied_bytes(paths: Iterable[Path]) -> int:
    seen: set[str] = set()
    total = 0
    for path in paths:
        key = os.path.normcase(str(path.absolute()))
        if key in seen:
            continue
        seen.add(key)
        size = _file_size(Path(key))
        if size is not None:
            total += size
    return total


def _nearest_existing(path: Path) -> Path | None:
    current = _absolute(path)
    while True:
        if current.exists():
            return current
        parent = current.parent
        if parent == current:
            return None
        current = parent


def free_bytes(artifacts_dir: Path) -> int | None:
    """Free bytes on the drive holding `artifacts_dir`, or None if it can't be read."""
    target = _nearest_existing(artifacts_dir)
    if target is None:
        return None
    try:
        return int(shutil.disk_usage(target).free)
    except OSError:
        return None


def _source_key(name: str) -> str | None:
    """The validated video ID a source file name starts with, or None for a stray file."""
    stem = name.lstrip(".").split(".", 1)[0]
    try:
        return video_id_from_path_key(stem)
    except InvalidVideoIdError:
        return None


def _path_keys(paths: Collection[Path]) -> frozenset[str]:
    """Comparable forms of `paths`, as given and with links resolved."""
    return frozenset(
        os.path.normcase(form) for path in paths for form in (_absolute(path), _real(path))
    )


def _is_own(path: Path, own_keys: frozenset[str]) -> bool:
    """Whether `path` is a video the user gave a job, so AutoClipper didn't make it."""
    if not own_keys:
        return False
    return any(os.path.normcase(form) in own_keys for form in (_absolute(path), _real(path)))


def _scan_sources(
    data_dir: Path | None, output_folder: Path | None, own_keys: frozenset[str]
) -> tuple[int, dict[str, int]]:
    """Return (total source bytes, bytes per decoded video ID)."""
    vods: dict[str, int] = {}
    if data_dir is None:
        return 0, vods
    for path, size, video_id in _iter_sources(data_dir, output_folder, own_keys):
        del path
        vods[video_id] = vods.get(video_id, 0) + size
    return sum(vods.values()), vods


def _iter_sources(
    data_dir: Path, output_folder: Path | None, own_keys: frozenset[str]
) -> Iterator[tuple[Path, int, str]]:
    """Yield `(path, size, video ID)` of the source media AutoClipper downloaded or converted.

    Only names AutoClipper writes count: `<video key>.*` audio files and files in a
    `raw/video/<video key>/` folder. Anything else there, and every video a job was given
    (`own_keys`), is the user's own and is neither counted nor deleted.
    """
    for root in _audio_roots(data_dir):
        if _blocked_by_link(root, data_dir):
            continue
        for path, size in _iter_files(root, output_folder):
            video_id = _source_key(path.name)
            if video_id is not None and not _is_own(path, own_keys):
                yield path, size, video_id
    video_root = data_dir / "raw" / "video"
    if _blocked_by_link(video_root, data_dir) or not video_root.is_dir():
        return
    try:
        entries = list(os.scandir(video_root))
    except OSError:
        return
    for entry in entries:
        path = Path(entry.path)
        try:
            video_id = video_id_from_path_key(entry.name)
            if _is_link(path) or not entry.is_dir(follow_symlinks=False):
                continue
        except (InvalidVideoIdError, OSError):
            continue
        for file_path, size in _iter_files(path, output_folder):
            if not _is_own(file_path, own_keys):
                yield file_path, size, video_id


def _audio_roots(data_dir: Path) -> tuple[Path, Path]:
    return data_dir / "raw" / "audio", data_dir / "interim" / "audio"


@dataclass(frozen=True, slots=True)
class _Upload:
    """One video dropped into the app: its files with their sizes, and its details file."""

    videos: dict[Path, int]
    details: Path
    details_size: int


def _uploads(
    artifacts_dir: Path, output_folder: Path | None, own_keys: frozenset[str]
) -> list[_Upload]:
    """The finished uploads in ``uploads/``.

    Only a file directly in that folder named after an upload whose details were saved counts:
    a video still being uploaded has none yet. An upload some job was also given by its path
    (`own_keys`) stays.
    """
    videos: dict[str, dict[Path, int]] = {}
    details: dict[str, tuple[Path, int]] = {}
    for root in _open_roots(artifacts_dir, ("uploads",)):
        for path, size in _iter_files(root, output_folder):
            if path.parent != root or not UPLOAD_ID_PATTERN.fullmatch(path.stem):
                continue
            if path.suffix == ".json":
                details[path.stem] = (path, size)
            elif path.suffix in ALLOWED_VIDEO_EXTENSIONS:
                videos.setdefault(path.stem, {})[path] = size
    uploads = [
        _Upload(videos.get(upload_id, {}), path, size)
        for upload_id, (path, size) in details.items()
    ]
    return [u for u in uploads if not any(_is_own(video, own_keys) for video in u.videos)]


def scan_storage(
    data_dir: Path | None,
    artifacts_dir: Path,
    output_folder: Path | None = None,
    copied_paths: Sequence[Path] = (),
    own_videos: Collection[Path] = (),
) -> StorageScan:
    """Scan the app's folders into the six contract groups and per-VOD source sizes."""
    artifacts_dir = _absolute(artifacts_dir)
    data_dir = None if data_dir is None else _absolute(data_dir)
    own_keys = _path_keys(own_videos)
    source_bytes, vods = _scan_sources(data_dir, output_folder, own_keys)
    uploads = sum(
        sum(upload.videos.values()) + upload.details_size
        for upload in _uploads(artifacts_dir, output_folder, own_keys)
    )
    renders = _roots_bytes(artifacts_dir, _RENDER_DIRS, output_folder)
    working = _roots_bytes(artifacts_dir, _WORKING_ARTIFACT_DIRS, output_folder)
    if data_dir is not None:
        working += _roots_bytes(data_dir, _WORKING_DATA_DIRS, output_folder)

    kept = 0
    for name in _KEPT_ARTIFACT_DIRS:
        kept += _dir_bytes(artifacts_dir / name, output_folder)
    # What a cleanup leaves in there: a video still being uploaded, or a stray file.
    kept += max(0, _dir_bytes(artifacts_dir / "uploads", output_folder) - uploads)
    for name in _LIBRARY_FILES:
        size = _file_size(artifacts_dir / name)
        if size is not None:
            kept += size
    if data_dir is not None:
        for name in (*_KEPT_DATA_DIRS, "interim/chat"):
            kept += _dir_bytes(data_dir / name, output_folder)
        for name in _KEPT_DATA_FILES:
            size = _file_size(data_dir / name)
            if size is not None:
                kept += size

    groups: dict[GroupId, int] = {
        "source_media": source_bytes,
        "uploads": uploads,
        "renders": renders,
        "working": working,
        "kept": kept,
        "output_folder": _copied_bytes(copied_paths),
    }
    return StorageScan(groups=groups, vods=vods)


class _Remover:
    """Counts file removals and never follows links or touches the output folder."""

    def __init__(self, output_folder: Path | None) -> None:
        self.excluded = _exclude_checker(output_folder)
        self.output_folder = None if output_folder is None else _absolute(output_folder)
        self.count = CleanupCount()

    def remove_file(self, path: Path) -> bool:
        if self.excluded(path):
            return False
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            return False
        except OSError as exc:
            log.warning("couldn't inspect file for cleanup path=%s: %s", path, exc)
            self.count = _plus(self.count, failed=1)
            return False
        if not stat.S_ISREG(info.st_mode):
            return False
        try:
            path.unlink()  # a file open elsewhere is reported, not waited for
        except FileNotFoundError:
            return False
        except OSError as exc:
            log.warning("couldn't remove file path=%s: %s", path, exc)
            self.count = _plus(self.count, failed=1)
            return False
        self.count = _plus(self.count, freed=int(info.st_size), deleted=1)
        return True

    def remove_tree(self, root: Path) -> None:
        """Remove every regular file under `root`, then directories left empty under it."""
        root = _absolute(root)
        if _is_link(root) or not root.is_dir():
            return
        files = [path for path, _size in _iter_files(root, self.output_folder)]
        for path in files:
            self.remove_file(path)
        self._prune(root)

    def _prune(self, root: Path) -> None:
        """Remove empty directories below `root` (never `root` itself or the output folder)."""

        def walk(directory: Path) -> bool:
            try:
                entries = list(os.scandir(directory))
            except OSError:
                return False
            has_content = False
            for entry in entries:
                path = Path(entry.path)
                try:
                    if entry.is_symlink() or _is_link(path):
                        has_content = True
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if walk(path):
                            has_content = True
                        else:
                            if not self._protected_dir(path):
                                try:
                                    path.rmdir()
                                except OSError:
                                    has_content = True
                    else:
                        has_content = True
                except OSError:
                    has_content = True
            return has_content

        walk(root)

    def _protected_dir(self, path: Path) -> bool:
        """Whether a directory is the output folder (or inside it), so it is left alone."""
        if self.output_folder is None:
            return False
        absolute = _absolute(path)
        if _is_within(absolute, self.output_folder):
            return True
        return _is_within(_real(absolute), _real(self.output_folder))


def _plus(
    count: CleanupCount, *, freed: int = 0, deleted: int = 0, failed: int = 0
) -> CleanupCount:
    return CleanupCount(
        freed_bytes=count.freed_bytes + freed,
        deleted_files=count.deleted_files + deleted,
        failed_files=count.failed_files + failed,
    )


def cleanup_source_media(
    data_dir: Path | None,
    output_folder: Path | None = None,
    *,
    video_id: str | None = None,
    own_videos: Collection[Path] = (),
) -> CleanupCount:
    """Delete downloaded audio/video and normalized audio (all VODs or one).

    Files AutoClipper didn't make, such as a video in `own_videos`, stay (`_iter_sources`).
    """
    if data_dir is None:
        return CleanupCount()
    if video_id is not None:
        try:
            video_path_key(video_id)
        except InvalidVideoIdError:
            return CleanupCount()
    data_dir = _absolute(data_dir)
    remover = _Remover(output_folder)
    for path, _size, owner in list(_iter_sources(data_dir, output_folder, _path_keys(own_videos))):
        if video_id is None or owner == video_id:
            remover.remove_file(path)
    for root in (*_audio_roots(data_dir), data_dir / "raw" / "video"):
        if root.is_dir() and not _blocked_by_link(root, data_dir):
            remover._prune(root)
    return remover.count


def cleanup_uploads(
    artifacts_dir: Path,
    output_folder: Path | None = None,
    *,
    own_videos: Collection[Path] = (),
) -> CleanupCount:
    """Delete the videos dropped into the app, each with its details file (`_uploads`).

    A video that can't be removed (open in another program) keeps its details file, so its jobs
    still find it.
    """
    remover = _Remover(output_folder)
    own_keys = _path_keys(own_videos)
    for upload in _uploads(_absolute(artifacts_dir), output_folder, own_keys):
        for video in upload.videos:
            remover.remove_file(video)
        if not any(os.path.lexists(video) for video in upload.videos):
            remover.remove_file(upload.details)
    return remover.count


def cleanup_renders(artifacts_dir: Path, output_folder: Path | None = None) -> CleanupCount:
    """Delete regular files under ``exports/`` and ``highlights/`` (never the output folder)."""
    artifacts_dir = _absolute(artifacts_dir)
    remover = _Remover(output_folder)
    for root in _open_roots(artifacts_dir, _RENDER_DIRS):
        remover.remove_tree(root)
    return remover.count


def cleanup_working(
    data_dir: Path | None,
    artifacts_dir: Path,
    output_folder: Path | None = None,
) -> CleanupCount:
    """Delete previews, caches, mock media and transcript/chat leftovers."""
    artifacts_dir = _absolute(artifacts_dir)
    remover = _Remover(output_folder)
    for root in _open_roots(artifacts_dir, _WORKING_ARTIFACT_DIRS):
        remover.remove_tree(root)
    if data_dir is not None:
        for root in _open_roots(_absolute(data_dir), _WORKING_DATA_DIRS):
            remover.remove_tree(root)
    return remover.count
