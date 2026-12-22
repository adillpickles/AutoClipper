"""Keep the person who is talking in a vertical clip of a talk video.

A podcast, an interview or a stream where the camera fills the frame has no facecam to stack, so
its clip is one 9:16 crop. `follow_people` works out where that crop should be over the clip:

1. **Read** (`_read`). One FFmpeg decode gives two pictures: every output frame at 64x36, to
   find the camera's cuts to the frame, and `SAMPLES_PER_S` frames a second at 640 px wide, to
   find the faces.
2. **Shots** (`find_cuts`, `_shots`). A cut changes the whole picture at once. Each shot is planned
   on its own, so the crop jumps exactly on the cut and never slides across it. A flash or a page
   that scrolls looks like several cuts in a moment: the crop holds until the last of them.
3. **Faces** (`_link`, `_weights`). Faces are followed from sample to sample within a shot, and
   one that never moves is a photo and is left out. When several people are in it, each counts by
   the size of their face and by how much their mouth has moved around that time
   (`mouth_motion`): the person talking moves theirs more.
4. **Plan** (`plan_moves`). For every sample each place the crop could be gets a score: the
   people wholly inside it, less any face its edge cuts through, or as much when it shows nobody
   though somebody is there. The path with the best total is kept, where every move costs
   `MOVE_COST`. So the crop stands still until moving is worth it: it doesn't follow a glance or
   a short answer, can't drift, and goes back to the middle only when nobody has been seen for a
   few seconds. A short move is eased; a jump to someone elsewhere in the picture is a cut.

It applies only to a clip that shows people for much of its length, close up or several at once
(`shows_people`); any other clip keeps the framing it has. It needs YuNet's landmarks, so without
the face model (`autoclipper.export.face_model`) nothing is followed either.
"""

import logging
import math
import tempfile
import time
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path
from typing import Final

import numpy as np
import numpy.typing as npt

from autoclipper.export.cut import Interval
from autoclipper.export.face_model import FaceMarks, Frame
from autoclipper.export.reframe import OUTPUT_HEIGHT, OUTPUT_WIDTH, CropMove
from autoclipper.export.timeline import timeline_window
from autoclipper.ffmpeg import TIMELINE_OPTIONS, Runner, ffmpeg_command, run_command

log = logging.getLogger(__name__)

# Bump when the same video would be followed differently, so kept paths are worked out again.
FOLLOW_VERSION: Final = 1

# The export's frame rate (`EncodeSettings.frame_rate`): a cut is found on the frame it shows on.
FRAMES_PER_S: Final = 30
SAMPLES_PER_S: Final = 5
_SAMPLE_EVERY: Final = FRAMES_PER_S // SAMPLES_PER_S
_SAMPLE_WIDTH: Final = 640
_CUT_WIDTH, _CUT_HEIGHT = 64, 36
# The clip is read in pieces this long, a few at once: faster than one long read.
_CHUNK_S: Final = 15.0
_PARALLEL: Final = 4
_READ_TIMEOUT_S: Final = 120.0

# A cut changes the small picture by at least this many gray levels on average, and by this many
# times what the frames around it do (a shaky camera changes a lot in every frame).
CUT_CHANGE: Final = 18.0
CUT_RATIO: Final = 3.0

# A shot shorter than this keeps the crop of the shot before it, unless it's the clip's last.
_MIN_SHOT_S: Final = 0.5

# People: a face this wide (share of the frame) is close up; several of at least the smaller
# width make a group. The clip is followed when that much of it shows either. On recorded streams
# the smaller of two webcam faces over a game is nearly always narrower than a group's.
CLOSE_FACE: Final = 0.08
GROUP_FACE: Final = 0.045
MIN_PEOPLE_SHARE: Final = 0.4
# A face this much smaller than the largest one in the picture is a poster or a passer-by.
_SMALL_FACE: Final = 0.45
# A face seen in less than this share of its shot is a wrong detection.
_MIN_SEEN: Final = 0.25

# A face whose mouth moves less than this on average, over at least `_PHOTO_S`, is a photo: on
# recorded streams photos measure 0.01-0.05 and a person who only listens 0.09 or more.
_PHOTO: Final = 0.055
_PHOTO_S: Final = 2.0

# Mouth movement counts over this long around a sample.
_TALK_S: Final = 3.0

# Scores are per second. A move costs as much as this many seconds of a wholly better framing:
# the least for a small step after someone who leans, the most for a jump to someone else.
MOVE_COST: Final = (1.0, 2.5)
_CUT_FACE: Final = 0.6
_OFF_CENTRE: Final = 0.35
_NOBODY_CENTRE: Final = 0.7
_PLACES: Final = 81

# A move farther than this share of the crop's width is a cut, a shorter one is eased.
_JUMP: Final = 0.75
_EASE_S: Final = (0.5, 1.0)

type FindFaces = Callable[[Frame], Sequence[FaceMarks]]


@dataclass(frozen=True, slots=True)
class Person:
    """One face in one sampled frame, in shares of the frame's width.

    Attributes:
        x: The middle of the face.
        width: How wide it is.
        track: Which face of the shot it is: the same number for the same person.
        motion: How much the mouth moved since the sample before, None when it can't be told.
    """

    x: float
    width: float
    track: int
    motion: float | None = None


def find_cuts(small: npt.NDArray[np.uint8]) -> list[int]:
    """The frames of `small` (frames, height, width; gray) that start a new shot."""
    if len(small) < 2:
        return []
    change = np.abs(np.diff(small.astype(np.float32), axis=0)).mean(axis=(1, 2))
    cuts: list[int] = []
    for i, value in enumerate(change):
        around = np.delete(change[max(0, i - 15) : i + 16], min(i, 15))
        usual = float(np.median(around)) if len(around) else 0.0
        if value >= CUT_CHANGE and value >= CUT_RATIO * usual:
            cuts.append(i + 1)
    return cuts


def _shots(cuts: Sequence[int], end: int) -> list[tuple[int, int, int]]:
    """The shots of `end` frames as their first frame, the end of their own picture and their end.

    The last two differ when moments too short to frame (`_MIN_SHOT_S`) follow a shot: it keeps
    the crop through them. The last one is a shot the clip's end cuts short, so it stands alone.
    """
    shots: list[tuple[int, int, int]] = []
    for first, stop in pairwise([0, *cuts, end]):
        if shots and stop < end and stop - first < _MIN_SHOT_S * FRAMES_PER_S:
            shots[-1] = (*shots[-1][:2], stop)
        else:
            shots.append((first, stop, stop))
    return shots


def _patch(gray: Frame, centre: tuple[float, float], width: float, height: float) -> npt.NDArray:
    import cv2

    size = (max(8, round(width)), max(6, round(height)))
    return cv2.resize(cv2.getRectSubPix(gray, size, centre), (24, 14)).astype(np.float32)


def mouth_motion(before: Frame, after: Frame, was: FaceMarks, now: FaceMarks) -> float:
    """How much a face's mouth changed between two gray frames, 0 for not at all.

    The two mouths are laid over each other first (on the landmarks, then the best fit within a
    couple of pixels) and the difference is measured against their own contrast, so a head that
    turns or a dark picture doesn't count as talking.
    """
    width = was.box[2]
    a = _patch(before, was.mouth, 0.6 * width, 0.34 * width)
    b = _patch(after, now.mouth, 0.6 * now.box[2], 0.34 * now.box[2])
    a, b = a - a.mean(), b - b.mean()
    inner = (slice(2, -2), slice(2, -2))
    best = min(
        float(np.abs(a[inner] - np.roll(b, (dy, dx), axis=(0, 1))[inner]).mean())
        for dy in range(-2, 3)
        for dx in range(-2, 3)
    )
    return 2 * best / (float(a.std()) + float(b.std()) + 6.0)


def _link(grays: Sequence[Frame], faces: Sequence[Sequence[FaceMarks]]) -> list[list[Person]]:
    """One shot's faces as people: numbered from sample to sample, with their mouth's motion."""
    last: list[tuple[int, FaceMarks]] = []  # each track's last sample and face
    out: list[list[Person]] = []
    for k, found in enumerate(faces):
        people: list[Person] = []
        taken: set[int] = set()
        largest = max((face.box[2] for face in found), default=0)
        for face in sorted(found, key=lambda f: -f.box[2]):
            x, y, w, h = face.box
            if w < _SMALL_FACE * largest:
                continue
            cx, cy = x + w / 2, y + h / 2
            near: list[tuple[float, int]] = []
            for track, (seen, was) in enumerate(last):
                bx, by, bw, bh = was.box
                far = math.hypot(cx - bx - bw / 2, cy - by - bh / 2)
                if track not in taken and k - seen <= 2 * SAMPLES_PER_S and far < 0.8 * max(w, bw):
                    near.append((far, track))
            motion = None
            if near:
                track = min(near)[1]
                seen, was = last[track]
                if seen == k - 1:
                    motion = mouth_motion(grays[k - 1], grays[k], was, face)
                last[track] = (k, face)
            else:
                track = len(last)
                last.append((k, face))
            taken.add(track)
            frame_width = grays[k].shape[1]
            people.append(Person(cx / frame_width, w / frame_width, track, motion))
        out.append(people)
    kept: set[int] = set()
    for track in range(len(last)):
        mine = [person for people in out for person in people if person.track == track]
        moved = [person.motion for person in mine if person.motion is not None]
        photo = len(moved) >= _PHOTO_S * SAMPLES_PER_S and float(np.mean(moved)) < _PHOTO
        if len(mine) >= _MIN_SEEN * len(out) and not photo:
            kept.add(track)
    return [[person for person in people if person.track in kept] for people in out]


def shows_people(samples: Sequence[Sequence[Person]]) -> bool:
    """Whether the sampled frames are of people talking: close up, or several at once.

    One small face isn't enough: it's as likely a webcam over a game that wasn't found.
    """
    if not samples:
        return False
    showing = sum(
        any(p.width >= CLOSE_FACE for p in people)
        or sum(p.width >= GROUP_FACE for p in people) >= 2
        for people in samples
    )
    return showing >= MIN_PEOPLE_SHARE * len(samples)


def _weights(shot: Sequence[Sequence[Person]]) -> list[list[float]]:
    """How much each person of each sample counts, together 1: face size and mouth movement."""
    reach = round(_TALK_S * SAMPLES_PER_S / 2)
    out: list[list[float]] = []
    for k, people in enumerate(shot):
        raw: list[float] = []
        for person in people:
            moved = [
                p.motion
                for near in shot[max(0, k - reach) : k + reach + 1]
                for p in near
                if p.track == person.track and p.motion is not None
            ]
            talk = float(np.mean(moved)) if moved else 0.1
            raw.append(person.width * (0.05 + talk) ** 2)
        total = sum(raw)
        out.append([value / total for value in raw])
    return out


def _scores(shot: Sequence[Sequence[Person]], places: npt.NDArray, half: float) -> npt.NDArray:
    """The score per second of each place of the crop's middle (columns) at each sample (rows)."""
    scores = np.zeros((len(shot), len(places)))
    for k, (people, weights) in enumerate(zip(shot, _weights(shot), strict=True)):
        if not people:
            scores[k] = _NOBODY_CENTRE * (np.abs(places - 0.5) < 0.02)
            continue
        empty = np.ones(len(places), dtype=bool)
        for person, weight in zip(people, weights, strict=True):
            width = min(person.width, 1.8 * half)  # a face can be wider than the crop
            off = np.abs(places - person.x)
            # The room between the face and the crop's edge, in faces: whole with half a face
            # to spare, or all a large face can have, counts in full. Cut through counts
            # against it whoever it is.
            room = (half - off - width / 2) / width
            enough = min(0.5, (half - width / 2) / width)
            whole = np.clip(room / enough, 0.0, 1.0) - _OFF_CENTRE * (off / half) ** 2
            scores[k] += np.where(room >= 0, weight * whole, 0.0)
            scores[k] -= np.where((room < 0) & (room > -1), _CUT_FACE * max(weight, 0.25), 0.0)
            empty &= room <= -1
        scores[k] -= np.where(empty, _CUT_FACE, 0.0)  # no better than half a face
    return scores


def _best_places(scores: npt.NDArray, places: npt.NDArray, window: float) -> list[int]:
    """The column to be at in each row for the best total, each change costing `MOVE_COST`."""
    least, most = MOVE_COST
    far = np.minimum(1.0, np.abs(places[:, None] - places[None, :]) / (_JUMP * window))
    cost = SAMPLES_PER_S * (least + (most - least) * far)
    np.fill_diagonal(cost, 0.0)
    total = scores[0]
    came: list[npt.NDArray] = []
    for row in scores[1:]:
        reached = total[:, None] - cost  # from each place (rows) to each place (columns)
        came.append(np.argmax(reached, axis=0))
        total = np.max(reached, axis=0) + row
    path = [int(np.argmax(total))]
    for back in reversed(came):
        path.append(int(back[path[-1]]))
    return path[::-1]


def plan_moves(
    shots: Sequence[tuple[float, float, Sequence[Sequence[Person]]]], window: float
) -> tuple[CropMove, ...]:
    """Where the crop is over a clip.

    Args:
        shots: Each shot's start and end, in seconds from the clip's start, and the people in
            each of its samples (evenly spread over it, `SAMPLES_PER_S` a second).
        window: The crop's width as a share of the frame's.
    """
    half = window / 2
    places = np.linspace(half, 1 - half, _PLACES)
    moves: list[CropMove] = []

    def add(at_s: float, x: float, ease_s: float) -> None:
        x = round(x, 4)
        if not moves or moves[-1].x != x:
            moves.append(CropMove(round(at_s, 4), x, round(ease_s, 4)))

    for start_s, end_s, shot in shots:
        if not shot:
            add(start_s, 0.5, 0.0)  # shorter than a sample
            continue
        path = _best_places(_scores(shot, places, half), places, window)
        add(start_s, float(places[path[0]]), 0.0)
        turns = [k for k in range(1, len(path)) if path[k] != path[k - 1]]
        step = (end_s - start_s) / len(shot)
        free_s = start_s  # the end of the move before
        for n, k in enumerate(turns):
            x, before = float(places[path[k]]), float(places[path[k - 1]])
            at_s = start_s + k * step
            limit_s = end_s if n + 1 == len(turns) else start_s + (k + turns[n + 1]) / 2 * step
            far = abs(x - before) / window
            if far > _JUMP:
                add(at_s, x, 0.0)
                free_s = at_s
                continue
            wanted = _EASE_S[0] + (_EASE_S[1] - _EASE_S[0]) * far / _JUMP
            begin_s = max(free_s, at_s - wanted / 2)
            stop_s = min(limit_s, begin_s + wanted)
            add(begin_s, x, stop_s - begin_s)
            free_s = stop_s
    return tuple(moves)


def _read(
    source: Path, interval: Interval, height: int, runner: Runner | None
) -> tuple[npt.NDArray[np.uint8], npt.NDArray[np.uint8]]:
    """Every output frame of `interval` at 64x36 (gray), and the sampled ones at 640 (I420).

    Cut and resampled as `autoclipper.export.encode` does it, so frame ``n`` here is frame ``n``
    of the clip.
    """
    lead_s = min(1.0, interval.start_s)
    with tempfile.TemporaryDirectory(prefix="autoclipper-follow-") as folder:
        small = Path(folder) / "small.gray"
        graph = (
            # A picture that holds still may have no frame near an end of this piece: the frame
            # before (or after) fills it, so the next piece's frames keep their number.
            f"[0:v:0]setpts=PTS-{lead_s:.6f}/TB,fps=fps={FRAMES_PER_S}:round=up:start_time=0,"
            f"tpad=stop=-1:stop_mode=clone,trim=end={interval.duration_s:.6f},split=2[a][b];"
            f"[a]scale=w={_CUT_WIDTH}:h={_CUT_HEIGHT}:flags=area,format=gray[small];"
            f"[b]select='not(mod(n,{_SAMPLE_EVERY}))',"
            f"scale=w={_SAMPLE_WIDTH}:h={height}:flags=area,format=yuv420p[sampled]"
        )
        command = ffmpeg_command(
            *("-y", "-noautorotate", *TIMELINE_OPTIONS),
            *("-ss", f"{interval.start_s - lead_s:.6f}"),
            *("-t", f"{interval.duration_s + lead_s + 0.5:.6f}", "-i", source),
            *("-filter_complex", graph),
            *("-map", "[small]", "-f", "rawvideo", small),
            *("-map", "[sampled]", "-fps_mode", "passthrough", "-f", "rawvideo", "-"),
        )
        data = run_command(command, timeout_s=_READ_TIMEOUT_S, runner=runner).stdout
        frames = np.fromfile(small, np.uint8).reshape(-1, _CUT_HEIGHT, _CUT_WIDTH)
    return frames, np.frombuffer(data, np.uint8).reshape(-1, height * 3 // 2, _SAMPLE_WIDTH)


def follow_people(
    source: Path,
    interval: Interval,
    frame_size: tuple[int, int],
    find_faces: FindFaces,
    *,
    runner: Runner | None = None,
) -> tuple[CropMove, ...] | None:
    """Where a 9:16 crop of `source` over `interval` should be to keep the people in it.

    None when the clip isn't one to follow: too little of it shows people (`shows_people`), or
    the picture isn't wider than the crop.

    Args:
        source: The video file.
        interval: The clip, in seconds of the file.
        frame_size: The video's width and height in pixels.
        find_faces: Finds the faces in one BGR frame (`YuNetFaceDetector.marks`).
        runner: Executes FFmpeg.

    Raises:
        FFmpegError: The video couldn't be read.
    """
    import cv2

    started = time.perf_counter()
    width, height = frame_size
    window = OUTPUT_WIDTH / OUTPUT_HEIGHT / (width / height)
    if window >= 0.95:
        return None
    sample_height = max(2, 2 * round(_SAMPLE_WIDTH * height / width / 2))

    def look(sample: npt.NDArray[np.uint8]) -> tuple[Frame, Sequence[FaceMarks]]:
        gray = sample[:sample_height].copy()
        return gray, find_faces(cv2.cvtColor(sample, cv2.COLOR_YUV2BGR_I420).astype(np.uint8))

    pieces = max(1, math.ceil(interval.duration_s / _CHUNK_S))
    small: list[npt.NDArray[np.uint8]] = []
    seen: list[tuple[Frame, Sequence[FaceMarks]]] = []
    with (
        timeline_window(source, interval, runner=runner) as local,
        ThreadPoolExecutor(_PARALLEL) as pool,
    ):
        inside = local.local(interval)

        def piece(index: int) -> tuple[npt.NDArray[np.uint8], npt.NDArray[np.uint8]]:
            start_s = inside.start_s + index * _CHUNK_S
            end_s = min(inside.end_s, start_s + _CHUNK_S)
            return _read(local.path, Interval(start_s, end_s), sample_height, runner)

        for frames, sampled in pool.map(piece, range(pieces)):
            small.append(frames)
            seen.extend(pool.map(look, sampled))
    frames = np.concatenate(small)
    shots: list[tuple[float, float, list[list[Person]]]] = []
    for first, stop, end in _shots(find_cuts(frames), len(frames)):
        k, k_stop, k_end = (math.ceil(frame / _SAMPLE_EVERY) for frame in (first, stop, end))
        mine = seen[k:k_stop]
        people = _link([gray for gray, _ in mine], [faces for _, faces in mine])
        people += [[] for _ in range(k_stop, min(k_end, len(seen)))]
        shots.append((first / FRAMES_PER_S, end / FRAMES_PER_S, people))
    followed = shows_people([people for _, _, shot in shots for people in shot])
    moves = plan_moves(shots, window) if followed else None
    log.info(
        "follow people source=%s start_s=%.3f end_s=%.3f shots=%d moves=%s took_s=%.2f",
        source,
        interval.start_s,
        interval.end_s,
        len(shots),
        None if moves is None else len(moves),
        time.perf_counter() - started,
    )
    return moves
