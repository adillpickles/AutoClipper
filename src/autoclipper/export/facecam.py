"""Find the streamer's facecam overlay in a clip, for the ``stacked`` layout (#191, #301).

`detect_facecam` samples frames spread across the clip's interval with FFmpeg (small, in
colour; one about every 2.5 s, 7-24 of them), finds faces in each (YuNet when its weights are
available, else OpenCV's bundled Haar cascade: `autoclipper.export.face_model`), and keeps a
face as the facecam only when it sits in the same place in most of the frames. Webcam overlays
are a fixed box, so a face that stays put marks one; a face that moves around (a full-screen
camera, or the face only in some scenes) does not. `locate_facecam` then grows the face to the
overlay's rectangle: for each
side it looks for the nearest edge that stays in place across the sampled frames (the border
between the camera and the changing gameplay) and runs along most of that side, falls back to
the frame edge when the search reaches it (overlays live in corners), and otherwise pads the
face by one face size. A face whose pixels never change between frames is a picture, not a
camera, and is ignored.

Results:

- ``found``: a normalized ``(x, y, width, height)`` region for the facecam pane.
- ``not_found``: no face in enough frames (no camera, or a face the detector can't see).
- ``inconsistent``: faces, but not in one place (a moving or full-screen camera, scene changes).
- ``found_padded``: a steady face near a frame corner with no visible overlay border; the
  region is a webcam-shaped box estimated around the face, flush with that corner.
- ``full_camera``: one face in place, but it fills the frame, or it has no overlay box around it
  and isn't near a corner; or, frame by frame, a large face outside the facecam (the streamer
  full-screening the webcam, or a webcam-only stream).

With several steady faces (a co-stream, a stream being watched), the overlay goes to the one
that is larger and shows up in more frames; a remembered facecam (below) decides first.

**Memory** (#301, `autoclipper.export.facecam_memory`). With the VOD known (`video_id`, or a
source under ``…/video/<video_id>/segment-<begin>-<end>.<ext>``), a facecam found with confidence
is remembered for the VOD and the channel. Later clips of the VOD use the remembered region
once a live face of the right size shows up in it in a quarter of their frames (at least two),
so a corner facecam found once is used for every clip it's on screen in; a new VOD of the
channel starts from the channel's. When a clip finds nothing and the VOD has no facecam
remembered yet, frames sampled across every video file of the VOD on disk (the downloaded
segments, or the whole local file) are searched together (`scan_vod_facecam`); this gets better
as more segments are downloaded.

**Frame by frame** (#301). Each sampled frame also gets a state (`FacecamSample`): ``facecam``
(a face in the facecam region, or its border still on screen), ``full_camera`` (a large face
elsewhere, matching the streamer's colours when they're known) or ``no_face``, with a coarse
grid of how much the picture changed since the previous sample, from which
`autoclipper.export.framing` frames each part of the clip and finds where the action is.

Detection costs about 0.5-1.5 s per clip on a laptop CPU (`detect_facecam`'s log line gives the
time): 640 px colour keyframes read with four FFmpeg seeks in parallel, and about 10 ms of YuNet
per frame. `FacecamCache` keeps results per source file, interval, detector and remembered
facecam, in memory and optionally on disk, so exporting the same clip again doesn't detect
again. Both are bounded: the most recently used detections are kept (`MAX_CACHED_DETECTIONS` in
memory, `MAX_DISK_DETECTIONS` files in the folder).
"""

import contextlib
import hashlib
import json
import logging
import math
import os
import re
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Final, Literal

import numpy as np
import numpy.typing as npt

from autoclipper.export.cut import Interval
from autoclipper.export.face_model import (
    default_face_detector,
    detector_name,
    to_bgr,
    to_gray,
)
from autoclipper.export.facecam_memory import (
    MAX_REMEMBERED_AREA,
    FacecamMemory,
    FacecamObservation,
    RememberedFacecam,
    consensus_box,
    default_facecam_memory,
    same_place,
)
from autoclipper.export.reframe import CropMove
from autoclipper.ffmpeg import (
    TIMELINE_OPTIONS,
    FFmpegError,
    Runner,
    ffmpeg_command,
    probe,
    run_command,
)
from autoclipper.fsutil import replace_with_retry, retry_windows_lock

log = logging.getLogger(__name__)

# Bump when the detection logic, or how a detection is framed in the export, changes, so stale
# on-disk cache entries are ignored and the API doesn't reuse a stacked render framed the old way.
# 3: the stacked pane is trimmed around the detected face.
# 4: YuNet, the facecam memory, per-frame states and per-part framing (#301).
# 5: frames are read at the right moment in every video, a small face on a stage isn't a facecam
#    (`_is_webcam`), and a camera that cuts often keeps every face whole.
DETECTOR_VERSION: Final = 5
# Bump when only the per-frame states change: cached detections are made again, but the API's
# render reuse isn't reset, since it already compares the layout a render would encode now
# (#313), so only the clips whose framing moved render again.
# 1: a face past two sides of the facecam's region is the camera filling the frame.
# 2: ...only when it couldn't be inside the webcam (`_beyond_corner`).
_STATES_VERSION: Final = 2

# Detections a `FacecamCache` keeps in memory (the most recently used).
MAX_CACHED_DETECTIONS: Final = 128
# Files a `FacecamCache` keeps in its folder (the most recently used): about 16 KB each, so
# about 30 MB, some sixty VODs' clips. The folder is pruned on a cache's first write to it and
# then once every `_PRUNE_EVERY` writes.
MAX_DISK_DETECTIONS: Final = 2048
_PRUNE_EVERY: Final = 64
# A temporary file this old was left by a writer that died; a newer one may still be written.
_STALE_TEMPORARY_S: Final = 3600.0
# The cache's own files, the only ones it ever deletes: an entry (`<key>.json`), the sighting
# kept next to one (`<key>.pending.json`), a crop's moves (`<key>.follow.json`) and their
# temporary files while they're written.
_CACHE_FILE = re.compile(r"[0-9a-f]{32}(\.pending|\.follow)?\.json")
_CACHE_TEMPORARY = re.compile(r"[0-9a-f]{32}(\.pending|\.follow)?\.[0-9a-f]{32}\.tmp")
# The fewest and most frames sampled per clip, and the spacing between them in between.
DEFAULT_SAMPLES: Final = 7
MAX_SAMPLES: Final = 24
SAMPLE_SPACING_S: Final = 2.5
# Frames are scaled to this width before detection; 640 px keeps a corner webcam's face around
# 60-90 px wide, well above the cascade's 24 px window, and each frame costs ~30 ms to scan.
SAMPLE_WIDTH: Final = 640
FRAME_TIMEOUT_S: Final = 30.0
_PARALLEL_SEEKS: Final = 4

# A face counts as consistent when it shows up, in the same place, in at least this share of
# the decoded frames (and in at least `MIN_FACE_FRAMES`).
MIN_FACE_SHARE: Final = 0.6
MIN_FACE_FRAMES: Final = 3
# Two detections are "the same place" when their centers are within this many face widths.
SAME_PLACE_FACE_WIDTHS: Final = 0.5
# A camera's face area changes between frames seconds apart (median over consecutive frames of
# the mean absolute difference, gray levels); a face-like pattern in a still picture doesn't.
_MIN_FACE_CHANGE: Final = 3.0

# A face wider than this share of the frame is a full-screen (or near full-screen) camera.
MAX_OVERLAY_FACE_WIDTH: Final = 0.22
# An overlay larger than this share of the frame area isn't an overlay (#301: 0.25, was 0.35:
# a webcam-only shot of a still room has borders that stay put around the face too). The memory
# keeps remembered boxes under the same limit.
MAX_OVERLAY_AREA: Final = MAX_REMEMBERED_AREA

# How far from the face's side, in face sizes, each side of the overlay is searched for. The top
# search starts a little inside the face box: Haar boxes include the forehead, and a webcam
# cropped tight to the head can have its border there.
_EDGE_SEARCH_START: Final = 0.1
_EDGE_SEARCH_START_TOP: Final = -0.3
_EDGE_SEARCH_END: Final = 2.5
# Where the search starts instead when the box it found would be barely bigger than the face.
_EDGE_SEARCH_OUTSIDE: Final = 0.25
# The overlay box is at least this many face sizes wide and high.
_MIN_BOX_FACES: Final = 1.5
# A border is a persistent step of at least this many gray levels covering this share of the
# side it bounds.
_BORDER_MIN_STRENGTH: Final = 4.0
_MIN_BORDER_COVERAGE: Final = 0.4
# Without an edge or a nearby frame edge, the box extends this many face sizes past the face.
_FALLBACK_PAD: Final = 1.0
# A persistent edge must be this much stronger than the typical column/row in its search range,
# and at least this many gray levels on average along the side.
_EDGE_PEAK_RATIO: Final = 2.5
_EDGE_MIN_STRENGTH: Final = 6.0
# Edges at least this share of the strongest one in range count; the nearest of them wins.
_NEAR_PEAK_SHARE: Final = 0.5
# A borderless webcam's estimated box: this many face widths wide (4:3), the face's center this
# far down it, flush with the frame edges it comes within the slack of (a corner is required).
_PAD_BOX_FACES: Final = 3.0
_PAD_FACE_DROP: Final = 0.45
# The estimated box keeps at least this many face sizes around the face on the far sides.
_PAD_FACE_MARGIN: Final = 0.5
_PAD_CORNER_SLACK: Final = 0.12
# A borderless webcam docked to a side edge away from the corners has a face at most this wide
# (share of the frame width); a larger face there is the camera filling the frame (#301).
_SIDE_DOCK_MAX_FACE: Final = 0.1
# Sides within this share of the frame edge are snapped to it.
_SNAP: Final = 0.03
# A border's run along its side bridges gaps up to this share of the frame, and a box is moved in
# to a corner where its side borders end only past this many face sizes beyond the face (#301).
_BORDER_GAP: Final = 0.03
_BORDER_FACE_MARGIN: Final = 0.25

# --- Frame by frame (#301) ---
# A remembered (or partly seen) facecam is used for a clip when a live face of the right size
# shows up in it in at least this share of the frames, and in at least two of them.
MIN_REGION_SHARE: Final = 0.15
MIN_REGION_FRAMES: Final = 2
# A face counts as the facecam's when its center is in the region and its width is within these
# multiples of the facecam face's usual width, and it's narrower than this share of the region.
_REGION_FACE_SCALE: Final = (0.5, 1.8)
_MAX_REGION_FACE_SHARE: Final = 0.75
_REGION_FACE_SLACK: Final = 1.0
# A face whose center is past two sides of the region (beyond its corner) is still the facecam's
# when at least this share of its box is inside the region, or when a box holding both the region
# and the face could still be an overlay (`MAX_OVERLAY_AREA`): a lean in a webcam wider than the
# region. Otherwise it's out in the frame: the streamer's camera filling it (#301).
_CORNER_FACE_OVERLAP: Final = 0.1
# A face at least this wide (share of the frame width) outside the facecam is the streamer's
# camera filling the frame; with the streamer's colours known, it must match them too.
FULL_CAMERA_FACE_WIDTH: Final = 0.1
# Two faces look alike (the same person) within this Bhattacharyya distance of their colours.
APPEARANCE_MATCH: Final = 0.5
# The clip is ``full_camera`` when at least this share of its frames are.
MIN_FULL_CAMERA_SHARE: Final = 0.5
# Without a face in it, the facecam is still on screen when its inner borders show in the frame:
# a step of this many gray levels along this share of each side that isn't on the frame edge.
_FRAME_BORDER_STEP: Final = 10
_FRAME_BORDER_COVERAGE: Final = 0.5
# A clip's own facecam is remembered when it showed in at least this many frames.
MIN_LEARN_FRAMES: Final = 3
# A facecam seen in only part of a clip (`_is_webcam`) sits at most this far (a share of the
# frame's width) from the frame's left or right edge, and is at most this wide unless its face is
# in at least this share of the frames. One estimated around a face shows that face in at least
# this many frames, within this many face sizes of one spot in half of them. Streamers lean, so a
# face may stray far in the other half. Measured over 5,796 spans of 13 streams and 3,048 of five
# filmed talks: the talks' false webcams that sat at a side were at least 0.318 wide with the face
# in at most 0.75 of the frames, or showed it in at most 4 frames; the streams' real ones were at
# most 0.30 wide or had it in every frame, and their faces strayed at most 0.67.
_PART_SIDE_GAP: Final = 0.15
_PART_MAX_WIDTH: Final = 0.3
_PART_ALWAYS_SHOWN: Final = 0.9
_PART_MIN_FACES: Final = 5
_PART_MAX_WANDER: Final = 0.75
# The motion grid each sample carries: rows and columns of mean absolute change.
MOTION_ROWS: Final = 9
MOTION_COLUMNS: Final = 16
# The VOD-wide search reads up to this many frames from up to this many files, and keeps a
# facecam seen in this share of them (and at least `_SCAN_MIN_FRAMES`).
SCAN_FRAMES: Final = 24
_SCAN_MAX_FILES: Final = 12
_SCAN_MIN_SHARE: Final = 0.35
_SCAN_MIN_FRAMES: Final = 4
# A downloaded VOD segment: ``segment-<begin>-<end>.<ext>`` in ``…/video/<video_id>/``.
_SEGMENT_NAME = re.compile(r"segment-(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\.[A-Za-z0-9]+")

type FacecamStatus = Literal["found", "found_padded", "not_found", "inconsistent", "full_camera"]
_STATUSES: Final = ("found", "found_padded", "not_found", "inconsistent", "full_camera")
type Region = tuple[float, float, float, float]
type GrayFrame = npt.NDArray[np.uint8]
# A decoded frame: grayscale (height, width) or BGR (height, width, 3).
type Frame = npt.NDArray[np.uint8]
# A face as (x, y, width, height) in frame pixels.
type FaceBox = tuple[int, int, int, int]
type FaceDetector = Callable[[GrayFrame], Sequence[FaceBox]]
# What a sampled frame shows (#301): the facecam, the streamer's camera filling the frame, or
# neither.
type SampleState = Literal["facecam", "full_camera", "no_face"]
_SAMPLE_STATES: Final = ("facecam", "full_camera", "no_face")
# Where a detection's facecam region came from: this clip's own frames, the VOD's memory or the
# channel's (#301).
type FacecamOrigin = Literal["clip", "vod", "channel"]
_ORIGINS: Final = ("clip", "vod", "channel")


def _region_of(value: object) -> Region | None:
    if value is None:
        return None
    if not isinstance(value, list | tuple) or len(value) != 4:
        raise ValueError(f"bad region {value!r}")
    x, y, w, h = (float(v) for v in value)
    if not all(math.isfinite(v) for v in (x, y, w, h)):
        raise ValueError(f"bad region {value!r}")
    return (x, y, w, h)


@dataclass(frozen=True, slots=True)
class FacecamSample:
    """One sampled frame of a clip, as `detect_facecam` saw it (#301).

    Attributes:
        time_s: When, in seconds of the file (the keyframe at or just before it is what's seen).
        state: ``facecam``, ``full_camera`` or ``no_face`` (module docs).
        face: The streamer's face in it, normalized, when one was found (the facecam's face, or
            the large face of a full-screen camera).
        motion: How much the picture changed since the previous sample (the next one, for the
            first), as mean absolute gray-level change in a `MOTION_ROWS` x `MOTION_COLUMNS`
            grid, row by row; empty when there was only one frame.
    """

    time_s: float
    state: SampleState
    face: Region | None = None
    motion: tuple[float, ...] = ()

    @classmethod
    def from_json(cls, data: object) -> "FacecamSample":
        """Read back a sample from `FacecamDetection.to_json`."""
        if not isinstance(data, dict):
            raise TypeError(f"a sample must be an object, got {data!r}")
        state = data["state"]
        if state not in _SAMPLE_STATES:
            raise ValueError(f"bad sample state {state!r}")
        motion = data.get("motion") or []
        if not isinstance(motion, list | tuple):
            raise TypeError("motion must be a list")
        return cls(
            time_s=float(data["time_s"]),
            state=state,
            face=_region_of(data.get("face")),
            motion=tuple(float(v) for v in motion),
        )


@dataclass(frozen=True, slots=True)
class FacecamDetection:
    """What `detect_facecam` found.

    Attributes:
        status: ``found``, ``found_padded``, ``not_found``, ``inconsistent`` or
            ``full_camera`` (module docs).
        region: The facecam overlay as normalized ``(x, y, width, height)``; set iff the status
            is ``found`` or ``found_padded``.
        face: The consistent face as normalized ``(x, y, width, height)``, when there was one.
        frames: How many frames were decoded and searched.
        face_frames: How many of them showed the consistent face.
        message: One human-readable sentence about the result.
        samples: Each sampled frame's state, face and motion (#301), in time order; empty for
            detections made without them (`locate_facecam`, older callers).
        origin: Where the region came from (#301): ``clip`` (found in this clip's frames),
            ``vod`` (the VOD's remembered facecam, confirmed in this clip) or ``channel`` (the
            channel's, confirmed in this clip).
    """

    status: FacecamStatus
    region: Region | None
    face: Region | None
    frames: int
    face_frames: int
    message: str
    samples: tuple[FacecamSample, ...] = ()
    origin: FacecamOrigin = "clip"

    def to_json(self) -> dict[str, object]:
        """A JSON-ready dict (tuples become lists)."""
        return asdict(self)

    @classmethod
    def from_json(cls, data: dict[str, object]) -> "FacecamDetection":
        """Read back `to_json`'s dict; raises ValueError, KeyError or TypeError if malformed."""
        status = data["status"]
        if status not in _STATUSES:
            raise ValueError(f"bad status {status!r}")
        frames = data["frames"]
        face_frames = data["face_frames"]
        if not isinstance(frames, int) or not isinstance(face_frames, int):
            raise ValueError("bad frame counts")
        samples = data.get("samples") or []
        if not isinstance(samples, list | tuple):
            raise TypeError("samples must be a list")
        origin = data.get("origin", "clip")
        if origin not in _ORIGINS:
            raise ValueError(f"bad origin {origin!r}")
        region = _region_of(data.get("region"))
        if (region is None) == (status in ("found", "found_padded")):
            # A found facecam always has its region, and nothing else has one (class docs).
            raise ValueError(f"status {status!r} doesn't go with region {region!r}")
        return cls(
            status=status,
            region=region,
            face=_region_of(data.get("face")),
            frames=frames,
            face_frames=face_frames,
            message=str(data.get("message", "")),
            samples=tuple(FacecamSample.from_json(sample) for sample in samples),
            origin=origin,
        )


# --- Faces -------------------------------------------------------------------------------------

_cascade_lock = threading.Lock()
_cascade: object | None = None


def haar_face_detector(frame: GrayFrame) -> list[FaceBox]:
    """Frontal faces in a frame (grayscale or BGR), with OpenCV's bundled Haar cascade."""
    import cv2

    frame = to_gray(frame)

    global _cascade
    with _cascade_lock:
        if _cascade is None:
            # cv2.data ships with the wheel but has no type stubs.
            folder: str = cv2.data.haarcascades  # pyright: ignore[reportAttributeAccessIssue]
            path = Path(folder) / "haarcascade_frontalface_default.xml"
            cascade = cv2.CascadeClassifier(str(path))
            if cascade.empty():
                raise RuntimeError(f"couldn't load the face cascade {path}")
            _cascade = cascade
        cascade = _cascade
    assert isinstance(cascade, cv2.CascadeClassifier)
    found = cascade.detectMultiScale(frame, scaleFactor=1.1, minNeighbors=5, minSize=(20, 20))
    return [(int(x), int(y), int(w), int(h)) for x, y, w, h in found]


# --- Frames ------------------------------------------------------------------------------------


def sample_times(interval: Interval, count: int = DEFAULT_SAMPLES) -> list[float]:
    """`count` times spread evenly across `interval`, each in the middle of its share."""
    if count < 1:
        raise ValueError(f"count must be at least 1, got {count}")
    return [interval.start_s + interval.duration_s * (i + 0.5) / count for i in range(count)]


def read_gray_frame(
    source: Path, time_s: float, *, width: int = SAMPLE_WIDTH, runner: Runner | None = None
) -> GrayFrame | None:
    """The frame of `source` at `time_s`, scaled to `width` and grayscale; None past the end."""
    # The keyframe at or before `time_s` (within a couple of seconds on Twitch): decoding stops
    # after one frame instead of running up to the exact time. The decoder isn't told to skip the
    # frames between keyframes (`-skip_frame nokey`): in H.264 with open GOPs it then hands out
    # another keyframe, seconds away.
    command = ffmpeg_command(
        *TIMELINE_OPTIONS,
        "-noaccurate_seek",
        *("-ss", f"{max(0.0, time_s):.3f}"),
        *("-i", source),
        *("-map", "0:v:0", "-fps_mode", "passthrough", "-frames:v", "1", "-an", "-sn", "-dn"),
        *("-vf", f"scale={width}:-2:flags=area,format=gray"),
        *("-f", "rawvideo", "-"),
    )
    data = run_command(command, timeout_s=FRAME_TIMEOUT_S, runner=runner).stdout
    if not data or len(data) % width:
        return None
    return np.frombuffer(data, dtype=np.uint8).reshape(len(data) // width, width)


def read_gray_frames(
    source: Path, times: Sequence[float], *, runner: Runner | None = None
) -> list[GrayFrame]:
    """The frames at `times` (missing ones left out), read with a few FFmpeg seeks in parallel."""
    with ThreadPoolExecutor(max_workers=_PARALLEL_SEEKS) as pool:
        frames = list(pool.map(lambda t: read_gray_frame(source, t, runner=runner), times))
    shapes = {frame.shape for frame in frames if frame is not None}
    if len(shapes) > 1:
        raise FFmpegError(f"frames of {source} came back in different sizes: {sorted(shapes)}")
    return [frame for frame in frames if frame is not None]


def auto_sample_count(interval: Interval) -> int:
    """How many frames `detect_facecam` samples by default: one per `SAMPLE_SPACING_S`, 7-24."""
    return min(MAX_SAMPLES, max(DEFAULT_SAMPLES, math.ceil(interval.duration_s / SAMPLE_SPACING_S)))


def read_frame(
    source: Path, time_s: float, *, width: int = SAMPLE_WIDTH, runner: Runner | None = None
) -> Frame | None:
    """The frame of `source` at `time_s`, scaled to `width`, in BGR; None past the end.

    Like `read_gray_frame`, it decodes only the keyframe at or before `time_s`.
    """
    command = ffmpeg_command(
        *TIMELINE_OPTIONS,
        "-noaccurate_seek",
        *("-ss", f"{max(0.0, time_s):.3f}"),
        *("-i", source),
        *("-map", "0:v:0", "-fps_mode", "passthrough", "-frames:v", "1", "-an", "-sn", "-dn"),
        *("-vf", f"scale={width}:-2:flags=area,format=bgr24"),
        *("-f", "rawvideo", "-"),
    )
    data = run_command(command, timeout_s=FRAME_TIMEOUT_S, runner=runner).stdout
    row = width * 3
    if not data or len(data) % row:
        return None
    return np.frombuffer(data, dtype=np.uint8).reshape(len(data) // row, width, 3)


def read_frames(
    source: Path, times: Sequence[float], *, runner: Runner | None = None
) -> list[tuple[float, Frame]]:
    """``(time, frame)`` for each of `times` that could be read, with parallel FFmpeg seeks.

    Raises:
        FFmpegError: A frame couldn't be read, or the frames came back in different sizes.
    """
    with ThreadPoolExecutor(max_workers=_PARALLEL_SEEKS) as pool:
        frames = list(pool.map(lambda t: read_frame(source, t, runner=runner), times))
    read = [(t, frame) for t, frame in zip(times, frames, strict=True) if frame is not None]
    shapes = {frame.shape for _, frame in read}
    if len(shapes) > 1:
        raise FFmpegError(f"frames of {source} came back in different sizes: {sorted(shapes)}")
    return read


# --- Locating the overlay ----------------------------------------------------------------------


def locate_facecam(
    frames: Sequence[Frame], *, face_detector: FaceDetector = haar_face_detector
) -> FacecamDetection:
    """Find the facecam overlay in `frames` (same-size frames of one clip, gray or BGR).

    The face detector gets the frames as given; the overlay's borders are searched in their
    grayscale versions.
    """
    detections = [list(face_detector(frame)) for frame in frames]
    return _locate_in([to_gray(frame) for frame in frames], detections)


def _locate_in(
    frames: Sequence[GrayFrame],
    detections: Sequence[Sequence[FaceBox]],
    *,
    min_share: float = MIN_FACE_SHARE,
    min_frames: int = MIN_FACE_FRAMES,
) -> FacecamDetection:
    """`locate_facecam` with the faces already found in each (grayscale) frame."""
    if not frames:
        return FacecamDetection("not_found", None, None, 0, 0, "no frames could be read")
    height, width = frames[0].shape
    n = len(frames)
    needed = max(min_frames, math.ceil(min_share * n))
    if sum(1 for faces in detections if faces) < needed:
        return FacecamDetection(
            "not_found",
            None,
            None,
            n,
            sum(1 for faces in detections if faces),
            f"a face was found in {sum(1 for f in detections if f)} of {n} frames; "
            f"{needed} are needed",
        )
    groups = _face_groups(detections)
    steady = [group for group in groups if len(group) >= needed]
    if not steady:
        best = len(groups[0]) if groups else 0
        return FacecamDetection(
            "inconsistent",
            None,
            None,
            n,
            best,
            f"faces were found but not in one place (at most {best} of {n} frames agree); "
            "the camera may be full-screen or move between scenes",
        )
    support = _streamer_group([group for group in steady if _is_live(frames, group)], n)
    if support is None:
        return FacecamDetection(
            "not_found",
            None,
            None,
            n,
            len(steady[0]),
            "the only steady face never changes between frames, so it's a picture, not a camera",
        )
    fx, fy, fw, fh = _median_box(support)
    face = (fx / width, fy / height, fw / width, fh / height)
    if face[2] > MAX_OVERLAY_FACE_WIDTH:
        return FacecamDetection(
            "full_camera",
            None,
            _rounded(face),
            n,
            len(support),
            f"the face is {face[2]:.0%} of the frame width, so the camera fills the frame",
        )
    edges_x, edges_y = _persistent_edges(frames)
    edges_yt = edges_y.T
    face_rows = (round(fy), round(fy + fh))
    face_cols = (round(fx), round(fx + fw))

    def sides(start: float, top_start: float) -> tuple[_Side, _Side, _Side, _Side]:
        return (
            _side(edges_x, fx, fw, face_rows, width, direction=-1, start=start),
            _side(edges_x, fx + fw, fw, face_rows, width, direction=1, start=start),
            _side(edges_yt, fy, fh, face_cols, height, direction=-1, start=top_start),
            _side(edges_yt, fy + fh, fh, face_cols, height, direction=1, start=start),
        )

    left, right, top, bottom = sides(_EDGE_SEARCH_START, _EDGE_SEARCH_START_TOP)
    # A webcam shows the head and shoulders, so its box is clearly larger than the face; edges
    # that hug the face belong to something else (a poster, a HUD panel).
    if right.position - left.position < _MIN_BOX_FACES * fw:
        outside = sides(_EDGE_SEARCH_OUTSIDE, _EDGE_SEARCH_OUTSIDE)
        left, right = outside[0], outside[1]
    if bottom.position - top.position < _MIN_BOX_FACES * fh:
        outside = sides(_EDGE_SEARCH_OUTSIDE, _EDGE_SEARCH_OUTSIDE)
        top, bottom = outside[2], outside[3]
    # A border must run along most of the side of the box, as an overlay's does.
    rows = (round(top.position), round(bottom.position))
    cols = (round(left.position), round(right.position))
    left = left.checked(edges_x, rows)
    right = right.checked(edges_x, rows)
    top = top.checked(edges_yt, cols)
    bottom = bottom.checked(edges_yt, cols)
    # A box's side borders run its whole height, and its top and bottom borders its whole width:
    # a bottom found below where the side borders end latched onto something under the overlay
    # (a webcam whose dark lower edge barely shows against a dark panel, a strong line further
    # down), so it's moved up to where they end (#301).
    columns = (round(left.position), round(right.position))
    top, bottom = _within_borders(
        edges_x, edges_yt, (left, right), top, bottom, face_rows, columns, height
    )
    lines = (round(top.position), round(bottom.position))
    left, right = _within_borders(
        edges_yt, edges_x, (top, bottom), left, right, face_cols, lines, width
    )
    region = _snap(
        (
            left.position / width,
            top.position / height,
            (right.position - left.position) / width,
            (bottom.position - top.position) / height,
        )
    )
    # An overlay away from the frame edges shows a border on both axes; one in a corner shows
    # its two inner borders. Without one each way, the box is estimated around the face.
    if "edge" not in (left.kind, right.kind) or "edge" not in (top.kind, bottom.kind):
        padded = _padded_corner_box(face, width, height)
        if padded == "too_large":
            return FacecamDetection(
                "not_found",
                None,
                _rounded(face),
                n,
                len(support),
                "a steady face in a corner has no overlay border, and a box around it would "
                "cover too much of the frame",
            )
        if padded == "not_in_corner":
            return FacecamDetection(
                "full_camera",
                None,
                _rounded(face),
                n,
                len(support),
                "the face has no overlay box around it and isn't in a corner, so the camera "
                "likely fills the frame",
            )
        return FacecamDetection(
            "found_padded",
            _rounded(padded),
            _rounded(face),
            n,
            len(support),
            f"a steady face at an edge in {len(support)} of {n} frames, but no overlay border; "
            "the box is estimated around the face",
        )
    if region[2] * region[3] > MAX_OVERLAY_AREA:
        return FacecamDetection(
            "full_camera",
            None,
            _rounded(face),
            n,
            len(support),
            f"the camera covers {region[2] * region[3]:.0%} of the frame, so it isn't an overlay",
        )
    return FacecamDetection(
        "found",
        _rounded(region),
        _rounded(face),
        n,
        len(support),
        f"facecam found in {len(support)} of {n} frames",
    )


def _padded_corner_box(
    face: Region, width: int, height: int
) -> Region | Literal["not_in_corner", "too_large"]:
    """A webcam-shaped box around a face near a frame corner, or docked to a side (#301).

    The box is `_PAD_BOX_FACES` face widths wide at 4:3 (in pixels), centered on the face across
    and with the face's center `_PAD_FACE_DROP` of the way down, then moved flush with the frame
    edges it comes within `_PAD_CORNER_SLACK` of. It must touch a side edge, and the top or
    bottom too unless the face is small (at most `_SIDE_DOCK_MAX_FACE` of the frame width): a
    borderless webcam sits in a corner or is docked to a side (a green-screen cutout halfway
    down the left edge), and a face elsewhere is a full-screen camera (``"not_in_corner"``).
    Moving it flush can leave a small face near the box's far side, so the box then grows until
    the face and `_PAD_FACE_MARGIN` of it fit; a box that ends up larger than `MAX_OVERLAY_AREA`
    is ``"too_large"``.
    """
    fx, fy, fw, fh = face
    mx, my = _PAD_FACE_MARGIN * fw, _PAD_FACE_MARGIN * fh
    w = min(1.0, _PAD_BOX_FACES * fw)
    h = min(1.0, w * width * 3 / 4 / height)
    x = fx + fw / 2 - w / 2
    y = fy + fh / 2 - _PAD_FACE_DROP * h
    if x <= _PAD_CORNER_SLACK:
        w = min(1.0, max(w, fx + fw + mx))
        x, horizontal = 0.0, True
    elif x + w >= 1 - _PAD_CORNER_SLACK:
        w = min(1.0, max(w, 1.0 - (fx - mx)))
        x, horizontal = 1.0 - w, True
    else:
        horizontal = False
    if y <= _PAD_CORNER_SLACK:
        h = min(1.0, max(h, fy + fh + my))
        y, vertical = 0.0, True
    elif y + h >= 1 - _PAD_CORNER_SLACK:
        h = min(1.0, max(h, 1.0 - (fy - my)))
        y, vertical = 1.0 - h, True
    else:
        vertical = False
    if not horizontal or (not vertical and fw > _SIDE_DOCK_MAX_FACE):
        return "not_in_corner"
    y = min(max(y, 0.0), 1.0 - h)
    if w * h > MAX_OVERLAY_AREA:
        return "too_large"
    return (x, y, w, h)


def _face_groups(detections: Sequence[Sequence[FaceBox]]) -> list[list[FaceBox]]:
    """Sets of detections around one place, at most one per frame, largest first."""
    return [[box for _, box in group] for group in _indexed_face_groups(detections)]


def _indexed_face_groups(
    detections: Sequence[Sequence[FaceBox]],
) -> list[list[tuple[int, FaceBox]]]:
    """`_face_groups` with each detection's frame index."""
    groups: list[list[tuple[int, FaceBox]]] = []
    for faces in detections:
        for anchor in faces:
            ax, ay = anchor[0] + anchor[2] / 2, anchor[1] + anchor[3] / 2
            limit = SAME_PLACE_FACE_WIDTHS * anchor[2]

            def distance(face: FaceBox, ax: float = ax, ay: float = ay) -> float:
                return math.hypot(face[0] + face[2] / 2 - ax, face[1] + face[3] / 2 - ay)

            group: list[tuple[int, FaceBox]] = []
            for index, other_faces in enumerate(detections):
                near = [f for f in other_faces if distance(f) <= limit]
                if near:
                    group.append((index, min(near, key=distance)))
            groups.append(group)
    return sorted(groups, key=len, reverse=True)


def _streamer_group(groups: Sequence[list[FaceBox]], frames: int) -> list[FaceBox] | None:
    """The steady, live face group most likely to be the streamer's own facecam (#301).

    With one group that's it. With several (a co-stream, a video being watched with a person
    in it), the streamer's own webcam is usually the larger face and on screen in more frames:
    each group scores its share of the frames plus half its face width relative to the widest.
    """
    if not groups:
        return None
    widths = [_median_box(group)[2] for group in groups]
    widest = max(widths) or 1.0
    scores = [
        len(group) / max(1, frames) + 0.5 * width / widest
        for group, width in zip(groups, widths, strict=True)
    ]
    return groups[max(range(len(groups)), key=lambda i: (scores[i], -i))]


def _median_box(group: Sequence[FaceBox]) -> tuple[float, float, float, float]:
    x, y, w, h = (float(np.median([box[i] for box in group])) for i in range(4))
    return (x, y, w, h)


def _is_live(frames: Sequence[GrayFrame], group: Sequence[FaceBox]) -> bool:
    """Whether the face area changes from frame to frame, as a camera's does.

    A face-like pattern in a still picture or a game board changes only now and then (a piece
    moves), so the typical change between consecutive frames is what counts.
    """
    x, y, w, h = (round(v) for v in _median_box(group))
    crops = np.stack([frame[y : y + h, x : x + w] for frame in frames]).astype(np.float32)
    if crops.shape[0] < 2 or crops[0].size == 0:
        return False
    changes = np.abs(np.diff(crops, axis=0)).mean(axis=(1, 2))
    return float(np.median(changes)) >= _MIN_FACE_CHANGE


def _persistent_edges(
    frames: Sequence[GrayFrame],
) -> tuple[npt.NDArray[np.float32], npt.NDArray[np.float32]]:
    """Horizontal and vertical gradients that stay strong in (nearly) every frame.

    A low quantile across frames keeps an edge only if it's there in most frames, so moving
    gameplay averages away while the overlay's border stays. Both maps are frame-sized; column
    ``c`` of the first holds the step between columns ``c - 1`` and ``c``.
    """
    stack = np.stack(frames).astype(np.float32)
    dx = np.zeros_like(stack)
    dy = np.zeros_like(stack)
    dx[:, :, 1:] = np.abs(np.diff(stack, axis=2))
    dy[:, 1:, :] = np.abs(np.diff(stack, axis=1))
    quantile = 0.25 if len(frames) >= 4 else 0.0
    return (
        np.quantile(dx, quantile, axis=0).astype(np.float32),
        np.quantile(dy, quantile, axis=0).astype(np.float32),
    )


type _SideKind = Literal["edge", "frame", "pad"]


@dataclass(frozen=True, slots=True)
class _Side:
    """One side of the overlay box, in pixels along its axis.

    ``edge``: a persistent border; ``frame``: the frame edge (the search reached it);
    ``pad``: a fixed distance past the face. `fallback` is the frame-or-pad position to use if
    the border turns out not to run along the whole box.
    """

    position: float
    kind: _SideKind
    fallback: tuple[float, _SideKind]

    def checked(self, edges: npt.NDArray[np.float32], span: tuple[int, int]) -> "_Side":
        """This side, or its fallback if it's an edge that doesn't cover most of `span`."""
        if self.kind != "edge" or _coverage(edges, self.position, span) >= _MIN_BORDER_COVERAGE:
            return self
        position, kind = self.fallback
        return _Side(position, kind, self.fallback)


def _coverage(edges: npt.NDArray[np.float32], position: float, span: tuple[int, int]) -> float:
    """The share of `span` (indices across `edges`) where a border is at `position` (±1 px)."""
    a0, a1 = max(0, span[0]), min(edges.shape[0], span[1])
    c = round(position)
    c0, c1 = max(0, c - 1), min(edges.shape[1], c + 2)
    if a1 <= a0 or c1 <= c0:
        return 0.0
    strip = edges[a0:a1, c0:c1].max(axis=1)
    return float((strip >= _BORDER_MIN_STRENGTH).mean())


def _side(
    edges: npt.NDArray[np.float32],
    face_edge: float,
    face_size: float,
    face_span: tuple[int, int],
    limit: int,
    *,
    direction: Literal[-1, 1],
    start: float,
) -> _Side:
    """Where one side of the overlay is, searching outward from the face's side.

    `edges` is indexed ``[across, along]``: for the left and right sides, rows by columns (the
    x gradient); for top and bottom, the transposed y gradient. `face_span` is the face's extent
    across (rows for left and right). The search runs from `start` to `_EDGE_SEARCH_END` face
    sizes past the face's side; the strength profile averages the edge over the face's span
    widened by half a face either way.
    """
    near = face_edge + direction * start * face_size
    far = face_edge + direction * _EDGE_SEARCH_END * face_size
    if (direction < 0 and far <= 0) or (direction > 0 and far >= limit):
        fallback: tuple[float, _SideKind] = (0.0 if direction < 0 else float(limit), "frame")
    else:
        padded = face_edge + direction * _FALLBACK_PAD * face_size
        fallback = (float(min(max(padded, 0.0), limit)), "pad")
    lo, hi = sorted((near, far))
    lo_i, hi_i = max(1, round(lo)), min(limit - 1, round(hi))
    half = (face_span[1] - face_span[0]) / 2
    a0 = max(0, round(face_span[0] - half))
    a1 = min(edges.shape[0], round(face_span[1] + half))
    if hi_i - lo_i >= 3 and a1 > a0:
        profile = edges[a0:a1, lo_i:hi_i].mean(axis=0)
        floor = max(
            _EDGE_MIN_STRENGTH,
            _EDGE_PEAK_RATIO * max(float(np.median(profile)), 1.0),
            _NEAR_PEAK_SHARE * float(profile.max()),
        )
        candidates = np.flatnonzero(profile >= floor)
        if candidates.size:
            # The overlay's border is the strong edge closest to the face; stronger lines
            # farther out are usually HUD elements or another overlay.
            index = int(candidates[0] if direction > 0 else candidates[-1])
            return _Side(float(lo_i + index), "edge", fallback)
    return _Side(fallback[0], fallback[1], fallback)


def _border_run(
    edges: npt.NDArray[np.float32], position: float, span: tuple[int, int]
) -> tuple[int, int] | None:
    """Where a border at `position` runs, along the axis of `edges`, through `span`.

    `edges` is indexed ``[along, across]`` as `_coverage` reads it. The run is the stretch of
    rows (or columns) where the border shows (within a pixel of `position`), bridging gaps of up
    to `_BORDER_GAP` of the frame, that contains the middle of `span`; None if it doesn't show
    there.
    """
    c = round(position)
    c0, c1 = max(0, c - 1), min(edges.shape[1], c + 2)
    if c1 <= c0:
        return None
    present = edges[:, c0:c1].max(axis=1) >= _BORDER_MIN_STRENGTH
    gap = max(3, round(_BORDER_GAP * len(present)))
    middle = (span[0] + span[1]) // 2
    if not 0 <= middle < len(present) or not present[max(0, middle - gap) : middle + gap + 1].any():
        return None
    start = end = middle
    missing = 0
    while end + 1 < len(present) and missing <= gap:
        end += 1
        missing = 0 if present[end] else missing + 1
    end -= missing
    missing = 0
    while start - 1 >= 0 and missing <= gap:
        start -= 1
        missing = 0 if present[start] else missing + 1
    start += missing
    return start, end


def _within_borders(
    side_edges: npt.NDArray[np.float32],
    cross_edges: npt.NDArray[np.float32],
    sides: tuple[_Side, _Side],
    near: _Side,
    far: _Side,
    face_span: tuple[int, int],
    cross_span: tuple[int, int],
    limit: int,
) -> tuple[_Side, _Side]:
    """`near` and `far` moved in to where the box's `sides` borders end (`locate_facecam`).

    Where an overlay's side border ends, its bottom (or top) border starts: a corner. So each
    side found at a border gives the place its border stops (`_border_run`), and one that has a
    crossing border there (`cross_edges`, along `cross_span`, the box's extent the other way)
    is a corner; a line in the room behind the streamer that just ends isn't. `far` moves in to
    the farthest such corner and `near` to the nearest, when they're inside it, away from the
    frame edge, and at least `_BORDER_FACE_MARGIN` of a face past the face.
    """
    ends: list[int] = []
    starts: list[int] = []
    for side in sides:
        if side.kind != "edge":
            continue
        run = _border_run(side_edges, side.position, face_span)
        if run is None:
            continue
        if _coverage(cross_edges, run[1] + 1, cross_span) >= _MIN_BORDER_COVERAGE:
            ends.append(run[1] + 1)
        if _coverage(cross_edges, run[0], cross_span) >= _MIN_BORDER_COVERAGE:
            starts.append(run[0])
    margin = _BORDER_FACE_MARGIN * (face_span[1] - face_span[0])
    slack = _SNAP * limit
    if ends and far.kind != "frame":
        corner = max(ends)
        if far.position > corner + slack and corner >= face_span[1] + margin:
            far = _Side(float(corner), "edge", far.fallback)
    if starts and near.kind != "frame":
        corner = min(starts)
        if near.position < corner - slack and corner <= face_span[0] - margin:
            near = _Side(float(corner), "edge", near.fallback)
    return near, far


def _snap(region: Region) -> Region:
    x, y, w, h = region
    right, bottom = x + w, y + h
    x = 0.0 if x < _SNAP else x
    y = 0.0 if y < _SNAP else y
    right = 1.0 if right > 1 - _SNAP else right
    bottom = 1.0 if bottom > 1 - _SNAP else bottom
    return (x, y, right - x, bottom - y)


def _rounded(region: Region) -> Region:
    x, y, w, h = (round(v, 4) for v in region)
    # Rounding must not push the region past the frame edge.
    return (x, y, min(w, round(1 - x, 4)), min(h, round(1 - y, 4)))


# --- Frame by frame (#301) ---------------------------------------------------------------------

# Hue and saturation bins of a face's colour histogram.
_LOOK_BINS: Final = (12, 4)
_FOUND: Final = ("found", "found_padded")


def face_appearance(frame: Frame, box: FaceBox) -> npt.NDArray[np.float32]:
    """A face's colours: a hue-saturation histogram of the middle of its box, summing to 1.

    Cheap and CPU-only, it tells the streamer from another person on screen well enough to
    break a tie (`APPEARANCE_MATCH`), not to recognise anyone. A grayscale frame has no hue, so
    every face in it looks alike.
    """
    import cv2

    x, y, w, h = box
    dx, dy = w // 5, h // 5
    crop = frame[y + dy : y + h - dy, x + dx : x + w - dx]
    bins = _LOOK_BINS[0] * _LOOK_BINS[1]
    if crop.size == 0:
        return np.zeros(bins, dtype=np.float32)
    hsv = cv2.cvtColor(np.ascontiguousarray(to_bgr(crop)), cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, list(_LOOK_BINS), [0, 180, 0, 256]).flatten()
    total = float(hist.sum())
    return (hist / total if total > 0 else hist).astype(np.float32)


def appearance_distance(
    a: Sequence[float] | npt.NDArray[np.float32], b: Sequence[float] | npt.NDArray[np.float32]
) -> float:
    """The Bhattacharyya distance of two `face_appearance` histograms: 0 alike, 1 disjoint.

    Histograms of different sizes (or empty ones) can't be compared and count as alike.
    """
    if len(a) != len(b) or not len(a):
        return 0.0
    overlap = float(np.sum(np.sqrt(np.asarray(a, dtype=np.float64) * np.asarray(b))))
    return math.sqrt(max(0.0, 1.0 - min(1.0, overlap)))


def motion_grid(before: GrayFrame, after: GrayFrame) -> tuple[float, ...]:
    """Mean absolute change from `before` to `after` per cell of a 9 x 16 grid, row by row."""
    if before.shape != after.shape:
        return ()
    diff = np.abs(after.astype(np.int16) - before.astype(np.int16)).astype(np.float32)
    height, width = diff.shape
    rows, cols = height // MOTION_ROWS, width // MOTION_COLUMNS
    if rows == 0 or cols == 0:
        return ()
    cells = (
        diff[: rows * MOTION_ROWS, : cols * MOTION_COLUMNS]
        .reshape(MOTION_ROWS, rows, MOTION_COLUMNS, cols)
        .mean(axis=(1, 3))
    )
    return tuple(round(float(v), 1) for v in cells.flatten())


def _border_in_frame(gray: GrayFrame, region: Region) -> bool:
    """Whether the facecam overlay's inner borders show in this one frame.

    Every side of `region` that isn't on the frame edge must show a step of at least
    `_FRAME_BORDER_STEP` gray levels (within a pixel of where it should be) along at least
    `_FRAME_BORDER_COVERAGE` of its length. A region with no inner side can't be checked.
    """
    height, width = gray.shape
    g = gray.astype(np.int16)
    x0, y0 = round(region[0] * width), round(region[1] * height)
    x1 = round((region[0] + region[2]) * width)
    y1 = round((region[1] + region[3]) * height)
    if x1 - x0 < 4 or y1 - y0 < 4:
        return False

    def column(c: int) -> float:
        steps = [
            np.abs(g[y0:y1, c + d] - g[y0:y1, c + d - 1]) for d in (-1, 0, 1) if 1 <= c + d < width
        ]
        return float((np.max(np.stack(steps), axis=0) >= _FRAME_BORDER_STEP).mean())

    def row(r: int) -> float:
        steps = [
            np.abs(g[r + d, x0:x1] - g[r + d - 1, x0:x1]) for d in (-1, 0, 1) if 1 <= r + d < height
        ]
        return float((np.max(np.stack(steps), axis=0) >= _FRAME_BORDER_STEP).mean())

    margin_x, margin_y = _SNAP * width, _SNAP * height
    coverages: list[float] = []
    if x0 > margin_x:
        coverages.append(column(x0))
    if x1 < width - margin_x:
        coverages.append(column(x1))
    if y0 > margin_y:
        coverages.append(row(y0))
    if y1 < height - margin_y:
        coverages.append(row(y1))
    return bool(coverages) and min(coverages) >= _FRAME_BORDER_COVERAGE


@dataclass(frozen=True, slots=True)
class _Candidate:
    """A facecam region a clip might use: its own detection or a remembered one."""

    region: Region
    face: Region | None
    kind: Literal["found", "found_padded"]
    origin: FacecamOrigin
    appearance: tuple[float, ...] = ()


class _Clip:
    """A clip's sampled frames, their faces and their grayscale versions."""

    def __init__(
        self,
        times: Sequence[float],
        frames: Sequence[Frame],
        faces: Sequence[Sequence[FaceBox]],
    ) -> None:
        self.times = list(times)
        self.frames = list(frames)
        self.grays = [to_gray(frame) for frame in frames]
        self.faces = [list(found) for found in faces]
        self.height, self.width = self.grays[0].shape if self.grays else (1, 1)
        self._looks: dict[tuple[int, FaceBox], npt.NDArray[np.float32]] = {}

    def norm(self, box: FaceBox) -> Region:
        x, y, w, h = box
        return (x / self.width, y / self.height, w / self.width, h / self.height)

    def look(self, index: int, box: FaceBox) -> npt.NDArray[np.float32]:
        key = (index, box)
        if key not in self._looks:
            self._looks[key] = face_appearance(self.frames[index], box)
        return self._looks[key]

    def mean_look(self, faces: Sequence[tuple[int, FaceBox]]) -> tuple[float, ...]:
        if not faces:
            return ()
        mean = np.mean([self.look(i, box) for i, box in faces], axis=0)
        return tuple(round(float(v), 5) for v in mean)


def _center_in(face: Region, region: Region, slack: float = 0.01) -> bool:
    cx, cy = face[0] + face[2] / 2, face[1] + face[3] / 2
    x, y, w, h = region
    return x - slack <= cx <= x + w + slack and y - slack <= cy <= y + h + slack


def _fits(face: Region, candidate: _Candidate) -> bool:
    """Whether `face` is the facecam's: centered in its region and the right size.

    With the facecam's usual face known, the face's center may be up to `_REGION_FACE_SLACK`
    face sizes outside the region: the region found can be tighter than the overlay (a door
    frame behind the streamer stays put too), and streamers lean. Past two sides at once (beyond
    the region's corner) only while the face could still be inside the webcam
    (`_beyond_corner`).
    """
    slack_x = 0.01 if candidate.face is None else _REGION_FACE_SLACK * candidate.face[2]
    slack_y = 0.01 if candidate.face is None else _REGION_FACE_SLACK * candidate.face[3]
    cx, cy = face[0] + face[2] / 2, face[1] + face[3] / 2
    x, y, w, h = candidate.region
    if not (x - slack_x <= cx <= x + w + slack_x and y - slack_y <= cy <= y + h + slack_y):
        return False
    if candidate.face is not None and _beyond_corner(face, candidate.region):
        return False
    if face[2] > _MAX_REGION_FACE_SHARE * candidate.region[2]:
        return False
    if candidate.face is None:
        return True
    low, high = _REGION_FACE_SCALE
    return low * candidate.face[2] <= face[2] <= high * candidate.face[2]


def _beyond_corner(face: Region, region: Region) -> bool:
    """Whether `face` is out in the frame past `region`'s corner, not a lean inside its webcam.

    Its center is past two sides of the region at once, under `_CORNER_FACE_OVERLAP` of its box
    is inside the region, and a box holding both would be larger than any overlay
    (`MAX_OVERLAY_AREA`). A webcam shows only what's inside it, so a face there is the streamer's
    camera filling the frame near where the facecam sits (#301). A face past one side is a lean,
    or a region narrower than the webcam.
    """
    fx, fy, fw, fh = face
    x, y, w, h = region
    cx, cy = fx + fw / 2, fy + fh / 2
    if x - 0.01 <= cx <= x + w + 0.01 or y - 0.01 <= cy <= y + h + 0.01:
        return False
    inside_x = max(0.0, min(fx + fw, x + w) - max(fx, x))
    inside_y = max(0.0, min(fy + fh, y + h) - max(fy, y))
    if inside_x * inside_y >= _CORNER_FACE_OVERLAP * fw * fh:
        return False
    holding_w = max(fx + fw, x + w) - min(fx, x)
    holding_h = max(fy + fh, y + h) - min(fy, y)
    return holding_w * holding_h > MAX_OVERLAY_AREA


def _region_faces(clip: _Clip, candidate: _Candidate) -> list[tuple[int, FaceBox]]:
    """The face in `candidate`'s region in each frame that has one, as (frame index, box)."""
    found: list[tuple[int, FaceBox]] = []
    for index, faces in enumerate(clip.faces):
        fitting = [box for box in faces if _fits(clip.norm(box), candidate)]
        if fitting:
            found.append((index, max(fitting, key=lambda box: box[2] * box[3])))
    return found


def _own_overlay(clip: _Clip, whole: FacecamDetection) -> tuple[_Candidate, int] | None:
    """The clip's own facecam: the whole clip's, else one on screen in part of the clip.

    A facecam shown for only part of the clip (the streamer then full-screens the camera or
    switches scenes) is too rare for `locate_facecam`'s share of the frames, so the overlay is
    looked for again in just the frames where a steady small face appears (at least
    `MIN_FACE_FRAMES`), where its borders stay put. So few frames prove less, so what's found
    must also look like a webcam (`_is_webcam`).
    """
    if whole.status in _FOUND and whole.region is not None:
        kind: Literal["found", "found_padded"] = (
            "found" if whole.status == "found" else "found_padded"
        )
        return _Candidate(whole.region, whole.face, kind, "clip"), whole.face_frames
    tried: list[tuple[float, float, float]] = []
    for group in _indexed_face_groups(clip.faces):
        if len(group) < MIN_FACE_FRAMES or len(tried) >= 3:
            break
        indexes = sorted({index for index, _ in group})
        if len(indexes) == len(clip.frames):
            continue  # the whole clip's search already looked at exactly these frames
        x, y, w, h = _median_box([box for _, box in group])
        if w / clip.width > MAX_OVERLAY_FACE_WIDTH:
            continue
        cx, cy = x + w / 2, y + h / 2
        if any(math.hypot(cx - tx, cy - ty) <= tw for tx, ty, tw in tried):
            continue
        tried.append((cx, cy, SAME_PLACE_FACE_WIDTHS * w))
        part = _locate_in([clip.grays[i] for i in indexes], [clip.faces[i] for i in indexes])
        if part.status in _FOUND and part.region is not None:
            kind = "found" if part.status == "found" else "found_padded"
            candidate = _Candidate(part.region, part.face, kind, "clip")
            if _is_webcam(clip, candidate):
                return candidate, part.face_frames
    return None


def _is_webcam(clip: _Clip, candidate: _Candidate) -> bool:
    """Whether a box found in part of a clip is a webcam, not a person on a stage.

    A shot of a speaker can pass for one: while the camera holds still, the lines of the room stay
    put around them like an overlay's borders, or an estimated box is drawn around their face. But
    a webcam sits by the side of the frame (`_PART_SIDE_GAP`) and is small: a box as wide as a
    close-up's (`_PART_MAX_WIDTH`) counts only when its face is nearly always there. A box without
    borders is only an estimate, so its face also has to be there for a while (`_PART_MIN_FACES`)
    and keep to one spot (`_PART_MAX_WANDER`): people on a stage walk about.
    """
    x, _, w, _ = candidate.region
    if min(x, 1.0 - (x + w)) > _PART_SIDE_GAP:
        return False
    faces = np.array([box for _, box in _region_faces(clip, candidate)], dtype=np.float64)
    if w > _PART_MAX_WIDTH and len(faces) < _PART_ALWAYS_SHOWN * len(clip.frames):
        return False
    if candidate.kind == "found":
        return True
    if len(faces) < _PART_MIN_FACES:
        return False
    size = np.median(faces[:, 2:], axis=0)
    centers = faces[:, :2] + faces[:, 2:] / 2
    wander = np.linalg.norm((centers - np.median(centers, axis=0)) / size, axis=1)
    return bool(np.median(wander) <= _PART_MAX_WANDER)


def _classify(
    clip: _Clip,
    candidate: _Candidate | None,
    whole: FacecamDetection,
    reference: Sequence[float],
) -> list[tuple[SampleState, FaceBox | None]]:
    """Each frame's state and the streamer's face in it (module docs, "Frame by frame").

    A face outside the facecam counts as the streamer's camera filling the frame from
    `FULL_CAMERA_FACE_WIDTH`, or from `_REGION_FACE_SCALE`'s upper bound times the facecam's
    usual face when that's smaller (a camera full-screened from far away).
    """
    full_width = FULL_CAMERA_FACE_WIDTH
    if candidate is not None and candidate.face is not None:
        full_width = min(full_width, _REGION_FACE_SCALE[1] * candidate.face[2])
    states: list[tuple[SampleState, FaceBox | None]] = []
    for index, faces in enumerate(clip.faces):
        if candidate is not None:
            fitting = [box for box in faces if _fits(clip.norm(box), candidate)]
            if fitting:
                states.append(("facecam", max(fitting, key=lambda box: box[2] * box[3])))
                continue
        large = [
            box
            for box in faces
            if clip.norm(box)[2] >= full_width
            and appearance_distance(clip.look(index, box), reference) <= APPEARANCE_MATCH
        ]
        if not large and whole.status == "full_camera" and whole.face is not None:
            steady = whole.face
            large = [
                box
                for box in faces
                if math.hypot(
                    clip.norm(box)[0] + clip.norm(box)[2] / 2 - steady[0] - steady[2] / 2,
                    clip.norm(box)[1] + clip.norm(box)[3] / 2 - steady[1] - steady[3] / 2,
                )
                <= SAME_PLACE_FACE_WIDTHS * steady[2]
            ]
        if large:
            states.append(("full_camera", max(large, key=lambda box: box[2] * box[3])))
            continue
        if (
            candidate is not None
            and candidate.kind == "found"
            and _border_in_frame(clip.grays[index], candidate.region)
        ):
            states.append(("facecam", None))
            continue
        states.append(("no_face", None))
    return states


def _median_region(regions: Sequence[Region]) -> Region:
    x, y, w, h = (float(np.median([r[i] for r in regions])) for i in range(4))
    return (x, y, w, h)


def _resolve(
    clip: _Clip,
    whole: FacecamDetection,
    remembered: RememberedFacecam | None,
    span: str = "",
) -> tuple[FacecamDetection, FacecamObservation | None]:
    """The clip's detection with its per-frame samples, and what to remember from it.

    A remembered facecam is used when a live face of the right size shows up in it in enough
    frames (`MIN_REGION_SHARE`), and, when the clip's own overlay is somewhere else and the
    streamer's appearance is known, when those faces look like the streamer's
    (`APPEARANCE_MATCH`); otherwise the clip's own (whole or partial) facecam is. `span`
    names the clip as its sightings are saved (`_sighting_key`: its VOD and
    ``<file>@<start>-<end>``): when its own box joins the remembered sightings, its own earlier
    sighting among them is left out (#313), so one clip's box never counts twice; the same span
    of another VOD is another clip.
    """
    n = len(clip.frames)
    if n == 0:
        return whole, None
    needed = max(MIN_REGION_FRAMES, math.ceil(MIN_REGION_SHARE * n))
    own = _own_overlay(clip, whole)
    chosen: _Candidate | None = None
    if (
        remembered is not None
        and remembered.face is not None
        and own is not None
        and own[0].face is not None
        and not same_place(own[0].region, remembered.region)
        and own[0].face[2] > _REGION_FACE_SCALE[1] * remembered.face[2]
    ):
        # A steady face much larger than the streamer's facecam face, elsewhere: the camera
        # full-screened (a static room behind it has borders that stay put too), not an overlay.
        own = None
    if remembered is not None:
        memory = _Candidate(
            remembered.region,
            remembered.face,
            remembered.kind,
            remembered.scope,
            remembered.appearance,
        )
        seen = _region_faces(clip, memory)
        confirmed = len(seen) >= needed and _is_live(
            [clip.grays[i] for i, _ in seen], [box for _, box in seen]
        )
        if (
            confirmed
            and own is not None
            and not same_place(own[0].region, memory.region)
            and remembered.appearance
        ):
            # The clip has its own overlay elsewhere: a webcam that moved corners, with another
            # person's webcam (a reaction scene) where the streamer's used to be. The memory
            # wins only when the faces in its place look like the streamer's.
            confirmed = (
                appearance_distance(clip.mean_look(seen), remembered.appearance) <= APPEARANCE_MATCH
            )
        if confirmed:
            chosen = memory
            if own is not None and same_place(own[0].region, memory.region):
                # The clip's own box joins the remembered sightings: each can stop at a
                # different edge of the webcam, and the edges they agree on are its edges.
                region = memory.region
                if own[0].kind == "found":
                    others = (
                        tuple(
                            sighting
                            for sighting, seen_in in zip(
                                remembered.sightings, remembered.sources, strict=True
                            )
                            if not span or seen_in != span
                        )
                        if len(remembered.sources) == len(remembered.sightings)
                        else remembered.sightings
                    )
                    pool = (*others, (own[0].region, float(own[1])))
                    agreed = consensus_box(pool)
                    if agreed[2] * agreed[3] <= MAX_OVERLAY_AREA:
                        region = agreed
                kind: Literal["found", "found_padded"] = (
                    "found" if "found" in (own[0].kind, memory.kind) else "found_padded"
                )
                chosen = _Candidate(region, memory.face, kind, memory.origin, memory.appearance)
    if chosen is None and own is not None:
        chosen = own[0]
    reference: tuple[float, ...] = remembered.appearance if remembered is not None else ()
    if not reference and chosen is not None:
        reference = clip.mean_look(_region_faces(clip, chosen))
    states = _classify(clip, chosen, whole, reference)
    # Each sample's change since the one before; the first's, to the one after.
    motions = [
        motion_grid(clip.grays[i - 1 if i else 1], clip.grays[i]) if n > 1 else () for i in range(n)
    ]
    samples = tuple(
        FacecamSample(
            round(clip.times[i], 3),
            state,
            None if box is None else _rounded(clip.norm(box)),
            motions[i],
        )
        for i, (state, box) in enumerate(states)
    )
    cam = [clip.norm(box) for state, box in states if state == "facecam" and box is not None]
    full = [clip.norm(box) for state, box in states if state == "full_camera" and box is not None]
    if chosen is not None and len(cam) >= needed:
        where = {
            "clip": "in this clip",
            "vod": "where it sits in this VOD",
            "channel": ("where this channel's facecam usually sits"),
        }[chosen.origin]
        detection = FacecamDetection(
            chosen.kind,
            _rounded(chosen.region),
            _rounded(_median_region(cam)),
            n,
            len(cam),
            f"facecam found {where}: a face in {len(cam)} of {n} frames",
            samples,
            chosen.origin,
        )
    elif len(full) >= max(MIN_REGION_FRAMES, math.ceil(MIN_FULL_CAMERA_SHARE * n)):
        detection = FacecamDetection(
            "full_camera",
            None,
            _rounded(_median_region(full)),
            n,
            len(full),
            f"the streamer's camera fills the frame in {len(full)} of {n} frames",
            samples,
        )
    else:
        status: FacecamStatus = (
            whole.status if whole.status in ("not_found", "inconsistent") else "not_found"
        )
        message = (
            whole.message
            if status == whole.status
            else f"the facecam shows in only {len(cam)} of {n} frames"
        )
        detection = FacecamDetection(
            status,
            None,
            whole.face if status == whole.status else None,
            n,
            whole.face_frames if status == whole.status else len(cam),
            message,
            samples,
        )
    learned = None
    if (
        own is not None
        and own[1] >= MIN_LEARN_FRAMES
        and chosen is not None
        and same_place(own[0].region, chosen.region)
    ):
        mine = own[0]
        learned = FacecamObservation(
            region=mine.region,
            face=mine.face,
            kind=mine.kind,
            weight=float(own[1]) * (1.0 if mine.kind == "found" else 0.5),
            appearance=clip.mean_look(_region_faces(clip, mine)),
        )
    return detection, learned


def vod_of(source: Path) -> str | None:
    """The VOD a downloaded segment belongs to (``…/video/<video_id>/segment-<b>-<e>.<ext>``)."""
    if (
        _SEGMENT_NAME.fullmatch(source.name)
        and source.parent.name.isdigit()
        and source.parent.parent.name == "video"
    ):
        return source.parent.name
    return None


def _vod_files(source: Path) -> list[tuple[Path, float | None]]:
    """The VOD's video files on disk with their lengths when known: segments, or `source`."""
    if vod_of(source) is None:
        return [(source, None)]
    files: list[tuple[float, Path, float]] = []
    try:
        for path in source.parent.iterdir():
            match = _SEGMENT_NAME.fullmatch(path.name)
            if match and path.is_file():
                begin, end = float(match[1]), float(match[2])
                files.append((begin, path, end - begin))
    except OSError:
        return [(source, None)]
    return [(path, length) for _, path, length in sorted(files)]


_SCAN_LOCKS: dict[str, threading.Lock] = {}
_SCAN_LOCKS_GUARD = threading.Lock()


def scan_vod_facecam(
    memory: FacecamMemory,
    video_id: str,
    channel: str | None,
    source: Path,
    *,
    face_detector: FaceDetector,
    runner: Runner | None = None,
    max_frames: int = SCAN_FRAMES,
) -> bool:
    """Search frames sampled across all of the VOD's video on disk for its facecam (#301).

    The files are the downloaded segments next to `source` (a segment), or `source` itself (a
    whole local VOD). Up to `max_frames` frames, spread over up to 12 files, are searched
    together as one clip, with a lower bar (a steady face in 35 % of them, at least 4): the
    gameplay differs from file to file while the overlay's borders stay put. A facecam found
    is remembered for the VOD and the channel. Files already searched are noted, so the search
    runs again only once half as many new segments have been downloaded (and needs at least two
    segments); one search per VOD runs at a time.

    Returns:
        Whether a facecam was found and remembered.
    """
    with _SCAN_LOCKS_GUARD:
        lock = _SCAN_LOCKS.setdefault(video_id, threading.Lock())
    with lock:
        seen_by = detector_name(face_detector)
        files = _vod_files(source)
        tags: dict[str, tuple[Path, float | None]] = {}
        for path, length in files:
            try:
                # The detector is part of the tag: a VOD searched with the fallback while
                # YuNet's weights were out of reach is searched again once they're here.
                tags[f"{path.name}:{path.stat().st_size}:{seen_by}"] = (path, length)
            except OSError:
                continue
        known = memory.scanned_files(video_id)
        new = [tag for tag in tags if tag not in known]
        segments = vod_of(source) is not None
        if not new or (segments and len(tags) < 2) or len(new) < max(1, len(known) // 2):
            return False
        chosen = list(tags.values())
        if len(chosen) > _SCAN_MAX_FILES:
            step = len(chosen) / _SCAN_MAX_FILES
            chosen = [chosen[int(i * step)] for i in range(_SCAN_MAX_FILES)]
        per_file = max(2, max_frames // len(chosen))
        read: list[Frame] = []
        for path, length in chosen:
            try:
                duration = probe(path, runner=runner).duration_s if length is None else length
                times = [duration * (i + 0.5) / per_file for i in range(per_file)]
                read.extend(frame for _, frame in read_frames(path, times, runner=runner))
            except (FFmpegError, OSError) as exc:
                log.warning("facecam scan couldn't read %s: %s", path, exc)
        memory.mark_scanned(video_id, tags)
        if not read:
            return False
        sizes: dict[tuple[int, ...], list[Frame]] = {}
        for frame in read:
            sizes.setdefault(frame.shape, []).append(frame)
        frames = max(sizes.values(), key=len)
        faces = [list(face_detector(frame)) for frame in frames]
        found = _locate_in(
            [to_gray(frame) for frame in frames],
            faces,
            min_share=_SCAN_MIN_SHARE,
            min_frames=_SCAN_MIN_FRAMES,
        )
        log.info(
            "facecam scan video_id=%s files=%d frames=%d status=%s region=%s",
            video_id,
            len(chosen),
            len(frames),
            found.status,
            found.region,
        )
        if found.status not in _FOUND or found.region is None:
            return False
        kind: Literal["found", "found_padded"] = (
            "found" if found.status == "found" else "found_padded"
        )
        clip = _Clip(range(len(frames)), frames, faces)
        looks = clip.mean_look(
            _region_faces(clip, _Candidate(found.region, found.face, kind, "vod"))
        )
        memory.learn(
            video_id,
            channel,
            FacecamObservation(
                region=found.region,
                face=found.face,
                kind=kind,
                weight=float(found.face_frames) * (1.0 if kind == "found" else 0.5),
                appearance=looks,
                source="scan",
                detector=seen_by,
                video_id=video_id,
            ),
        )
        return True


# --- Caching and the entry point ---------------------------------------------------------------


class FacecamCache:
    """Detections per source file and interval, in memory and optionally as JSON in `directory`.

    The key is the resolved path, size and modification time of the source plus the interval
    (to the millisecond), the sample count, `DETECTOR_VERSION` and a context (the face detector,
    the VOD/channel the detection learns to and the remembered facecam the detection used), so
    an edited or replaced file, or a facecam learned since, is detected again. In memory it
    keeps the `max_entries` most recently used
    detections (each carries its samples' motion grids, about 100 KB), so a long-running server
    doesn't grow without end. On disk it keeps the `max_disk_entries` most recently used files
    (`prune`): an entry is one file, written whole under a temporary name and moved into place,
    so two processes (the server and the CLI) can share the folder, and a reader never sees
    half of one.
    """

    def __init__(
        self,
        directory: Path | None = None,
        *,
        max_entries: int = MAX_CACHED_DETECTIONS,
        max_disk_entries: int = MAX_DISK_DETECTIONS,
        prune_every: int = _PRUNE_EVERY,
    ) -> None:
        self.directory = directory
        self.max_entries = max_entries
        self.max_disk_entries = max_disk_entries
        self.prune_every = max(1, prune_every)
        self._memory: OrderedDict[str, FacecamDetection] = OrderedDict()
        self._moves: OrderedDict[str, tuple[CropMove, ...] | None] = OrderedDict()
        self._lock = threading.Lock()
        # The folder last pruned and the writes to it since, so pruning runs now and then.
        self._pruned: Path | None = None
        self._writes = 0
        self._pruning = threading.Lock()

    def _keep(self, key: str, detection: FacecamDetection) -> None:
        """Keep `detection` as the most recently used; the caller holds the lock."""
        self._memory[key] = detection
        self._memory.move_to_end(key)
        while len(self._memory) > self.max_entries:
            self._memory.popitem(last=False)

    @staticmethod
    def key(source: Path, interval: Interval, samples: int, *, context: str = "") -> str:
        """The cache key for one detection; raises OSError if `source` can't be read."""
        stat = source.stat()
        raw = json.dumps(
            [
                str(source.resolve()),
                stat.st_size,
                stat.st_mtime_ns,
                round(interval.start_s * 1000),
                round(interval.end_s * 1000),
                samples,
                DETECTOR_VERSION,
                _STATES_VERSION,
                context,
            ]
        )
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]

    def get(self, key: str) -> FacecamDetection | None:
        """The cached detection for `key`, or None (an unreadable file counts as a miss)."""
        with self._lock:
            hit = self._memory.get(key)
            if hit is not None:
                self._memory.move_to_end(key)
        if hit is not None or self.directory is None:
            return hit
        path = self.directory / f"{key}.json"
        try:
            detection = FacecamDetection.from_json(json.loads(path.read_text(encoding="utf-8")))
        except FileNotFoundError:
            return None
        except (OSError, ValueError, KeyError, TypeError) as exc:
            log.warning("ignoring unreadable facecam cache entry %s: %s", path, exc)
            return None
        with contextlib.suppress(OSError):
            os.utime(path)  # used just now: `prune` drops the files unused the longest
        with self._lock:
            self._keep(key, detection)
        return detection

    def put(self, key: str, detection: FacecamDetection) -> None:
        """Keep `detection` under `key`; a failed disk write is logged, not raised."""
        with self._lock:
            self._keep(key, detection)
        self._write(f"{key}.json", detection.to_json())

    def moves(
        self, key: str, find: Callable[[], tuple[CropMove, ...] | None]
    ) -> tuple[CropMove, ...] | None:
        """How a clip's crop follows the people in it (`autoclipper.export.speaker`), kept.

        `find` works it out when it isn't known yet; its None (nothing to follow) is kept too,
        what it raises isn't.
        """
        with self._lock:
            if key in self._moves:
                self._moves.move_to_end(key)
                return self._moves[key]
        name = f"{key}.follow.json"
        found: tuple[CropMove, ...] | None = None
        known = False
        if self.directory is not None:
            path = self.directory / name
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))["moves"]
                found = None if raw is None else tuple(CropMove(*map(float, m)) for m in raw)
                known = True
            except FileNotFoundError:
                pass
            except (OSError, ValueError, KeyError, TypeError) as exc:
                log.warning("ignoring an unreadable crop path %s: %s", path, exc)
            else:
                with contextlib.suppress(OSError):
                    os.utime(path)  # used just now, as in `get`
        if not known:
            found = find()
            listed = None if found is None else [[m.at_s, m.x, m.ease_s] for m in found]
            self._write(name, {"moves": listed})
        with self._lock:
            self._moves[key] = found
            while len(self._moves) > self.max_entries:
                self._moves.popitem(last=False)
        return found

    def keep_sighting(
        self, key: str, video_id: str | None, channel: str | None, observation: FacecamObservation
    ) -> None:
        """Save what the read-only detection under `key` would have learned, next to its entry.

        On disk only (`_PENDING` holds it in memory): the entry outlives the process, so the
        sighting must too, or the render that gets that answer after a restart learns nothing
        (#356). `take_sighting` reads it back.
        """
        self._write(
            f"{key}.pending.json",
            {"video_id": video_id, "channel": channel, "observation": observation.to_json()},
        )

    def take_sighting(self, key: str) -> tuple[str | None, str | None, FacecamObservation] | None:
        """The sighting saved under `key`, removed from the disk; None if there is none.

        A file that can't be read is removed too: it would never be learned.
        """
        if self.directory is None:
            return None
        path = self.directory / f"{key}.pending.json"
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as exc:
            log.warning("ignoring an unreadable facecam sighting %s: %s", path, exc)
            _remove(path)
            return None
        _remove(path)
        try:
            if not isinstance(data, dict):
                raise TypeError(f"a sighting must be an object, got {data!r}")
            video_id, channel = data.get("video_id"), data.get("channel")
            return (
                video_id if isinstance(video_id, str) else None,
                channel if isinstance(channel, str) else None,
                FacecamObservation.from_json(data.get("observation")),
            )
        except (ValueError, KeyError, TypeError) as exc:
            log.warning("ignoring an unreadable facecam sighting %s: %s", path, exc)
            return None

    def drop_sighting(self, key: str) -> None:
        """Forget the sighting saved under `key`, if any."""
        if self.directory is not None:
            _remove(self.directory / f"{key}.pending.json")

    def _write(self, name: str, data: dict[str, object]) -> None:
        """Write `data` as the file `name` in the folder, whole or not at all (never raises)."""
        directory = self.directory
        if directory is None:
            return
        path = directory / name
        # A unique temporary name, so two writers of one entry don't collide.
        tmp = path.with_name(f"{path.stem}.{uuid.uuid4().hex}.tmp")
        try:
            directory.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(data), encoding="utf-8")
            replace_with_retry(tmp, path)
        except OSError as exc:
            log.warning("couldn't write facecam cache entry in %s: %s", directory, exc)
        finally:
            # Still there only when the write or the move failed. A scanner can hold a new file
            # open for a moment on Windows, so this waits that out like the move does.
            with contextlib.suppress(OSError):
                retry_windows_lock(lambda: tmp.unlink(missing_ok=True))
        with self._lock:
            due = self._pruned != directory or self._writes + 1 >= self.prune_every
            self._writes = 0 if due else self._writes + 1
            self._pruned = directory
        if due:
            self.prune()

    def prune(self) -> None:
        """Delete the folder's least recently used files beyond `max_disk_entries` (best effort).

        Entries and saved sightings count alike, by when they were last written or read
        (`get` touches a file it reads). Temporary files a dead writer left are deleted once
        they're `_STALE_TEMPORARY_S` old. Only the cache's own files are touched
        (`_CACHE_FILE`), whatever else is in the folder. Another process may be pruning or
        writing at the same time: a file that's already gone, or can't be deleted now, is
        skipped.
        """
        directory = self.directory
        if directory is None or not self._pruning.acquire(blocking=False):
            return  # a prune of this cache is already running
        try:
            now = time.time()
            entries: list[tuple[float, str]] = []
            try:
                with os.scandir(directory) as found:
                    for entry in found:
                        temporary = _CACHE_TEMPORARY.fullmatch(entry.name) is not None
                        if not temporary and _CACHE_FILE.fullmatch(entry.name) is None:
                            continue
                        try:
                            if not entry.is_file(follow_symlinks=False):
                                continue
                            modified = entry.stat(follow_symlinks=False).st_mtime
                        except OSError:
                            continue
                        if not temporary:
                            entries.append((modified, entry.name))
                        elif now - modified > _STALE_TEMPORARY_S:
                            _remove(directory / entry.name)
            except OSError as exc:
                log.debug("couldn't prune the facecam cache %s: %s", directory, exc)
                return
            excess = len(entries) - max(0, self.max_disk_entries)
            if excess > 0:
                for _, name in sorted(entries)[:excess]:
                    _remove(directory / name)
                log.info("facecam cache pruned directory=%s removed=%d", directory, excess)
        finally:
            self._pruning.release()


def _remove(path: Path) -> None:
    """Delete a cache file if it's there; one that can't be deleted now is left (best effort)."""
    with contextlib.suppress(OSError):
        path.unlink(missing_ok=True)


# Shared by every export in this process (the API server exports many clips of one VOD).
_DEFAULT_CACHE = FacecamCache()


def default_facecam_cache() -> FacecamCache:
    """The process-wide cache."""
    return _DEFAULT_CACHE


def keep_detections_on_disk(directory: Path | None) -> None:
    """Keep the process-wide cache's detections as JSON in `directory` too (None: memory only).

    The API server sets it at start-up (#356), to the folder `autoclipper export` already
    uses, so a restart doesn't detect every clip's facecam again: the results page's reuse
    checks and the editor's framing read what the last run found. Entries are keyed on the
    source file's identity and `DETECTOR_VERSION` (`FacecamCache.key`), so a changed file or
    detector is detected again. The folder keeps its `MAX_DISK_DETECTIONS` most recently used
    files (`FacecamCache.prune`), so it doesn't grow with every VOD analyzed.
    """
    _DEFAULT_CACHE.directory = directory


# What read-only detections (`detect_facecam(learn=False)`, #313) would have saved, by their
# cache key: a learning call that later gets the same answer from the cache saves it then, so a
# clip framed or checked first is still learned when it's rendered. The oldest are dropped
# beyond `_MAX_PENDING`; losing one only means a clip isn't learned. A cache with a folder keeps
# each next to its entry too (`FacecamCache.keep_sighting`), for the render after a restart.
_MAX_PENDING: Final = 256
_PENDING: "OrderedDict[str, tuple[FacecamMemory, str | None, str | None, FacecamObservation]]" = (
    OrderedDict()
)
_PENDING_LOCK = threading.Lock()


def _keep_pending(
    key: str,
    store: FacecamMemory,
    video_id: str | None,
    channel: str | None,
    observation: FacecamObservation,
    results: FacecamCache,
) -> None:
    with _PENDING_LOCK:
        _PENDING[key] = (store, video_id, channel, observation)
        _PENDING.move_to_end(key)
        while len(_PENDING) > _MAX_PENDING:
            _PENDING.popitem(last=False)
    results.keep_sighting(key, video_id, channel, observation)


def _drop_pending(key: str, results: FacecamCache) -> None:
    """Forget the sighting a read-only detection left under `key`: its answer has changed."""
    with _PENDING_LOCK:
        _PENDING.pop(key, None)
    results.drop_sighting(key)


def _learn_pending(key: str, results: FacecamCache, store: FacecamMemory | None) -> None:
    """Save the sighting a read-only detection left under `key`, if any (best effort).

    From this process's memory, else from `results`' folder into `store` (the sighting of a
    question asked before a restart, #356); without a `store` the saved one is left where it is.
    """
    with _PENDING_LOCK:
        pending = _PENDING.pop(key, None)
    if pending is not None:
        kept, video_id, channel, observation = pending
        kept.learn(video_id, channel, observation)
        results.drop_sighting(key)
    elif store is not None:
        saved = results.take_sighting(key)
        if saved is not None:
            store.learn(*saved)


class _Memo:
    """A face detector that runs once per frame object, so a frame is never searched twice."""

    def __init__(self, detector: FaceDetector) -> None:
        self.detector = detector
        self._seen: dict[int, list[FaceBox]] = {}

    def __call__(self, frame: GrayFrame) -> list[FaceBox]:
        key = id(frame)
        if key not in self._seen:
            self._seen[key] = [
                (int(x), int(y), int(w), int(h)) for x, y, w, h in self.detector(frame)
            ]
        return list(self._seen[key])


def _search_vod(
    store: FacecamMemory | None,
    vod: str | None,
    channel: str | None,
    source: Path,
    detector: FaceDetector,
    runner: Runner | None,
    remembered: RememberedFacecam | None,
) -> RememberedFacecam | None:
    """Search the VOD's other video (`scan_vod_facecam`); the memory's facecam if that moved it.

    None when there's no VOD or memory, the search found nothing, or the memory's facecam is
    the one already `remembered`.
    """
    if store is None or not vod:
        return None
    if not scan_vod_facecam(store, vod, channel, source, face_detector=detector, runner=runner):
        return None
    again = store.recall(vod, channel)
    return again if again is not None and again != remembered else None


def _sighting_key(video_id: str | None, span: str) -> str:
    """How a sighting is told apart in `RememberedFacecam.sources`: its VOD and its span."""
    return f"{video_id or ''}|{span}"


def _context(
    detector: FaceDetector,
    remembered: RememberedFacecam | None,
    vod: str | None,
    channel: str | None,
) -> str:
    memory = "-" if remembered is None else remembered.fingerprint
    return json.dumps(
        [detector_name(detector), vod or "", channel or "", memory], separators=(",", ":")
    )


def detect_facecam(
    source: Path,
    interval: Interval,
    *,
    samples: int | None = None,
    cache: FacecamCache | None = None,
    face_detector: FaceDetector | None = None,
    runner: Runner | None = None,
    memory: FacecamMemory | None = None,
    video_id: str | None = None,
    channel: str | None = None,
    learn: bool = True,
) -> FacecamDetection:
    """Find the facecam overlay in `source` over `interval` (file times), cached.

    Args:
        source: The video file.
        interval: The clip's interval, in seconds of the file.
        samples: How many frames to search; by default one per `SAMPLE_SPACING_S`, 7-24
            (`auto_sample_count`).
        cache: Where results are kept; defaults to one in-memory cache per process.
        face_detector: Finds faces in one frame; defaults to `default_face_detector` (YuNet,
            else the Haar cascade). Tests pass a fake.
        runner: Executes FFmpeg.
        memory: The facecam memory (#301); defaults to the one under the configured artifacts
            dir. Used only when the VOD or the channel is known.
        video_id: The VOD `source` is part of; None reads it from a segment's path
            (`vod_of`), and an empty string means none (not read from the path either). With
            it, a facecam found is remembered for the VOD, and a remembered one is used once
            confirmed in this clip; without it or a `channel`, no memory is read or saved.
        channel: The broadcaster's login, for the channel's memory.
        learn: Save what's found to the memory: the clip's sighting, and what a VOD-wide
            search finds. Off for a question about a render (the API's reuse check and its
            framing endpoint, #313), which reads the memory and leaves it as it was, and runs
            no VOD-wide search (that search saves what it finds). The sighting it would have
            saved stays with its cached answer, so a learning call that gets that answer from
            the cache saves it then. A learning call that finds an answer whose VOD-wide search
            was skipped runs that search first; the answer is its own too unless the search
            changed what the memory knows, so the clip isn't searched again.

    Raises:
        FFmpegError: A frame couldn't be read.
    """
    started = time.perf_counter()
    count = auto_sample_count(interval) if samples is None else samples
    detector = default_face_detector() if face_detector is None else face_detector
    vod = video_id if video_id is not None else vod_of(source)
    store = None
    if vod or channel:
        store = memory if memory is not None else default_facecam_memory()
    remembered = None if store is None else store.recall(vod, channel)
    results = _DEFAULT_CACHE if cache is None else cache
    key = FacecamCache.key(
        source, interval, count, context=_context(detector, remembered, vod, channel)
    )
    cached = results.get(key)
    # A read-only answer that skipped the VOD-wide search a render would run is kept apart
    # (under `read_only_key`), so the next render runs that search itself.
    read_only_key = FacecamCache.key(
        source,
        interval,
        count,
        context=f"{_context(detector, remembered, vod, channel)}|read-only",
    )
    answered = results.get(read_only_key) if cached is None else None
    if answered is not None and not learn:
        cached = answered
    elif answered is not None:
        again = _search_vod(store, vod, channel, source, detector, runner, remembered)
        if again is None:  # nothing new: the question's answer is this render's too
            results.put(key, answered)
            cached = answered
        else:  # the clip is resolved again with what the search found
            _drop_pending(key, results)
            remembered = again
            key = FacecamCache.key(
                source, interval, count, context=_context(detector, again, vod, channel)
            )
            cached = results.get(key)
    if cached is not None:
        log.debug("facecam cache hit source=%s status=%s", source, cached.status)
        if learn:
            _learn_pending(key, results, store)
        return cached
    read = read_frames(source, sample_times(interval, count), runner=runner)
    frames = [frame for _, frame in read]
    memo = _Memo(detector)
    whole = locate_facecam(frames, face_detector=memo)
    clip = _Clip([t for t, _ in read], frames, [memo(frame) for frame in frames])
    span = f"{source.name}@{interval.start_s:.1f}-{interval.end_s:.1f}"
    # A clip's own sighting is known by its VOD and span (`_same_sighting`).
    sighting = _sighting_key(vod, span)
    detection, learned = _resolve(clip, whole, remembered, sighting)
    keys = [key]
    searches = (
        store is not None
        and bool(vod)
        and detection.status not in _FOUND
        and (remembered is None or remembered.scope != "vod")
    )
    if searches and not learn:
        # A render would search the VOD's other video for a facecam this clip can't show; a
        # question doesn't, so its answer is cached on its own: the next render runs that
        # search before it takes the answer (and its sighting, kept below) as its own.
        keys = [read_only_key]
    elif searches and (
        again := _search_vod(store, vod, channel, source, detector, runner, remembered)
    ):
        detection, learned = _resolve(clip, whole, again, sighting)
        remembered = again
        keys.append(
            FacecamCache.key(
                source, interval, count, context=_context(detector, again, vod, channel)
            )
        )
    if store is not None and learned is not None and not learn:
        observation = replace(learned, source=span, video_id=vod, detector=detector_name(detector))
        _keep_pending(key, store, vod, channel, observation, results)
    elif store is not None and learned is not None:
        store.learn(
            vod,
            channel,
            replace(learned, source=span, video_id=vod, detector=detector_name(detector)),
        )
        after = store.recall(vod, channel)
        if after is not None and after != remembered:
            # The next render of this clip asks with what was just learned; it's this answer.
            keys.append(
                FacecamCache.key(
                    source, interval, count, context=_context(detector, after, vod, channel)
                )
            )
    states = "".join(
        {"facecam": "F", "full_camera": "C", "no_face": "-"}[s.state] for s in detection.samples
    )
    log.info(
        "facecam detection source=%s start_s=%.3f end_s=%.3f status=%s origin=%s region=%s "
        "frames=%s detector=%s took_s=%.2f",
        source,
        interval.start_s,
        interval.end_s,
        detection.status,
        detection.origin,
        detection.region,
        states,
        detector_name(detector),
        time.perf_counter() - started,
    )
    for each in keys:
        results.put(each, detection)
    return detection
