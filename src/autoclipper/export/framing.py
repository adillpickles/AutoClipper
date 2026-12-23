"""Frame each part of a clip the way a person would (#301).

`autoclipper.export.facecam.detect_facecam` gives every sampled frame of a clip a state: the
facecam is on screen (``facecam``), the streamer's camera fills the frame (``full_camera``), or
neither (``no_face``). `plan_parts` turns those states into parts of the clip, each framed for
what it shows:

- ``facecam``: the facecam stacked over the gameplay (`StackedLayout`), the gameplay pane
  centered on the action;
- ``full_camera``: a 9:16 crop centered on the streamer (`CenterCrop` with a focus);
- ``gameplay``: a 9:16 crop centered on the action, for parts without the facecam (a hand-held
  camera, a scene without the webcam).

Parts don't flicker: a lone sample that disagrees with both neighbours takes their state, and a
part shorter than `MIN_PART_S` (or a part without the facecam shorter than `MIN_GAP_S` between
two with it, so a face missed for a moment doesn't drop the facecam) is merged into its
neighbour, until every part is long enough; at most `MAX_PARTS` remain. A boundary sits halfway
between the last sample of one part and the first of the next. Samples are keyframes about
2.5 s apart, so a change is placed to within about two seconds.

**Focus** (`action_focus`). Each sample carries a coarse grid of how much the picture changed
since the sample before. Summed over a part, with the facecam's cells left out (static overlays
don't change, so they add nothing), it shows where the action is. The crop is centered where
its window holds the most change, less a pull toward the center, and only when that beats the
centered crop by `FOCUS_GAIN`; otherwise it stays centered. One focus per part: the crop never
moves within a part, so it can't jitter or chase noise.

**A streamer who moves** (`_split_moving_camera`). A ``full_camera`` part is centered on the
median of the streamer's faces in it. When the faces move farther apart than one 9:16 crop can
hold (the streamer walks across the room), the part is split where the face leaves the crop
centered on the faces so far, each piece with its own fixed focus. A piece shorter than
`MIN_PART_S` joins its neighbours. A camera that cuts every few seconds needs more pieces than a
clip that switches between the facecam and the gameplay, so these may take the clip up to
`MAX_CAMERA_PARTS`; a split that would pass that isn't made. A part one crop can't hold every face
of is centered so the most faces are whole (`_holding_center`): the median of faces at the left
and in the middle can cut through both.

**People talking** (`following`). When no part shows a facecam and the clip is of people talking
(`autoclipper.export.speaker`), one crop follows them instead and the clip is one
``full_camera`` part. The parts above are kept as the layout's `FollowLayout.base`.
"""

from collections.abc import Sequence
from dataclasses import dataclass, replace
from itertools import pairwise
from typing import Final, Literal

import numpy as np

from autoclipper.export.cut import Interval
from autoclipper.export.facecam import (
    MAX_OVERLAY_AREA,
    MOTION_COLUMNS,
    MOTION_ROWS,
    FacecamDetection,
    FacecamSample,
    Region,
    SampleState,
)
from autoclipper.export.reframe import (
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    CenterCrop,
    CropMove,
    FixedRegion,
    FollowLayout,
    InvalidLayoutError,
    Layout,
    LayoutPart,
    ReframePlan,
    StackedLayout,
    TimedLayout,
    plan_reframe,
)

# A part lasts at least this long; one between two parts framed alike, at least `MIN_GAP_S`
# (a face missed for a moment, a glance away or a mic in front of the face keeps the framing).
MIN_PART_S: Final = 4.0
MIN_GAP_S: Final = 7.5
MAX_PARTS: Final = 6
# With the pieces a moving or cutting camera adds (`_split_moving_camera`).
MAX_CAMERA_PARTS: Final = 12
# A part's crop leaves the median of its faces only when it cuts more than this share of them
# there: one lean out of the picture isn't worth moving off the spot the person is in.
_MAX_CUT_SHARE: Final = 0.25
# The crop moves toward the action only when its window then holds this many times the change
# the centered window does, and the whole picture changed by at least this many gray levels on
# average per sample.
FOCUS_GAIN: Final = 1.25
MIN_FOCUS_MOTION: Final = 2.0
# How hard the focus is pulled toward the center: energy lost per unit of distance, as a share
# of all the energy in the frame.
_CENTER_PULL: Final = 0.3
_FOCUS_STEPS: Final = 129
# A facecam part's box holds every face seen in the part with this many face sizes around it.
FACE_MARGIN: Final = 0.5

# What a part shows (module docs).
type PartKind = Literal["facecam", "full_camera", "gameplay"]
# Where a facecam layout's facecam region comes from (`autoclipper.export.clip.choose_facecam`;
# the API's `Framing.facecam_source`): found in the clip, estimated around a borderless webcam's
# face, the channel preset, or the configured region (``AUTOCLIPPER_EXPORT_FACECAM_REGION``).
type FacecamSource = Literal["detected", "estimated", "preset", "configured"]

_KIND_OF: Final[dict[SampleState, PartKind]] = {
    "facecam": "facecam",
    "full_camera": "full_camera",
    "no_face": "gameplay",
}


@dataclass(frozen=True, slots=True)
class FramedPart:
    """One part of a clip and how it's framed.

    Attributes:
        start_s: Where the part starts, in seconds of the file (the clip's interval).
        end_s: Where it ends (exclusive), in seconds of the file.
        kind: ``facecam``, ``full_camera`` or ``gameplay`` (module docs).
        layout: How it's rendered: a `StackedLayout` for ``facecam``, a `CenterCrop` otherwise.
        focus: Where across the frame (0-1 of its width) the gameplay pane or the 9:16 crop is
            centered: the action, or the streamer for ``full_camera``; None when centered.
    """

    start_s: float
    end_s: float
    kind: PartKind
    layout: CenterCrop | StackedLayout
    focus: float | None = None


@dataclass(frozen=True, slots=True)
class ClipFraming:
    """How a ``stacked`` clip is framed, part by part (#301).

    Attributes:
        parts: The parts in order, covering the clip's interval.
        detection: What facecam detection found, or None when it wasn't run or raised.
        facecam: The facecam the ``facecam`` parts show, as a `StackedLayout`, or None.
        facecam_source: Where it came from (``detected``, ``estimated``, ``preset``), or None.
        remembered: ``vod`` or ``channel`` when the facecam is the one remembered from the
            VOD's other clips or the channel's other VODs, confirmed in this clip; else None.
        follow: The layout that follows the people in the clip (`following`), or None.
        frame_size: The source frame's width and height in pixels, when it was measured.
    """

    parts: tuple[FramedPart, ...]
    detection: FacecamDetection | None = None
    facecam: StackedLayout | None = None
    facecam_source: FacecamSource | None = None
    remembered: Literal["vod", "channel"] | None = None
    follow: FollowLayout | None = None
    frame_size: tuple[int, int] | None = None

    @property
    def per_part(self) -> bool:
        """Whether the clip changes framing part-way."""
        return len(self.parts) > 1

    @property
    def kinds(self) -> tuple[PartKind, ...]:
        """Each part's kind, in order."""
        return tuple(part.kind for part in self.parts)

    @property
    def full_camera(self) -> bool:
        """Whether the whole clip is the streamer's camera filling the frame.

        In one part or more: a streamer who moves gets a part per place (`_split_moving_camera`).
        """
        return set(self.kinds) == {"full_camera"}

    @property
    def notice(self) -> str | None:
        """One plain sentence for the person exporting, or None when there's nothing to say.

        For the results page: why the clip doesn't show the facecam all the way through. A clip
        with the facecam throughout says nothing, wherever the facecam came from.
        """
        kinds = set(self.kinds)
        if self.follow is not None:
            return "The camera fills the screen in this clip, so it follows the people in it."
        if kinds == {"facecam"}:
            return None
        if self.per_part and "facecam" in kinds:
            return (
                "The facecam is shown while it's on screen; the rest of the clip is framed on "
                "the streamer's camera or the gameplay."
            )
        if kinds == {"full_camera"}:
            return "The streamer's camera fills the screen in this clip, so it's framed on them."
        if "full_camera" in kinds:
            return (
                "The facecam isn't on screen in this clip, so it's framed on the streamer's "
                "camera and the gameplay."
            )
        if self.detection is not None and self.detection.status in ("found", "found_padded"):
            # Found, but on screen too briefly to keep a part of its own.
            return (
                "The facecam is on screen only for moments in this clip, so it's framed on the "
                "gameplay."
            )
        return "No facecam found in this clip, so it's framed on the middle of the picture."

    def layout(self, interval: Interval) -> Layout:
        """The layout that renders this framing over `interval` (a `TimedLayout` for parts)."""
        if self.follow is not None:
            return self.follow
        if len(self.parts) == 1:
            return self.parts[0].layout
        return TimedLayout(
            tuple(
                LayoutPart(
                    part.start_s - interval.start_s, part.end_s - interval.start_s, part.layout
                )
                for part in self.parts
            )
        )


@dataclass(frozen=True, slots=True)
class PartCrops:
    """What a part's render cuts out of the source frame, as shares of its width and height.

    Attributes:
        main: The gameplay pane's crop, or the whole picture's when there's no facecam pane.
        facecam: The facecam pane's crop, or None without one.
        facecam_fraction: The facecam pane's share of the output's height, or None without one.
    """

    main: Region
    facecam: Region | None = None
    facecam_fraction: float | None = None


def part_crops(part: FramedPart, frame_size: tuple[int, int]) -> PartCrops | None:
    """The exact crops `part` renders with, from the same plan the render uses (`plan_reframe`).

    None when the frame is too small to render, or a pane doesn't fill its place (a preset region
    shown whole on black).
    """
    width, height = frame_size

    def region(plan: ReframePlan) -> Region:
        crop = plan.crop
        return (crop.x / width, crop.y / height, crop.width / width, crop.height / height)

    def fills(plan: ReframePlan) -> bool:
        return (plan.scaled_width, plan.scaled_height) == (plan.output_width, plan.output_height)

    try:
        if isinstance(part.layout, CenterCrop):
            return PartCrops(region(plan_reframe(part.layout, width, height)))
        panes = plan_reframe(part.layout, width, height)
    except InvalidLayoutError:
        return None
    if not fills(panes.top) or not fills(panes.bottom):
        return None
    share = panes.top.output_height / panes.output_height
    return PartCrops(region(panes.bottom), region(panes.top), share)


def following(framing: ClipFraming, interval: Interval, moves: tuple[CropMove, ...]) -> ClipFraming:
    """`framing`, of a clip no part of which shows a facecam, with its crop following `moves`."""
    base = framing.layout(interval)
    assert isinstance(base, CenterCrop | TimedLayout)
    return ClipFraming(
        parts=(FramedPart(interval.start_s, interval.end_s, "full_camera", CenterCrop()),),
        detection=framing.detection,
        follow=FollowLayout(moves, base),
        frame_size=framing.frame_size,
    )


def still_moves(base: CenterCrop | TimedLayout) -> tuple[CropMove, ...]:
    """Where the crop of a clip framed without following is, as moves (`FollowLayout.base`)."""
    if isinstance(base, CenterCrop):
        return (CropMove(0.0, 0.5 if base.focus is None else base.focus),)
    return tuple(
        CropMove(part.start_s, 0.5 if part.layout.focus is None else part.layout.focus)
        for part in base.parts
        if isinstance(part.layout, CenterCrop)
    )


@dataclass
class _Run:
    kind: PartKind
    first: int  # sample indexes, inclusive
    last: int
    start_s: float = 0.0
    end_s: float = 0.0

    @property
    def duration_s(self) -> float:
        return self.end_s - self.start_s


def _no_facecam(kind: PartKind) -> PartKind:
    return "gameplay" if kind == "facecam" else kind


def _smoothed(states: list[PartKind]) -> list[PartKind]:
    """A lone sample that disagrees with both neighbours takes their state."""
    out = list(states)
    for i in range(1, len(states) - 1):
        if states[i - 1] == states[i + 1] != states[i]:
            out[i] = states[i - 1]
    return out


def _runs(
    samples: Sequence[FacecamSample], kinds: list[PartKind], interval: Interval
) -> list[_Run]:
    runs: list[_Run] = []
    for index, kind in enumerate(kinds):
        if runs and runs[-1].kind == kind:
            runs[-1].last = index
        else:
            runs.append(_Run(kind, index, index))
    for i, run in enumerate(runs):
        run.start_s = (
            interval.start_s
            if i == 0
            else (samples[runs[i - 1].last].time_s + samples[run.first].time_s) / 2
        )
        run.end_s = (
            interval.end_s
            if i == len(runs) - 1
            else (samples[run.last].time_s + samples[runs[i + 1].first].time_s) / 2
        )
    return runs


def _minimum(runs: list[_Run], index: int) -> float:
    between = 0 < index < len(runs) - 1 and runs[index - 1].kind == runs[index + 1].kind
    return MIN_GAP_S if between else MIN_PART_S


def _merge(runs: list[_Run], index: int) -> None:
    """Merge run `index` into a neighbour (both, when they're alike), in place."""
    run = runs[index]
    before = runs[index - 1] if index > 0 else None
    after = runs[index + 1] if index < len(runs) - 1 else None
    if before is not None and after is not None and before.kind == after.kind:
        before.last, before.end_s = after.last, after.end_s
        del runs[index : index + 2]
        return
    if after is None or (before is not None and before.duration_s >= after.duration_s):
        assert before is not None
        before.last, before.end_s = run.last, run.end_s
    else:
        after.first, after.start_s = run.first, run.start_s
    del runs[index]


def _parts(samples: Sequence[FacecamSample], interval: Interval, allow_facecam: bool) -> list[_Run]:
    kinds: list[PartKind] = [_KIND_OF[s.state] for s in samples]
    if not allow_facecam:
        kinds = [_no_facecam(kind) for kind in kinds]
    runs = _runs(samples, _smoothed(kinds), interval)
    while len(runs) > 1:
        short = [i for i in range(len(runs)) if runs[i].duration_s < _minimum(runs, i)]
        if not short and len(runs) <= MAX_PARTS:
            break
        pool = short or list(range(len(runs)))
        _merge(runs, min(pool, key=lambda i: (runs[i].duration_s, i)))
    return runs


def _split_moving_camera(
    runs: list[_Run], samples: Sequence[FacecamSample], window: float
) -> list[_Run]:
    """Split each ``full_camera`` run whose faces one 9:16 crop can't hold (module docs).

    `window` is the crop's width as a share of the frame's. A face stays whole in a crop while
    its center is within ``(window - face width) / 2`` of the crop's center; a run is cut where
    the next face would leave the crop centered on the median of the faces since the last cut.
    A piece shorter than `MIN_PART_S` (a step aside for a moment) isn't a place of its own: its
    faces are left out and the rest grouped again. A run is left whole when its pieces would take
    the clip past `MAX_CAMERA_PARTS`.
    """
    out: list[_Run] = []
    for index, run in enumerate(runs):
        pieces = _camera_pieces(run, samples, window) if run.kind == "full_camera" else [run]
        if len(out) + len(pieces) + (len(runs) - index - 1) > MAX_CAMERA_PARTS:
            pieces = [run]
        out.extend(pieces)
    return out


def _camera_pieces(run: _Run, samples: Sequence[FacecamSample], window: float) -> list[_Run]:
    faced = [
        (i, face)
        for i in range(run.first, run.last + 1)
        if samples[i].state == "full_camera" and (face := samples[i].face) is not None
    ]
    if len(faced) < 2:
        return [run]
    room = (window - float(np.median([face[2] for _, face in faced]))) / 2
    centers = [face[0] + face[2] / 2 for _, face in faced]
    if room <= 0 or max(centers) - min(centers) <= 2 * room:
        return [run]  # one crop holds every face (or no crop holds even one)
    while True:
        pieces, groups = _pieces_of(run, samples, faced, room)
        short = [g for g, piece in enumerate(pieces) if piece.duration_s < MIN_PART_S]
        if len(pieces) == 1 or not short:
            return pieces
        # A piece too short to keep (a step aside for a moment) isn't a place of its own: its
        # faces are left out and the rest is grouped again, so it joins its neighbours.
        dropped = {k for g in short for k in groups[g]}
        faced = [entry for k, entry in enumerate(faced) if k not in dropped]
        if len(faced) < 2:
            return [run]


def _pieces_of(
    run: _Run,
    samples: Sequence[FacecamSample],
    faced: list[tuple[int, Region]],
    room: float,
) -> tuple[list[_Run], list[list[int]]]:
    """`run` cut where the next face leaves the crop centered on the faces since the last cut.

    Returns the pieces and, for each, the indexes into `faced` of its faces.
    """
    centers = [face[0] + face[2] / 2 for _, face in faced]
    groups: list[list[int]] = [[0]]
    for k in range(1, len(faced)):
        held = [*groups[-1], k]
        middle = float(np.median([centers[j] for j in held]))
        if all(abs(centers[j] - middle) <= room for j in held):
            groups[-1] = held
        else:
            groups.append([k])
    pieces: list[_Run] = []
    for g, group in enumerate(groups):
        first = run.first if g == 0 else faced[group[0]][0]
        last = run.last if g == len(groups) - 1 else faced[groups[g + 1][0]][0] - 1
        start_s = (
            run.start_s
            if g == 0
            else (samples[faced[groups[g - 1][-1]][0]].time_s + samples[first].time_s) / 2
        )
        pieces.append(_Run("full_camera", first, last, start_s, run.end_s))
    for before, after in pairwise(pieces):
        before.end_s = after.start_s
    return pieces, groups


def _cells_outside(region: Region | None) -> np.ndarray:
    """A mask of the motion grid's cells less than half covered by `region`."""
    mask = np.ones((MOTION_ROWS, MOTION_COLUMNS), dtype=bool)
    if region is None:
        return mask
    x, y, w, h = region
    for r in range(MOTION_ROWS):
        top, bottom = r / MOTION_ROWS, (r + 1) / MOTION_ROWS
        for c in range(MOTION_COLUMNS):
            left, right = c / MOTION_COLUMNS, (c + 1) / MOTION_COLUMNS
            covered = max(0.0, min(right, x + w) - max(left, x)) * max(
                0.0, min(bottom, y + h) - max(top, y)
            )
            mask[r, c] = covered < 0.5 * (right - left) * (bottom - top)
    return mask


def action_focus(
    samples: Sequence[FacecamSample], window: float, *, exclude: Region | None = None
) -> float | None:
    """Where across the frame to center a crop `window` wide (0-1) on the action, or None.

    None keeps the crop centered: no motion to go by, a window as wide as the frame, or no
    position that beats the centered one by `FOCUS_GAIN` (module docs). `exclude` (the
    facecam) doesn't count as action.
    """
    grids = [
        np.asarray(s.motion, dtype=np.float64).reshape(MOTION_ROWS, MOTION_COLUMNS)
        for s in samples
        if len(s.motion) == MOTION_ROWS * MOTION_COLUMNS
    ]
    if not grids or window >= 0.98:
        return None
    motion = np.sum(grids, axis=0) * _cells_outside(exclude)
    columns = motion.sum(axis=0)
    total = float(columns.sum())
    if total < MIN_FOCUS_MOTION * MOTION_ROWS * MOTION_COLUMNS * len(grids):
        return None
    edges = np.linspace(0.0, 1.0, MOTION_COLUMNS + 1)
    cumulative = np.concatenate(([0.0], np.cumsum(columns)))
    half = window / 2

    def energy(center: float) -> float:
        high = float(np.interp(center + half, edges, cumulative))
        return high - float(np.interp(center - half, edges, cumulative))

    centers = np.linspace(half, 1.0 - half, _FOCUS_STEPS)
    scores = [energy(c) - _CENTER_PULL * abs(c - 0.5) * total for c in centers]
    best = float(centers[int(np.argmax(scores))])
    if energy(best) < FOCUS_GAIN * energy(0.5):
        return None
    return round(best, 3)


def _pane_window(layout: StackedLayout | None, aspect: float) -> float:
    """How wide (0-1 of the frame) the gameplay pane's crop, or a 9:16 crop, is."""
    if layout is None:
        height = OUTPUT_HEIGHT
    else:
        top = round(OUTPUT_HEIGHT * layout.facecam_fraction)
        height = OUTPUT_HEIGHT - (top - top % 2)
    return min(1.0, OUTPUT_WIDTH / height / aspect)


def _holding_center(faces: Sequence[Region], window: float) -> float | None:
    """Where to center a crop `window` wide (0-1 of the frame) on `faces`; None without any.

    The median of their centers, unless the crop there cuts more than `_MAX_CUT_SHARE` of the
    faces. Then the crop holds as many as one can: it's centered on those (their median, or the
    middle of the space they take when that would cut one), and of two crops that hold as many,
    the one nearer the median of all of them wins.
    """
    if not faces:
        return None
    median = float(np.median([f[0] + f[2] / 2 for f in faces]))

    def held(center: float) -> list[Region]:
        # The crop never leaves the frame, so near a side it reaches further in.
        left = min(max(center - window / 2, 0.0), 1.0 - window)
        return [f for f in faces if left - 1e-6 <= f[0] and f[0] + f[2] <= left + window + 1e-6]

    def around(kept: Sequence[Region]) -> float:
        middle = float(np.median([f[0] + f[2] / 2 for f in kept]))
        if len(held(middle)) >= len(kept):
            return middle
        return (min(f[0] for f in kept) + max(f[0] + f[2] for f in kept)) / 2

    if len(faces) - len(held(median)) <= _MAX_CUT_SHARE * len(faces):
        return round(median, 3)
    best = median
    # The fullest crop can always be moved until a face touches its left side.
    for kept in [held(f[0] + window / 2) for f in faces]:
        if not kept:
            continue
        center = around(kept)
        gain = len(held(center)) - len(held(best))
        if gain > 0 or (gain == 0 and abs(center - median) < abs(best - median)):
            best = center
    return round(best, 3)


def _median_face(faces: Sequence[Region]) -> Region | None:
    if not faces:
        return None
    x, y, w, h = (float(np.median([f[i] for f in faces])) for i in range(4))
    return (round(x, 4), round(y, 4), round(w, 4), round(h, 4))


def holding_faces(region: FixedRegion, faces: Sequence[Region]) -> FixedRegion:
    """`region` grown just enough to hold every face in `faces`.

    The facecam box found or remembered can be narrower than the webcam (a door frame behind
    the streamer stays put like a border), and a streamer leans; the facecam pane is cut from
    the box, so a face outside it would be cut off. A side moves out only where a face pokes
    past it, to `FACE_MARGIN` face sizes beyond that face (room for hair or a chin the face box
    misses); a side every face stays inside isn't moved, so a box that is the webcam stays the
    webcam and the pane shows nothing from around it. The box is kept inside the frame. Grown
    past `MAX_OVERLAY_AREA` (faces far apart), it holds just the median face instead, and if
    even that is too large, it stays as it was.
    """
    if not faces:
        return region
    mx = FACE_MARGIN * float(np.median([f[2] for f in faces]))
    my = FACE_MARGIN * float(np.median([f[3] for f in faces]))

    def grown(around: Sequence[Region]) -> FixedRegion | None:
        left, top = region.x, region.y
        right, bottom = region.x + region.width, region.y + region.height
        if min(f[0] for f in around) < left:
            left = max(0.0, min(f[0] for f in around) - mx)
        if min(f[1] for f in around) < top:
            top = max(0.0, min(f[1] for f in around) - my)
        if max(f[0] + f[2] for f in around) > right:
            right = min(1.0, max(f[0] + f[2] for f in around) + mx)
        if max(f[1] + f[3] for f in around) > bottom:
            bottom = min(1.0, max(f[1] + f[3] for f in around) + my)
        if (right - left) * (bottom - top) > MAX_OVERLAY_AREA:
            return None
        return FixedRegion(left, top, right - left, bottom - top, fit=region.fit)

    middle = _median_face(faces)
    assert middle is not None
    return grown(faces) or grown([middle]) or region


def plan_parts(
    detection: FacecamDetection | None,
    interval: Interval,
    facecam: StackedLayout | None,
    *,
    split: bool = True,
    aspect: float = 16 / 9,
    grow: bool = True,
) -> tuple[FramedPart, ...]:
    """Split a clip into parts by what it shows and frame each (module docs).

    Args:
        detection: The clip's detection; its samples give each frame's state and motion.
            None (detection failed) frames the whole clip with `facecam` or the gameplay.
        interval: The clip's interval, in seconds of the file.
        facecam: The facecam to stack for ``facecam`` parts (`choose_facecam`'s); None when
            there's none, so no part shows a facecam.
        split: Frame part by part; off, the whole clip is one part: the facecam if there is
            one, else the streamer's camera for a ``full_camera`` detection, else the gameplay.
        aspect: The source frame's width over its height.
        grow: Grow each ``facecam`` part's box to hold the faces seen in it (`holding_faces`);
            off for a channel preset, which is shown as configured.
    """
    samples = [
        s
        for s in (detection.samples if detection is not None else ())
        if interval.start_s - 1e-6 <= s.time_s <= interval.end_s + 1e-6
    ]
    region = (
        None
        if facecam is None
        else (facecam.facecam.x, facecam.facecam.y, facecam.facecam.width, facecam.facecam.height)
    )
    if split and samples:
        runs = _parts(samples, interval, allow_facecam=facecam is not None)
        runs = _split_moving_camera(runs, samples, _pane_window(None, aspect))
    else:
        kind: PartKind = (
            "facecam"
            if facecam is not None
            else "full_camera"
            if detection is not None and detection.status == "full_camera"
            else "gameplay"
        )
        runs = [_Run(kind, 0, len(samples) - 1, interval.start_s, interval.end_s)]
    parts: list[FramedPart] = []
    for run in runs:
        mine = samples[run.first : run.last + 1] if samples else []
        if run.kind == "facecam":
            assert facecam is not None
            focus = action_focus(mine, _pane_window(facecam, aspect), exclude=region)
            faces = [s.face for s in mine if s.state == "facecam" and s.face is not None]
            face = _median_face(faces) if faces else facecam.face
            box = holding_faces(facecam.facecam, faces) if grow else facecam.facecam
            layout: CenterCrop | StackedLayout = replace(
                facecam, facecam=box, face=face if grow else facecam.face, gameplay_focus=focus
            )
        elif run.kind == "full_camera":
            faces = [s.face for s in mine if s.state == "full_camera" and s.face is not None]
            if not faces and detection is not None and detection.face is not None:
                faces = [detection.face]
            focus = _holding_center(faces, _pane_window(None, aspect))
            layout = CenterCrop(focus=focus)
        else:
            focus = action_focus(mine, _pane_window(None, aspect), exclude=region)
            layout = CenterCrop(focus=focus)
        parts.append(FramedPart(run.start_s, run.end_s, run.kind, layout, focus))
    return tuple(parts)


def describe(framing: ClipFraming) -> str:
    """The parts as ``kind start-end`` text, for the log."""
    if framing.follow is not None:
        return f"following the people in it, {len(framing.follow.moves) - 1} moves"
    return ", ".join(
        f"{part.kind} {part.start_s:.1f}-{part.end_s:.1f}"
        + ("" if part.focus is None else f" focus={part.focus:.2f}")
        for part in framing.parts
    )
