"""Burn word-timed captions into exported clips (docs/architecture/overview.md § 4.6, step 4).

`export_clip_with_captions` exports a clip like `autoclipper.export.encode.export_clip` and burns
in captions of what is said in it:

1. Once the export has planned the clip's actual interval, the clip's audio is cut to a 16 kHz
   mono WAV (through the shared FFmpeg runner) and transcribed with word timestamps by a
   `Transcriber`. The default, `FasterWhisperTranscriber`, runs faster-whisper on the CPU; the
   model size comes from ``AUTOCLIPPER_WHISPER_MODEL``. faster-whisper is an optional install
   (``uv sync --extra captions``); tests pass a fake transcriber.
2. `group_words` groups the words into short lines sized for a 1080x1920 frame: at most
   `MAX_LINE_CHARS` characters and `MAX_LINE_WORDS` words, broken at pauses, each shown from its
   first word's start to its last word's end.
3. `ass_subtitles` writes the lines as an ASS file in one of the `CAPTION_STYLES` (#261), and
   FFmpeg's ``subtitles`` filter (libass) burns it in:

   - ``classic`` (the default): bold white text with a black outline in the lower third.
   - ``bold``: larger uppercase text with a heavy outline; the word being spoken is yellow.
   - ``karaoke``: each word lights up green as it's spoken and stays lit for the line.
   - ``boxed``: white text on a rounded, translucent dark box.
   - ``minimal``: smaller regular-weight text, a little lower in the frame, with a soft dark
     halo.

   Every style uses Arial, the font captions have always asked for. Windows and macOS ship
   it. On Linux, fontconfig maps it to the metric-compatible Liberation Sans or Arimo only
   when one is installed (``fonts-liberation``, docs/development/setup.md); otherwise it
   falls back to a wider font such as DejaVu Sans. The word-timed looks (``bold``,
   ``karaoke``) follow each line's word timestamps.

   Each style sits at its own height above the frame's bottom, except on the ``screenshare``
   layout (#260), whose enlarged facecam fills the lower part of the frame: there every style
   is centered on the seam between the frame on top and the facecam below
   (`caption_center_y`), so it covers neither the middle of the screen nor the face.

Times are seconds from the clip's start. A clip without speech is exported without captions.
"""

import contextlib
import functools
import importlib
import importlib.util
import logging
import math
import re
import tempfile
import threading
import wave
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Final, Literal, Protocol, cast

import numpy as np
import numpy.typing as npt

from autoclipper.config import get_settings
from autoclipper.export.cut import Interval
from autoclipper.export.encode import EncodeSettings, ExportRequest, ExportResult, export_clip
from autoclipper.export.errors import ExportError
from autoclipper.export.reframe import (
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    AnyReframePlan,
    Layout,
    ScreenShareLayout,
    StackedReframePlan,
)
from autoclipper.export.text_width import bold_text_width
from autoclipper.export.timeline import timeline_window
from autoclipper.ffmpeg import (
    TIMELINE_AUDIO_FILTER,
    TIMELINE_OPTIONS,
    FFmpegError,
    Runner,
    ffmpeg_command,
    probe,
    run_command,
)
from autoclipper.schemas import CAPTION_STYLES, CaptionStyle

log = logging.getLogger(__name__)

MAX_LINE_CHARS: Final = 24
MAX_LINE_WORDS: Final = 5
# A pause this long ends a line; a line never stays on screen longer than MAX_LINE_S.
PAUSE_S: Final = 0.6
MAX_LINE_S: Final = 3.0
# A line stays up until the next one if the gap is shorter than this, so captions don't flicker.
HOLD_S: Final = 0.3
SAMPLE_RATE_HZ: Final = 16_000

DEFAULT_MODEL: Final = "base"

# The export stages a captioned export goes through (api-contract.md § 6.3).
type Stage = Literal["transcribing", "rendering"]

# `CaptionStyle` and `CAPTION_STYLES` (every style the renderer draws, in the order a picker
# shows them) come from the API contract (api-contract.md § 6.6), so the two can't drift.
DEFAULT_CAPTION_STYLE: Final[CaptionStyle] = "classic"
"""The style when none is given: today's look, so older clients see no change."""


class CaptioningError(ExportError):
    """Transcription failed, or faster-whisper isn't installed (api-contract.md § 6.3)."""


class UnknownCaptionStyleError(ExportError, ValueError):
    """A caption style that isn't one of `CAPTION_STYLES`."""


def caption_style_named(name: str | None) -> CaptionStyle:
    """The `CaptionStyle` called `name`; None means `DEFAULT_CAPTION_STYLE`.

    Raises:
        UnknownCaptionStyleError: `name` isn't one of `CAPTION_STYLES`.
    """
    if name is None:
        return DEFAULT_CAPTION_STYLE
    if name not in CAPTION_STYLES:
        raise UnknownCaptionStyleError(
            f"unknown caption style {name!r}; choose one of {', '.join(CAPTION_STYLES)}"
        )
    return cast(CaptionStyle, name)


@dataclass(frozen=True, slots=True)
class Word:
    """A spoken word, in seconds from the start of the audio it was transcribed from."""

    text: str
    start_s: float
    end_s: float


@dataclass(frozen=True, slots=True)
class CaptionLine:
    """One caption on screen, in seconds from the clip's start.

    `words` are the timed words the line was grouped from (`group_words`), used by the
    word-timed styles; a line without them is drawn as plain text in any style.
    """

    text: str
    start_s: float
    end_s: float
    words: tuple[Word, ...] = ()


class Transcriber(Protocol):
    """Turns a 16 kHz mono WAV into words with timestamps."""

    def __call__(self, wav: Path, /) -> Sequence[Word]:
        """The words spoken in `wav`, in seconds from its start."""
        ...


class TranscriptWordCache(Protocol):
    """Read-only lookup for cached word timings covering a clip interval (#64)."""

    def get_clip_words(self, start_s: float, end_s: float) -> Sequence[Word] | None:
        """Return clip-relative words for ``[start_s, end_s]`` if cached, else None."""
        ...


@dataclass
class FasterWhisperTranscriber:
    """faster-whisper on the CPU (int8), with word timestamps and voice-activity filtering.

    The model is loaded on first use and kept, so one instance can caption many clips. Calls
    from several threads (concurrent render workers, #243) share the one model: the load is
    guarded by a lock, and CTranslate2 serializes concurrent calls to it.

    Args:
        model_size: A faster-whisper model name such as ``base`` or ``small``.
    """

    model_size: str = DEFAULT_MODEL
    _model: object = field(default=None, init=False, repr=False)
    _load_lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False, compare=False
    )

    def __call__(self, wav: Path, /) -> list[Word]:
        """Transcribe `wav`.

        Raises:
            CaptioningError: faster-whisper isn't installed, or the model or transcription
                failed.
        """
        model = self._load()
        try:
            # Any: faster-whisper ships no type information.
            # The samples, not the path: faster-whisper's own decoder (PyAV) breaks across PyAV
            # versions, and the WAV is already 16 kHz mono.
            segments, _ = model.transcribe(  # type: ignore[attr-defined]
                read_wav(wav), word_timestamps=True, vad_filter=True, beam_size=1
            )
            words = [
                Word(w.word.strip(), float(w.start), float(w.end))
                for segment in segments
                for w in (segment.words or ())
                if w.word.strip()
            ]
        except Exception as exc:  # faster-whisper raises plain RuntimeErrors and more
            raise CaptioningError(f"transcription failed: {exc}") from exc
        return words

    def _load(self) -> object:
        with self._load_lock:  # two workers captioning at once load the model once
            return self._load_locked()

    def _load_locked(self) -> object:
        if self._model is None:
            try:
                module = importlib.import_module("faster_whisper")
            except ImportError as exc:
                raise CaptioningError(
                    "captions need faster-whisper; install it with `uv sync --extra captions`"
                ) from exc
            try:
                self._model = module.WhisperModel(
                    self.model_size, device="cpu", compute_type="int8"
                )
            except Exception as exc:  # model download or load failure
                raise CaptioningError(
                    f"can't load the faster-whisper model {self.model_size!r}: {exc}"
                ) from exc
        return self._model


def read_wav(path: Path) -> "npt.NDArray[np.float32]":
    """The samples of a 16 kHz mono 16-bit WAV as float32 in [-1, 1].

    Raises:
        CaptioningError: The file isn't 16 kHz mono 16-bit PCM.
    """
    with wave.open(str(path), "rb") as reader:
        if (reader.getframerate(), reader.getnchannels(), reader.getsampwidth()) != (
            SAMPLE_RATE_HZ,
            1,
            2,
        ):
            raise CaptioningError(f"{path} isn't a 16 kHz mono 16-bit WAV")
        data = reader.readframes(reader.getnframes())
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


def group_words(
    words: Sequence[Word],
    *,
    max_chars: int = MAX_LINE_CHARS,
    max_words: int = MAX_LINE_WORDS,
    pause_s: float = PAUSE_S,
    max_line_s: float = MAX_LINE_S,
) -> list[CaptionLine]:
    """Group words into short caption lines, in time order.

    A line ends before a word that would make it longer than `max_chars` characters or
    `max_words` words, that starts `pause_s` or more after the previous word, or that would keep
    the line up longer than `max_line_s`. A line lasts from its first word's start to its last
    word's end, extended up to the next line when the gap is under `HOLD_S`. Words with a
    non-finite or reversed time are skipped.
    """
    clean = sorted(
        (
            w
            for w in words
            if w.text.strip()
            and math.isfinite(w.start_s)
            and math.isfinite(w.end_s)
            and w.end_s >= w.start_s >= 0
        ),
        key=lambda w: (w.start_s, w.end_s),
    )
    groups: list[list[Word]] = []
    for word in clean:
        if groups:
            line = groups[-1]
            text = " ".join(w.text.strip() for w in [*line, word])
            if (
                len(text) <= max_chars
                and len(line) < max_words
                and word.start_s - line[-1].end_s < pause_s
                and word.end_s - line[0].start_s <= max_line_s
            ):
                line.append(word)
                continue
        groups.append([word])
    lines = [
        CaptionLine(
            " ".join(w.text.strip() for w in g),
            g[0].start_s,
            max(g[-1].end_s, g[0].start_s + 0.2),
            tuple(g),
        )
        for g in groups
    ]
    for i in range(len(lines) - 1):
        gap = lines[i + 1].start_s - lines[i].end_s
        if 0 < gap < HOLD_S:
            lines[i] = replace(lines[i], end_s=lines[i + 1].start_s)
        elif gap < 0:  # overlapping word times: end where the next line starts
            lines[i] = replace(lines[i], end_s=max(lines[i].start_s + 0.05, lines[i + 1].start_s))
    return lines


def _centis(seconds: float) -> int:
    return max(0, round(seconds * 100))


def _ass_time(seconds: float) -> str:
    h, rest = divmod(_centis(seconds), 360_000)
    m, rest = divmod(rest, 6000)
    s, cs = divmod(rest, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def _ass_text(text: str) -> str:
    # ASS treats braces as override blocks and backslashes as escapes.
    return re.sub(r"[{}\\]", "", text).replace("\n", " ")


@dataclass(frozen=True, slots=True)
class _Look:
    r"""One caption style's ASS ``Default`` style.

    Sizes are frame pixels at the vertical clip's 1920 px height and scale with the frame
    height. Colours are ASS ``&HAABBGGRR`` (alpha 00 is opaque).

    Attributes:
        blur: A ``\blur`` at the start of every event. With an outline, libass blurs only the
            outline and shadow, so the text stays sharp in a soft halo.
        fixed_borders: Keep the outline, shadow and side margins at these values whatever the
            frame (``classic`` only, so its output stays exactly as before #261).
    """

    font_size: float
    bold: bool
    primary: str
    secondary: str
    outline_colour: str
    back_colour: str
    outline: float
    shadow: float
    margin_v: float
    margin_h: float = 80
    upper: bool = False
    blur: float = 0
    fixed_borders: bool = False


_WHITE: Final = "&H00FFFFFF"
_BLACK: Final = "&H00000000"
_LOOKS: Final[dict[CaptionStyle, _Look]] = {
    "classic": _Look(84, True, _WHITE, _WHITE, _BLACK, "&H64000000", 7, 2, 460, fixed_borders=True),
    "bold": _Look(100, True, _WHITE, _WHITE, _BLACK, "&H80000000", 10, 3, 460, upper=True),
    # Lit words take the primary colour (green #4ADE80); words still to come, the secondary.
    "karaoke": _Look(88, True, "&H0080DE4A", _WHITE, _BLACK, "&H64000000", 6, 2, 460),
    "boxed": _Look(72, True, _WHITE, _WHITE, _BLACK, _BLACK, 0, 0, 460),
    # A 50 % black outline, blurred into a halo, keeps the light text readable on bright video;
    # 370 px up keeps it above most of the platforms' bottom overlays, still lower than the rest.
    "minimal": _Look(64, False, _WHITE, _WHITE, "&H80000000", "&H66000000", 3, 2, 370, blur=3),
}
# ``bold``: the word being spoken (inline colour, &HBBGGRR&): yellow #FFE600.
_ACTIVE_WORD_COLOUR: Final = "&H00E6FF&"
# ``boxed``: the box, as fractions of the font size, and its colour (#141414, 85 % opaque).
_BOX_PAD_X: Final = 0.45
_BOX_PAD_Y: Final = 0.22
_BOX_RADIUS: Final = 0.32
_BOX_COLOUR: Final = "&H141414&"
_BOX_ALPHA: Final = "&H26&"
# The box is sized for text this much wider than Arial's widths, so a wider fallback font
# (Linux without Liberation Sans or Arimo) still leaves padding inside it.
_BOX_SLACK: Final = 0.08
# The circle's cubic Bezier constant, for the box's rounded corners.
_KAPPA: Final = 0.5523


def _num(value: float) -> str:
    return f"{round(value, 1):g}"


def _dialogue(start_cs: int, end_cs: int, text: str, *, layer: int = 0) -> str:
    return (
        f"Dialogue: {layer},{_ass_time(start_cs / 100)},{_ass_time(end_cs / 100)},Default,,0,0,0,,"
        f"{text}"
    )


def _word_texts(line: CaptionLine, *, upper: bool) -> list[tuple[str, float]]:
    """The line's words as ASS-safe text with their start times; empty if it has none."""
    words: list[tuple[str, float]] = []
    for word in line.words:
        text = _ass_text(word.text).strip()
        if text:
            words.append((text.upper() if upper else text, word.start_s))
    return words


def _word_offsets(starts: Sequence[float], start_cs: int, end_cs: int) -> list[int]:
    """Each word's start in centiseconds from the line's start, in order, inside the line."""
    offsets: list[int] = []
    for start_s in starts:
        offset = min(max(_centis(start_s) - start_cs, 0), end_cs - start_cs)
        offsets.append(max(offset, offsets[-1]) if offsets else offset)
    return offsets


def _plain_text(line: CaptionLine, look: _Look) -> str:
    text = _ass_text(line.text)
    return text.upper() if look.upper else text


def _shrink_to_fit(text: str, font_size: int, outline: float, max_width: float) -> str:
    r"""A ``\fscx``/``\fscy`` override that shrinks `text`'s widest word to fit `max_width`.

    The word fits with its outline on both sides. The override is empty if it already fits.
    libass wraps a line between words but never inside one, so a word wider than the frame
    (a long shout like "NOOOOOOOOOOOOOOO") would run off its edges. The scale is conservative
    whether or not libass scales the outline with the text.
    """
    widest = max((bold_text_width(word, font_size) for word in text.split()), default=0.0)
    if widest <= 0 or widest + 2 * outline <= max_width:
        return ""
    percent = math.floor(1000 * max(max_width - 2 * outline, 1.0) / widest) / 10
    return f"\\fscx{_num(percent)}\\fscy{_num(percent)}"


def _active_word_events(line: CaptionLine, look: _Look, lead: str, position: str = "") -> list[str]:
    """``bold``: one event per word, from its start to the next word's, with it highlighted.

    `lead` holds override tags for the start of every event (and after each reset);
    `position`, tags that place the event, only at its start.
    """
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    opening = f"{{{position}{lead}}}" if position or lead else ""
    words = _word_texts(line, upper=look.upper)
    if not words:
        return [_dialogue(start_cs, end_cs, opening + _plain_text(line, look))]
    offsets = _word_offsets([start for _, start in words], start_cs, end_cs)
    # The first word is lit from the line's start, and the last stays lit to its end.
    bounds = [start_cs, *(start_cs + o for o in offsets[1:]), end_cs]
    events: list[str] = []
    for i in range(len(words)):
        if bounds[i + 1] <= bounds[i]:  # a word spoken within the same centisecond
            continue
        # \r resets every override to the style's, so the lead is set again after it.
        text = " ".join(
            f"{{\\1c{_ACTIVE_WORD_COLOUR}}}{word}{{\\r{lead}}}" if j == i else word
            for j, (word, _) in enumerate(words)
        )
        events.append(_dialogue(bounds[i], bounds[i + 1], opening + text))
    return events


def _karaoke_events(line: CaptionLine, look: _Look, lead: str, position: str = "") -> list[str]:
    r"""``karaoke``: one event whose ``\k`` tags light each word at its start time.

    `lead` and `position` hold override tags for the start of the event.
    """
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    opening = f"{{{position}{lead}}}" if position or lead else ""
    words = _word_texts(line, upper=look.upper)
    if not words:
        return [_dialogue(start_cs, end_cs, opening + _plain_text(line, look))]
    offsets = _word_offsets([start for _, start in words], start_cs, end_cs)
    # A \k syllable turns from the secondary to the primary colour when it starts; each starts
    # where the previous one's duration ends, so the durations are the gaps between starts.
    parts = [f"{{\\k{offsets[0]}}}"] if offsets[0] > 0 else []
    for i, (word, _) in enumerate(words):
        last = i == len(words) - 1
        duration = (end_cs - start_cs if last else offsets[i + 1]) - offsets[i]
        parts.append(f"{{\\k{duration}}}{word}{'' if last else ' '}")
    return [_dialogue(start_cs, end_cs, opening + "".join(parts))]


def _rows(text: str, font_size: float, max_width: float) -> list[str]:
    """`text` on one row, or split into the two rows whose wider one is narrowest."""
    words = text.split()
    if len(words) < 2 or bold_text_width(text, font_size) <= max_width:
        return [text]
    splits = [(" ".join(words[:i]), " ".join(words[i:])) for i in range(1, len(words))]
    return list(min(splits, key=lambda rows: max(bold_text_width(row, font_size) for row in rows)))


def _rounded_rect(width: float, height: float, radius: float) -> str:
    r"""An ASS drawing (``\p1`` units) of a `width` x `height` box with rounded corners."""
    w, h = round(width), round(height)
    r = round(min(radius, w / 2, h / 2))
    c = round(r * (1 - _KAPPA))  # from a corner's end to its control point, along the edge
    return (
        f"m {r} 0 l {w - r} 0 b {w - c} 0 {w} {c} {w} {r} "
        f"l {w} {h - r} b {w} {h - c} {w - c} {h} {w - r} {h} "
        f"l {r} {h} b {c} {h} 0 {h - c} 0 {h - r} "
        f"l 0 {r} b 0 {c} {c} 0 {r} 0"
    )


def _boxed_events(
    line: CaptionLine,
    font_size: int,
    margin_v: int,
    margin_h: int,
    play_res: tuple[int, int],
    center_y: int | None = None,
) -> list[str]:
    """``boxed``: a rounded box (layer 0) sized to the text, and the text on it (layer 1).

    The text is laid out here rather than by libass, so the box fits it: one row, or two
    balanced rows when one would be too wide, shrunk to fit when even those are. The box
    leaves `_BOX_SLACK` of extra room for a font wider than Arial. Its bottom sits `margin_v`
    above the frame's bottom, like the other styles' text, or its middle on `center_y`.
    """
    width, height = play_res
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    pad_x, pad_y = _BOX_PAD_X * font_size, _BOX_PAD_Y * font_size
    # The widest text (in Arial's widths) whose box, slack included, fits between the margins.
    max_text_width = max(1.0, width - 2 * margin_h - 2 * pad_x) / (1 + _BOX_SLACK)
    rows = _rows(_ass_text(line.text), font_size, max_text_width)
    text_width = max(bold_text_width(row, font_size) for row in rows)
    scale = min(1.0, max_text_width / text_width) if text_width > 0 else 1.0
    box_width = text_width * scale * (1 + _BOX_SLACK) + 2 * pad_x
    box_height = len(rows) * font_size * scale + 2 * pad_y
    x = round(width / 2)
    y = round(height - margin_v - box_height / 2) if center_y is None else center_y
    shrink = "" if scale == 1.0 else f"\\fscx{_num(scale * 100)}\\fscy{_num(scale * 100)}"
    box = (
        f"{{\\an5\\pos({x},{y})\\bord0\\shad0\\1c{_BOX_COLOUR}\\1a{_BOX_ALPHA}\\p1}}"
        f"{_rounded_rect(box_width, box_height, _BOX_RADIUS * font_size)}"
    )
    text = f"{{\\an5\\pos({x},{y})\\q2{shrink}}}" + "\\N".join(rows)
    return [
        _dialogue(start_cs, end_cs, box, layer=0),
        _dialogue(start_cs, end_cs, text, layer=1),
    ]


def ass_subtitles(
    lines: Sequence[CaptionLine],
    *,
    play_res: tuple[int, int] = (OUTPUT_WIDTH, OUTPUT_HEIGHT),
    style: CaptionStyle = DEFAULT_CAPTION_STYLE,
    center_y: int | None = None,
) -> str:
    """An ASS document showing `lines` on one frame in `style` (module docs).

    `play_res` is the frame the ASS coordinates are written for: the vertical clip's
    1080x1920 by default, or the highlights video's 1920x1080. Font sizes and margins scale
    with the frame height, so every style suits either.

    `center_y` is the row a layout wants its captions on (`caption_center_y`): each caption
    is then centered on that row, still between the side margins, instead of sitting its
    style's margin above the bottom. None, as on every layout but ``screenshare``, writes
    exactly the document captions had before the option existed.

    Raises:
        UnknownCaptionStyleError: `style` isn't one of `CAPTION_STYLES`.
    """
    name = caption_style_named(style)
    look = _LOOKS[name]
    width, height = play_res

    def scaled(size: float) -> float:
        # Multiply before dividing, as captions always have, so ``classic`` rounds exactly as
        # it did before #261 at every frame height.
        return size * height / OUTPUT_HEIGHT

    def border(size: float) -> float:
        return size if look.fixed_borders else scaled(size)

    font_size = max(16, round(scaled(look.font_size)))
    margin_v = max(10, round(scaled(look.margin_v)))
    margin_h = round(border(look.margin_h))
    outline, shadow = border(look.outline), border(look.shadow)
    blur = f"\\blur{_num(border(look.blur))}" if look.blur else ""
    # Centered on the row; libass still wraps a positioned line between the side margins.
    position = "" if center_y is None else f"\\an5\\pos({round(width / 2)},{center_y})"
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,{font_size},{look.primary},{look.secondary},{look.outline_colour},{look.back_colour},{-1 if look.bold else 0},0,0,0,100,100,0,0,1,{_num(outline)},{_num(shadow)},2,{margin_h},{margin_h},{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""  # noqa: E501 - ASS format lines can't be wrapped
    events: list[str] = []
    for line in lines:
        if line.end_s <= line.start_s:
            continue
        if name == "boxed":
            events.extend(_boxed_events(line, font_size, margin_v, margin_h, play_res, center_y))
        elif name in ("bold", "karaoke"):
            # The big word-timed looks shrink a line whose widest word wouldn't fit.
            shrink = _shrink_to_fit(
                _plain_text(line, look), font_size, outline, width - 2 * margin_h
            )
            lead = blur + shrink
            if name == "bold":
                events.extend(_active_word_events(line, look, lead, position))
            else:
                events.extend(_karaoke_events(line, look, lead, position))
        else:
            opening = f"{{{position}{blur}}}" if position or blur else ""
            events.append(
                _dialogue(
                    _centis(line.start_s), _centis(line.end_s), opening + _plain_text(line, look)
                )
            )
    return header + "\n".join(events) + ("\n" if events else "")


def caption_center_y(layout: Layout, plan: AnyReframePlan) -> int | None:
    """The output row a layout's captions are centered on, or None for their usual place.

    ``screenshare`` (#260) fills the lower part of the frame with the enlarged facecam, where
    the captions would cover the face, so they go on the seam between the frame on top and
    the facecam below: the top pane's height, 608 px for a 16:9 source. Every other layout
    keeps each style's own height above the frame's bottom.
    """
    if isinstance(layout, ScreenShareLayout) and isinstance(plan, StackedReframePlan):
        return plan.top.output_height
    return None


def subtitles_filter(ass_path: Path) -> str:
    r"""The FFmpeg filter that burns `ass_path` in, with the path escaped for a filter graph.

    FFmpeg unescapes a filter's options twice: once as the option value (special: ``\ ' :``)
    and once as part of the filter graph (special: ``\ ' [ ] , ;``). The path is escaped for
    both, so a temp directory under a name like ``O'Brien`` or a drive letter (``C:``) works.
    Forward slashes work on Windows too.
    """
    path = ass_path.resolve().as_posix()
    value = "".join(f"\\{c}" if c in "\\':" else c for c in path)
    escaped = "".join(f"\\{c}" if c in "\\'[],;" else c for c in value)
    return f"subtitles=filename={escaped}"


def extract_audio(
    source: Path, interval: Interval, wav: Path, *, runner: Runner | None = None
) -> Path:
    """Cut `interval` of `source`'s first audio stream to a 16 kHz mono 16-bit WAV.

    The WAV keeps the clip's timeline, as the rendered clip and the analysis audio do: gaps in
    the audio's timestamps, and audio missing at the start, become silence, and a source whose
    timestamps restart is read on the corrected timeline (`autoclipper.export.timeline`). So a
    word at second t of the WAV is spoken at second t of the clip.
    """
    with timeline_window(source, interval, runner=runner) as window:
        local = window.local(interval)
        command = ffmpeg_command(
            "-y",
            *TIMELINE_OPTIONS,
            *("-ss", f"{local.start_s:.6f}", "-t", f"{local.duration_s:.6f}"),
            *("-i", window.path, "-map", "0:a:0", "-vn"),
            *("-af", TIMELINE_AUDIO_FILTER),
            *("-ac", "1", "-ar", str(SAMPLE_RATE_HZ), "-c:a", "pcm_s16le", wav),
        )
        run_command(command, timeout_s=max(60.0, 4 * interval.duration_s), runner=runner)
    return wav


def _auto_transcript_cache(source: Path, model_size: str) -> TranscriptWordCache | None:
    """Find a matching transcript cache under the configured data dir, if present."""
    try:
        data_dir = get_settings().data_dir
    except Exception:
        return None
    if not (data_dir / "interim" / "transcripts").is_dir():
        return None
    from autoclipper.features.transcript_cache import find_cache_for_media

    try:
        return find_cache_for_media(data_dir, source, model_name=model_size)
    except OSError:
        return None


def caption_lines_for(
    source: Path,
    interval: Interval,
    transcriber: Transcriber,
    work_dir: Path,
    *,
    has_audio: bool = True,
    runner: Runner | None = None,
    transcript_cache: TranscriptWordCache | None = None,
) -> list[CaptionLine]:
    """Transcribe `interval` of `source` and group it into caption lines (clip time).

    Reuses word timings from `transcript_cache` (or a matching cache under ``data_dir`` when
    using `FasterWhisperTranscriber`) whenever a cached span covers `interval`, skipping a
    second audio extraction and transcription.
    """
    if not has_audio:
        return []
    cached: Sequence[Word] | None = None
    cache = transcript_cache
    if cache is None and isinstance(transcriber, FasterWhisperTranscriber):
        cache = _auto_transcript_cache(source, transcriber.model_size)
    if cache is not None:
        cached = cache.get_clip_words(interval.start_s, interval.end_s)
    if cached is not None:
        log.info(
            "captions transcript cache hit source=%s start_s=%.3f end_s=%.3f words=%d",
            source,
            interval.start_s,
            interval.end_s,
            len(cached),
        )
        words = [w for w in cached if w.start_s < interval.duration_s]
    else:
        try:
            wav = extract_audio(source, interval, work_dir / "clip.wav", runner=runner)
        except FFmpegError as exc:
            raise CaptioningError(
                f"could not extract the clip's audio for captions: {exc}"
            ) from exc
        words = [
            w for w in transcriber(wav) if w.start_s < interval.duration_s
        ]  # nothing past the clip's end
    lines = group_words(words)
    return [replace(line, end_s=min(line.end_s, interval.duration_s)) for line in lines]


_TRANSCRIBERS: dict[str, FasterWhisperTranscriber] = {}
_TRANSCRIBERS_LOCK = threading.Lock()


def transcriber_for(model_size: str) -> FasterWhisperTranscriber:
    """One shared `FasterWhisperTranscriber` per model size, so the model loads once per process.

    Thread-safe: render workers asking at the same time (#243) get the same instance, so they
    never load two copies of the model.
    """
    with _TRANSCRIBERS_LOCK:
        transcriber = _TRANSCRIBERS.get(model_size)
        if transcriber is None:
            transcriber = _TRANSCRIBERS[model_size] = FasterWhisperTranscriber(model_size)
        return transcriber


@functools.cache
def ffmpeg_supports_subtitles() -> bool:
    """Whether the installed FFmpeg build includes the libass ``subtitles`` filter."""
    try:
        result = run_command(ffmpeg_command("-hide_banner", "-filters"), timeout_s=10.0)
    except FFmpegError:
        return False
    stdout = result.stdout.decode("utf-8", errors="replace")
    # Match the filter-name column (e.g. " .. subtitles         V->V ..."), not descriptions.
    return re.search(r"^\s*[A-Z.]{2,}\s+subtitles\s+", stdout, re.MULTILINE) is not None


def captions_available() -> bool:
    """Whether burned-in captions can run (``faster-whisper`` and FFmpeg ``subtitles`` filter)."""
    return importlib.util.find_spec("faster_whisper") is not None and ffmpeg_supports_subtitles()


def export_clip_with_captions(
    request: ExportRequest,
    *,
    transcriber: Transcriber | None = None,
    settings: EncodeSettings | None = None,
    runner: Runner | None = None,
    has_audio: Callable[[Path], bool] | None = None,
    check_cut: Callable[[Interval], None] | None = None,
    on_stage: Callable[[Stage], None] | None = None,
    transcript_cache: TranscriptWordCache | None = None,
    caption_style: CaptionStyle = DEFAULT_CAPTION_STYLE,
) -> ExportResult:
    """Export `request` with burned-in captions of its speech.

    Args:
        request: As for `export_clip`.
        transcriber: Defaults to the shared faster-whisper transcriber for the model set with
            ``AUTOCLIPPER_WHISPER_MODEL`` (`transcriber_for`).
        settings: Encoder settings.
        runner: Executes FFmpeg and FFprobe.
        has_audio: Whether the source has an audio stream; defaults to probing it. A source
            without audio is exported without captions.
        check_cut: Called with the planned (actual) interval before anything is transcribed;
            it may raise to stop the export.
        on_stage: Called with ``transcribing`` before transcription and ``rendering`` after it.
        transcript_cache: Optional transcript cache checked before extracting audio or running
            `transcriber` (#64).
        caption_style: How the captions look (`CAPTION_STYLES`).

    Raises:
        UnknownCaptionStyleError: `caption_style` isn't one of `CAPTION_STYLES`; raised before
            any work.
        CaptioningError: The audio couldn't be extracted or transcribed; nothing is written
            (the contract never delivers an uncaptioned file when captions were asked for).
        The exceptions of `export_clip`.
    """
    style = caption_style_named(caption_style)
    transcribe = (
        transcriber if transcriber is not None else transcriber_for(get_settings().whisper_model)
    )
    audio = (
        has_audio(request.source)
        if has_audio is not None
        else bool(probe(request.source, runner=runner).audio_streams)
    )
    with tempfile.TemporaryDirectory(prefix="autoclipper-captions-") as temp:
        work = Path(temp)

        def filters(actual: Interval, plan: AnyReframePlan) -> list[str]:
            if check_cut is not None:
                check_cut(actual)
            if on_stage is not None:
                on_stage("transcribing")
            lines = caption_lines_for(
                request.source,
                actual,
                transcriber=transcribe,
                work_dir=work,
                has_audio=audio,
                runner=runner,
                transcript_cache=transcript_cache,
            )
            if on_stage is not None:
                on_stage("rendering")
            log.info("captions lines=%d start_s=%.3f style=%s", len(lines), actual.start_s, style)
            if not lines:
                return []
            ass = work / "captions.ass"
            document = ass_subtitles(
                lines, style=style, center_y=caption_center_y(request.layout, plan)
            )
            ass.write_text(document, encoding="utf-8")
            return [subtitles_filter(ass)]

        result = export_clip(request, settings=settings, filters_for_cut=filters, runner=runner)
        with contextlib.suppress(OSError):  # TemporaryDirectory removes the rest
            (work / "clip.wav").unlink(missing_ok=True)
    return result
