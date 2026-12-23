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

4. `CaptionOptions` (#305) change a style's colours and where it sits. Each option left unset
   keeps the style's own look, so no options (or ``CaptionOptions()``) write exactly the
   document the style writes on its own:

   - ``text_color``: the text; in ``karaoke``, the words not spoken yet.
   - ``stroke_color``: the outline around the text; ``minimal``'s soft halo keeps its 50 %
     transparency and blur. ``boxed`` has no outline on its own: with a stroke colour its
     text gets a thin one (`BOXED_STROKE_PX`), on the same dark box.
   - ``highlight_color``: the lit word: ``bold``'s word being spoken (yellow on its own) and
     ``karaoke``'s spoken words (green on its own). ``classic``, ``boxed`` and ``minimal``
     light no word on their own; with a highlight colour they light the word being spoken in
     it, as ``bold`` does.
   - ``placement``: ``top`` or ``center`` of the frame, the same height for every style
     (`PLACEMENT_TOP_PX`, the middle), and on the split layouts moved just clear of the seam
     between the panes (`caption_seam`). Unset keeps each style's own place. (A ``bottom``
     placement, the height four of the five styles already sit at, was dropped in #353.)
   - ``placement_y``: a vertical position as a share of the frame's height (0 is the top, 1
     the bottom): the caption block is centred there, kept inside the frame. It applies to
     any style when ``placement`` is unset (the highlights video defaults to near the
     bottom with `center_y`).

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
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Final, Literal, Protocol, cast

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
    TimedReframePlan,
)
from autoclipper.export.text_width import bold_text_width
from autoclipper.export.timeline import timeline_window
from autoclipper.ffmpeg import (
    FFMPEG,
    TIMELINE_AUDIO_FILTER,
    TIMELINE_OPTIONS,
    FFmpegError,
    Runner,
    ffmpeg_command,
    find_program,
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
# A second language at least this likely is worth trying when the first one's text is no good.
MIN_LANGUAGE_PROBABILITY: Final = 0.05
# Whisper's own limits for text it got wrong: it repeats itself, or the model doubts it.
MAX_COMPRESSION_RATIO: Final = 2.4
MIN_AVG_LOGPROB: Final = -1.0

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


class InvalidCaptionOptionError(ExportError, ValueError):
    """A caption option (`CaptionOptions`) with a value it can't take.

    Attributes:
        field: The option's name: ``text_color``, ``stroke_color``, ``highlight_color``,
            ``placement`` or ``placement_y``.
    """

    def __init__(self, field: str, message: str) -> None:
        super().__init__(message)
        self.field = field


type CaptionPlacement = Literal["top", "center"]
CAPTION_PLACEMENTS: Final[tuple[CaptionPlacement, ...]] = ("top", "center")
"""Where `CaptionOptions.placement` can put captions, in the order a picker shows them."""

# The ``top`` placement, in frame pixels at the vertical clip's 1920 px height; like the styles'
# sizes it scales with the frame height. It keeps the captions' top edge below the platforms'
# top bar (about the top 150-250 px).
PLACEMENT_TOP_PX: Final = 300
"""``top``: the captions' top edge this far below the frame's top."""
SEAM_CLEARANCE_PX: Final = 24
"""The least room between a placed caption (its outline included) and a split layout's seam."""

_COLOUR_FIELDS: Final = ("text_color", "stroke_color", "highlight_color")
_HEX_COLOUR: Final = re.compile(r"#[0-9A-Fa-f]{6}")


@dataclass(frozen=True, slots=True)
class CaptionOptions:
    """How a caption style is coloured and placed (#305; module docs, step 4).

    Every field is None for the style's own look, so ``CaptionOptions()`` renders exactly
    what the style renders on its own. Colours are ``#RRGGBB``, in either case; they are kept
    in upper case, so two spellings of one colour are equal.

    Attributes:
        text_color: The text; in ``karaoke``, the words not spoken yet.
        stroke_color: The outline around the text (``minimal``: its soft halo, still 50 %
            transparent). ``boxed``, which has no outline on its own, gets a thin one
            (`BOXED_STROKE_PX`) around its text, on the same dark box.
        highlight_color: ``bold``'s word being spoken and ``karaoke``'s spoken words.
            ``classic``, ``boxed`` and ``minimal`` light the word being spoken in it.
        placement: ``top`` or ``center`` of the frame, the same for every style and clear of
            a split layout's seam; None keeps the style's own place. It wins over
            ``placement_y`` when both are set.
        placement_y: The vertical centre of the caption block as a share of the frame's
            height from the top (0 to 1), kept inside the frame; None keeps the style's own
            place (or ``center_y``). Used only when ``placement`` is None.

    Raises:
        InvalidCaptionOptionError: A colour isn't ``#RRGGBB``, or the placement isn't one of
            `CAPTION_PLACEMENTS`, or ``placement_y`` isn't a number from 0 to 1; its `field`
            names the option.
    """

    text_color: str | None = None
    stroke_color: str | None = None
    highlight_color: str | None = None
    placement: CaptionPlacement | None = None
    placement_y: float | None = None

    def __post_init__(self) -> None:
        for name in _COLOUR_FIELDS:
            value: object = getattr(self, name)
            if value is None:
                continue
            if not isinstance(value, str) or _HEX_COLOUR.fullmatch(value) is None:
                raise InvalidCaptionOptionError(
                    name, f"{name} must be a colour like #22C55E (#RRGGBB), got {value!r}"
                )
            object.__setattr__(self, name, value.upper())
        placement: object = self.placement
        if placement is not None and placement not in CAPTION_PLACEMENTS:
            raise InvalidCaptionOptionError(
                "placement",
                f"placement must be one of {', '.join(CAPTION_PLACEMENTS)}, got {placement!r}",
            )
        placement_y: object = self.placement_y
        if placement_y is not None:
            if (
                isinstance(placement_y, bool)
                or not isinstance(placement_y, int | float)
                or not math.isfinite(placement_y)
                or not 0.0 <= placement_y <= 1.0
            ):
                raise InvalidCaptionOptionError(
                    "placement_y",
                    f"placement_y must be a number from 0 to 1, got {placement_y!r}",
                )
            object.__setattr__(self, "placement_y", float(placement_y))


NO_CAPTION_OPTIONS: Final = CaptionOptions()
"""Every option unset: each style's own look."""


@dataclass(frozen=True, slots=True)
class CaptionSeam:
    """The row between a split layout's two panes, which placed captions keep clear of.

    Attributes:
        y: The output row where the top pane ends and the bottom one starts.
        facecam_below: The facecam is the bottom pane (``screenshare``), not the top one
            (``stacked``). A ``center`` caption as near one side of the seam as the other goes
            to the side away from the face.
    """

    y: int
    facecam_below: bool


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

    The language is guessed from each clip's speech. The small models get accents wrong (British
    English as Welsh, for a whole video) and then write nonsense in the wrong language, so when
    a second language is likely too, the text decides between them (`_transcribe`).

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
            # The samples, not the path: faster-whisper's own decoder (PyAV) breaks across PyAV
            # versions, and the WAV is already 16 kHz mono.
            words = [
                Word(w.word.strip(), float(w.start), float(w.end))
                for segment in self._transcribe(model, read_wav(wav))
                for w in (segment.words or ())
                if w.word.strip()
            ]
        except Exception as exc:  # faster-whisper raises plain RuntimeErrors and more
            raise CaptioningError(f"transcription failed: {exc}") from exc
        return words

    def _transcribe(
        self,
        model: Any,  # noqa: ANN401 - faster-whisper ships no type information.
        samples: "npt.NDArray[np.float32]",
    ) -> Iterable[Any]:
        """The segments of `samples`, in the likeliest language whose text reads properly."""

        def attempt(language: str) -> list[Any]:
            # One pass, without the retries that make text in the wrong language take 30 s.
            return list(run(language=language, temperature=0.0)[0])

        run = functools.partial(
            model.transcribe, samples, word_timestamps=True, vad_filter=True, beam_size=1
        )
        # Only the language is known so far: the segments are transcribed as they are read.
        segments, info = run()
        second = _second_language(info)
        if second is None:
            return segments
        language, tried = info.language, attempt(info.language)
        if _rejected_share(tried) > 0.5:
            again = attempt(second)
            if _rejected_share(again) <= 0.5:
                log.info("captions language=%s instead of %s", second, language)
                language, tried = second, again
        # With nothing rejected, a normal run would only write the same text again.
        return run(language=language)[0] if _rejected_share(tried) else tried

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


def _second_language(info: Any) -> str | None:  # noqa: ANN401 - faster-whisper has no types.
    """The next likeliest language of a clip, or None when the first one is the only real option."""
    likely = [
        language
        for language, probability in getattr(info, "all_language_probs", None) or ()
        if probability >= MIN_LANGUAGE_PROBABILITY and language != info.language
    ]
    return likely[0] if likely else None


def _rejected_share(segments: Sequence[Any]) -> float:
    """How much of the transcribed time (0 to 1) has text Whisper itself counts as wrong."""
    total = sum(s.end - s.start for s in segments)
    rejected = sum(
        s.end - s.start
        for s in segments
        if s.compression_ratio > MAX_COMPRESSION_RATIO or s.avg_logprob < MIN_AVG_LOGPROB
    )
    return rejected / total if total > 0 else 0.0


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
BOXED_STROKE_PX: Final = 4
"""``boxed`` with a stroke colour: the outline around its text, inside the box's padding."""
# The circle's cubic Bezier constant, for the box's rounded corners.
_KAPPA: Final = 0.5523


def _num(value: float) -> str:
    return f"{round(value, 1):g}"


def _style_colour(hex_colour: str, alpha: str = "00") -> str:
    """``#RRGGBB`` as an ASS style colour, ``&HAABBGGRR``."""
    red, green, blue = hex_colour[1:3], hex_colour[3:5], hex_colour[5:7]
    return f"&H{alpha}{blue}{green}{red}".upper()


def _inline_colour(hex_colour: str) -> str:
    r"""``#RRGGBB`` as an ASS override colour (``\1c``), ``&HBBGGRR&``."""
    return f"&H{_style_colour(hex_colour)[4:]}&"


def _coloured(look: _Look, name: CaptionStyle, options: CaptionOptions) -> _Look:
    """`look` with the options' text, stroke and (``karaoke``) highlight colours.

    Every colour keeps the look's own transparency. ``karaoke`` draws the words still to come
    in the secondary colour and the spoken ones in the primary, so the text colour is its
    secondary and the highlight its primary. ``boxed`` has no outline on its own, so with a
    stroke colour its text gets a `BOXED_STROKE_PX` one. The other styles' highlight is an
    override (`_active_word_events`).
    """
    primary, secondary, outline = look.primary, look.secondary, look.outline_colour
    if options.text_color is not None:
        secondary = _style_colour(options.text_color, look.secondary[2:4])
        if name != "karaoke":
            primary = _style_colour(options.text_color, look.primary[2:4])
    if options.highlight_color is not None and name == "karaoke":
        primary = _style_colour(options.highlight_color, look.primary[2:4])
    width = look.outline
    if options.stroke_color is not None:
        outline = _style_colour(options.stroke_color, look.outline_colour[2:4])
        if name == "boxed":
            width = BOXED_STROKE_PX
    return replace(
        look, primary=primary, secondary=secondary, outline_colour=outline, outline=width
    )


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


def _fit_percent(text: str, font_size: float, outline: float, max_width: float) -> float | None:
    """The scale, in percent, that fits `text`'s widest word in `max_width`; None if it fits.

    The word fits with its outline on both sides. libass wraps a line between words but never
    inside one, so a word wider than the frame (a long shout like "NOOOOOOOOOOOOOOO") would run
    off its edges. The scale is conservative whether or not libass scales the outline with the
    text.
    """
    widest = max((bold_text_width(word, font_size) for word in text.split()), default=0.0)
    if widest <= 0 or widest + 2 * outline <= max_width:
        return None
    return math.floor(1000 * max(max_width - 2 * outline, 1.0) / widest) / 10


def _active_word_spans(line: CaptionLine, starts: Sequence[float]) -> list[tuple[int, int, int]]:
    """When each word is the one being spoken: ``(start_cs, end_cs, index)``, in order.

    A word is lit from its start to the next word's; the first from the line's start and the
    last to its end. A word spoken within the same centisecond as the next gets no span.
    """
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    offsets = _word_offsets(starts, start_cs, end_cs)
    bounds = [start_cs, *(start_cs + o for o in offsets[1:]), end_cs]
    return [(bounds[i], bounds[i + 1], i) for i in range(len(starts)) if bounds[i + 1] > bounds[i]]


def _lit(words: Sequence[str], index: int, colour: str, lead: str) -> list[str]:
    r"""`words` with the one at `index` in `colour`; ``\r`` resets it, so `lead` is set again."""
    return [
        f"{{\\1c{colour}}}{word}{{\\r{lead}}}" if j == index else word
        for j, word in enumerate(words)
    ]


def _active_word_events(
    line: CaptionLine,
    look: _Look,
    lead: str,
    position: str = "",
    colour: str = _ACTIVE_WORD_COLOUR,
) -> list[str]:
    """One event per word, from its start to the next word's, with it lit in `colour`.

    ``bold`` always draws its lines this way, and ``classic`` and ``minimal`` do with a
    highlight colour. `lead` holds override tags for the start of every event (and after each
    reset); `position`, tags that place the event, only at its start.
    """
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    opening = f"{{{position}{lead}}}" if position or lead else ""
    words = _word_texts(line, upper=look.upper)
    if not words:
        return [_dialogue(start_cs, end_cs, opening + _plain_text(line, look))]
    texts = [word for word, _ in words]
    return [
        _dialogue(span_start, span_end, opening + " ".join(_lit(texts, i, colour, lead)))
        for span_start, span_end, i in _active_word_spans(line, [start for _, start in words])
    ]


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


@dataclass(frozen=True, slots=True)
class _Box:
    """``boxed``: one line's rows of text, their scale and the box around them."""

    rows: list[str]
    scale: float
    width: float
    height: float


def _box(line: CaptionLine, font_size: int, margin_h: int, frame_width: int) -> _Box:
    """Lay `line` out for ``boxed``: one row, or two balanced rows, shrunk if still too wide.

    The box leaves `_BOX_SLACK` of extra room for a font wider than Arial.
    """
    pad_x, pad_y = _BOX_PAD_X * font_size, _BOX_PAD_Y * font_size
    # The widest text (in Arial's widths) whose box, slack included, fits between the margins.
    max_text_width = max(1.0, frame_width - 2 * margin_h - 2 * pad_x) / (1 + _BOX_SLACK)
    rows = _rows(_ass_text(line.text), font_size, max_text_width)
    text_width = max(bold_text_width(row, font_size) for row in rows)
    scale = min(1.0, max_text_width / text_width) if text_width > 0 else 1.0
    return _Box(
        rows,
        scale,
        text_width * scale * (1 + _BOX_SLACK) + 2 * pad_x,
        len(rows) * font_size * scale + 2 * pad_y,
    )


@dataclass(frozen=True, slots=True)
class _Anchor:
    r"""Where every event of a document is placed: ``\an<alignment>\pos(<middle>,<y>)``.

    `alignment` is the numpad one: 8 puts the caption's top on row `y`, 5 its middle.
    """

    alignment: Literal[5, 8]
    y: int

    def box_center_y(self, box_height: float) -> int:
        """The row the middle of a ``boxed`` box this high sits on."""
        if self.alignment == 8:
            return round(self.y + box_height / 2)
        return self.y


def _boxed_events(
    line: CaptionLine,
    font_size: int,
    margin_v: int,
    margin_h: int,
    play_res: tuple[int, int],
    anchor: _Anchor | None = None,
    *,
    active_colour: str | None = None,
) -> list[str]:
    """``boxed``: a rounded box (layer 0) sized to the text, and the text on it (layer 1).

    The text is laid out here rather than by libass, so the box fits it (`_box`). The box's
    bottom sits `margin_v` above the frame's bottom, like the other styles' text, or it is
    placed at `anchor`. With `active_colour` (a highlight colour), the text is one event per
    word with the word being spoken in that colour, over the one box.
    """
    width, height = play_res
    start_cs, end_cs = _centis(line.start_s), _centis(line.end_s)
    box = _box(line, font_size, margin_h, width)
    x = round(width / 2)
    y = (
        round(height - margin_v - box.height / 2)
        if anchor is None
        else anchor.box_center_y(box.height)
    )
    shrink = (
        "" if box.scale == 1.0 else f"\\fscx{_num(box.scale * 100)}\\fscy{_num(box.scale * 100)}"
    )
    shape = (
        f"{{\\an5\\pos({x},{y})\\bord0\\shad0\\1c{_BOX_COLOUR}\\1a{_BOX_ALPHA}\\p1}}"
        f"{_rounded_rect(box.width, box.height, _BOX_RADIUS * font_size)}"
    )
    opening = f"{{\\an5\\pos({x},{y})\\q2{shrink}}}"
    events = [_dialogue(start_cs, end_cs, shape, layer=0)]
    words = _word_texts(line, upper=False)
    rows = [row.split() for row in box.rows]
    if active_colour is None or not words or sum(map(len, rows)) != len(words):
        # No highlight, no word timings, or words that don't match the laid-out text.
        events.append(_dialogue(start_cs, end_cs, opening + "\\N".join(box.rows), layer=1))
        return events
    for span_start, span_end, i in _active_word_spans(line, [start for _, start in words]):
        lit = iter(_lit([token for row in rows for token in row], i, active_colour, shrink))
        text = "\\N".join(" ".join(next(lit) for _ in row) for row in rows)
        events.append(_dialogue(span_start, span_end, opening + text, layer=1))
    return events


def _rows_needed(text: str, font_size: float, max_width: float) -> int:
    """How many rows libass wraps `text` into between margins `max_width` apart.

    libass breaks a line greedily between words, then evens the rows out without adding one,
    so the greedy count is its count. Widths are Arial Bold's, so a regular-weight style is
    counted on the safe side.
    """
    rows, current = 1, 0.0
    space = bold_text_width(" ", font_size)
    for word in text.split():
        word_width = bold_text_width(word, font_size)
        if current and current + space + word_width > max_width:
            rows, current = rows + 1, word_width
        else:
            current = current + space + word_width if current else word_width
    return rows


def _placement_anchor(
    placement: CaptionPlacement,
    *,
    block_height: float,
    border: float,
    frame_height: int,
    top_margin: int,
    clearance: float,
    seam: CaptionSeam | None,
) -> _Anchor:
    """Where a `placement` puts captions up to `block_height` high, clear of `seam`.

    `block_height` is the tallest caption's text (or box); `border` how far its outline,
    shadow and blur reach past that. ``top`` hangs the captions from `top_margin` and
    ``center`` centers them on the frame. On a split layout a caption that would come within
    `clearance` of the seam moves just clear of it: ``top`` below it, ``center`` to the nearer
    side (the side away from the facecam when both are as near). Every caption of the document
    shares the anchor, so the captions don't jump between the panes from line to line.
    """
    if placement == "top":
        alignment: Literal[5, 8] = 8
        top = float(top_margin)
    else:
        alignment = 5
        top = (frame_height - block_height) / 2
    if seam is not None:
        reach = clearance + border
        if top < seam.y + reach and top + block_height > seam.y - reach:
            above, below = seam.y - reach - block_height, seam.y + reach
            if placement == "top":
                top = below
            else:
                up, down = top - above, below - top
                top = above if up < down or (up == down and seam.facecam_below) else below
    # Inside the frame whatever the layout, outline included.
    top = min(max(top, border), max(frame_height - border - block_height, border))
    if alignment == 8:
        return _Anchor(8, round(top))
    return _Anchor(5, round(top + block_height / 2))


def _position_y_anchor(
    placement_y: float,
    *,
    block_height: float,
    border: float,
    frame_height: int,
) -> _Anchor:
    """Where ``placement_y`` puts captions: centred at that share of the frame's height.

    The block stays inside the frame, outline included: 0 is the top, 1 the bottom. A user's
    height is kept as picked, so unlike ``placement`` it isn't moved clear of a seam.
    """
    center = placement_y * frame_height
    top = min(
        max(center - block_height / 2, border),
        max(frame_height - border - block_height, border),
    )
    return _Anchor(5, round(top + block_height / 2))


def ass_subtitles(
    lines: Sequence[CaptionLine],
    *,
    play_res: tuple[int, int] = (OUTPUT_WIDTH, OUTPUT_HEIGHT),
    style: CaptionStyle = DEFAULT_CAPTION_STYLE,
    center_y: int | None = None,
    options: CaptionOptions | None = None,
    seam: CaptionSeam | None = None,
) -> str:
    """An ASS document showing `lines` on one frame in `style` (module docs).

    `play_res` is the frame the ASS coordinates are written for: the vertical clip's
    1080x1920 by default, or the highlights video's 1920x1080. Font sizes and margins scale
    with the frame height, so every style suits either.

    `center_y` is the row a layout wants its captions on by default (`caption_center_y`):
    each caption is then centered on that row, still between the side margins, instead of
    sitting its style's margin above the bottom. None, as on every layout but
    ``screenshare``, writes exactly the document captions had before the option existed.

    `options` recolour the style and place its captions (`CaptionOptions`); None, like
    ``CaptionOptions()``, writes exactly the style's own document. An explicit placement
    replaces `center_y` and keeps the captions clear of `seam`, the row between a split
    layout's panes (`caption_seam`); ``placement_y`` replaces it too, at the height picked.

    Raises:
        UnknownCaptionStyleError: `style` isn't one of `CAPTION_STYLES`.
    """
    name = caption_style_named(style)
    chosen = NO_CAPTION_OPTIONS if options is None else options
    look = _coloured(_LOOKS[name], name, chosen)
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
    drawn = [line for line in lines if line.end_s > line.start_s]
    max_width = width - 2 * margin_h

    def fit_percent(line: CaptionLine) -> float | None:
        # The big word-timed looks shrink a line whose widest word wouldn't fit.
        if name not in ("bold", "karaoke"):
            return None
        return _fit_percent(_plain_text(line, look), font_size, outline, max_width)

    def text_height(line: CaptionLine) -> float:
        if name == "boxed":
            return _box(line, font_size, margin_h, width).height
        percent = fit_percent(line)
        scale = 1.0 if percent is None else percent / 100
        return _rows_needed(_plain_text(line, look), font_size * scale, max_width) * (
            font_size * scale
        )

    anchor: _Anchor | None = None
    if chosen.placement is not None and drawn:
        anchor = _placement_anchor(
            chosen.placement,
            block_height=max(text_height(line) for line in drawn),
            border=0.0 if name == "boxed" else outline + shadow + border(look.blur),
            frame_height=height,
            top_margin=round(scaled(PLACEMENT_TOP_PX)),
            clearance=scaled(SEAM_CLEARANCE_PX),
            seam=seam,
        )
    elif chosen.placement_y is not None and drawn:
        anchor = _position_y_anchor(
            chosen.placement_y,
            block_height=max(text_height(line) for line in drawn),
            border=0.0 if name == "boxed" else outline + shadow + border(look.blur),
            frame_height=height,
        )
    elif center_y is not None:
        anchor = _Anchor(5, center_y)
    # libass still wraps a positioned line between the side margins.
    position = (
        "" if anchor is None else f"\\an{anchor.alignment}\\pos({round(width / 2)},{anchor.y})"
    )
    # The word being spoken: bold's own yellow, or the highlight colour in every style but
    # karaoke, whose highlight is its primary colour (`_coloured`).
    active: str | None = None
    if chosen.highlight_color is not None and name != "karaoke":
        active = _inline_colour(chosen.highlight_color)
    elif name == "bold":
        active = _ACTIVE_WORD_COLOUR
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
    for line in drawn:
        if name == "boxed":
            events.extend(
                _boxed_events(
                    line,
                    font_size,
                    margin_v,
                    margin_h,
                    play_res,
                    anchor,
                    active_colour=active,
                )
            )
            continue
        percent = fit_percent(line)
        shrink = "" if percent is None else f"\\fscx{_num(percent)}\\fscy{_num(percent)}"
        lead = blur + shrink
        if name == "karaoke":
            events.extend(_karaoke_events(line, look, lead, position))
        elif active is not None:
            events.extend(_active_word_events(line, look, lead, position, active))
        else:
            opening = f"{{{position}{lead}}}" if position or lead else ""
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


def caption_seam(layout: Layout, plan: AnyReframePlan) -> CaptionSeam | None:
    """The seam between a split layout's two panes, which placed captions keep clear of.

    ``stacked`` (Split facecam) has the facecam pane on top and the gameplay below it;
    ``screenshare`` the frame on top and the enlarged facecam below. Every other layout is one
    pane (``fit``'s blurred fill is the same picture, not a second pane), so None.

    A clip framed in parts (`TimedReframePlan`, #301, #313) is split only in its facecam parts,
    each the facecam stacked over the gameplay with the clip's one pane split; its other parts
    are single 9:16 crops, where a caption can sit anywhere. Captions don't move mid-clip, so
    the whole clip keeps clear of the facecam parts' seam: one position that is clear in every
    part. None when no part is split.
    """
    if isinstance(plan, StackedReframePlan):
        return CaptionSeam(
            plan.top.output_height, facecam_below=isinstance(layout, ScreenShareLayout)
        )
    if isinstance(plan, TimedReframePlan):
        # Parts are framed by `autoclipper.export.framing`: a `StackedLayout` (the facecam on
        # top) or a crop, never ``screenshare``.
        rows = sorted(
            {
                part.top.output_height
                for _, _, part in plan.parts
                if isinstance(part, StackedReframePlan)
            }
        )
        if not rows:
            return None
        if len(rows) > 1:
            # Not produced today (a clip's facecam parts share its split); keep clear of the
            # highest seam, where a top caption would otherwise land.
            log.warning("caption seam: a clip's split parts disagree on their seam rows %s", rows)
        return CaptionSeam(rows[0], facecam_below=False)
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


def ffmpeg_supports_subtitles() -> bool:
    """Whether the installed FFmpeg build includes the libass ``subtitles`` filter.

    The answer is kept per FFmpeg, and only once that FFmpeg gave one: on a first launch the app
    asks before its tools are downloaded, and captions must come on when they are.
    """
    try:
        return _lists_subtitles_filter(find_program(FFMPEG))
    except FFmpegError:
        return False


@functools.cache
def _lists_subtitles_filter(ffmpeg: Path) -> bool:
    """Ask the FFmpeg at `ffmpeg` (`find_program`'s answer, so the one `run_command` starts)."""
    result = run_command(ffmpeg_command("-hide_banner", "-filters"), timeout_s=10.0)
    stdout = result.stdout.decode("utf-8", errors="replace")
    # Match the filter-name column (e.g. " .. subtitles         V->V ..."), not descriptions.
    return re.search(r"^\s*[A-Z.]{2,}\s+subtitles\s+", stdout, re.MULTILINE) is not None


@functools.cache
def _faster_whisper_loads() -> bool:
    """Whether ``faster-whisper`` is installed and its native files load on this PC."""
    if importlib.util.find_spec("faster_whisper") is None:
        return False
    try:
        importlib.import_module("faster_whisper")
    except (ImportError, OSError) as exc:  # antivirus can block a file that is installed
        log.warning("captions are off: faster-whisper doesn't load: %s", exc)
        return False
    return True


def captions_available() -> bool:
    """Whether burned-in captions can run (``faster-whisper`` and FFmpeg ``subtitles`` filter)."""
    return _faster_whisper_loads() and ffmpeg_supports_subtitles()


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
    caption_options: CaptionOptions | None = None,
    on_caption_lines: Callable[[Sequence[CaptionLine]], None] | None = None,
    on_fraction: Callable[[float], None] | None = None,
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
        caption_options: Their colours and placement (`CaptionOptions`); None keeps the
            style's own look and place. A placement keeps clear of the layout's seam
            (`caption_seam`).
        on_caption_lines: Called with the caption lines (clip time) exactly as they are
            burned in, before encoding; an empty list when the clip has no speech or no audio.
            A caller that saves them can show the clip's own words later (#349).
        on_fraction: As for `export_clip`.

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
            if on_caption_lines is not None:
                on_caption_lines(lines)
            if on_stage is not None:
                on_stage("rendering")
            log.info(
                "captions lines=%d start_s=%.3f style=%s options=%s",
                len(lines),
                actual.start_s,
                style,
                caption_options,
            )
            if not lines:
                return []
            ass = work / "captions.ass"
            document = ass_subtitles(
                lines,
                style=style,
                center_y=caption_center_y(request.layout, plan),
                options=caption_options,
                seam=caption_seam(request.layout, plan),
            )
            ass.write_text(document, encoding="utf-8")
            return [subtitles_filter(ass)]

        result = export_clip(
            request,
            settings=settings,
            filters_for_cut=filters,
            runner=runner,
            on_fraction=on_fraction,
        )
        with contextlib.suppress(OSError):  # TemporaryDirectory removes the rest
            (work / "clip.wav").unlink(missing_ok=True)
    return result
