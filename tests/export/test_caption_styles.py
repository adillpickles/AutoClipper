"""Tests for the caption style presets (#261): the ASS each style writes, the rendered look on
generated speech media, and the ``--caption-style`` CLI flag."""

import re
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import numpy.typing as npt
import pytest
from typer.testing import CliRunner

import autoclipper.export.clip as export_clip_mod
import autoclipper.export.highlights as export_highlights_mod
import autoclipper.ffmpeg as ffmpeg_mod
from autoclipper.analysis import AnalysisResult, Candidate, ScorerInfo, VodSummary
from autoclipper.cli import CaptionStyleOption, ExitCode, app
from autoclipper.export.captions import (
    CAPTION_STYLES,
    DEFAULT_CAPTION_STYLE,
    CaptionLine,
    CaptionStyle,
    UnknownCaptionStyleError,
    Word,
    ass_subtitles,
    caption_center_y,
    caption_lines_for,
    caption_style_named,
    group_words,
)
from autoclipper.export.clip import ClipSpec, render_clip
from autoclipper.export.cut import ContextPadding, CutPlan, Interval
from autoclipper.export.encode import ExportResult
from autoclipper.export.highlights import (
    HighlightsRequest,
    HighlightsResult,
    Segment,
    render_highlights,
)
from autoclipper.export.reframe import (
    CenterCrop,
    FitLayout,
    FixedRegion,
    PixelRect,
    ReframePlan,
    ScreenShareLayout,
    StackedLayout,
    plan_reframe,
)
from autoclipper.export.text_width import bold_text_width
from autoclipper.ffmpeg import MediaInfo, VideoStream, ffmpeg_command, run_command

TIMEOUT_S = 240.0

# "no way that" spoken word by word, then a pause; clip time.
SPOKEN = (Word("no", 0.5, 0.9), Word("way", 1.0, 1.4), Word("that", 1.5, 1.9))


def styled(
    style: CaptionStyle,
    words: tuple[Word, ...] = SPOKEN,
    *,
    play_res: tuple[int, int] = (1080, 1920),
) -> str:
    return ass_subtitles(group_words(words), style=style, play_res=play_res)


def style_line(document: str) -> list[str]:
    """The ``Default`` style's fields, after the name."""
    line = next(row for row in document.splitlines() if row.startswith("Style: Default,"))
    return line.removeprefix("Style: ").split(",")


def dialogues(document: str) -> list[list[str]]:
    """Each event's ten fields (the text keeps its commas)."""
    return [
        row.removeprefix("Dialogue: ").split(",", 9)
        for row in document.splitlines()
        if row.startswith("Dialogue: ")
    ]


# --- Names -------------------------------------------------------------------------------------


def test_the_styles_are_the_five_presets_and_null_means_classic() -> None:
    assert CAPTION_STYLES == ("classic", "bold", "karaoke", "boxed", "minimal")
    assert DEFAULT_CAPTION_STYLE == "classic"
    assert caption_style_named(None) == "classic"
    assert [caption_style_named(name) for name in CAPTION_STYLES] == list(CAPTION_STYLES)
    # The CLI's choices are the renderer's.
    assert [option.value for option in CaptionStyleOption] == list(CAPTION_STYLES)


@pytest.mark.parametrize("name", ["fancy", "Classic", "", "bold "])
def test_an_unknown_style_is_rejected(name: str) -> None:
    with pytest.raises(UnknownCaptionStyleError, match="unknown caption style"):
        caption_style_named(name)
    with pytest.raises(UnknownCaptionStyleError):
        ass_subtitles([CaptionLine("hi", 0.0, 1.0)], style=name)  # type: ignore[arg-type]


def test_an_unknown_style_fails_a_render_before_any_work(tmp_path: Path) -> None:
    spec = ClipSpec(
        tmp_path / "missing.mp4",
        Interval(0.0, 1.0),
        tmp_path / "clip.mp4",
        captions=True,
        caption_style="fancy",  # type: ignore[arg-type]
    )

    with pytest.raises(UnknownCaptionStyleError):
        render_clip(spec)  # before the missing source is noticed

    request = HighlightsRequest(
        tmp_path / "missing.mp4",
        [Segment("c001", 0.0, 1.0)],
        tmp_path / "out.mp4",
        captions=True,
        caption_style="fancy",  # type: ignore[arg-type]
    )
    with pytest.raises(UnknownCaptionStyleError):
        render_highlights(request)


# --- Lines keep their words --------------------------------------------------------------------


def test_lines_keep_the_words_they_were_grouped_from() -> None:
    lines = group_words(
        (Word("one", 0.0, 0.5), Word("two", 0.55, 0.9), Word("three", 2.0, 2.4)),
        pause_s=0.5,
    )

    assert [line.words for line in lines] == [
        (Word("one", 0.0, 0.5), Word("two", 0.55, 0.9)),
        (Word("three", 2.0, 2.4),),
    ]


def test_clamping_a_line_to_the_clip_keeps_its_words(tmp_path: Path) -> None:
    class Cache:
        def get_clip_words(self, start_s: float, end_s: float) -> list[Word]:
            return [Word("late", 1.6, 2.5)]

    lines = caption_lines_for(
        tmp_path / "vod.mp4",
        Interval(10.0, 12.0),
        transcriber=lambda wav: [],
        work_dir=tmp_path,
        transcript_cache=Cache(),
    )

    assert [(line.end_s, line.words) for line in lines] == [(2.0, (Word("late", 1.6, 2.5),))]


# --- The ASS each style writes -----------------------------------------------------------------

CLASSIC_HEADER = """[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,7,2,2,80,80,460,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""  # noqa: E501 - ASS format lines can't be wrapped


def test_classic_is_the_default_and_unchanged() -> None:
    lines = group_words(SPOKEN)

    document = ass_subtitles(lines)

    assert document == ass_subtitles(lines, style="classic")
    assert document == (
        CLASSIC_HEADER + "Dialogue: 0,0:00:00.50,0:00:01.90,Default,,0,0,0,,no way that\n"
    )
    # On the 16:9 highlights frame only the font size and bottom margin scale, as before.
    wide = style_line(ass_subtitles(lines, play_res=(1920, 1080)))
    assert wide[1:3] == ["Arial", "47"]
    assert wide[15:22] == ["1", "7", "2", "2", "80", "80", "259"]


@pytest.mark.parametrize("height", [360, 528, 720, 1080, 1920, 1968, 2160, 3984])
def test_classic_scales_exactly_as_before_at_every_frame_height(height: int) -> None:
    width = round(height * 9 / 16)
    lines = group_words(SPOKEN)

    document = ass_subtitles(lines, play_res=(width, height), style="classic")

    # Captions before #261 rounded 84 * h / 1920 and 460 * h / 1920 (multiplying first), which
    # differs from rounding 84 * (h / 1920) at heights like 528, 1968 and 3984.
    font_size = max(16, round(84 * height / 1920))
    margin_v = max(10, round(460 * height / 1920))
    expected = (
        CLASSIC_HEADER.replace("PlayResX: 1080", f"PlayResX: {width}")
        .replace("PlayResY: 1920", f"PlayResY: {height}")
        .replace("Arial,84,", f"Arial,{font_size},")
        .replace(",80,80,460,1", f",80,80,{margin_v},1")
    )
    assert document == expected + "Dialogue: 0,0:00:00.50,0:00:01.90,Default,,0,0,0,,no way that\n"


# Name, font, size, primary, secondary, outline colour, back colour, bold, ..., border style,
# outline, shadow, alignment, margins (L, R, V).
@pytest.mark.parametrize(
    (
        "style",
        "size",
        "primary",
        "secondary",
        "outline_colour",
        "back",
        "bold",
        "outline",
        "shadow",
        "margin_v",
    ),
    [
        pytest.param(
            "bold", "100", "&H00FFFFFF", "&H00FFFFFF", "&H00000000", "&H80000000", "-1", "10", "3",
            "460", id="bold",
        ),
        pytest.param(
            "karaoke", "88", "&H0080DE4A", "&H00FFFFFF", "&H00000000", "&H64000000", "-1", "6",
            "2", "460", id="karaoke",
        ),
        pytest.param(
            "boxed", "72", "&H00FFFFFF", "&H00FFFFFF", "&H00000000", "&H00000000", "-1", "0", "0",
            "460", id="boxed",
        ),
        pytest.param(
            "minimal", "64", "&H00FFFFFF", "&H00FFFFFF", "&H80000000", "&H66000000", "0", "3", "2",
            "370", id="minimal",
        ),
    ],
)  # fmt: skip
def test_each_style_sets_its_font_colours_outline_and_position(
    style: CaptionStyle,
    size: str,
    primary: str,
    secondary: str,
    outline_colour: str,
    back: str,
    bold: str,
    outline: str,
    shadow: str,
    margin_v: str,
) -> None:
    fields = style_line(styled(style))

    assert fields[1:3] == ["Arial", size]
    assert fields[3:8] == [primary, secondary, outline_colour, back, bold]
    assert fields[15:22] == ["1", outline, shadow, "2", "80", "80", margin_v]


@pytest.mark.parametrize("style", CAPTION_STYLES[1:])
def test_new_styles_scale_with_the_frame_height(style: CaptionStyle) -> None:
    tall = style_line(styled(style))
    wide = style_line(styled(style, play_res=(1920, 1080)))

    scale = 1080 / 1920
    assert int(wide[2]) == round(int(tall[2]) * scale)  # font size
    assert float(wide[16]) == pytest.approx(float(tall[16]) * scale, abs=0.05)  # outline
    assert float(wide[17]) == pytest.approx(float(tall[17]) * scale, abs=0.05)  # shadow
    assert int(wide[21]) == round(int(tall[21]) * scale)  # bottom margin
    assert int(wide[19]) == round(80 * scale)  # side margins


def test_minimal_is_smaller_and_lower_than_classic() -> None:
    classic, minimal = style_line(styled("classic")), style_line(styled("minimal"))

    assert int(minimal[2]) < int(classic[2])
    assert int(minimal[21]) < int(classic[21])  # bottom margin: lower in the frame
    assert minimal[7] == "0"  # regular weight


def test_minimal_blurs_its_outline_into_a_soft_halo() -> None:
    (event,) = dialogues(styled("minimal"))
    (wide,) = dialogues(styled("minimal", play_res=(1920, 1080)))

    # The blur scales with the frame like the outline (3 * 1080 / 1920 = 1.7).
    assert event[9] == r"{\blur3}no way that"
    assert wide[9] == r"{\blur1.7}no way that"
    # No other style blurs.
    for style in CAPTION_STYLES:
        if style != "minimal":
            assert r"\blur" not in styled(style)


def test_bold_is_uppercase_and_highlights_the_word_being_spoken() -> None:
    events = dialogues(styled("bold"))

    # One event per word, from its start to the next word's; the last runs to the line's end.
    assert [(e[1], e[2]) for e in events] == [
        ("0:00:00.50", "0:00:01.00"),
        ("0:00:01.00", "0:00:01.50"),
        ("0:00:01.50", "0:00:01.90"),
    ]
    assert [e[9] for e in events] == [
        r"{\1c&H00E6FF&}NO{\r} WAY THAT",
        r"NO {\1c&H00E6FF&}WAY{\r} THAT",
        r"NO WAY {\1c&H00E6FF&}THAT{\r}",
    ]


def test_bold_keeps_the_last_word_lit_while_the_line_is_held() -> None:
    # A short gap holds the first line up until the next one starts (HOLD_S).
    words = (Word("go", 0.0, 0.4), Word("now", 0.5, 0.8), Word("please", 2.0, 2.5))
    events = dialogues(styled("bold", words))

    assert [(e[1], e[2], e[9]) for e in events] == [
        ("0:00:00.00", "0:00:00.50", r"{\1c&H00E6FF&}GO{\r} NOW"),
        ("0:00:00.50", "0:00:00.80", r"GO {\1c&H00E6FF&}NOW{\r}"),
        ("0:00:02.00", "0:00:02.50", r"{\1c&H00E6FF&}PLEASE{\r}"),
    ]


def test_karaoke_lights_each_word_at_its_start() -> None:
    (event,) = dialogues(styled("karaoke"))

    assert (event[1], event[2]) == ("0:00:00.50", "0:00:01.90")
    # \k durations are the gaps between word starts: way starts 0.5 s and that 1.0 s in.
    assert event[9] == r"{\k50}no {\k50}way {\k40}that"
    durations = [int(d) for d in re.findall(r"\\k(\d+)", event[9])]
    assert sum(durations) == 140  # the whole line


def test_word_timed_styles_fall_back_to_plain_text_without_words() -> None:
    line = CaptionLine("{no} way", 0.0, 1.0)

    for style, text in (("bold", "NO WAY"), ("karaoke", "no way")):
        (event,) = dialogues(ass_subtitles([line], style=style))  # type: ignore[arg-type]
        assert event[9] == text


def test_words_inside_one_centisecond_do_not_make_empty_events() -> None:
    words = (Word("a", 0.0, 0.001), Word("b", 0.002, 0.3))
    bold = dialogues(styled("bold", words))
    (karaoke,) = dialogues(styled("karaoke", words))

    assert all(e[1] < e[2] for e in bold)
    assert len(bold) == 1
    assert karaoke[9] == r"{\k0}a {\k30}b"


# A shout wider than the frame: about 1110 px in bold's uppercase size 100.
SHOUT = (Word("nooooooooooooooo", 0.5, 1.6), Word("way", 1.7, 2.3))


def test_bold_shrinks_a_line_whose_widest_word_would_not_fit() -> None:
    events = dialogues(styled("bold", SHOUT))

    # The word plus its outline of 10 on each side must fit the 920 px between the margins.
    widest = bold_text_width("NOOOOOOOOOOOOOOO", 100)
    assert widest + 2 * 10 > 1080 - 2 * 80
    percent = float(re.findall(r"\\fscx([\d.]+)\\fscy\1", events[0][9])[0])
    assert widest * percent / 100 + 2 * 10 <= 1080 - 2 * 80
    assert percent == pytest.approx(100 * (920 - 20) / widest, abs=0.1)
    # Every event starts shrunk, and the shrink is set again after the lit word's reset.
    shrink = rf"\fscx{percent:g}\fscy{percent:g}"
    assert [e[9] for e in events] == [
        rf"{{{shrink}}}{{\1c&H00E6FF&}}NOOOOOOOOOOOOOOO{{\r{shrink}}} WAY",
        rf"{{{shrink}}}NOOOOOOOOOOOOOOO {{\1c&H00E6FF&}}WAY{{\r{shrink}}}",
    ]
    # A line without word timings shrinks the same way.
    (plain,) = dialogues(
        ass_subtitles([CaptionLine("nooooooooooooooo way", 0.0, 1.0)], style="bold")
    )
    assert plain[9] == rf"{{{shrink}}}NOOOOOOOOOOOOOOO WAY"


def test_karaoke_shrinks_a_word_too_wide_for_the_frame() -> None:
    (fits,) = dialogues(styled("karaoke", SHOUT))  # lower case at size 88: about 770 px
    (wide,) = dialogues(styled("karaoke", (Word("W" * 20, 0.0, 1.0),)))

    assert r"\fscx" not in fits[9]
    assert re.fullmatch(r"\{\\fscx([\d.]+)\\fscy\1\}\{\\k100\}W{20}", wide[9])


def box_and_text(document: str) -> tuple[list[str], list[str]]:
    box, text = dialogues(document)
    return box, text


def drawing_size(drawing: str) -> tuple[int, int]:
    numbers = [int(n) for n in re.findall(r"-?\d+", drawing.split("}", 1)[1])]
    return max(numbers[0::2]), max(numbers[1::2])


def test_boxed_draws_a_rounded_box_behind_the_text() -> None:
    box, text = box_and_text(styled("boxed"))

    assert (box[0], text[0]) == ("0", "1")  # the box under the text
    assert box[1:3] == text[1:3] == ["0:00:00.50", "0:00:01.90"]
    assert r"\an5\pos(540," in box[9]
    assert r"\1c&H141414&\1a&H26&\p1}" in box[9]
    assert text[9] == r"{\an5\pos(540,1408)\q2}no way that"
    path = box[9].split("}", 1)[1]
    assert path.startswith("m 23 0 l ")
    assert path.count(" b ") == 4  # four rounded corners
    width, height = drawing_size(box[9])
    # The box fits the text, 8 % slack for a wider fallback font and its padding, and its
    # bottom sits at the bottom margin.
    assert width == round(bold_text_width("no way that", 72) * 1.08 + 2 * 0.45 * 72)
    assert height == round(72 + 2 * 0.22 * 72)
    assert 1408 + height / 2 == pytest.approx(1920 - 460, abs=1)


def test_boxed_wraps_a_long_line_into_two_balanced_rows() -> None:
    line = CaptionLine("wait wait wait what happened", 0.0, 2.0)

    box, text = box_and_text(ass_subtitles([line], style="boxed"))

    assert text[9].endswith(r"\q2}wait wait wait\Nwhat happened")
    width, height = drawing_size(box[9])
    assert width <= 1080 - 2 * 80
    assert height == round(2 * 72 + 2 * 0.22 * 72)


def test_boxed_shrinks_a_word_too_wide_for_the_frame() -> None:
    line = CaptionLine("W" * 20, 0.0, 1.0)

    box, text = box_and_text(ass_subtitles([line], style="boxed"))

    assert re.search(r"\\fscx\d+(\.\d)?\\fscy\d+(\.\d)?}", text[9])
    width, _ = drawing_size(box[9])
    assert width == 1080 - 2 * 80


# --- Rendered on generated speech media --------------------------------------------------------


def gray_video_with_tone(path: Path, seconds: float = 4.0, size: str = "640x360") -> Path:
    """A mid-gray video with a 440 Hz tone, so white text and dark boxes both stand out."""
    run_command(
        ffmpeg_command(
            "-y",
            *("-f", "lavfi", "-i", f"color=gray:size={size}:rate=25:duration={seconds}"),
            *(
                "-f",
                "lavfi",
                "-i",
                f"aevalsrc='0.5*sin(2*PI*440*t)':sample_rate=48000:duration={seconds}",
            ),
            *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"),
            "-shortest",
            path,
        ),
        timeout_s=TIMEOUT_S,
    )
    return path


def frame(video: Path, at_s: float, tmp_path: Path) -> "npt.NDArray[np.int16]":
    """The RGB frame at `at_s`, as a (height, width, 3) array."""
    info = ffmpeg_mod.probe(video)
    stream = info.video_streams[0]
    raw = tmp_path / f"frame-{at_s:.2f}.rgb"
    run_command(
        ffmpeg_command(
            "-y",
            *("-ss", f"{at_s:.3f}", "-i", video, "-frames:v", "1"),
            *("-pix_fmt", "rgb24", "-f", "rawvideo", raw),
        ),
        timeout_s=TIMEOUT_S,
    )
    pixels = np.frombuffer(raw.read_bytes(), dtype=np.uint8).astype(np.int16)
    return pixels.reshape(stream.height, stream.width, 3)


def white(rgb: "npt.NDArray[np.int16]") -> "npt.NDArray[np.bool_]":
    return (rgb.min(axis=2) > 200) & (rgb.max(axis=2) - rgb.min(axis=2) < 40)


def yellow(rgb: "npt.NDArray[np.int16]") -> "npt.NDArray[np.bool_]":
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    return (r > 190) & (g > 170) & (b < 100)


def green(rgb: "npt.NDArray[np.int16]") -> "npt.NDArray[np.bool_]":
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    return (g > 170) & (g - r > 60) & (g - b > 40)


def dark(rgb: "npt.NDArray[np.int16]") -> "npt.NDArray[np.bool_]":
    return rgb.max(axis=2) < 75


def bbox(mask: "npt.NDArray[np.bool_]") -> tuple[int, int, int, int]:
    """(top, bottom, left, right) of the set pixels, inclusive."""
    rows, cols = np.nonzero(mask.any(axis=1))[0], np.nonzero(mask.any(axis=0))[0]
    return int(rows[0]), int(rows[-1]), int(cols[0]), int(cols[-1])


def center_x(mask: "npt.NDArray[np.bool_]") -> float:
    return float(np.nonzero(mask)[1].mean())


class FixedWords:
    """Hears `SPOKEN`, in clip time, in any clip."""

    def __call__(self, wav: Path, /) -> list[Word]:
        assert wav.stat().st_size > 1000  # the clip's audio was extracted
        return list(SPOKEN)


def render(style: CaptionStyle, tmp_path: Path) -> Path:
    tmp_path.mkdir(exist_ok=True)
    source = gray_video_with_tone(tmp_path / "vod.mp4")
    spec = ClipSpec(
        source, Interval(0.5, 3.5), tmp_path / f"{style}.mp4", captions=True, caption_style=style
    )
    return render_clip(spec, transcriber=FixedWords()).output


@pytest.mark.ffmpeg
@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_every_style_shows_while_the_words_are_spoken(style: CaptionStyle, tmp_path: Path) -> None:
    video = render(style, tmp_path)

    def ink(at_s: float) -> int:
        rgb = frame(video, at_s, tmp_path)
        return int((white(rgb) | yellow(rgb) | green(rgb)).sum())

    assert ink(1.2) > 1500  # during "no way that" (0.5-1.9 s)
    assert ink(0.2) == 0
    assert ink(2.6) == 0


@pytest.mark.ffmpeg
def test_classic_and_minimal_render_where_their_styles_say(tmp_path: Path) -> None:
    classic = frame(render("classic", tmp_path / "c"), 1.2, tmp_path)
    minimal = frame(render("minimal", tmp_path / "m"), 1.2, tmp_path)

    c_top, c_bottom, _, _ = bbox(white(classic))
    m_top, m_bottom, _, _ = bbox(white(minimal))
    # Classic sits in the lower third with its bottom margin of 460 px; minimal sits lower
    # (370 px, above most of the platforms' bottom overlays) and is smaller.
    assert 1920 - 520 < c_bottom < 1920 - 440
    assert 1920 - 410 < m_bottom < 1920 - 340
    assert m_bottom - m_top < c_bottom - c_top

    def around_text(rgb: "npt.NDArray[np.int16]") -> "npt.NDArray[np.int16]":
        top, bottom, left, right = bbox(white(rgb))
        return rgb[top - 12 : bottom + 12, left - 12 : right + 12].max(axis=2)

    # Classic's outline is solid black. Minimal's is a soft halo: plenty of pixels darker than
    # the gray background around the text, but hardly any near black.
    classic_near, minimal_near = around_text(classic), around_text(minimal)
    assert int((minimal_near < 110).sum()) > 3000
    assert int((minimal_near < 30).sum()) < 0.1 * int((classic_near < 30).sum())


@pytest.mark.ffmpeg
def test_bold_lights_the_word_being_spoken_in_yellow(tmp_path: Path) -> None:
    video = render("bold", tmp_path)
    first, last = frame(video, 0.7, tmp_path), frame(video, 1.7, tmp_path)

    # "NO" (0.5-1.0 s) is on the left of the line, "THAT" (1.5 s on) on the right.
    assert yellow(first).sum() > 300
    assert yellow(last).sum() > 300
    assert center_x(yellow(first)) < center_x(white(first))
    assert center_x(yellow(last)) > center_x(white(last))
    # Large uppercase: wider than classic's line of the same words (about 410 px).
    _, _, left, right = bbox(white(first) | yellow(first))
    assert right - left > 560


class ShoutedWords:
    """Hears `SHOUT`, in clip time, in any clip."""

    def __call__(self, wav: Path, /) -> list[Word]:
        return list(SHOUT)


@pytest.mark.ffmpeg
def test_bold_keeps_a_shouted_word_inside_the_side_margins(tmp_path: Path) -> None:
    source = gray_video_with_tone(tmp_path / "vod.mp4")
    spec = ClipSpec(
        source, Interval(0.5, 3.5), tmp_path / "bold.mp4", captions=True, caption_style="bold"
    )
    rgb = frame(render_clip(spec, transcriber=ShoutedWords()).output, 1.0, tmp_path)

    # The text and its outline stay between the 80 px side margins, and the word stays big.
    _, _, left, right = bbox(white(rgb) | yellow(rgb) | dark(rgb))
    assert left >= 80 - 4
    assert right <= 1080 - 80 + 4
    assert right - left > 800


@pytest.mark.ffmpeg
def test_karaoke_lights_each_word_as_it_is_spoken(tmp_path: Path) -> None:
    video = render("karaoke", tmp_path)
    early, late = frame(video, 0.7, tmp_path), frame(video, 1.7, tmp_path)

    # At 0.7 s only "no" is lit; by 1.7 s all three words are, and none is still white.
    assert green(early).sum() > 300
    assert white(early).sum() > green(early).sum()
    assert center_x(green(early)) < center_x(white(early))
    assert green(late).sum() > 2 * green(early).sum()
    assert white(late).sum() < 0.1 * white(early).sum()


@pytest.mark.ffmpeg
def test_boxed_draws_a_dark_rounded_box_around_the_text(tmp_path: Path) -> None:
    rgb = frame(render("boxed", tmp_path), 1.2, tmp_path)

    box = dark(rgb)
    top, bottom, left, right = bbox(box)
    text_top, text_bottom, text_left, text_right = bbox(white(rgb))
    # The box contains the text with room around it, and ends at the bottom margin.
    assert top < text_top
    assert text_bottom < bottom
    assert left < text_left
    assert text_right < right
    assert bottom == pytest.approx(1920 - 460, abs=4)
    # Rounded: each corner of its bounding box is background, while the middle of each edge
    # is box.
    inset = 3
    for y in (top + inset, bottom - inset):
        for x in (left + inset, right - inset):
            assert not box[y, x], (y, x)
    middle_y, middle_x = (top + bottom) // 2, (left + right) // 2
    for y, x in ((top + inset, middle_x), (bottom - inset, middle_x)):
        assert box[y, x], (y, x)
    for y, x in ((middle_y, left + inset), (middle_y, right - inset)):
        assert box[y, x] or white(rgb)[y, x], (y, x)


@pytest.mark.ffmpeg
def test_the_highlights_video_uses_the_caption_style(tmp_path: Path) -> None:
    source = gray_video_with_tone(tmp_path / "vod.mp4", size="1280x720")

    rendered = render_highlights(
        HighlightsRequest(
            source=source,
            segments=[Segment("c001", 0.5, 3.0)],
            output=tmp_path / "out.mp4",
            captions=True,
            caption_style="bold",
        ),
        transcriber=FixedWords(),
    )

    rgb = frame(rendered.output, 0.7, tmp_path)
    assert (rendered.width, rendered.height) == (1920, 1080)
    assert yellow(rgb).sum() > 100
    assert center_x(yellow(rgb)) < center_x(white(rgb))


# --- CLI ---------------------------------------------------------------------------------------

runner = CliRunner()


def _export_result(output: Path) -> ExportResult:
    interval = Interval(1.0, 5.0)
    return ExportResult(
        output=output,
        cut=CutPlan(
            requested=interval,
            padding=ContextPadding(),
            actual=interval,
            clamped_start=False,
            clamped_end=False,
        ),
        layout=FixedRegion(0.0, 0.0, 0.5, 1.0, fit="crop"),
        reframe=ReframePlan(crop=PixelRect(0, 0, 540, 960), scaled_width=1080, scaled_height=1920),
        duration_s=4.0,
        width=1080,
        height=1920,
        video_codec="h264",
        audio_codec="aac",
        silent_audio=False,
    )


@pytest.mark.parametrize(
    ("flags", "captions", "style"),
    [
        pytest.param([], False, "classic", id="default"),
        pytest.param(["--captions"], True, "classic", id="captions"),
        pytest.param(["--caption-style", "bold"], True, "bold", id="style-implies-captions"),
        pytest.param(["--captions", "--caption-style", "minimal"], True, "minimal", id="both"),
    ],
)
def test_export_passes_the_caption_style(
    flags: list[str],
    captions: bool,
    style: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seen: list[ClipSpec] = []

    def fake_render(spec: ClipSpec, **_: object) -> ExportResult:
        seen.append(spec)
        return _export_result(spec.output)

    monkeypatch.setattr(export_clip_mod, "render_clip", fake_render)

    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "1",
            "--end",
            "5",
            "--output",
            str(tmp_path / "c.mp4"),
            *flags,
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert [(spec.captions, spec.caption_style) for spec in seen] == [(captions, style)]


@pytest.mark.parametrize("command", ["export", "highlights"])
def test_the_cli_rejects_an_unknown_caption_style(command: str, tmp_path: Path) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    args = (
        ["export", str(video), "--start", "1", "--end", "5"]
        if command == "export"
        else ["highlights", str(tmp_path / "result.json"), "--video", str(video)]
    )

    result = runner.invoke(app, [*args, "--caption-style", "fancy"])

    assert result.exit_code == ExitCode.USER_ERROR  # a usage error, before anything runs
    assert "fancy" in re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", result.output)


def test_highlights_passes_the_caption_style(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis = AnalysisResult(
        generated_at=datetime(2026, 11, 28, 12, 0, tzinfo=UTC),
        vod=VodSummary(
            video_id="9000000100",
            title="Synthetic test stream",
            broadcaster_id="9000000000",
            broadcaster_display_name="Streamer_000",
            duration_s=20.0,
            created_at=datetime(2026, 10, 1, 18, 0, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        candidates=(
            Candidate(
                candidate_id="c001",
                rank=1,
                score=1.0,
                start_s=1.0,
                end_s=4.0,
                source="discovered",
                n_viewer_clips=0,
                top_signals=(),
            ),
        ),
    )
    result_file = tmp_path / "result.json"
    result_file.write_text(analysis.model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seen: list[HighlightsRequest] = []

    def fake_render(request: HighlightsRequest) -> HighlightsResult:
        seen.append(request)
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=3.0,
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )

    monkeypatch.setattr(
        ffmpeg_mod,
        "probe",
        lambda path: MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=20.0,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        ),
    )
    monkeypatch.setattr(export_highlights_mod, "render_highlights", fake_render)

    result = runner.invoke(
        app,
        [
            "highlights",
            str(result_file),
            "--video",
            str(video),
            "--out",
            str(tmp_path / "h.mp4"),
            "--caption-style",
            "karaoke",
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert [(r.captions, r.caption_style) for r in seen] == [(True, "karaoke")]


# --- On the screenshare layout (#260) ----------------------------------------------------------

# A 16:9 frame fit to the 1080 px width ends here; the enlarged facecam fills the rest below.
SEAM = 608


@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_screenshare_captions_are_centered_on_the_seam_between_the_panes(
    style: CaptionStyle,
) -> None:
    plain = styled(style)
    centered = ass_subtitles(group_words(SPOKEN), style=style, center_y=SEAM)

    # The style itself (font, colours, outline, margins) doesn't change; each event is placed
    # with its middle on the seam instead of its style's margin above the bottom.
    assert style_line(centered) == style_line(plain)
    events = dialogues(centered)
    assert len(events) == len(dialogues(plain)) > 0
    for event in events:
        assert event[5:8] == ["0", "0", "0"]  # no per-event margins
        assert event[9].startswith(f"{{\\an5\\pos(540,{SEAM})")
    if style != "boxed":  # the box is always positioned; the rest only on the seam
        assert "\\pos" not in plain


def test_only_screenshare_moves_the_captions() -> None:
    cam = FixedRegion(0.0, 0.6, 0.3, 0.4, fit="crop")
    screenshare = ScreenShareLayout(facecam=cam)

    assert caption_center_y(screenshare, plan_reframe(screenshare, 1920, 1080)) == SEAM
    assert caption_center_y(screenshare, plan_reframe(screenshare, 1440, 1080)) == 810
    # A portrait source's frame pane stops at 1248 px, keeping 35 % for the facecam.
    assert caption_center_y(screenshare, plan_reframe(screenshare, 1080, 1920)) == 1248
    # Every other layout keeps each style's own place, so its captions are written as before.
    for layout in (CenterCrop(), FitLayout(), StackedLayout(facecam=cam), cam):
        assert caption_center_y(layout, plan_reframe(layout, 1920, 1080)) is None


@pytest.mark.ffmpeg
@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_every_style_sits_on_the_screenshare_seam_off_the_face(
    style: CaptionStyle, tmp_path: Path
) -> None:
    source = gray_video_with_tone(tmp_path / "vod.mp4")
    spec = ClipSpec(
        source,
        Interval(0.5, 3.5),
        tmp_path / f"{style}.mp4",
        layout="screenshare",
        captions=True,
        caption_style=style,
    )
    video = render_clip(spec, facecam_region=(0.0, 0.5, 0.4, 0.5), transcriber=FixedWords())

    rgb = frame(video.output, 1.2, tmp_path)
    top, bottom, _, _ = bbox(white(rgb) | yellow(rgb) | green(rgb))
    assert (top + bottom) / 2 == pytest.approx(SEAM, abs=12)
    # Well above the middle of the facecam pane (608-1920 px), where the face is.
    assert bottom < SEAM + 100
