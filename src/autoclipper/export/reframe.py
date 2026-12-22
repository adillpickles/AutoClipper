"""Turn a source frame into a 1080x1920 (9:16) frame: the export layouts.

A layout says which part of the source frame to show. `plan_reframe` turns it into exact pixel
geometry for one source size (computed here, not with FFmpeg expressions, so the numbers can be
tested and reported), and `ReframePlan.filters` / `StackedReframePlan.filter_complex` /
`FitReframePlan.filter_complex` turn that into FFmpeg video filters.

Layouts:

- `CenterCrop` (``"center_crop"``, "Fill" in the app): the largest 9:16 area around the center
  of the frame. Landscape sources lose their sides; sources narrower than 9:16 lose their top
  and bottom. With a crop override (#260) it shows the 9:16 area at the override's center.
- `FixedRegion` (``"configured_region"`` in the API contract): a rectangle given in normalized
  source coordinates (0-1 of the width and height), e.g. a facecam corner or the game area. A
  region that isn't 9:16 is scaled to fit and padded with black bars by default (``fit="pad"``),
  so everything the caller chose stays visible; ``fit="crop"`` instead crops it to 9:16 around
  its center, which is what the configured region (`layout_from_settings`) uses.
- `StackedLayout` (``"stacked"`` in the API contract, #68, "Split facecam" in the app): stacks a
  facecam region on top and a gameplay region below inside 1080x1920, cropping each pane to fill
  its share of the frame. The facecam pane is trimmed around the region's center, or, when the
  layout knows where the face is (a detected facecam, #191), around the face so the trim never
  cuts it. The gameplay pane is moved off the facecam, which is already in the top pane, as far
  as its region allows (#229), unless it comes from a crop override.
- `TimedLayout` (#301): a clip framed in parts, each with its own layout (`CenterCrop` or
  `StackedLayout`): the facecam stacked over the gameplay while it's on screen, the streamer's
  camera when it fills the frame, the gameplay when there's no facecam. Each part is cut from
  the same decoded frames and the parts are joined in one encode (`TimedReframePlan`).
- `FollowLayout`: one 9:16 crop that moves across the frame to keep the people of a talk video in
  it (`autoclipper.export.speaker`), jumping on a camera cut and easing otherwise.
- Focus (#301): `CenterCrop.focus` and `StackedLayout.gameplay_focus` move the 9:16 crop and the
  gameplay pane sideways to where the action (or the streamer) is, instead of the center.
- `FitLayout` (``"fit"``, "Full frame" in the app, #260): the whole frame scaled to the 1080 px
  width (or to the 1920 px height for a source narrower than 9:16) and centered over a blurred
  copy of the frame's center that fills 1080x1920.
- `ScreenShareLayout` (``"screenshare"``, "Screen share" in the app, #260): the whole frame
  scaled to the 1080 px width at the top, with the facecam region enlarged to fill the rest of
  the frame below it. The top pane is at most 1248 px high, so the facecam keeps at least 35 %
  of the height; a frame too narrow to fill that pane (a portrait source) is centered in it
  over a blurred copy of its middle, as in `FitLayout`. With a crop override the top pane shows
  that area instead of the whole frame, in the same pane.

Crop overrides (#260): a per-clip normalized rectangle for the main pane (``center_crop``), the
gameplay pane (``stacked``) or the top pane (``screenshare``), and one for the facecam pane
(`crop_override`). A rectangle reaching past a frame edge is moved back inside the frame,
keeping its size; the pane then shows the largest area of its own shape at the rectangle's
center, so a rectangle of the wrong shape loses a little on two sides.

Pixel geometry uses the stored frame size from `probe`. Crop offsets and sizes are rounded down to
even numbers, which yuv420p needs, so odd source sizes (e.g. 321x181) lose at most one pixel row or
column. Sources are assumed to have square pixels and no rotation metadata, as Twitch VODs do;
the encoder tells FFmpeg not to apply rotation so its frames match the probed size.
"""

import math
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import ClassVar, Final, Literal, overload

import yaml

from autoclipper.export.errors import ExportError

OUTPUT_WIDTH = 1080
OUTPUT_HEIGHT = 1920

# The smallest crop, in source pixels, on either side. Smaller regions are almost certainly a
# mistake (a region given in pixels instead of 0-1, or a tiny source) and would scale to mush.
MIN_CROP_PX = 16

DEFAULT_FACECAM_FRACTION: Final = 0.35
MIN_FACECAM_FRACTION: Final = 0.15
MAX_FACECAM_FRACTION: Final = 0.70

# How the stacked layout's panes are planned. Bump it when the same layout renders differently,
# so the API doesn't reuse stacked renders made the old way (its layout key includes it).
# 2: the gameplay pane is moved off the facecam (#229).
STACKED_PLAN_VERSION: Final = 2
# The same for the layouts that show the whole frame, ``fit`` and ``screenshare`` (#260), and
# for crop overrides (#260): the API's layout key includes them too.
WHOLE_FRAME_PLAN_VERSION: Final = 1
CROP_OVERRIDE_VERSION: Final = 1
# Margin kept between the facecam overlay and the gameplay pane, as a fraction of the source
# width and height, so the overlay's border or a slightly tight detection doesn't show (#229).
FACECAM_CLEARANCE: Final = 0.005

# Allows normalized regions that end at 1.0 after floating-point arithmetic (0.7 + 0.3).
_EDGE_EPSILON = 1e-9

# The smallest crop override (#260), as a share of the frame's width and of its height. A 9:16
# crop of a 16:9 frame is 0.32 of the width at full height, so this allows a deep zoom; smaller
# boxes are a slip of the mouse, or pixels sent instead of fractions.
MIN_OVERRIDE_FRACTION: Final = 0.02

# `screenshare`: the facecam pane below the whole frame is at least this share of the 1920 px
# height, so a source narrower than 16:9 still leaves room for it (its frame is then pillarboxed).
MIN_SCREENSHARE_FACECAM_FRACTION: Final = DEFAULT_FACECAM_FRACTION

# `fit`: the background is blurred at this size, then scaled up to 1080x1920. Blurring a fifth of
# the frame costs a twenty-fifth of blurring all of it, and the upscale smooths it further. A sigma
# of 12 px here is about 60 px at full size; gblur needs a few steps to get close to a Gaussian
# (with its default single step, detail a few pixels wide shows through). A smaller pane (the
# `screenshare` top pane of a portrait source) is blurred at a fifth of its own size.
FIT_BLUR_WIDTH: Final = 216
FIT_BLUR_HEIGHT: Final = 384
_FIT_BLUR_SCALE: Final = 5
FIT_BLUR_SIGMA: Final = 12.0
FIT_BLUR_STEPS: Final = 4

type Fit = Literal["pad", "crop"]
_FITS: frozenset[str] = frozenset({"pad", "crop"})

# A normalized ``(x, y, width, height)`` rectangle of the source frame, from its top-left corner.
type Rect = tuple[float, float, float, float]


class InvalidLayoutError(ExportError, ValueError):
    """A layout's region is out of bounds, too small for the source, or has an unknown fit."""


@dataclass(frozen=True, slots=True)
class FixedRegion:
    """Show a fixed rectangle of the source frame.

    Coordinates are fractions of the source width (`x`, `width`) and height (`y`, `height`),
    measured from the top-left corner, so one region works for any source resolution.

    Attributes:
        x: Left edge, 0-1.
        y: Top edge, 0-1.
        width: Width, > 0; ``x + width`` must be <= 1.
        height: Height, > 0; ``y + height`` must be <= 1.
        fit: What happens when the region isn't 9:16. ``"pad"`` (default) scales the whole
            region to fit 1080x1920 and fills the rest with black; ``"crop"`` crops the region
            to 9:16 around its center, then scales it to fill the frame.

    Raises:
        InvalidLayoutError: A value is not finite, the region reaches outside 0-1, or `fit` is
            not ``"pad"`` or ``"crop"``.
    """

    name: ClassVar[str] = "configured_region"

    x: float
    y: float
    width: float
    height: float
    fit: Fit = "pad"

    def __post_init__(self) -> None:
        values = {"x": self.x, "y": self.y, "width": self.width, "height": self.height}
        for key, value in values.items():
            if not math.isfinite(value):
                raise InvalidLayoutError(f"region {key} must be finite, got {value!r}")
        if self.x < 0 or self.y < 0 or self.width <= 0 or self.height <= 0:
            raise InvalidLayoutError(
                f"region needs x, y >= 0 and width, height > 0, got {self._describe()}"
            )
        if self.x + self.width > 1 + _EDGE_EPSILON or self.y + self.height > 1 + _EDGE_EPSILON:
            raise InvalidLayoutError(
                f"region must lie inside the frame (x + width <= 1, y + height <= 1), "
                f"got {self._describe()}"
            )
        if self.fit not in _FITS:
            raise InvalidLayoutError(f"fit must be 'pad' or 'crop', got {self.fit!r}")

    def _describe(self) -> str:
        return f"x={self.x!r} y={self.y!r} width={self.width!r} height={self.height!r}"


def crop_override(rect: Rect, *, what: str = "crop") -> FixedRegion:
    """A per-clip crop override (#260) as the in-frame region its pane is cut from.

    `rect` is normalized ``(x, y, width, height)``, as the clip editor's crop box sends it. A
    rectangle reaching past a frame edge is moved back inside the frame, keeping its size. The
    pane then shows the largest area of its own shape at the rectangle's center (``fit="crop"``),
    so a rectangle of another shape is trimmed evenly on two opposite sides.

    Args:
        rect: The rectangle, as fractions of the source width and height.
        what: The rectangle's name in error messages (``"crop"``, ``"facecam_crop"``).

    Raises:
        InvalidLayoutError: A value isn't finite, the width or height is under
            `MIN_OVERRIDE_FRACTION` or over 1 (pixels instead of fractions), or the rectangle
            lies entirely outside the frame.
    """
    if len(rect) != 4:
        raise InvalidLayoutError(f"{what} must be 4 numbers x, y, width, height, got {rect!r}")
    x, y, width, height = rect
    if not all(math.isfinite(v) for v in rect):
        raise InvalidLayoutError(f"{what} values must be finite, got {rect!r}")
    for key, size in (("width", width), ("height", height)):
        if not MIN_OVERRIDE_FRACTION <= size <= 1 + _EDGE_EPSILON:
            raise InvalidLayoutError(
                f"{what} {key} must be {MIN_OVERRIDE_FRACTION:g}-1 of the frame (fractions, not "
                f"pixels), got {size!r}"
            )
    if x >= 1 or y >= 1 or x + width <= 0 or y + height <= 0:
        raise InvalidLayoutError(f"{what} lies outside the frame: {rect!r}")
    width, height = min(width, 1.0), min(height, 1.0)
    return FixedRegion(
        min(max(x, 0.0), 1.0 - width), min(max(y, 0.0), 1.0 - height), width, height, fit="crop"
    )


def _check_focus(focus: float | None, what: str) -> None:
    if focus is not None and (not math.isfinite(focus) or not 0.0 <= focus <= 1.0):
        raise InvalidLayoutError(f"{what} must be a fraction 0-1 of the frame width, got {focus!r}")


@dataclass(frozen=True, slots=True)
class CenterCrop:
    """Show the largest 9:16 area around the center of the source frame ("Fill").

    Attributes:
        crop: A crop override (#260, `crop_override`): the 9:16 area at its center is shown
            instead of the frame's.
        focus: Where across the frame the 9:16 area is centered instead (#301), as a fraction
            of the frame width: the action, or the streamer's face for a full-screen camera.
            The area is kept inside the frame. A `crop` override wins over it.
    """

    name: ClassVar[str] = "center_crop"

    crop: FixedRegion | None = None
    focus: float | None = None

    def __post_init__(self) -> None:
        _check_focus(self.focus, "focus")


def _default_gameplay() -> FixedRegion:
    return FixedRegion(0.0, 0.0, 1.0, 1.0, fit="crop")


def _check_face(face: Rect | None) -> None:
    if face is None:
        return
    if len(face) != 4 or not all(math.isfinite(v) for v in face):
        raise InvalidLayoutError(f"face must be 4 finite numbers, got {face!r}")
    if face[2] <= 0 or face[3] <= 0:
        raise InvalidLayoutError(f"face needs width, height > 0, got {face!r}")


@dataclass(frozen=True, slots=True)
class StackedLayout:
    """Stack a facecam region above a gameplay region in a 1080x1920 frame ("Split facecam", #68).

    Attributes:
        facecam: Normalized region of the streamer's facecam (placed in the top pane).
        gameplay: Normalized region of the gameplay area (placed in the bottom pane). Defaults
            to the full frame cropped to fill the bottom pane.
        facecam_fraction: Fraction of the 1920 px output height reserved for the top facecam
            pane (default 0.35 -> 672 px facecam over 1248 px gameplay).
        face: Where the streamer's face is, as normalized ``(x, y, width, height)``, when it's
            known (a detected facecam). The facecam region is usually not the top pane's shape,
            so part of it is trimmed; with a face the trim is centered on the face (and kept
            inside the region), so the face stays in the pane. Without one (presets, a
            configured region) the trim is centered on the region.
        avoid_facecam: Move the gameplay pane off the facecam (#229). Off for a gameplay crop
            override (#260), which is shown where the user put it.
        gameplay_focus: Where across the frame the action is (#301), as a fraction of the frame
            width: the gameplay pane is centered on it (inside the gameplay region) before it's
            moved off the facecam. None centers it on the gameplay region.
    """

    name: ClassVar[str] = "stacked"

    facecam: FixedRegion
    gameplay: FixedRegion = field(default_factory=_default_gameplay)
    facecam_fraction: float = DEFAULT_FACECAM_FRACTION
    face: Rect | None = None
    avoid_facecam: bool = True
    gameplay_focus: float | None = None

    def __post_init__(self) -> None:
        _check_face(self.face)
        _check_focus(self.gameplay_focus, "gameplay_focus")
        if not math.isfinite(self.facecam_fraction) or not (
            MIN_FACECAM_FRACTION <= self.facecam_fraction <= MAX_FACECAM_FRACTION
        ):
            raise InvalidLayoutError(
                f"facecam_fraction must be between {MIN_FACECAM_FRACTION} and "
                f"{MAX_FACECAM_FRACTION}, got {self.facecam_fraction!r}"
            )


@dataclass(frozen=True, slots=True)
class FitLayout:
    """Show the whole frame over a blurred copy of itself ("Full frame", #260).

    The frame is scaled to the 1080 px output width (to the 1920 px height if it's narrower than
    9:16) and centered; behind it, the largest 9:16 area of the frame's center, blurred, fills
    1080x1920.
    """

    name: ClassVar[str] = "fit"


@dataclass(frozen=True, slots=True)
class ScreenShareLayout:
    """Show the whole frame at the top and the facecam enlarged below it ("Screen share", #260).

    The frame is scaled to the 1080 px output width (608 px high for 16:9), in a pane at most
    1248 px high (`MIN_SCREENSHARE_FACECAM_FRACTION`); a frame too narrow for that pane is
    centered in it over a blurred fill. The facecam region fills the rest of the 1920 px height,
    trimmed to that pane's shape like the ``stacked`` facecam pane (around the face when it's
    known).

    Attributes:
        facecam: Normalized region of the streamer's facecam.
        face: Where the face is, when it's known (as `StackedLayout.face`).
        crop: A crop override (#260, `crop_override`) for the top pane: the area of the pane's
            shape at its center fills the pane instead of the whole frame. The pane keeps the
            frame's shape, so the crop zooms in.
    """

    name: ClassVar[str] = "screenshare"

    facecam: FixedRegion
    face: Rect | None = None
    crop: FixedRegion | None = None

    def __post_init__(self) -> None:
        _check_face(self.face)


type PartLayout = CenterCrop | StackedLayout


@dataclass(frozen=True, slots=True)
class LayoutPart:
    """One part of a `TimedLayout`.

    Attributes:
        start_s: Where the part starts, in seconds from the clip's start.
        end_s: Where it ends (exclusive), in seconds from the clip's start.
        layout: How the part is framed.
    """

    start_s: float
    end_s: float
    layout: PartLayout


@dataclass(frozen=True, slots=True)
class TimedLayout:
    """A clip framed in parts, one layout after another (#301).

    Attributes:
        parts: The parts in order. The first starts at 0 and each starts where the one before
            ends; the last part runs to the end of the clip, whatever its `end_s` says.

    Raises:
        InvalidLayoutError: No parts, a part that isn't finite or doesn't follow the one
            before, or one that ends before it starts.
    """

    name: ClassVar[str] = "timed"

    parts: tuple[LayoutPart, ...]

    def __post_init__(self) -> None:
        if not self.parts:
            raise InvalidLayoutError("a timed layout needs at least one part")
        expected = 0.0
        for part in self.parts:
            if not (math.isfinite(part.start_s) and math.isfinite(part.end_s)):
                raise InvalidLayoutError(f"part times must be finite, got {part!r}")
            if abs(part.start_s - expected) > 1e-6 or part.end_s <= part.start_s:
                raise InvalidLayoutError(
                    f"parts must follow each other from 0 s, each ending after it starts; "
                    f"got {[(p.start_s, p.end_s) for p in self.parts]}"
                )
            expected = part.end_s


@dataclass(frozen=True, slots=True)
class CropMove:
    """One move of a `FollowLayout`'s crop.

    Attributes:
        at_s: When the move starts, in seconds from the clip's start.
        x: Where across the frame (0-1 of its width) the crop's middle goes.
        ease_s: How long it takes to get there; 0 is at once, as on a camera cut.
    """

    at_s: float
    x: float
    ease_s: float = 0.0


@dataclass(frozen=True, slots=True)
class FollowLayout:
    """The 9:16 crop of a talk video, following the people in it (`autoclipper.export.speaker`).

    Attributes:
        moves: Where the crop is, in time order: the first at 0 s, and each starting no earlier
            than the one before ends. The crop stands still between them.
        base: How the clip is framed without following (`autoclipper.export.framing`). It isn't
            rendered: a finished clip is compared by it, so clips made before following existed
            keep the framing they have.

    Raises:
        InvalidLayoutError: The moves aren't as above, or one leaves the frame.
    """

    name: ClassVar[str] = "follow"

    moves: tuple[CropMove, ...]
    base: CenterCrop | TimedLayout

    def __post_init__(self) -> None:
        free_s = 0.0
        for index, move in enumerate(self.moves):
            _check_focus(move.x, "a move's x")
            if index == 0 and (move.at_s, move.ease_s) != (0.0, 0.0):
                raise InvalidLayoutError(f"the first move must be at 0 s, at once, got {move!r}")
            if not move.at_s >= free_s - 1e-3 or not 0 <= move.ease_s < math.inf:
                raise InvalidLayoutError(f"moves must follow each other, got {self.moves!r}")
            free_s = move.at_s + move.ease_s
        if not self.moves:
            raise InvalidLayoutError("a follow layout needs at least one move")


type Layout = (
    CenterCrop
    | FixedRegion
    | StackedLayout
    | FitLayout
    | ScreenShareLayout
    | TimedLayout
    | FollowLayout
)


def layout_fingerprint(layout: Layout) -> str:
    """A short stable hash of everything `layout` renders from (#301).

    Two layouts with the same fingerprint render the same frames from the same source, so a
    caller can reuse a render when the layout it would use now has the render's fingerprint.
    Layouts are frozen dataclasses of numbers and strings, so their ``repr`` is stable.
    """
    import hashlib

    return hashlib.sha256(repr(layout).encode("utf-8")).hexdigest()[:16]


def layout_from_settings(region: tuple[float, float, float, float] | None) -> Layout:
    """The layout set in config: `CenterCrop` for None, otherwise `FixedRegion` cropped to 9:16.

    The API contract's ``configured_region`` is a 9:16 source region, so a configured region of
    another shape is cropped to 9:16 around its center (``fit="crop"``), never letterboxed.

    Args:
        region: ``Settings.export_region`` (``AUTOCLIPPER_EXPORT_REGION``): x, y, width and
            height as fractions of the source frame.

    Raises:
        InvalidLayoutError: The region is out of bounds (see `FixedRegion`).
    """
    if region is None:
        return CenterCrop()
    x, y, width, height = region
    return FixedRegion(x, y, width, height, fit="crop")


def stacked_layout_from_region(
    facecam_region: tuple[float, float, float, float],
    *,
    gameplay_region: tuple[float, float, float, float] | None = None,
    facecam_fraction: float = DEFAULT_FACECAM_FRACTION,
    face: tuple[float, float, float, float] | None = None,
) -> StackedLayout:
    """Build a `StackedLayout` from normalized ``(x, y, width, height)`` tuples (#68).

    `face`, when known, anchors the facecam pane's trim on the face (`StackedLayout.face`).
    """
    fx, fy, fw, fh = facecam_region
    facecam = FixedRegion(fx, fy, fw, fh, fit="crop")
    gameplay = (
        _default_gameplay()
        if gameplay_region is None
        else FixedRegion(*gameplay_region, fit="crop")
    )
    return StackedLayout(
        facecam=facecam, gameplay=gameplay, facecam_fraction=facecam_fraction, face=face
    )


def load_channel_stacked_layouts(channels_path: Path) -> dict[str, StackedLayout]:
    """Read per-channel `stacked_layout` presets from a ``channels.yaml`` file (#68).

    Keys are lowercased channel logins (and optional ``broadcaster_id`` values when present).
    Channels without a ``stacked_layout`` block are skipped. Returns an empty dict if
    `channels_path` does not exist.
    """
    if not channels_path.is_file():
        return {}
    raw: object = yaml.safe_load(channels_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise InvalidLayoutError(f"{channels_path} must be a YAML mapping")
    entries = raw.get("channels")
    if not isinstance(entries, list):
        return {}
    layouts: dict[str, StackedLayout] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        login = entry.get("login")
        cfg = entry.get("stacked_layout")
        if not isinstance(login, str) or not login.strip() or cfg is None:
            continue
        if not isinstance(cfg, dict):
            raise InvalidLayoutError(f"{channels_path}: stacked_layout for {login!r} must be a map")
        facecam = _parse_yaml_region(cfg.get("facecam"), f"{login}.stacked_layout.facecam")
        gameplay_raw = cfg.get("gameplay")
        gameplay = (
            None
            if gameplay_raw is None
            else _parse_yaml_region(gameplay_raw, f"{login}.stacked_layout.gameplay")
        )
        fraction_raw = cfg.get("facecam_fraction", DEFAULT_FACECAM_FRACTION)
        if isinstance(fraction_raw, bool) or not isinstance(fraction_raw, int | float):
            raise InvalidLayoutError(
                f"{channels_path}: facecam_fraction for {login!r} must be a number"
            )
        stacked = stacked_layout_from_region(
            facecam, gameplay_region=gameplay, facecam_fraction=float(fraction_raw)
        )
        layouts[login.strip().lower()] = stacked
        broadcaster_id = entry.get("broadcaster_id")
        if isinstance(broadcaster_id, str) and broadcaster_id.strip():
            layouts[broadcaster_id.strip()] = stacked
    return layouts


def stacked_layout_for_channel(channel: str, *, channels_path: Path) -> StackedLayout | None:
    """Return the configured `StackedLayout` for `channel` (case-insensitive), or None."""
    return load_channel_stacked_layouts(channels_path).get(channel.strip().lower())


def _parse_yaml_region(value: object, where: str) -> tuple[float, float, float, float]:
    if not isinstance(value, list) or len(value) != 4:
        raise InvalidLayoutError(f"{where} must be [x, y, width, height]")
    nums: list[float] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int | float):
            raise InvalidLayoutError(f"{where} entries must be numbers")
        nums.append(float(item))
    return (nums[0], nums[1], nums[2], nums[3])


@dataclass(frozen=True, slots=True)
class PixelRect:
    """A rectangle in source pixels, from the top-left corner."""

    x: int
    y: int
    width: int
    height: int


@dataclass(frozen=True, slots=True)
class ReframePlan:
    """Exact geometry that turns a source frame into a fixed-size output frame.

    Attributes:
        crop: The part of the source frame that is shown, in source pixels.
        scaled_width: Width the crop is scaled to, in output pixels.
        scaled_height: Height the crop is scaled to, in output pixels.
        pad_x: Black columns left of the scaled crop (0 unless the plan pads).
        pad_y: Black rows above the scaled crop (0 unless the plan pads).
        output_width: The output frame width the plan targets.
        output_height: The output frame height the plan targets.
    """

    crop: PixelRect
    scaled_width: int
    scaled_height: int
    pad_x: int = 0
    pad_y: int = 0
    output_width: int = OUTPUT_WIDTH
    output_height: int = OUTPUT_HEIGHT

    def filters(self) -> tuple[str, ...]:
        """The FFmpeg video filters for this plan, in order, ending with square pixels."""
        c = self.crop
        filters = [
            f"crop=w={c.width}:h={c.height}:x={c.x}:y={c.y}",
            f"scale=w={self.scaled_width}:h={self.scaled_height}:flags=lanczos",
        ]
        if (self.scaled_width, self.scaled_height) != (self.output_width, self.output_height):
            filters.append(
                f"pad=w={self.output_width}:h={self.output_height}:x={self.pad_x}:y="
                f"{self.pad_y}:color=black"
            )
        filters.append("setsar=1")
        return tuple(filters)


@dataclass(frozen=True, slots=True)
class StackedReframePlan:
    """Exact geometry that stacks two panes in 1080x1920: ``stacked`` (#68), ``screenshare``.

    Attributes:
        top: The top pane: the facecam (``stacked``) or the frame (``screenshare``).
        bottom: The bottom pane: the gameplay (``stacked``) or the facecam (``screenshare``).
        top_fill: The part of the source blurred behind the top pane where its scaled crop
            doesn't reach, instead of black padding, as `FitLayout` fills its frame: set for a
            frame too narrow for the ``screenshare`` top pane (a portrait source, #260).
    """

    top: ReframePlan
    bottom: ReframePlan
    output_width: int = OUTPUT_WIDTH
    output_height: int = OUTPUT_HEIGHT
    top_fill: PixelRect | None = None

    def filter_complex(
        self,
        input_stream: str,
        pre_filters: Sequence[str],
        post_filters: Sequence[str],
        output_label: str = "ac_vout",
        *,
        prefix: str = "ac",
    ) -> str:
        """Build an FFmpeg ``-filter_complex`` graph that splits, crops, scales, and vstacks.

        `prefix` starts the graph's own link labels, so several graphs can share one filter
        graph (`TimedReframePlan`).
        """
        pre = ",".join((*pre_filters, "split=2"))
        p = prefix
        if self.top_fill is None:
            top_graph = f"[{p}_top_in]{','.join(self.top.filters())}[{p}_top]"
        else:
            t = self.top
            filled = FitReframePlan(
                frame=t.crop,
                scaled_width=t.scaled_width,
                scaled_height=t.scaled_height,
                x=t.pad_x,
                y=t.pad_y,
                background=self.top_fill,
                output_width=t.output_width,
                output_height=t.output_height,
            )
            top_graph = filled.filter_complex(f"{p}_top_in", (), (), f"{p}_top", prefix=p)
        bot_chain = ",".join(self.bottom.filters())
        tail = ",".join(("vstack=inputs=2", *post_filters))
        return (
            f"[{input_stream}]{pre}[{p}_top_in][{p}_bot_in];"
            f"{top_graph};"
            f"[{p}_bot_in]{bot_chain}[{p}_bot];"
            f"[{p}_top][{p}_bot]{tail}[{output_label}]"
        )


@dataclass(frozen=True, slots=True)
class FitReframePlan:
    """Exact geometry that centers the whole frame over a blurred fill in 1080x1920 (#260).

    Attributes:
        frame: The whole source frame (rounded down to even), in source pixels.
        scaled_width: Width the frame is scaled to, in output pixels.
        scaled_height: Height the frame is scaled to, in output pixels.
        x: Where the scaled frame's left edge sits in the output.
        y: Where the scaled frame's top edge sits in the output.
        background: The part of the source behind it (its largest 9:16 area around the
            center), blurred and scaled to fill the output.
    """

    frame: PixelRect
    scaled_width: int
    scaled_height: int
    x: int
    y: int
    background: PixelRect
    output_width: int = OUTPUT_WIDTH
    output_height: int = OUTPUT_HEIGHT

    def filter_complex(
        self,
        input_stream: str,
        pre_filters: Sequence[str],
        post_filters: Sequence[str],
        output_label: str = "ac_vout",
        *,
        prefix: str = "ac",
    ) -> str:
        """Build an FFmpeg ``-filter_complex`` graph: blur a fill, overlay the scaled frame.

        `prefix` starts the graph's own link labels (as in `StackedReframePlan`).
        """
        pre = ",".join((*pre_filters, "split=2"))
        p = prefix
        b, f = self.background, self.frame
        if (self.output_width, self.output_height) == (OUTPUT_WIDTH, OUTPUT_HEIGHT):
            blur_width, blur_height = FIT_BLUR_WIDTH, FIT_BLUR_HEIGHT
        else:
            blur_width = max(2, _even(self.output_width // _FIT_BLUR_SCALE))
            blur_height = max(2, _even(self.output_height // _FIT_BLUR_SCALE))
        background = ",".join(
            (
                f"crop=w={b.width}:h={b.height}:x={b.x}:y={b.y}",
                f"scale=w={blur_width}:h={blur_height}",
                f"gblur=sigma={FIT_BLUR_SIGMA:g}:steps={FIT_BLUR_STEPS}",
                f"scale=w={self.output_width}:h={self.output_height}",
                "setsar=1",
            )
        )
        foreground = ",".join(
            (
                f"crop=w={f.width}:h={f.height}:x={f.x}:y={f.y}",
                f"scale=w={self.scaled_width}:h={self.scaled_height}:flags=lanczos",
                "setsar=1",
            )
        )
        tail = ",".join((f"overlay=x={self.x}:y={self.y}", *post_filters))
        return (
            f"[{input_stream}]{pre}[{p}_bg_in][{p}_fg_in];"
            f"[{p}_bg_in]{background}[{p}_bg];"
            f"[{p}_fg_in]{foreground}[{p}_fg];"
            f"[{p}_bg][{p}_fg]{tail}[{output_label}]"
        )


type PartReframePlan = ReframePlan | StackedReframePlan


@dataclass(frozen=True, slots=True)
class TimedReframePlan:
    """Exact geometry for a clip framed in parts (`TimedLayout`, #301).

    Attributes:
        parts: ``(start_s, end_s, plan)`` per part, in seconds from the clip's start (as
            `LayoutPart`); the last part runs to the end of the clip.
    """

    parts: tuple[tuple[float, float, PartReframePlan], ...]
    output_width: int = OUTPUT_WIDTH
    output_height: int = OUTPUT_HEIGHT

    def shifted(self, offset_s: float) -> "TimedReframePlan":
        """The plan for a cut that starts `offset_s` seconds before the clip's start.

        Parts that end before the cut's start are dropped and the first remaining part starts
        at 0; a padded cut (`ContextPadding`) shows its padding with the first part's framing.
        """
        if offset_s == 0:
            return self
        moved = [(s + offset_s, e + offset_s, plan) for s, e, plan in self.parts]
        kept = [part for part in moved[:-1] if part[1] > 0] + [moved[-1]]
        first = kept[0]
        return replace(self, parts=((0.0, first[1], first[2]), *kept[1:]))

    def frame_ranges(self, frame_rate: int) -> list[tuple[int, int | None, PartReframePlan]]:
        """``(first_frame, end_frame, plan)`` per part at `frame_rate`; parts left empty go.

        `end_frame` is the first frame of the next part (None for the last); frame ``n`` is the
        frame shown at ``n / frame_rate`` seconds of the clip.
        """
        bounds = [round(start_s * frame_rate) for start_s, _, _ in self.parts[1:]]
        ranges: list[tuple[int, int | None, PartReframePlan]] = []
        for index, (_, _, plan) in enumerate(self.parts):
            first = 0 if index == 0 else bounds[index - 1]
            end = bounds[index] if index < len(bounds) else None
            if end is not None and end <= first:
                continue
            if ranges and ranges[-1][2] == plan:
                ranges[-1] = (ranges[-1][0], end, plan)  # two parts framed alike are one
                continue
            ranges.append((first, end, plan))
        return ranges

    def filter_complex(
        self,
        input_stream: str,
        pre_filters: Sequence[str],
        post_filters: Sequence[str],
        output_label: str = "ac_vout",
        *,
        frame_rate: int,
    ) -> str:
        """Build an FFmpeg ``-filter_complex`` graph that frames each part and joins them.

        The decoded frames are split once per part; each branch keeps its part's frames (by
        frame number, at `frame_rate`, after `pre_filters`), restarts its timestamps at 0 and
        reframes them, and ``concat`` joins the branches back into one stream, whose
        timestamps are the clip's again, before `post_filters` (burned-in captions) run.
        """
        ranges = self.frame_ranges(frame_rate)
        if len(ranges) == 1:
            only = ranges[0][2]
            if isinstance(only, StackedReframePlan):
                return only.filter_complex(input_stream, pre_filters, post_filters, output_label)
            chain = ",".join((*pre_filters, *only.filters(), *post_filters))
            return f"[{input_stream}]{chain}[{output_label}]"
        heads = "".join(f"[ac_p{i}_in]" for i in range(len(ranges)))
        graph = [f"[{input_stream}]{','.join((*pre_filters, f'split={len(ranges)}'))}{heads}"]
        for i, (first, end, plan) in enumerate(ranges):
            keep = f"trim=start_frame={first}" + ("" if end is None else f":end_frame={end}")
            part_pre = (keep, "setpts=PTS-STARTPTS")
            if isinstance(plan, StackedReframePlan):
                graph.append(
                    plan.filter_complex(f"ac_p{i}_in", part_pre, (), f"ac_p{i}", prefix=f"ac_p{i}")
                )
            else:
                graph.append(f"[ac_p{i}_in]{','.join((*part_pre, *plan.filters()))}[ac_p{i}]")
        tails = "".join(f"[ac_p{i}]" for i in range(len(ranges)))
        joined = ",".join((f"concat=n={len(ranges)}:v=1:a=0", *post_filters))
        graph.append(f"{tails}{joined}[{output_label}]")
        return ";".join(graph)


# Moves summed together in a `FollowReframePlan`'s expression.
_MOVES_PER_GROUP: Final = 40


@dataclass(frozen=True, slots=True)
class FollowReframePlan:
    """Exact geometry of a crop that moves across the frame (`FollowLayout`).

    Attributes:
        crop: The crop at the clip's start, in source pixels; only its `x` changes.
        moves: ``(at_s, x, ease_s)`` per move after that: when it starts, in seconds from the
            clip's start, the crop's new left edge in source pixels, and how long it takes.
    """

    crop: PixelRect
    moves: tuple[tuple[float, int, float], ...]
    output_width: int = OUTPUT_WIDTH
    output_height: int = OUTPUT_HEIGHT

    def shifted(self, offset_s: float) -> "FollowReframePlan":
        """The plan for a cut that starts `offset_s` seconds before the clip's start."""
        if offset_s == 0:
            return self
        return replace(self, moves=tuple((at + offset_s, x, ease) for at, x, ease in self.moves))

    def filters(self) -> tuple[str, ...]:
        """The FFmpeg video filters for this plan, in order, ending with square pixels.

        The left edge is a sum with one term per move, in groups of `_MOVES_PER_GROUP`: FFmpeg
        refuses a longer sum (from about 95 terms). A move adds its distance times how far it has
        got: 0 before it, 1 after, and an ease in and out between.
        """
        c = self.crop
        terms: list[str] = []
        before = c.x
        # A frame is shown from its own time on; half a millisecond absorbs the rounding of both.
        for at_s, x, ease_s in self.moves:
            if ease_s > 0:
                got = f"clip((t-{at_s:.4f})/{ease_s:.4f},0,1)"
                share = f"{got}*{got}*(3-2*{got})"
            else:
                share = f"gte(t,{at_s - 0.0005:.4f})"
            terms.append(f"{x - before:+d}*{share}")
            before = x
        groups = [
            f"+({''.join(terms[i : i + _MOVES_PER_GROUP])})"
            for i in range(0, len(terms), _MOVES_PER_GROUP)
        ]
        return (
            f"crop=w={c.width}:h={c.height}:x='{c.x}{''.join(groups)}':y={c.y}",
            f"scale=w={self.output_width}:h={self.output_height}:flags=lanczos",
            "setsar=1",
        )


type AnyReframePlan = (
    ReframePlan | StackedReframePlan | FitReframePlan | TimedReframePlan | FollowReframePlan
)


@overload
def plan_reframe(
    layout: CenterCrop | FixedRegion, source_width: int, source_height: int
) -> ReframePlan: ...


@overload
def plan_reframe(
    layout: StackedLayout | ScreenShareLayout, source_width: int, source_height: int
) -> StackedReframePlan: ...


@overload
def plan_reframe(layout: FitLayout, source_width: int, source_height: int) -> FitReframePlan: ...


@overload
def plan_reframe(
    layout: TimedLayout, source_width: int, source_height: int
) -> TimedReframePlan: ...


@overload
def plan_reframe(
    layout: FollowLayout, source_width: int, source_height: int
) -> FollowReframePlan: ...


@overload
def plan_reframe(layout: Layout, source_width: int, source_height: int) -> AnyReframePlan: ...


def plan_reframe(layout: Layout, source_width: int, source_height: int) -> AnyReframePlan:
    """Compute the crop, scale and padding that show `layout` in a 1080x1920 frame.

    Args:
        layout: What part of the source to show.
        source_width: Source frame width in pixels, as `probe` reports it.
        source_height: Source frame height in pixels, as `probe` reports it.

    Returns:
        `ReframePlan` for single-region layouts, `StackedReframePlan` for `StackedLayout` and
        `ScreenShareLayout` (two panes stacked), `FitReframePlan` for `FitLayout`,
        `TimedReframePlan` for `TimedLayout` (one of the others per part), or
        `FollowReframePlan` for `FollowLayout`.

    Raises:
        InvalidLayoutError: The source, or a crop it derives (including the center crop, the
            fixed or stacked panes, the ``fit`` background and the ``screenshare`` fill), is
            smaller than `MIN_CROP_PX` on a side.
    """
    if source_width < MIN_CROP_PX or source_height < MIN_CROP_PX:
        raise InvalidLayoutError(
            f"the source frame {source_width}x{source_height} is smaller than "
            f"{MIN_CROP_PX} px on a side"
        )
    if isinstance(layout, TimedLayout):
        return TimedReframePlan(
            tuple(
                (part.start_s, part.end_s, _plan_part(part.layout, source_width, source_height))
                for part in layout.parts
            )
        )
    if isinstance(layout, FollowLayout):
        crops = [
            plan_reframe(CenterCrop(focus=move.x), source_width, source_height).crop
            for move in layout.moves
        ]
        return FollowReframePlan(
            crops[0],
            tuple(
                (move.at_s, crop.x, move.ease_s)
                for move, crop in zip(layout.moves[1:], crops[1:], strict=True)
            ),
        )
    frame = PixelRect(0, 0, _even(source_width), _even(source_height))
    if isinstance(layout, FitLayout):
        fitted = _fit_with_padding(frame)
        background = _crop_to_aspect(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT)
        _check_derived_crop(background, source_width, source_height, "a fit background")
        return FitReframePlan(
            frame=frame,
            scaled_width=fitted.scaled_width,
            scaled_height=fitted.scaled_height,
            x=fitted.pad_x,
            y=fitted.pad_y,
            background=background,
        )
    if isinstance(layout, ScreenShareLayout):
        # The whole frame at the output width, leaving the facecam pane at least its minimum.
        top_max = OUTPUT_HEIGHT - _even(round(OUTPUT_HEIGHT * MIN_SCREENSHARE_FACECAM_FRACTION))
        top_h = min(top_max, max(2, _even(round(OUTPUT_WIDTH * frame.height / frame.width))))
        fill: PixelRect | None = None
        if layout.crop is None:
            top = _fit_with_padding(frame, OUTPUT_WIDTH, top_h)
            if (top.scaled_width, top.scaled_height) != (OUTPUT_WIDTH, top_h):
                # A frame too narrow for the pane (a portrait source, with the pane at its cap)
                # is centered over a blurred copy of its middle, as `fit` shows it, not on black.
                fill = _crop_to_aspect(frame, OUTPUT_WIDTH, top_h)
                _check_derived_crop(fill, source_width, source_height, "a screenshare fill")
        else:
            top = _plan_region(
                replace(layout.crop, fit="crop"), source_width, source_height, OUTPUT_WIDTH, top_h
            )
        bottom = _plan_region(
            layout.facecam,
            source_width,
            source_height,
            OUTPUT_WIDTH,
            OUTPUT_HEIGHT - top_h,
            focus=_focus(layout.face, source_width, source_height),
        )
        return StackedReframePlan(top=top, bottom=bottom, top_fill=fill)
    if isinstance(layout, StackedLayout):
        top_h = _even(round(OUTPUT_HEIGHT * layout.facecam_fraction))
        bot_h = OUTPUT_HEIGHT - top_h
        top = _plan_region(
            layout.facecam,
            source_width,
            source_height,
            OUTPUT_WIDTH,
            top_h,
            focus=_focus(layout.face, source_width, source_height),
        )
        bottom = _plan_region(
            layout.gameplay,
            source_width,
            source_height,
            OUTPUT_WIDTH,
            bot_h,
            focus=_column(layout.gameplay_focus, source_width, source_height),
        )
        if layout.gameplay.fit == "crop" and layout.avoid_facecam:
            # The facecam is already in the top pane; keep it out of the bottom one (#229).
            gameplay_rect = _region_pixels(layout.gameplay, source_width, source_height)
            facecam_rect = _region_pixels(layout.facecam, source_width, source_height)
            # Clear the webcam with a margin if the pane fits beside it, else at least clear
            # the webcam itself; if no position clears it, the pane stays where it was.
            crop = _avoid(
                bottom.crop,
                gameplay_rect,
                _padded(facecam_rect, source_width, source_height),
            )
            if crop == bottom.crop:
                crop = _avoid(bottom.crop, gameplay_rect, facecam_rect)
            bottom = replace(bottom, crop=crop)
        return StackedReframePlan(
            top=top, bottom=bottom, output_width=OUTPUT_WIDTH, output_height=OUTPUT_HEIGHT
        )
    if isinstance(layout, CenterCrop):
        if layout.crop is not None:
            return _plan_region(
                replace(layout.crop, fit="crop"),
                source_width,
                source_height,
                OUTPUT_WIDTH,
                OUTPUT_HEIGHT,
            )
        focus = _column(layout.focus, source_width, source_height)
        crop = _crop_to_aspect(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT, focus=focus)
        _check_derived_crop(crop, source_width, source_height, "a center crop")
        return ReframePlan(crop, OUTPUT_WIDTH, OUTPUT_HEIGHT)
    return _plan_region(layout, source_width, source_height, OUTPUT_WIDTH, OUTPUT_HEIGHT)


def _plan_part(layout: PartLayout, source_width: int, source_height: int) -> PartReframePlan:
    """One `TimedLayout` part's plan."""
    if isinstance(layout, StackedLayout):
        return plan_reframe(layout, source_width, source_height)
    return plan_reframe(layout, source_width, source_height)


def _column(
    focus_x: float | None, source_width: int, source_height: int
) -> tuple[float, float, float, float] | None:
    """A focus at `focus_x` across the frame, as a full-height focus rectangle in pixels."""
    if focus_x is None:
        return None
    return (focus_x * source_width, 0.0, 0.0, float(source_height))


def _focus(
    face: Rect | None, source_width: int, source_height: int
) -> tuple[float, float, float, float] | None:
    """A normalized `face` in source pixels, or None."""
    if face is None:
        return None
    return (
        face[0] * source_width,
        face[1] * source_height,
        face[2] * source_width,
        face[3] * source_height,
    )


def _plan_region(
    region: FixedRegion,
    source_width: int,
    source_height: int,
    out_width: int,
    out_height: int,
    *,
    focus: tuple[float, float, float, float] | None = None,
) -> ReframePlan:
    rect = _region_pixels(region, source_width, source_height)
    if region.fit == "crop":
        crop = _crop_to_aspect(rect, out_width, out_height, focus=focus)
        if crop.width < MIN_CROP_PX or crop.height < MIN_CROP_PX:
            # A region far from the pane's shape (a thin strip) keeps only a sliver of it.
            raise InvalidLayoutError(
                f"region {region._describe()} keeps only {crop.width}x{crop.height} px of the "
                f"{source_width}x{source_height} source once cut to the {out_width}x{out_height} "
                f"pane's shape; it needs at least {MIN_CROP_PX} px on a side"
            )
        return ReframePlan(
            crop,
            out_width,
            out_height,
            output_width=out_width,
            output_height=out_height,
        )
    return _fit_with_padding(rect, out_width, out_height)


def _even(value: int) -> int:
    return value - value % 2


def covers_min_crop(region: Rect, source_width: int, source_height: int) -> bool:
    """Whether a normalized in-frame `region` is at least `MIN_CROP_PX` on each side.

    Measured in source pixels as the panes cut it (even offsets and sizes), so a pane given a
    region this accepts never fails for the region alone being too small.
    """
    rect = _pixel_rect(*region, source_width, source_height)
    return rect.width >= MIN_CROP_PX and rect.height >= MIN_CROP_PX


def _pixel_rect(
    x: float, y: float, width: float, height: float, source_width: int, source_height: int
) -> PixelRect:
    left = _even(round(x * source_width))
    top = _even(round(y * source_height))
    right = min(source_width, round((x + width) * source_width))
    bottom = min(source_height, round((y + height) * source_height))
    return PixelRect(left, top, _even(right - left), _even(bottom - top))


def _region_pixels(region: FixedRegion, source_width: int, source_height: int) -> PixelRect:
    rect = _pixel_rect(region.x, region.y, region.width, region.height, source_width, source_height)
    if rect.width < MIN_CROP_PX or rect.height < MIN_CROP_PX:
        raise InvalidLayoutError(
            f"region {region._describe()} is {max(rect.width, 0)}x{max(rect.height, 0)} px of the "
            f"{source_width}x{source_height} source; it needs at least {MIN_CROP_PX} px on a side"
        )
    return rect


def _check_derived_crop(crop: PixelRect, source_width: int, source_height: int, what: str) -> None:
    """Reject a crop derived from the frame (including blurred fills) under MIN_CROP_PX."""
    if crop.width < MIN_CROP_PX or crop.height < MIN_CROP_PX:
        raise InvalidLayoutError(
            f"{what} of the {source_width}x{source_height} source keeps only "
            f"{crop.width}x{crop.height} px; it needs at least {MIN_CROP_PX} px on a side"
        )


def _crop_to_aspect(
    rect: PixelRect,
    target_width: int,
    target_height: int,
    *,
    focus: tuple[float, float, float, float] | None = None,
) -> PixelRect:
    """The largest even-sized rectangle with ``target_width:target_height`` inside `rect`.

    It's centered in `rect`, or, given a `focus` rectangle in source pixels (the face), centered
    on the focus and then moved back inside `rect` if it sticks out. A focus no larger than the
    crop (with a pixel to spare for even rounding) then lies inside it wherever it was in
    `rect`, and the part of a focus that reaches outside `rect` is still covered as far as the
    crop allows.
    """
    if rect.width * target_height > rect.height * target_width:
        width = max(2, _even(rect.height * target_width // target_height))
        if focus is None:
            x = rect.x + _even((rect.width - width) // 2)
        else:
            x = _anchored(rect.x, rect.width, width, focus[0] + focus[2] / 2)
        return PixelRect(x, rect.y, width, rect.height)
    height = max(2, _even(rect.width * target_height // target_width))
    if focus is None:
        y = rect.y + _even((rect.height - height) // 2)
    else:
        y = _anchored(rect.y, rect.height, height, focus[1] + focus[3] / 2)
    return PixelRect(rect.x, y, rect.width, height)


def _padded(rect: PixelRect, source_width: int, source_height: int) -> PixelRect:
    """`rect` grown by `FACECAM_CLEARANCE` on every side, clipped to the frame, even."""
    dx = _even(round(FACECAM_CLEARANCE * source_width))
    dy = _even(round(FACECAM_CLEARANCE * source_height))
    left, top = max(0, rect.x - dx), max(0, rect.y - dy)
    right = min(_even(source_width), rect.x + rect.width + dx)
    bottom = min(_even(source_height), rect.y + rect.height + dy)
    return PixelRect(left, top, right - left, bottom - top)


def _overlap(a: PixelRect, b: PixelRect) -> int:
    """The area `a` and `b` share, in pixels."""
    w = min(a.x + a.width, b.x + b.width) - max(a.x, b.x)
    h = min(a.y + a.height, b.y + b.height) - max(a.y, b.y)
    return max(0, w) * max(0, h)


def _avoid(crop: PixelRect, bounds: PixelRect, obstacle: PixelRect) -> PixelRect:
    """Move `crop` inside `bounds` to the nearest position that doesn't touch `obstacle`.

    The crop keeps its size. If no position inside `bounds` clears `obstacle`, the crop stays
    where it was: sliding it to a frame edge to show a little less webcam would push the
    middle of the gameplay (an FPS crosshair, say) out of the pane. All inputs are even, so
    every candidate offset, and the result, is even.
    """
    if _overlap(crop, obstacle) == 0:
        return crop

    def offsets(pos: int, start: int, span: int, size: int, lo: int, length: int) -> set[int]:
        last = start + span - size
        wanted = (pos, start, last, lo + length, lo - size)  # stay, either end, either side
        return {min(max(value, start), last) for value in wanted}

    xs = offsets(crop.x, bounds.x, bounds.width, crop.width, obstacle.x, obstacle.width)
    ys = offsets(crop.y, bounds.y, bounds.height, crop.height, obstacle.y, obstacle.height)
    clear = [
        candidate
        for candidate in (PixelRect(x, y, crop.width, crop.height) for x in xs for y in ys)
        if _overlap(candidate, obstacle) == 0
    ]
    if not clear:
        return crop
    return min(clear, key=lambda c: (abs(c.x - crop.x) + abs(c.y - crop.y), c.x, c.y))


def _anchored(start: int, length: int, size: int, center: float) -> int:
    """An even offset for a `size`-long span centered on `center`, kept in ``start..+length``.

    `start`, `length` and `size` are even, so both limits, and the result, are even.
    """
    wanted = round(center - size / 2)
    return min(max(_even(wanted), start), start + length - size)


def _fit_with_padding(
    rect: PixelRect, out_width: int = OUTPUT_WIDTH, out_height: int = OUTPUT_HEIGHT
) -> ReframePlan:
    """Scale `rect` to fit inside ``out_width x out_height`` and center it on black."""
    if rect.width * out_height >= rect.height * out_width:
        width = out_width
        height = min(out_height, max(2, _even(round(out_width * rect.height / rect.width))))
    else:
        height = out_height
        width = min(out_width, max(2, _even(round(out_height * rect.width / rect.height))))
    return ReframePlan(
        rect,
        width,
        height,
        pad_x=_even((out_width - width) // 2),
        pad_y=_even((out_height - height) // 2),
        output_width=out_width,
        output_height=out_height,
    )
