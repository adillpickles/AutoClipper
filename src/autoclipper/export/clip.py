"""The one export pipeline behind ``autoclipper export`` and ``POST /api/v1/exports``.

`render_clip` takes what a user asks for: a source file, an interval, a layout name from the
API contract and whether to burn in captions. It turns that into an exact, unpadded export
(docs/architecture/api-contract.md § 6.1). With captions on, it runs
`autoclipper.export.captions`; otherwise it runs plain `autoclipper.export.encode.export_clip`.
It reports its stages (§ 6.3) through `on_stage`, so the API can show progress, and it refuses
an export that couldn't cover exactly the requested interval instead of quietly delivering a
shorter clip.

The ``stacked`` and ``screenshare`` layouts pick their facecam region in this order (#191): a
per-clip facecam crop (`ClipSpec.facecam_crop`, #260), an explicit region (``--facecam-region``,
``AUTOCLIPPER_EXPORT_FACECAM_REGION``, or a `StackedLayout` the caller passes), then the
overlay `autoclipper.export.facecam` detects in the clip, then the channel preset
(`ClipSpec.stacked_fallback`). With none of them ``stacked`` renders ``center_crop`` and
``screenshare`` renders ``fit``, with a warning. A detected facecam carries the face it was found
around, so the facecam pane is trimmed around the face instead of the overlay's center and never
cuts it off.

`choose_facecam` is that order's detection-and-preset part, shared with the API's framing
endpoint so the facecam the clip editor starts from is the one a render would use.

Facecam memory and per-part framing (#301). Without an explicit `facecam_detector`, a
``stacked`` render frames its clip with `frame_clip`: detection remembers the streamer's
facecam per VOD and channel (`ClipSpec.video_id`, `ClipSpec.channel`; the VOD is also read from
a downloaded segment's path), and the clip is split into parts by what each shows
(`autoclipper.export.framing`): the facecam stacked over the gameplay while it's on screen, a
crop centered on the streamer when their camera fills the frame, a crop centered on the action
otherwise. A clip that changes part-way renders as a `TimedLayout`. `on_framing` reports the
`ClipFraming` used. Only real fallbacks are `LayoutWarning`s: no facecam anywhere in the clip
(``kind="fallback"``), the whole clip being the streamer's camera (``kind="full_camera"``), a
preset or an estimated box, or detection failing. ``screenshare`` uses the same detection and
memory for the whole clip. A caller that passes `facecam_detector` (tests, the API's mock) gets
the whole-clip behaviour of #191.

Talk videos. When no part of a ``stacked`` clip shows a facecam and the clip is of people
talking to the camera, its crop follows them (`autoclipper.export.speaker`) and it renders as a
`FollowLayout`. A crop override, a preset or a facecam in any part leaves it out, and so does
`ClipSpec.follow_people` off. If it can't be worked out, the clip is framed as above.

`resolve_layout` gives the `Layout` a render of a spec would encode, without rendering, so the
API can tell whether a finished render still matches what the same request would get now
(`autoclipper.export.reframe.layout_fingerprint`, #313).

Captions (#313): `ClipSpec.caption_options` recolours and places the captions
(`autoclipper.export.captions.CaptionOptions`); on a split layout a placed caption keeps clear
of the seam between the panes, in every part of a clip framed in parts.

Crop overrides (#260): `ClipSpec.crop` is the source area of the main pane (``center_crop``,
and ``configured_region``, which then renders like ``center_crop``), the gameplay pane
(``stacked``, shown where it was put instead of being moved off the facecam) or the top pane
(``screenshare``), and `ClipSpec.facecam_crop` that of the facecam pane (``stacked``,
``screenshare``). Each is moved inside the frame if it reaches past an edge and trimmed to its
pane's shape around its center (`autoclipper.export.reframe.crop_override`). With either
override, ``stacked`` uses the default pane split (`DEFAULT_FACECAM_FRACTION`), not a channel
preset's, so the clip matches what the clip editor shows. ``fit`` shows the whole frame and
ignores both; ``center_crop`` and ``configured_region`` ignore `facecam_crop`. A
``screenshare`` that falls back to ``fit`` drops its crop with the facecam.
"""

import dataclasses
import logging
import math
import threading
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Final, Literal, TypeGuard, cast

from autoclipper.export.captions import (
    DEFAULT_CAPTION_STYLE,
    CaptionLine,
    CaptionOptions,
    CaptionStyle,
    Stage,
    Transcriber,
    caption_style_named,
    export_clip_with_captions,
)
from autoclipper.export.cut import Interval
from autoclipper.export.encode import (
    EncodeSettings,
    ExportRequest,
    ExportResult,
    check_export_space,
    export_clip,
)
from autoclipper.export.errors import ExportError
from autoclipper.export.face_model import YuNetFaceDetector, default_face_detector
from autoclipper.export.facecam import (
    FacecamCache,
    FacecamDetection,
    default_facecam_cache,
    detect_facecam,
)
from autoclipper.export.facecam_memory import FacecamMemory
from autoclipper.export.framing import (
    ClipFraming,
    FacecamSource,
    describe,
    following,
    plan_parts,
)
from autoclipper.export.reframe import (
    DEFAULT_FACECAM_FRACTION,
    CenterCrop,
    CropMove,
    FitLayout,
    FixedRegion,
    Layout,
    Rect,
    ScreenShareLayout,
    StackedLayout,
    covers_min_crop,
    crop_override,
    layout_from_settings,
    stacked_layout_from_region,
)
from autoclipper.export.speaker import FOLLOW_VERSION, follow_people
from autoclipper.ffmpeg import FFmpegError, Runner, probe

log = logging.getLogger(__name__)

type LayoutName = Literal["center_crop", "configured_region", "stacked", "fit", "screenshare"]
# The layouts that need a facecam, and what each renders without one.
type FacecamLayoutName = Literal["stacked", "screenshare"]
type EffectiveLayout = Literal["stacked", "center_crop", "screenshare", "fit"]
# Why a facecam layout didn't render its facecam throughout (`LayoutWarning.kind`, #301).
type LayoutWarningKind = Literal["fallback", "full_camera"]

LAYOUT_NAMES: Final[tuple[LayoutName, ...]] = (
    "center_crop",
    "configured_region",
    "stacked",
    "fit",
    "screenshare",
)
# The longest clip (api-contract.md § 5 `max_duration_s`, labeling.md § 2 export preset).
MAX_CLIP_DURATION_S: Final = 90.0
# Bumped when clip exports start rendering `ClipSpec.caption_options` differently. Exports from
# before #313 were saved with their options but rendered without them; a reuse key with this
# version (the API's) never matches theirs, so they render again with the options.
CAPTION_OPTIONS_VERSION: Final = 1

# Finds the facecam overlay in a source over an interval (file times); tests pass a fake.
type FacecamDetector = Callable[[Path, Interval], FacecamDetection]
# The source frame's width and height in pixels, or None if it can't be read; asked for only
# when a detected facecam reaches past the frame's edge (`choose_facecam`).
type FrameSize = Callable[[], tuple[int, int] | None]


@dataclass(frozen=True, slots=True)
class LayoutWarning:
    """Why a ``stacked`` or ``screenshare`` export didn't use a detected facecam overlay (#191).

    Attributes:
        message: What happened, in detail, for the server log.
        detection_failed: Detection raised (FFmpeg, OpenCV, the file), as opposed to finding
            no facecam; a later identical export should try again.
        effective_layout: The layout the clip was rendered with: the requested ``stacked`` or
            ``screenshare`` (with a preset or an estimated facecam box), or its fallback
            without a facecam, ``center_crop`` or ``fit`` (#218, #260).
        note: One short sentence for the person exporting, shown next to the layout picker
            (#218); empty when the caller didn't set one.
        kind: ``fallback`` (no facecam, a preset, an estimate, or detection failed) or
            ``full_camera`` (#301: the streamer's camera fills the frame for the whole clip, so
            ``stacked`` is a crop centered on them, ``effective_layout`` ``center_crop``, and
            ``screenshare`` shows the whole frame, ``fit``).
    """

    message: str
    detection_failed: bool = False
    effective_layout: EffectiveLayout = "stacked"
    note: str = ""
    kind: LayoutWarningKind = "fallback"


class ClipTooLongError(ExportError):
    """The interval is longer than `MAX_CLIP_DURATION_S`."""


class SourceMissingError(ExportError):
    """The source file doesn't exist (or isn't a file)."""


class NoRegionConfiguredError(ExportError):
    """``configured_region`` was asked for, but ``AUTOCLIPPER_EXPORT_REGION`` isn't set."""


class NoFacecamConfiguredError(ExportError):
    """``stacked`` or ``screenshare`` was asked for without detection, a region or a preset."""


class IntervalOutsideMediaError(ExportError):
    """The source's video and audio don't cover the whole interval, so the clip can't be exact."""


@dataclass(frozen=True, slots=True)
class ClipSpec:
    """One clip to render.

    Attributes:
        source: The video file; it must start at VOD time 0 (times are file times).
        interval: The interval to export, exactly as the user trimmed it.
        output: Where to write the MP4.
        layout: ``center_crop``, ``configured_region``, ``stacked`` (#68), ``fit`` or
            ``screenshare`` (#260).
        captions: Burn in captions of the speech.
        caption_style: How the captions look (``classic`` by default, #261); used only with
            `captions`, though an unknown name is always rejected.
        overwrite: Replace an existing file at `output`.
        stacked_layout: An explicit `StackedLayout` for ``stacked`` (its facecam also for
            ``screenshare``), used as is (no detection).
        stacked_fallback: A `StackedLayout` for ``stacked`` or ``screenshare`` used only when
            facecam detection finds no face (a channel preset, #191).
        detect_facecam: Look for the facecam in the clip for ``stacked`` and ``screenshare``
            when no facecam crop or explicit layout is given.
        crop: Crop override (#260) for the main pane (``center_crop``, ``configured_region``),
            the gameplay pane (``stacked``) or the top pane (``screenshare``), as normalized
            ``(x, y, width, height)``; ``fit`` ignores it.
        facecam_crop: Crop override (#260) for the facecam pane (``stacked``,
            ``screenshare``): used instead of detection, regions and presets; other layouts
            ignore it.
        video_id: The Twitch VOD the clip is from (#301), for the facecam memory; None reads
            it from a downloaded segment's path (``…/video/<video_id>/segment-*.mp4``), and an
            empty string means no VOD: with no `channel`, no memory is read or saved, whatever
            the file is called (the API's mock jobs, #313).
        channel: The broadcaster's login (#301), for the channel's facecam memory.
        caption_options: Caption colours and placement (#305, #313); None is the style's own
            look. Used only with `captions`.
        remember_facecam: Save the facecam this render finds to the memory (#313). Off for a
            render that only re-frames a clip whose sighting the memory already holds (the
            API's settle pass), so the memory stays as the checks that chose it saw it.
        follow_people: Let the crop of a ``stacked`` clip without a facecam follow the people
            talking in it (module docs).
    """

    source: Path
    interval: Interval
    output: Path
    layout: LayoutName = "center_crop"
    captions: bool = False
    caption_style: CaptionStyle = DEFAULT_CAPTION_STYLE
    overwrite: bool = False
    stacked_layout: StackedLayout | None = None
    stacked_fallback: StackedLayout | None = None
    detect_facecam: bool = True
    crop: Rect | None = None
    facecam_crop: Rect | None = None
    video_id: str | None = None
    channel: str | None = None
    caption_options: CaptionOptions | None = None
    remember_facecam: bool = True
    follow_people: bool = True


def available_layouts(
    region: tuple[float, float, float, float] | None,
    *,
    facecam_region: tuple[float, float, float, float] | None = None,
    stacked_layout: StackedLayout | None = None,
    facecam_detection: bool = False,
) -> tuple[LayoutName, ...]:
    """The layouts that can be rendered given the configured regions and channel preset.

    With `facecam_detection`, ``stacked`` and ``screenshare`` are always offered: `render_clip`
    finds the facecam in the clip or falls back to a preset, or to ``center_crop`` and ``fit``
    (#191, #260). ``fit`` needs nothing.
    """
    layouts: list[LayoutName] = ["center_crop"]
    if region is not None:
        layouts.append("configured_region")
    facecam = facecam_detection or stacked_layout is not None or facecam_region is not None
    if facecam:
        layouts.append("stacked")
    layouts.append("fit")
    if facecam:
        layouts.append("screenshare")
    return tuple(layouts)


def layout_named(
    name: LayoutName,
    region: tuple[float, float, float, float] | None,
    *,
    facecam_region: tuple[float, float, float, float] | None = None,
    stacked_layout: StackedLayout | None = None,
) -> Layout:
    """The `Layout` behind a contract layout name.

    Raises:
        NoRegionConfiguredError: ``configured_region`` without a configured region.
        NoFacecamConfiguredError: ``stacked`` or ``screenshare`` without a facecam region or
            channel preset.
        InvalidLayoutError: A configured region is out of bounds.
    """
    if name == "center_crop":
        return CenterCrop()
    if name == "fit":
        return FitLayout()
    if name in ("stacked", "screenshare"):
        if stacked_layout is not None:
            facecam = stacked_layout
        elif facecam_region is not None:
            facecam = stacked_layout_from_region(facecam_region)
        else:
            raise _no_facecam_error(name)
        return facecam if name == "stacked" else _screenshare(facecam)
    if region is None:
        raise NoRegionConfiguredError(
            "the configured_region layout needs AUTOCLIPPER_EXPORT_REGION (x,y,width,height "
            "as fractions of the frame)"
        )
    return layout_from_settings(region)


def _no_facecam_error(name: FacecamLayoutName) -> NoFacecamConfiguredError:
    return NoFacecamConfiguredError(
        f"the {name} layout needs AUTOCLIPPER_EXPORT_FACECAM_REGION (x,y,width,height as "
        "fractions of the frame), --facecam-region, --facecam-crop, or a channel preset in "
        "configs/channels.yaml"
    )


def _screenshare(facecam: StackedLayout, crop: FixedRegion | None = None) -> ScreenShareLayout:
    """``screenshare`` with the facecam (and face) a `StackedLayout` found, and a top crop."""
    return ScreenShareLayout(facecam=facecam.facecam, face=facecam.face, crop=crop)


def choose_facecam(
    detection: FacecamDetection | None,
    preset: StackedLayout | None,
    *,
    frame_size: FrameSize | None = None,
) -> tuple[StackedLayout | None, FacecamSource | None]:
    """The facecam a ``stacked`` or ``screenshare`` render uses, and where it came from.

    This is the detection-and-preset part of the order in the module docs (#191): a detected
    overlay (``found``) beats the preset, keeping the preset's gameplay region and split. A box
    estimated around a borderless webcam (``found_padded``) loses to the preset when the face's
    center is inside the preset's facecam region (the preset is then trimmed around the face)
    and wins otherwise. Without either, the preset is used, except for a full-screen camera. A
    detected region reaching past the frame's edge is clamped to the frame, not rejected; one
    with nothing inside the frame, or with less than `MIN_CROP_PX` of the frame inside it on a
    side, counts as no detection, so a render falls back instead of failing.

    Args:
        detection: What `detect_facecam` found in the clip; None when detection failed, which
            leaves the preset.
        preset: The channel's `stacked_layout` preset, if any.
        frame_size: The source frame's size, asked for only when a detected region reaches
            past the frame's edge; without it (or when it answers None) any part inside the
            frame is kept.

    Returns:
        The facecam as a `StackedLayout` and its source (``detected``, ``estimated`` or
        ``preset``), or ``(None, None)`` when the clip renders without a facecam.
    """
    if detection is None:
        return (None, None) if preset is None else (preset, "preset")
    region = None if detection.region is None else _in_frame(detection.region, frame_size)
    if detection.status == "found" and region is not None:
        return _stacked_from_detection(region, detection.face, preset), "detected"
    if detection.status == "found_padded" and region is not None:
        # A box estimated around a borderless webcam is a guess; a measured preset is better,
        # but only when the face is in it. Streamers move the camera between scenes.
        if preset is not None and _face_in(detection.face, preset.facecam):
            # The face is known here, so trim the preset's pane around it too.
            return replace(preset, face=detection.face), "preset"
        return _stacked_from_detection(region, detection.face, None), "estimated"
    if preset is not None and detection.status != "full_camera":
        return preset, "preset"
    return None, None


def frame_clip(
    source: Path,
    interval: Interval,
    *,
    preset: StackedLayout | None = None,
    video_id: str | None = None,
    channel: str | None = None,
    frame_size: FrameSize | None = None,
    runner: Runner | None = None,
    cache: FacecamCache | None = None,
    detector: FacecamDetector | None = None,
    split: bool = True,
    memory: FacecamMemory | None = None,
    learn: bool = True,
    follow: bool = True,
) -> ClipFraming:
    """How a ``stacked`` render frames `source` over `interval`, part by part (#301).

    The same steps `render_clip` takes without a crop override or an explicit facecam: detect
    the facecam with the VOD's and channel's memory (`detect_facecam`), pick the facecam to show
    (`choose_facecam`: a detected or estimated one, else the channel preset), then split the
    clip into parts (`autoclipper.export.framing.plan_parts`), or follow the people in it when
    no part shows a facecam. A preset is used for the whole clip, as before #301. The API's
    framing endpoint can call this to show what a render will do.

    Args:
        source: The video file.
        interval: The clip, in seconds of the file.
        preset: The channel's `stacked_layout` preset, if any.
        video_id: The VOD, for the memory (None: read from a segment's path; empty: none).
        channel: The broadcaster's login, for the channel's memory.
        frame_size: The frame's size, asked for at most once.
        runner: Executes FFmpeg.
        cache: Where detections are kept; defaults to the process-wide cache.
        detector: A whole-clip detector to use instead of `detect_facecam` (tests); its
            detection usually has no per-frame samples, so the clip is one part.
        split: Frame part by part (off: one framing for the whole clip).
        memory: The facecam memory; defaults to the one under the configured artifacts dir.
        learn: Save what detection finds to the memory (`detect_facecam`'s `learn`); off for a
            question about a render (the API's reuse check and framing endpoint, #313).
        follow: Follow the people in a clip without a facecam (module docs); only without a
            `detector`.

    Raises:
        Whatever detection raises (FFmpeg errors, OpenCV failing, the file vanishing);
        `render_clip` treats that as no facecam.
    """
    measured: list[tuple[int, int] | None] = []

    def size() -> tuple[int, int] | None:
        if not measured:
            measured.append(None if frame_size is None else frame_size())
        return measured[0]

    if detector is None:
        detection = detect_facecam(
            source,
            interval,
            cache=cache,
            runner=runner,
            memory=memory,
            video_id=video_id,
            channel=channel,
            learn=learn,
        )
    else:
        detection = detector(source, interval)
    facecam, facecam_source = choose_facecam(detection, preset, frame_size=size)
    dims = size()
    aspect = dims[0] / dims[1] if dims is not None and dims[1] > 0 else 16 / 9
    parts = plan_parts(
        detection,
        interval,
        facecam,
        split=split and facecam_source != "preset",
        aspect=aspect,
        grow=facecam_source != "preset",
    )
    remembered = (
        detection.origin
        if detection.origin != "clip" and facecam_source in ("detected", "estimated")
        else None
    )
    framing = ClipFraming(
        parts=parts,
        detection=detection,
        facecam=facecam,
        facecam_source=facecam_source,
        remembered=remembered,
        frame_size=dims,
    )
    if follow and detector is None and dims is not None and "facecam" not in framing.kinds:
        moves = _people_moves(source, interval, dims, cache or default_facecam_cache(), runner)
        if moves is not None:
            return following(framing, interval, moves)
    return framing


def _people_moves(
    source: Path,
    interval: Interval,
    frame_size: tuple[int, int],
    cache: FacecamCache,
    runner: Runner | None,
) -> tuple[CropMove, ...] | None:
    """`follow_people`, cached; None when it can't be worked out, which is tried again."""
    try:
        faces = default_face_detector()
        if not isinstance(faces, YuNetFaceDetector):
            return None
        key = cache.key(source, interval, 0, context=f"follow{FOLLOW_VERSION}")
        return cache.moves(
            key, lambda: follow_people(source, interval, frame_size, faces.marks, runner=runner)
        )
    except Exception:  # best effort, like detection: the clip still has its framing
        log.warning("couldn't follow the people in source=%s", source, exc_info=True)
        return None


def _framed_stacked(
    spec: ClipSpec,
    *,
    main: FixedRegion | None,
    frame_size: FrameSize | None,
    runner: Runner | None,
    cache: FacecamCache | None,
    on_warning: Callable[[LayoutWarning], None] | None,
    on_framing: Callable[[ClipFraming], None] | None,
    learn: bool = True,
) -> Layout:
    """The layout of a ``stacked`` render framed with `frame_clip` (#301), and its warnings.

    A gameplay crop override (`main`) frames the whole clip as one part, shown where the user
    put it, as before #301.

    Raises:
        NoFacecamConfiguredError: Detection is off and there is no fallback preset.
    """

    def warn(
        message: str,
        note: str,
        *,
        failed: bool = False,
        effective: EffectiveLayout = "stacked",
        kind: LayoutWarningKind = "fallback",
    ) -> None:
        log.warning("stacked export source=%s: %s", spec.source, message)
        if on_warning is not None:
            on_warning(
                LayoutWarning(
                    message,
                    detection_failed=failed,
                    effective_layout=effective,
                    note=note,
                    kind=kind,
                )
            )

    preset = spec.stacked_fallback
    if not spec.detect_facecam:
        if preset is None:
            raise _no_facecam_error("stacked")
        return _with_override(preset, main)
    try:
        framing = frame_clip(
            spec.source,
            spec.interval,
            preset=preset,
            video_id=spec.video_id,
            channel=spec.channel,
            frame_size=frame_size,
            runner=runner,
            cache=cache,
            split=main is None,
            learn=learn,
            follow=spec.follow_people and main is None,
        )
    except Exception as exc:  # detection is best effort; it must never fail the render
        log.warning("facecam detection failed source=%s", spec.source, exc_info=True)
        reason = f"facecam detection failed ({type(exc).__name__}: {exc})"
        if preset is not None:
            warn(
                f"{reason}; using the channel's stacked_layout preset",
                _NOTE_DETECTION_FAILED_PRESET,
                failed=True,
            )
            return _with_override(preset, main)
        warn(
            f"{reason}; rendering center_crop instead of stacked",
            _NOTE_DETECTION_FAILED_CENTER,
            failed=True,
            effective="center_crop",
        )
        return CenterCrop(crop=main)
    detection = framing.detection
    assert detection is not None
    log.info(
        "stacked framing source=%s facecam=%s remembered=%s parts=[%s]",
        spec.source,
        framing.facecam_source,
        framing.remembered,
        describe(framing),
    )
    if on_framing is not None:
        on_framing(framing)
    if "facecam" not in framing.kinds:
        # No part shows the facecam (none found, or seen too briefly to keep a part), so the
        # clip renders as a crop, whatever the detection said.
        if framing.full_camera:
            on = "the streamer" if framing.follow is None else "the people in it"
            warn(
                f"{detection.message}; rendering center_crop on {on} instead of stacked",
                _NOTE_STREAMER_CAMERA if framing.follow is None else framing.notice or "",
                effective="center_crop",
                kind="full_camera",
            )
        else:
            warn(
                f"no facecam detected: {detection.message}; rendering center_crop instead of "
                "stacked",
                framing.notice or _NOTE_CENTER,
                effective="center_crop",
            )
    elif framing.facecam_source == "estimated" and framing.remembered is None:
        # A box estimated around a borderless webcam is a guess the first time; once the
        # VOD's or channel's memory has confirmed it, it's no more a guess than a detection.
        warn(f"{detection.message}; using that estimate", _NOTE_ESTIMATED)
    elif framing.facecam_source == "preset" and detection.status != "found_padded":
        warn(
            f"no facecam detected: {detection.message}; using the channel's stacked_layout preset",
            _NOTE_PRESET,
        )
    if main is not None:
        layout = framing.parts[0].layout
        if isinstance(layout, StackedLayout):
            return _with_override(layout, main)
        return CenterCrop(crop=main)
    return framing.layout(spec.interval)


def _with_override(facecam: StackedLayout, main: FixedRegion | None) -> StackedLayout:
    """`facecam` with a gameplay crop override shown where the user put it (#260)."""
    if main is None:
        return facecam
    return replace(
        facecam,
        gameplay=main,
        avoid_facecam=False,
        gameplay_focus=None,
        facecam_fraction=DEFAULT_FACECAM_FRACTION,
    )


def _detected_facecam(
    spec: ClipSpec,
    name: FacecamLayoutName,
    detector: FacecamDetector,
    on_warning: Callable[[LayoutWarning], None] | None,
    frame_size: FrameSize | None,
) -> StackedLayout | None:
    """The facecam from detection, else the fallback preset; None renders without a facecam.

    A detected overlay (``found``) beats the preset. A box estimated around a borderless
    webcam (``found_padded``) loses to it when the face's center is inside the preset's facecam
    region, and wins (with a warning) when the face is elsewhere. A full-screen camera renders
    without a facecam (``center_crop`` for ``stacked``, ``fit`` for ``screenshare``) even with
    a preset. Any error while detecting (FFmpeg, OpenCV missing or failing, the file vanishing)
    is logged and treated as no detection.

    Raises:
        NoFacecamConfiguredError: Detection is off and there is no fallback preset.
    """
    fallback = _FALLBACKS[name]

    def warn(
        message: str,
        note: str,
        *,
        failed: bool = False,
        effective: EffectiveLayout = name,
        kind: LayoutWarningKind = "fallback",
    ) -> None:
        log.warning("%s export source=%s: %s", name, spec.source, message)
        if on_warning is not None:
            on_warning(
                LayoutWarning(
                    message,
                    detection_failed=failed,
                    effective_layout=effective,
                    note=note,
                    kind=kind,
                )
            )

    if not spec.detect_facecam:
        if spec.stacked_fallback is not None:
            return spec.stacked_fallback
        raise _no_facecam_error(name)
    preset = spec.stacked_fallback
    instead = f"rendering {fallback.layout} instead of {name}"
    try:
        detection = detector(spec.source, spec.interval)
    except Exception as exc:  # detection is best effort; it must never fail the render
        log.warning("facecam detection failed source=%s", spec.source, exc_info=True)
        reason = f"facecam detection failed ({type(exc).__name__}: {exc})"
        if preset is not None:
            warn(
                f"{reason}; using the channel's stacked_layout preset",
                _NOTE_DETECTION_FAILED_PRESET,
                failed=True,
            )
            return preset
        warn(
            f"{reason}; {instead}",
            fallback.detection_failed,
            failed=True,
            effective=fallback.layout,
        )
        return None
    facecam, source = choose_facecam(detection, preset, frame_size=frame_size)
    if source == "detected":
        return facecam
    if source == "estimated":
        if preset is not None:
            message = (
                f"{detection.message}; the face isn't in the channel's stacked_layout preset, "
                "so using that estimate"
            )
        else:
            message = f"{detection.message}; using that estimate"
        warn(message, _NOTE_ESTIMATED)
        return facecam
    if source == "preset" and detection.status == "found_padded":
        return facecam  # the estimated face is inside the preset: as good as a detection
    reason = f"no facecam detected: {detection.message}"
    if source == "preset":
        warn(f"{reason}; using the channel's stacked_layout preset", _NOTE_PRESET)
        return facecam
    if detection.status == "full_camera":
        warn(
            f"{reason}; {instead}",
            fallback.full_camera,
            effective=fallback.layout,
            kind="full_camera",
        )
    else:
        warn(f"{reason}; {instead}", fallback.no_facecam, effective=fallback.layout)
    return None


# What the person exporting sees when a facecam layout fell back (#218); one short sentence each.
_NOTE_CENTER: Final = "No facecam found in this part of the stream, so this clip is a center crop."
_NOTE_FULL_CAMERA: Final = (
    "The camera fills the screen in this part of the stream, so this clip is a center crop."
)
_NOTE_FIT: Final = (
    "No facecam found in this part of the stream, so this clip shows the whole frame."
)
_NOTE_FULL_CAMERA_FIT: Final = (
    "The camera fills the screen in this part of the stream, so this clip shows the whole frame."
)
_NOTE_PRESET: Final = (
    "No facecam found in this part of the stream, so this clip uses the channel's saved "
    "facecam position."
)
_NOTE_STREAMER_CAMERA: Final = (
    "The streamer's camera fills the screen in this clip, so it's framed on them."
)
_NOTE_ESTIMATED: Final = (
    "Facecam position estimated from the streamer's face, since the webcam has no clear border."
)
_NOTE_DETECTION_FAILED_PRESET: Final = (
    "Facecam detection didn't work on this clip, so it uses the channel's saved facecam position."
)
_NOTE_DETECTION_FAILED_CENTER: Final = (
    "Facecam detection didn't work on this clip, so it's a center crop."
)
_NOTE_DETECTION_FAILED_FIT: Final = (
    "Facecam detection didn't work on this clip, so it shows the whole frame."
)


@dataclass(frozen=True, slots=True)
class _Fallback:
    """What a facecam layout renders without a facecam, and the notes that say why."""

    layout: EffectiveLayout
    no_facecam: str
    full_camera: str
    detection_failed: str


_FALLBACKS: Final[dict[FacecamLayoutName, _Fallback]] = {
    "stacked": _Fallback(
        "center_crop", _NOTE_CENTER, _NOTE_FULL_CAMERA, _NOTE_DETECTION_FAILED_CENTER
    ),
    "screenshare": _Fallback("fit", _NOTE_FIT, _NOTE_FULL_CAMERA_FIT, _NOTE_DETECTION_FAILED_FIT),
}


def _face_in(face: tuple[float, float, float, float] | None, region: FixedRegion) -> bool:
    """Whether the center of `face` (normalized) lies inside `region`."""
    if face is None:
        return False
    cx, cy = face[0] + face[2] / 2, face[1] + face[3] / 2
    return region.x <= cx <= region.x + region.width and region.y <= cy <= region.y + region.height


def _in_frame(region: Rect, frame_size: FrameSize | None = None) -> Rect | None:
    """The part of a normalized `region` inside the frame; None if nothing (or NaN) is.

    When the region reaches past the frame's edge and `frame_size` gives the frame's size, a
    part under `MIN_CROP_PX` on a side is None too: no pane can show such a sliver.
    """
    if not all(math.isfinite(v) for v in region):
        return None
    x, y, width, height = region
    left, top = min(max(x, 0.0), 1.0), min(max(y, 0.0), 1.0)
    right, bottom = min(max(x + width, 0.0), 1.0), min(max(y + height, 0.0), 1.0)
    if right <= left or bottom <= top:
        return None
    part = (left, top, right - left, bottom - top)
    clamped = x < 0 or y < 0 or x + width > 1 or y + height > 1
    if clamped and frame_size is not None:
        size = frame_size()
        if size is not None and not covers_min_crop(part, *size):
            return None
    return part


def _stacked_from_detection(
    region: Rect, face: Rect | None, preset: StackedLayout | None
) -> StackedLayout:
    """The detected facecam `region` over the preset's gameplay region and pane split, if any.

    The detected face goes with it, so the top pane is trimmed around the face.
    """
    return stacked_layout_from_region(
        region,
        gameplay_region=None if preset is None else _region_tuple(preset),
        facecam_fraction=DEFAULT_FACECAM_FRACTION if preset is None else preset.facecam_fraction,
        face=face,
    )


def _region_tuple(layout: StackedLayout) -> tuple[float, float, float, float]:
    g = layout.gameplay
    return (g.x, g.y, g.width, g.height)


def _resolve_layout(
    spec: ClipSpec,
    *,
    region: tuple[float, float, float, float] | None,
    facecam_region: tuple[float, float, float, float] | None,
    stacked_layout: StackedLayout | None,
    detector: FacecamDetector | None,
    on_warning: Callable[[LayoutWarning], None] | None,
    frame_size: FrameSize | None = None,
    runner: Runner | None = None,
    cache: FacecamCache | None = None,
    on_framing: Callable[[ClipFraming], None] | None = None,
    learn: bool = True,
) -> Layout:
    """The `Layout` `spec` renders with: its name, regions, detection and crop overrides.

    `detector` None frames ``stacked`` part by part with the facecam memory (`frame_clip`)
    and finds ``screenshare``'s facecam with the memory too; a `detector` is used as is for
    the whole clip (#191). Detection saves to the memory only with `learn` and
    `spec.remember_facecam`.
    """
    learn = learn and spec.remember_facecam
    # Checked whichever layout uses them, so a bad override is never silently dropped.
    main = None if spec.crop is None else crop_override(spec.crop, what="crop")
    cam = (
        None if spec.facecam_crop is None else crop_override(spec.facecam_crop, what="facecam_crop")
    )
    name = spec.layout
    if name == "center_crop" or (name == "configured_region" and main is not None):
        # A crop replaces the configured region, which is only a default 9:16 area.
        return CenterCrop(crop=main)
    if name not in ("stacked", "screenshare"):
        return layout_named(name, region)
    explicit = spec.stacked_layout or stacked_layout
    if cam is not None:
        facecam: StackedLayout | None = StackedLayout(facecam=cam)
    elif explicit is not None:
        facecam = explicit
    elif facecam_region is not None:
        facecam = stacked_layout_from_region(facecam_region)
    elif detector is None and name == "stacked":
        return _framed_stacked(
            spec,
            main=main,
            frame_size=frame_size,
            runner=runner,
            cache=cache,
            on_warning=on_warning,
            on_framing=on_framing,
            learn=learn,
        )
    else:
        whole: FacecamDetector = detector or (
            lambda source, interval: detect_facecam(
                source,
                interval,
                cache=cache,
                runner=runner,
                video_id=spec.video_id,
                channel=spec.channel,
                learn=learn,
            )
        )
        facecam = _detected_facecam(spec, name, whole, on_warning, frame_size)
    if name == "screenshare":
        return FitLayout() if facecam is None else _screenshare(facecam, crop=main)
    if facecam is None:
        return CenterCrop(crop=main)
    if main is not None:
        # Shown where the user put it, not moved off the facecam.
        facecam = replace(facecam, gameplay=main, avoid_facecam=False)
    if cam is not None or main is not None:
        # The editor previews overrides with the default split, so render them with it too.
        facecam = replace(facecam, facecam_fraction=DEFAULT_FACECAM_FRACTION)
    return facecam


# Frame sizes probed, by file (path, size, modification time), so resolving the layout of a
# clip whose detection comes from the cache costs no FFprobe run (#313). Most recent last.
_MAX_FRAME_SIZES: Final = 256
_FRAME_SIZES: "OrderedDict[tuple[str, int, int], tuple[int, int]]" = OrderedDict()
_FRAME_SIZES_LOCK = threading.Lock()


def _frame_size_of(source: Path, runner: Runner | None) -> FrameSize:
    """A `FrameSize` that probes `source` when first asked; None if it can't be read.

    A size read once is kept per file (`_FRAME_SIZES`); a replaced or edited file is probed
    again. A file that can't be read isn't kept, so it's tried again next time.
    """

    def frame_size() -> tuple[int, int] | None:
        try:
            stat = source.stat()
            key = (str(source.resolve()), stat.st_size, stat.st_mtime_ns)
        except OSError:
            return None  # the export itself reports a missing source
        with _FRAME_SIZES_LOCK:
            known = _FRAME_SIZES.get(key)
            if known is not None:
                _FRAME_SIZES.move_to_end(key)
                return known
        try:
            video = probe(source, runner=runner).video_streams[0]
        except (FFmpegError, OSError, IndexError):
            return None  # the export itself reports an unreadable source
        size = (video.width, video.height)
        with _FRAME_SIZES_LOCK:
            _FRAME_SIZES[key] = size
            while len(_FRAME_SIZES) > _MAX_FRAME_SIZES:
                _FRAME_SIZES.popitem(last=False)
        return size

    return frame_size


# How far two layouts of one clip may differ and still render the same clip to a viewer
# (`layouts_close`, #313): every region coordinate (x, y, width, height, a face, a focus) within
# this share of the frame, 19 px across a 1920 px source and 11 px down a 1080 px one...
LAYOUT_REGION_TOLERANCE: Final = 0.01
# ...except the facecam box, whose every edge may move by this share of the box's own width or
# height. The box is scaled up to fill the 1080 px wide facecam pane (a quarter of a 1920 px
# frame becomes about 2.2 times larger), so what a viewer sees is the edge's move relative to
# the box: 8 % lets the remembered box settle by the 1-2 % of the frame the #313 review saw on
# most clips of a VOD (a sliver of the webcam's margin, in a clip that is watched on its own),
# while a box that grows to show the whole webcam (a tight guess around the face replaced by
# the overlay's borders: a quarter of the box or more) still renders again.
FACECAM_BOX_TOLERANCE: Final = 0.08
# ...and every part boundary within this many seconds (a part's framing starts or ends at most
# half a second earlier or later, against samples about 2.5 s apart).
LAYOUT_TIME_TOLERANCE: Final = 0.5
_TIME_FIELDS: Final = frozenset({"start_s", "end_s"})
# A focus left at None is the centre of the frame (`CenterCrop.focus`, `StackedLayout`).
_FOCUS_FIELDS: Final = frozenset({"focus", "gameplay_focus"})


def layout_signature(layout: object) -> object:
    """`layout` as JSON-ready nested data, with each dataclass's type, for `layouts_close`.

    Layouts are frozen dataclasses of numbers, strings, tuples and other layouts, so this
    keeps everything a render reads from them. Floats are rounded to 5 decimals.
    """
    if dataclasses.is_dataclass(layout) and not isinstance(layout, type):
        signature: dict[str, object] = {"type": type(layout).__name__}
        for item in dataclasses.fields(layout):
            signature[item.name] = layout_signature(getattr(layout, item.name))
        return signature
    if isinstance(layout, tuple | list):
        return [layout_signature(value) for value in layout]
    if isinstance(layout, float):
        return round(layout, 5)
    return layout


def _is_box(value: object) -> TypeGuard[dict[str, object]]:
    return isinstance(value, dict) and all(
        isinstance(value.get(k), int | float) and not isinstance(value.get(k), bool)
        for k in ("x", "y", "width", "height")
    )


def _boxes_close(a: dict[str, object], b: dict[str, object], floor: float) -> bool:
    """Whether two facecam boxes (`layout_signature`s of a `FixedRegion`) look the same.

    Every edge within `FACECAM_BOX_TOLERANCE` of the box's own size (at least `floor` of the
    frame), and every other field (the region's kind, its fit) equal.
    """
    edges = ("x", "y", "width", "height")
    if {k: v for k, v in a.items() if k not in edges} != {
        k: v for k, v in b.items() if k not in edges
    }:
        return False
    ax, ay, aw, ah = (float(cast(float, a[k])) for k in edges)
    bx, by, bw, bh = (float(cast(float, b[k])) for k in edges)
    across = max(floor, FACECAM_BOX_TOLERANCE * max(aw, bw)) + 1e-9
    down = max(floor, FACECAM_BOX_TOLERANCE * max(ah, bh)) + 1e-9
    return (
        abs(ax - bx) <= across
        and abs((ax + aw) - (bx + bw)) <= across
        and abs(ay - by) <= down
        and abs((ay + ah) - (by + bh)) <= down
    )


def layouts_close(
    a: object,
    b: object,
    *,
    region_tolerance: float = LAYOUT_REGION_TOLERANCE,
    time_tolerance: float = LAYOUT_TIME_TOLERANCE,
) -> bool:
    """Whether two `layout_signature`s would render the same clip to a viewer (#313).

    The same kinds of layout and parts, in the same order, with every region coordinate within
    `region_tolerance` of the frame and every part boundary within `time_tolerance` seconds;
    everything else (a pane split's flags, a fit mode, a missing face) must be equal. A shift
    under a hundredth of the frame isn't a change. The facecam box is measured against its own
    size (`FACECAM_BOX_TOLERANCE`): it fills the facecam pane, so that is what a viewer sees.
    """

    def close(x: object, y: object, field: str | None) -> bool:
        if field == "facecam" and _is_box(x) and _is_box(y):
            return _boxes_close(x, y, region_tolerance)
        if field in _FOCUS_FIELDS:
            x = 0.5 if x is None else x
            y = 0.5 if y is None else y
        if isinstance(x, dict) and isinstance(y, dict):
            return x.keys() == y.keys() and all(close(x[k], y[k], str(k)) for k in x)
        if isinstance(x, list) and isinstance(y, list):
            return len(x) == len(y) and all(close(i, j, field) for i, j in zip(x, y, strict=True))
        if isinstance(x, bool) or isinstance(y, bool):
            return x == y
        if isinstance(x, int | float) and isinstance(y, int | float):
            limit = time_tolerance if field in _TIME_FIELDS else region_tolerance
            return abs(float(x) - float(y)) <= limit + 1e-9
        return x == y

    return close(a, b, None)


def resolve_layout(
    spec: ClipSpec,
    *,
    region: tuple[float, float, float, float] | None = None,
    facecam_region: tuple[float, float, float, float] | None = None,
    stacked_layout: StackedLayout | None = None,
    runner: Runner | None = None,
    facecam_detector: FacecamDetector | None = None,
    facecam_cache: FacecamCache | None = None,
    on_warning: Callable[[LayoutWarning], None] | None = None,
    on_framing: Callable[[ClipFraming], None] | None = None,
    learn: bool = True,
) -> Layout:
    """The `Layout` `render_clip` would encode `spec` with now, without rendering (#313).

    The same steps and arguments as `render_clip`: detection (cached, with the facecam
    memory), the channel preset, the crop overrides. `layout_fingerprint` of it equals that of
    a render's `ExportResult.layout` exactly when the render would frame the clip the same way,
    so a caller can reuse a finished render while it still matches (or compare the two with
    `layouts_close`). Detection that raises is treated as `render_clip` treats it (a fallback
    and a warning), never raised. With `learn` off it only reads the facecam memory: a question
    about a render must not change what renders are framed with.

    Raises:
        NoRegionConfiguredError, NoFacecamConfiguredError, InvalidLayoutError: As for
            `render_clip`.
    """
    return _resolve_layout(
        spec,
        region=region,
        facecam_region=facecam_region,
        stacked_layout=stacked_layout,
        detector=facecam_detector,
        on_warning=on_warning,
        frame_size=_frame_size_of(spec.source, runner),
        runner=runner,
        cache=facecam_cache,
        on_framing=on_framing,
        learn=learn,
    )


def render_clip(
    spec: ClipSpec,
    *,
    region: tuple[float, float, float, float] | None = None,
    facecam_region: tuple[float, float, float, float] | None = None,
    stacked_layout: StackedLayout | None = None,
    transcriber: Transcriber | None = None,
    on_stage: Callable[[Stage], None] | None = None,
    max_duration_s: float = MAX_CLIP_DURATION_S,
    settings: EncodeSettings | None = None,
    runner: Runner | None = None,
    facecam_detector: FacecamDetector | None = None,
    on_warning: Callable[[LayoutWarning], None] | None = None,
    on_framing: Callable[[ClipFraming], None] | None = None,
    facecam_cache: FacecamCache | None = None,
    on_caption_lines: Callable[[Sequence[CaptionLine]], None] | None = None,
    on_fraction: Callable[[float], None] | None = None,
) -> ExportResult:
    """Render `spec` as a 1080x1920 H.264/AAC MP4 covering exactly its interval.

    Args:
        spec: What to render.
        region: ``Settings.export_region``, for the ``configured_region`` layout.
        facecam_region: ``Settings.export_facecam_region``, for the ``stacked`` (#68) and
            ``screenshare`` layouts.
        stacked_layout: An explicit `StackedLayout` for ``stacked`` (and its facecam for
            ``screenshare``), used as is.
        transcriber: For captions; defaults to faster-whisper with the configured model.
        on_stage: Called with ``transcribing`` when transcription starts (captions only) and
            ``rendering`` when cutting and encoding starts.
        max_duration_s: The longest interval allowed.
        settings: Encoder settings.
        runner: Executes FFmpeg and FFprobe.
        facecam_detector: Finds the facecam for the whole clip for ``stacked`` and
            ``screenshare`` (#191). None (the default) uses `detect_facecam` with the facecam
            memory and frames ``stacked`` part by part (#301, `frame_clip`).
        on_warning: Called with a `LayoutWarning` when ``stacked`` or ``screenshare`` uses an
            estimated facecam box or falls back to the channel preset or to rendering without
            a facecam, when the whole clip is the streamer's camera (``kind="full_camera"``),
            or when detection failed; the warning is also logged.
        on_framing: Called with the `ClipFraming` a ``stacked`` render framed with `frame_clip`
            uses (#301): its parts, the facecam and whether it was remembered.
        facecam_cache: Where `detect_facecam` keeps detections; defaults to the process-wide
            cache.
        on_caption_lines: With captions, called with the lines burned in (clip time), as
            for `export_clip_with_captions` (#349). Not called without captions.
        on_fraction: Called with the share of the ``rendering`` stage done, as for `export_clip`.

    Raises:
        UnknownCaptionStyleError: `spec.caption_style` isn't a known caption style.
        ClipTooLongError: The interval is longer than `max_duration_s`.
        SourceMissingError: `spec.source` isn't a file.
        InsufficientDiskSpaceError: The drive holding `spec.output` hasn't room for the clip.
        NoRegionConfiguredError: ``configured_region`` without a region.
        InvalidLayoutError: A crop override is out of the frame, too small or not finite, or
            a pane would show less than `MIN_CROP_PX` of the source.
        IntervalOutsideMediaError: The media doesn't cover the interval to within one frame.
        CaptioningError: Captions were asked for and failed (nothing is written).
        ExportError, FFmpegError: As raised by `export_clip`.
    """
    interval = spec.interval
    caption_style = caption_style_named(spec.caption_style)
    if interval.duration_s > max_duration_s:
        raise ClipTooLongError(
            f"clips can be at most {max_duration_s:g} s long; this one is {interval.duration_s:g} s"
        )
    if not spec.source.is_file():
        raise SourceMissingError(f"video file not found: {spec.source}")
    check_export_space(spec.output, interval.duration_s)

    layout = resolve_layout(
        spec,
        region=region,
        facecam_region=facecam_region,
        stacked_layout=stacked_layout,
        runner=runner,
        facecam_detector=facecam_detector,
        facecam_cache=facecam_cache,
        on_warning=on_warning,
        on_framing=on_framing,
    )
    request = ExportRequest(spec.source, interval, spec.output, layout, overwrite=spec.overwrite)
    tolerance_s = 1.0 / (settings or EncodeSettings()).frame_rate

    def report(stage: Stage) -> None:
        if on_stage is not None:
            on_stage(stage)

    def check_exact(actual: Interval) -> None:
        if (
            abs(actual.start_s - interval.start_s) > tolerance_s
            or abs(actual.end_s - interval.end_s) > tolerance_s
        ):
            raise IntervalOutsideMediaError(
                f"the video covers only {actual.start_s:.3f}-{actual.end_s:.3f} s of the "
                f"requested {interval.start_s:.3f}-{interval.end_s:.3f} s"
            )

    log.info(
        "render clip source=%s start_s=%.3f end_s=%.3f layout=%s crop=%s facecam_crop=%s "
        "captions=%s caption_options=%s",
        spec.source,
        interval.start_s,
        interval.end_s,
        spec.layout,
        spec.crop,
        spec.facecam_crop,
        spec.captions,
        spec.caption_options if spec.captions else None,
    )
    if not spec.captions:

        def exact_only(actual: Interval, plan: object) -> Sequence[str]:
            del plan
            check_exact(actual)
            return ()

        report("rendering")
        return export_clip(
            request,
            settings=settings,
            filters_for_cut=exact_only,
            runner=runner,
            on_fraction=on_fraction,
        )

    return export_clip_with_captions(
        request,
        transcriber=transcriber,
        settings=settings,
        runner=runner,
        check_cut=check_exact,
        on_stage=report,
        caption_style=caption_style,
        caption_options=spec.caption_options,
        on_caption_lines=on_caption_lines,
        on_fraction=on_fraction,
    )
