"""Remember where a streamer's facecam sits, per VOD and per channel (#301).

A streamer's webcam overlay stays in one place for a whole stream, and usually from one stream
to the next. Once facecam detection finds it with confidence in one clip (or in a pass over
frames sampled across the VOD), `FacecamMemory` keeps it, so every other clip of the VOD only
has to confirm that a live face is still there, and a new VOD of the same channel starts from
it as a prior.

What is kept is a list of observations per VOD and per channel: each a facecam region, the
face in it, how it was found (``found``: a bordered overlay; ``found_padded``: a box estimated
around a borderless webcam), a weight (how many sampled frames showed the face there, halved
for an estimate) and the face's colour histogram (its appearance, to tell the streamer from
another face). `recall` groups them by overlap and returns the heaviest group once it holds
enough weight, so a facecam that moved part-way through a stream is remembered where it spent
most of its time. The box remembered is agreed edge by edge from that place's bordered
sightings (`consensus_box`): each can stop short of the webcam's edge or, rarely, run past it.

The files are JSON under ``<artifacts dir>/facecam/``: ``vods/<video_id>.json`` and
``channels/<login>.json``. Render workers in one process and separate processes (the CLI next
to the server) can update them at once: every update rereads the file under a lock (a thread
lock, plus an OS lock on a ``.lock`` file next to it for other processes: ``msvcrt`` on
Windows, ``fcntl`` elsewhere, released by the OS when its process ends, however it ends, so a
crash never leaves the memory locked) and replaces it atomically. The memory is best effort: a
file that can't be read counts as empty, and an update that can't get the lock is logged and
dropped.
"""

import contextlib
import errno
import json
import logging
import math
import os
import re
import sys
import threading
import time
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal

from autoclipper.ingest.media import video_path_key

log = logging.getLogger(__name__)

MEMORY_VERSION: Final = 1
# What a sighting was found with. Sightings saved without one can be a person on a stage taken
# for a webcam: an estimated box, or one away from the frame's sides (`_doubtful`).
SIGHTING_VERSION: Final = 2
_SIDE_GAP: Final = 0.15
# How many observations a file keeps (the oldest go first).
MAX_OBSERVATIONS: Final = 64
# Two regions are the same facecam when they overlap at least this much (intersection over
# union).
SAME_REGION_IOU: Final = 0.5
# The weight (face frames) a cluster needs before it's remembered: per VOD, and as a channel
# prior for a new VOD.
MIN_VOD_WEIGHT: Final = 3.0
MIN_CHANNEL_WEIGHT: Final = 6.0
# The remembered cluster must hold at least this share of all the weight.
MIN_SHARE: Final = 0.5
# A remembered box is at most this share of the frame (`facecam.MAX_OVERLAY_AREA` is this).
MAX_REMEMBERED_AREA: Final = 0.25
# Two boxes are one webcam when they share this much of the smaller one's area; each edge of the
# remembered box is backed by two sightings reaching it (within the tolerance) or this share of
# the weight (`consensus_box`).
SAME_PLACE_OVERLAP: Final = 0.2
EDGE_TOLERANCE: Final = 0.01
EDGE_SHARE: Final = 0.4
LOCK_TIMEOUT_S: Final = 10.0
_LOCK_POLL_S: Final = 0.01
_REPLACE_ATTEMPTS: Final = 5

type Region = tuple[float, float, float, float]
type FacecamKind = Literal["found", "found_padded"]
type MemoryScope = Literal["vod", "channel"]

_SAFE_NAME = re.compile(r"[^A-Za-z0-9_.-]")


@dataclass(frozen=True, slots=True)
class FacecamObservation:
    """One sighting of the facecam, to remember.

    Attributes:
        region: The facecam overlay, normalized ``(x, y, width, height)``.
        face: The face in it, normalized, if known.
        kind: ``found`` (a bordered overlay) or ``found_padded`` (an estimated box).
        weight: How much it counts: the frames that showed the face there (halved for an
            estimated box).
        appearance: The face's colour histogram (`autoclipper.export.facecam.face_appearance`),
            or empty.
        source: Where it was seen (a file name and interval, or ``scan``), for the log.
        video_id: The VOD it was seen in, if known.
        detector: The face detector that saw it (`face_model.detector_name`): ``haar`` when
            the fallback did, while YuNet's weights were downloading or out of reach.
    """

    region: Region
    face: Region | None
    kind: FacecamKind
    weight: float
    appearance: tuple[float, ...] = ()
    source: str = ""
    video_id: str | None = None
    detector: str = ""

    def to_json(self) -> dict[str, object]:
        """A JSON-ready dict."""
        return {
            "region": list(self.region),
            "face": None if self.face is None else list(self.face),
            "kind": self.kind,
            "weight": self.weight,
            "appearance": [round(v, 5) for v in self.appearance],
            "source": self.source,
            "video_id": self.video_id,
            "detector": self.detector,
            "at": round(time.time(), 1),
            "rules": SIGHTING_VERSION,
        }

    @classmethod
    def from_json(cls, data: object) -> "FacecamObservation":
        """Read back `to_json`'s dict; raises ValueError, KeyError or TypeError if malformed."""
        if not isinstance(data, dict):
            raise TypeError(f"an observation must be an object, got {data!r}")
        kind = data["kind"]
        if kind not in ("found", "found_padded"):
            raise ValueError(f"bad kind {kind!r}")
        weight = float(data["weight"])
        if not math.isfinite(weight) or weight <= 0:
            raise ValueError(f"bad weight {weight!r}")
        appearance = data.get("appearance") or []
        if not isinstance(appearance, list):
            raise TypeError("appearance must be a list")
        video_id = data.get("video_id")
        face = data.get("face")
        return cls(
            region=_region(data["region"]),
            face=None if face is None else _region(face),
            kind=kind,
            weight=weight,
            appearance=tuple(float(v) for v in appearance),
            source=str(data.get("source", "")),
            video_id=None if video_id is None else str(video_id),
            detector=str(data.get("detector", "")),
        )


@dataclass(frozen=True, slots=True)
class RememberedFacecam:
    """Where the facecam is remembered to be.

    Attributes:
        region: The facecam overlay, normalized.
        face: The face in it, normalized, if known.
        kind: ``found`` or ``found_padded``, whichever carries more of the weight.
        appearance: The streamer's face, as a mean colour histogram, or empty.
        weight: The weight behind it.
        scope: ``vod`` (seen in this VOD) or ``channel`` (seen in the channel's other VODs).
        sightings: The bordered sightings the box was agreed from, as ``(region, weight)``, so
            a clip's own box can join them (`consensus_box`).
        sources: Where each of `sightings` was seen, as ``<video_id>|<source>``
            (`FacecamObservation.video_id` and `.source`), in order, so a clip joining them can
            leave out its own earlier sighting (#313); empty when unknown.
    """

    region: Region
    face: Region | None
    kind: FacecamKind
    appearance: tuple[float, ...]
    weight: float
    scope: MemoryScope
    sightings: tuple[tuple[Region, float], ...] = ()
    sources: tuple[str, ...] = ()

    @property
    def fingerprint(self) -> str:
        """What a detection that used this memory depends on, for its cache key.

        Rounded, and without the weight and the sightings behind the box: every clip of a VOD
        adds a sighting, and one that leaves the facecam where it was must not make every other
        clip's detection run again.
        """
        face = None if self.face is None else [round(v, 2) for v in self.face]
        return json.dumps(
            [
                self.scope,
                self.kind,
                [round(v, 3) for v in self.region],
                face,
                [round(v, 1) for v in self.appearance],
            ],
            separators=(",", ":"),
        )


def _region(value: object) -> Region:
    if not isinstance(value, list | tuple) or len(value) != 4:
        raise ValueError(f"bad region {value!r}")
    x, y, w, h = (float(v) for v in value)
    if not all(math.isfinite(v) for v in (x, y, w, h)) or w <= 0 or h <= 0:
        raise ValueError(f"bad region {value!r}")
    return (x, y, w, h)


def iou(a: Region, b: Region) -> float:
    """Intersection over union of two normalized regions."""
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    inter = max(0.0, w) * max(0.0, h)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def same_place(a: Region, b: Region) -> bool:
    """Whether two boxes are sightings of one webcam.

    They are when they share `SAME_PLACE_OVERLAP` of the smaller one's area: one can stop at
    the webcam's left edge and the other at its right.
    """
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    smaller = min(a[2] * a[3], b[2] * b[3])
    return w > 0 and h > 0 and w * h >= SAME_PLACE_OVERLAP * smaller


def consensus_box(sightings: Iterable[tuple[Region, float]]) -> Region:
    """The box the `sightings` of one webcam agree on, edge by edge.

    Each sighting can stop short at a line in the room behind the streamer, or (rarely) run
    past the webcam onto something under it. So each edge is the outermost one that is backed:
    reached (within `EDGE_TOLERANCE`) by at least two sightings, or by sightings holding at
    least `EDGE_SHARE` of the weight. A lone sighting is its own box; a box seen whole once and
    in parts since stays whole; one sighting running past two others doesn't stretch it.
    """
    items = list(sightings)
    total = sum(w for _, w in items) or 1.0

    def outermost(values: list[tuple[float, float]], outward: int) -> float:
        # `values` are (edge, weight); outward is -1 for left/top, +1 for right/bottom.
        for edge, _ in sorted(values, key=lambda v: -outward * v[0]):
            backing = [w for e, w in values if outward * (e - edge) >= -EDGE_TOLERANCE]
            if len(backing) >= 2 or sum(backing) >= EDGE_SHARE * total:
                return edge
        return values[0][0]

    left = outermost([(r[0], w) for r, w in items], -1)
    top = outermost([(r[1], w) for r, w in items], -1)
    right = outermost([(r[0] + r[2], w) for r, w in items], 1)
    bottom = outermost([(r[1] + r[3], w) for r, w in items], 1)
    return (left, top, max(1e-4, right - left), max(1e-4, bottom - top))


def union(a: Region, b: Region) -> Region:
    """The smallest region holding both `a` and `b`."""
    left, top = min(a[0], b[0]), min(a[1], b[1])
    right = max(a[0] + a[2], b[0] + b[2])
    bottom = max(a[1] + a[3], b[1] + b[3])
    return (left, top, right - left, bottom - top)


def _weighted_median(values: list[float], weights: list[float]) -> float:
    order = sorted(range(len(values)), key=lambda i: values[i])
    half = sum(weights) / 2
    total = 0.0
    for i in order:
        total += weights[i]
        if total >= half:
            return values[i]
    return values[order[-1]]


def _median_region(regions: list[Region], weights: list[float]) -> Region:
    left = _weighted_median([r[0] for r in regions], weights)
    top = _weighted_median([r[1] for r in regions], weights)
    right = _weighted_median([r[0] + r[2] for r in regions], weights)
    bottom = _weighted_median([r[1] + r[3] for r in regions], weights)
    return (left, top, max(1e-4, right - left), max(1e-4, bottom - top))


def _rounded(region: Region) -> Region:
    x, y, w, h = (round(v, 4) for v in region)
    return (x, y, w, h)


def summarize(
    observations: Iterable[FacecamObservation], scope: MemoryScope
) -> RememberedFacecam | None:
    """The facecam `observations` agree on, or None without enough weight behind one place."""
    items = list(observations)
    if not items:
        return None
    # Sightings of one webcam can each stop at a different edge, so two that overlap at all
    # (`same_place`) are one place, and so are their neighbours' neighbours.
    group = list(range(len(items)))

    def root(i: int) -> int:
        while group[i] != i:
            group[i] = group[group[i]]
            i = group[i]
        return i

    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            if same_place(items[i].region, items[j].region):
                group[root(i)] = root(j)
    by_root: dict[int, list[FacecamObservation]] = {}
    for i, item in enumerate(items):
        by_root.setdefault(root(i), []).append(item)
    clusters = list(by_root.values())
    total = sum(o.weight for o in items)
    best = max(clusters, key=lambda c: sum(o.weight for o in c))
    weight = sum(o.weight for o in best)
    needed = MIN_VOD_WEIGHT if scope == "vod" else MIN_CHANNEL_WEIGHT
    if weight < needed or weight < MIN_SHARE * total:
        return None
    bordered = [o for o in best if o.kind == "found"] or best
    # Boxes the fallback face detector found count only until a better one has seen the place.
    better = [o for o in bordered if o.detector and o.detector != "haar"]
    agreed = better or bordered
    sightings = tuple((o.region, o.weight) for o in agreed)
    region = consensus_box(sightings)
    if region[2] * region[3] > MAX_REMEMBERED_AREA:
        region = _median_region([o.region for o in best], [o.weight for o in best])
    faces = [(o.face, o.weight) for o in best if o.face is not None]
    face = _median_region([f for f, _ in faces], [w for _, w in faces]) if faces else None
    found = sum(o.weight for o in best if o.kind == "found")
    kind: FacecamKind = "found" if found >= weight - found else "found_padded"
    looks = [o for o in best if o.appearance]
    appearance: tuple[float, ...] = ()
    if looks:
        size = len(looks[0].appearance)
        same = [o for o in looks if len(o.appearance) == size]
        mass = sum(o.weight for o in same)
        appearance = tuple(
            sum(o.appearance[i] * o.weight for o in same) / mass for i in range(size)
        )
    return RememberedFacecam(
        region=_rounded(region),
        face=None if face is None else _rounded(face),
        kind=kind,
        appearance=appearance,
        weight=weight,
        scope=scope,
        sightings=sightings,
        sources=tuple(f"{o.video_id or ''}|{o.source}" for o in agreed),
    )


class MemoryLockTimeoutError(TimeoutError):
    """Another thread or process held a memory file's lock for too long."""


_THREAD_LOCKS: dict[Path, threading.Lock] = {}
_THREAD_LOCKS_GUARD = threading.Lock()


def _thread_lock(path: Path) -> threading.Lock:
    with _THREAD_LOCKS_GUARD:
        return _THREAD_LOCKS.setdefault(path, threading.Lock())


class FacecamMemory:
    """The remembered facecams, as JSON files in `directory` (module docs)."""

    def __init__(self, directory: Path, *, lock_timeout_s: float = LOCK_TIMEOUT_S) -> None:
        self.directory = directory
        self.lock_timeout_s = lock_timeout_s

    def _path(self, kind: Literal["vods", "channels"], name: str) -> Path:
        key = name.strip().lower() if kind == "channels" else name.strip()
        if kind == "vods":
            # YouTube IDs differ by case; file names may not (`video_path_key`, #376).
            with contextlib.suppress(ValueError):
                key = video_path_key(key)
        return self.directory / kind / f"{_SAFE_NAME.sub('_', key)}.json"

    def recall(self, video_id: str | None, channel: str | None) -> RememberedFacecam | None:
        """Where this VOD's facecam is remembered to be, else the channel's; None if unknown."""
        if video_id:
            found = summarize(self._observations(self._path("vods", video_id)), "vod")
            if found is not None:
                return found
        if channel:
            return summarize(self._observations(self._path("channels", channel)), "channel")
        return None

    def learn(
        self, video_id: str | None, channel: str | None, observation: FacecamObservation
    ) -> None:
        """Add `observation` to the VOD's and the channel's memory (best effort, never raises).

        An earlier sighting from the same place (the same `source` span of the same VOD: one
        clip rendered again) is replaced, not added to (#313): two copies of one clip's box would
        count as two sightings in `consensus_box`, so an edge only that clip reached would be
        taken as agreed.
        """
        targets: list[Path] = []
        if video_id:
            targets.append(self._path("vods", video_id))
        if channel:
            targets.append(self._path("channels", channel))
        for path in targets:
            try:
                with self._locked(path):
                    data = self._read(path)
                    old = data.get("observations")
                    items: list[object] = [
                        item
                        for item in (old if isinstance(old, list) else [])
                        if not _same_sighting(item, observation)
                    ]
                    items.append(observation.to_json())
                    data["observations"] = items[-MAX_OBSERVATIONS:]
                    self._write(path, data)
            except (OSError, MemoryLockTimeoutError) as exc:
                log.warning("couldn't update the facecam memory %s: %s", path, exc)

    def scanned_files(self, video_id: str) -> frozenset[str]:
        """The video files of the VOD already scanned for its facecam (`mark_scanned`)."""
        scanned = self._read(self._path("vods", video_id)).get("scanned", [])
        return frozenset(str(v) for v in scanned) if isinstance(scanned, list) else frozenset()

    def mark_scanned(self, video_id: str, files: Iterable[str]) -> None:
        """Note that the VOD's `files` were scanned (best effort, never raises)."""
        path = self._path("vods", video_id)
        try:
            with self._locked(path):
                data = self._read(path)
                old = data.get("scanned", [])
                known = {str(v) for v in old} if isinstance(old, list) else set()
                data["scanned"] = sorted(known | set(files))
                self._write(path, data)
        except (OSError, MemoryLockTimeoutError) as exc:
            log.warning("couldn't update the facecam memory %s: %s", path, exc)

    def _observations(self, path: Path) -> list[FacecamObservation]:
        items = self._read(path).get("observations", [])
        found: list[FacecamObservation] = []
        if not isinstance(items, list):
            return found
        for item in items:
            try:
                observation = FacecamObservation.from_json(item)
                if not _doubtful(item, observation):
                    found.append(observation)
            except (ValueError, KeyError, TypeError) as exc:
                log.warning("ignoring a bad facecam memory entry in %s: %s", path, exc)
        return found

    def _read(self, path: Path) -> dict[str, object]:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"version": MEMORY_VERSION}
        except (OSError, ValueError) as exc:
            log.warning("ignoring an unreadable facecam memory file %s: %s", path, exc)
            return {"version": MEMORY_VERSION}
        if not isinstance(data, dict) or data.get("version") != MEMORY_VERSION:
            return {"version": MEMORY_VERSION}
        return data

    def _write(self, path: Path, data: dict[str, object]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.stem}.{uuid.uuid4().hex}.tmp")
        try:
            # Inside the `try`: a write that fails part-way (a full disk) leaves no file behind.
            tmp.write_text(json.dumps(data), encoding="utf-8")
            for attempt in range(_REPLACE_ATTEMPTS):
                try:
                    tmp.replace(path)
                    return
                except PermissionError:  # Windows: a reader has the file open for a moment
                    if attempt == _REPLACE_ATTEMPTS - 1:
                        raise
                    time.sleep(0.02 * (attempt + 1))
        finally:
            with contextlib.suppress(OSError):  # the write's own error is the one to report
                tmp.unlink(missing_ok=True)

    @contextmanager
    def _locked(self, path: Path) -> Iterator[None]:
        """Hold `path`'s lock: a thread lock, and an OS lock on its ``.lock`` file.

        The lock file is never deleted (deleting it would let two processes hold locks on two
        different files); the OS lock on it goes with the process that holds it.
        """
        thread_lock = _thread_lock(path.resolve())
        deadline = time.monotonic() + self.lock_timeout_s
        if not thread_lock.acquire(timeout=self.lock_timeout_s):
            raise MemoryLockTimeoutError(f"timed out waiting for {path}")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            lock = path.with_name(f"{path.name}.lock")
            fd = os.open(lock, os.O_RDWR | os.O_CREAT)
            try:
                state = _try_lock(fd)
                while state == "busy":
                    if time.monotonic() > deadline:
                        raise MemoryLockTimeoutError(f"timed out waiting for {lock}")
                    time.sleep(_LOCK_POLL_S)
                    state = _try_lock(fd)
                if state == "unsupported":
                    _warn_no_os_lock(lock)
                try:
                    yield
                finally:
                    if state == "locked":
                        _unlock(fd)
            finally:
                os.close(fd)
        finally:
            thread_lock.release()


# The errors a lock attempt gives when another process holds the lock; any other means the
# file system can't lock (some network drives), and the thread lock alone is used.
_BUSY_ERRNOS: Final = frozenset(
    {errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK, getattr(errno, "EDEADLOCK", errno.EDEADLK)}
)
_no_os_lock_warned: set[Path] = set()


def _try_lock(fd: int) -> Literal["locked", "busy", "unsupported"]:
    """Take the OS lock on the open lock file `fd`: ``locked``, ``busy`` or ``unsupported``."""
    try:
        _os_lock(fd)
    except OSError as exc:
        return "busy" if exc.errno in _BUSY_ERRNOS else "unsupported"
    return "locked"


def _warn_no_os_lock(lock: Path) -> None:
    folder = lock.parent
    if folder not in _no_os_lock_warned:
        _no_os_lock_warned.add(folder)
        log.warning(
            "the file system can't lock %s; the facecam memory is locked within this process only",
            folder,
        )


if sys.platform == "win32":
    import msvcrt

    def _os_lock(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)

    def _unlock(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)

else:
    import fcntl

    def _os_lock(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def _unlock(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_UN)


def _doubtful(item: object, observation: FacecamObservation) -> bool:
    """Whether a saved sighting is from before `SIGHTING_VERSION` and may not be a webcam.

    It's left out, and the next clip that shows the webcam saves it again.
    """
    if isinstance(item, dict) and item.get("rules") == SIGHTING_VERSION:
        return False
    x, _, w, _ = observation.region
    return observation.kind == "found_padded" or min(x, 1.0 - (x + w)) > _SIDE_GAP


def _same_sighting(item: object, observation: FacecamObservation) -> bool:
    """Whether a saved observation is `observation`'s earlier sighting of the same clip.

    Only a clip's own span (``<file>@<start>-<end>``, as `detect_facecam` names it) counts; a
    VOD-wide search's sightings and other labels are kept, each one counting.
    """
    return (
        "@" in observation.source
        and isinstance(item, dict)
        and item.get("source") == observation.source
        and item.get("video_id") == observation.video_id
    )


def default_facecam_memory() -> FacecamMemory | None:
    """The memory under the configured artifacts dir (``facecam/``); None if unconfigured."""
    try:
        from autoclipper.config import get_settings

        return FacecamMemory(get_settings().artifacts_dir / "facecam")
    except Exception:  # an invalid .env must not stop a render; it just doesn't remember
        log.warning("facecam memory unavailable: the settings couldn't be loaded", exc_info=True)
        return None
