"""Tests for the caption options (#305): colours and placement on top of each caption style.

The ASS each style and option writes, placement on every layout (clear of a split layout's
seam), unset options writing exactly the style's own document, invalid values, and real
FFmpeg renders of a styled clip and a styled highlights video on synthetic media.
"""

import itertools
import re
from collections.abc import Callable, Sequence
from pathlib import Path

import numpy as np
import numpy.typing as npt
import pytest
from caption_documents import SPOKEN, TIMEOUT_S, style_line, texts

import autoclipper.export.captions as captions_mod
import autoclipper.ffmpeg as ffmpeg_mod
from autoclipper.export.captions import (
    CAPTION_PLACEMENTS,
    CAPTION_STYLES,
    PLACEMENT_TOP_PX,
    SEAM_CLEARANCE_PX,
    CaptionLine,
    CaptionOptions,
    CaptionPlacement,
    CaptionSeam,
    CaptionStyle,
    InvalidCaptionOptionError,
    Word,
    ass_subtitles,
    caption_center_y,
    caption_seam,
    export_clip_with_captions,
    ffmpeg_supports_subtitles,
    group_words,
)
from autoclipper.export.cut import ContextPadding, CutPlan, Interval
from autoclipper.export.encode import ExportRequest, ExportResult
from autoclipper.export.errors import ExportError
from autoclipper.export.highlights import HighlightsRequest, Segment, render_highlights
from autoclipper.export.reframe import (
    AnyReframePlan,
    CenterCrop,
    FitLayout,
    FixedRegion,
    Layout,
    LayoutPart,
    ScreenShareLayout,
    StackedLayout,
    TimedLayout,
    plan_reframe,
)
from autoclipper.ffmpeg import ffmpeg_command, run_command

LINES = group_words(SPOKEN)

GREEN, WHITE, YELLOW = "#00FF00", "#FFFFFF", "#FFFF00"
# Green text with a white stroke whose spoken words turn yellow.
STYLED = CaptionOptions(text_color=GREEN, stroke_color=WHITE, highlight_color=YELLOW)

CAM = FixedRegion(0.0, 0.5, 0.4, 0.5, fit="crop")


def anchors(document: str) -> set[tuple[int, int, int]]:
    r"""Every ``\an<a>\pos(x,y)`` the events are placed with, as (a, x, y)."""
    return {
        (int(a), int(x), int(y))
        for a, x, y in re.findall(r"\\an(\d)\\pos\((\d+),(\d+)\)", document)
    }


# --- The value ---------------------------------------------------------------------------------


def test_unset_options_are_every_style_s_own_look() -> None:
    options = CaptionOptions()

    assert (options.text_color, options.stroke_color, options.highlight_color) == (None,) * 3
    assert options.placement is None
    assert CAPTION_PLACEMENTS == ("top", "center")


def test_colours_are_case_insensitive_and_kept_in_upper_case() -> None:
    options = CaptionOptions(
        text_color="#22c55e", stroke_color="#FfFfFf", highlight_color="#abcdef"
    )

    assert (options.text_color, options.stroke_color, options.highlight_color) == (
        "#22C55E",
        "#FFFFFF",
        "#ABCDEF",
    )
    assert options == CaptionOptions(
        text_color="#22C55E", stroke_color="#ffffff", highlight_color="#ABCDEF"
    )
    assert hash(options) == hash(CaptionOptions("#22C55E", "#FFFFFF", "#abcdef"))


@pytest.mark.parametrize("field", ["text_color", "stroke_color", "highlight_color"])
@pytest.mark.parametrize(
    "value",
    ["green", "#FFF", "#GGGGGG", "", "00FF00", "#00FF00 ", " #00FF00", "#00FF0000", "#00FF00\n"],
)
def test_a_colour_that_is_not_rrggbb_is_rejected_naming_the_field(field: str, value: str) -> None:
    with pytest.raises(InvalidCaptionOptionError, match=field) as raised:
        CaptionOptions(**{field: value})  # type: ignore[arg-type]

    assert raised.value.field == field
    assert isinstance(raised.value, ExportError)
    assert isinstance(raised.value, ValueError)


@pytest.mark.parametrize("value", [0x00FF00, ("#00FF00",), b"#00FF00"])
def test_a_colour_that_is_not_a_string_is_rejected(value: object) -> None:
    with pytest.raises(InvalidCaptionOptionError, match="text_color") as raised:
        CaptionOptions(text_color=value)  # type: ignore[arg-type]

    assert raised.value.field == "text_color"


# `bottom` was dropped in #353; the API and the CLI read it as unset before it gets here.
@pytest.mark.parametrize("value", ["middle", "Top", "centre", "", "left", "bottom"])
def test_an_unknown_placement_is_rejected_naming_the_field(value: str) -> None:
    with pytest.raises(InvalidCaptionOptionError, match="placement") as raised:
        CaptionOptions(placement=value)  # type: ignore[arg-type]

    assert raised.value.field == "placement"


@pytest.mark.parametrize("value", [-0.1, 1.1, float("nan"), float("inf"), "0.5", True])
def test_a_placement_y_outside_zero_to_one_is_rejected_naming_the_field(value: object) -> None:
    with pytest.raises(InvalidCaptionOptionError, match="placement_y") as raised:
        CaptionOptions(placement_y=value)  # type: ignore[arg-type]

    assert raised.value.field == "placement_y"


# --- Unset options: the style's own document --------------------------------------------------


@pytest.mark.parametrize("style", CAPTION_STYLES)
@pytest.mark.parametrize("play_res", [(1080, 1920), (1920, 1080)])
@pytest.mark.parametrize("center_y", [None, 608])
def test_no_options_write_exactly_the_style_s_own_document(
    style: CaptionStyle, play_res: tuple[int, int], center_y: int | None
) -> None:
    lines = [*LINES, CaptionLine("wait wait wait what happened", 2.5, 4.0)]
    own = ass_subtitles(lines, style=style, play_res=play_res, center_y=center_y)

    for seam in (None, CaptionSeam(608, facecam_below=True), CaptionSeam(672, False)):
        for options in (None, CaptionOptions()):
            assert own == ass_subtitles(
                lines,
                style=style,
                play_res=play_res,
                center_y=center_y,
                options=options,
                seam=seam,
            )


# --- Colours -----------------------------------------------------------------------------------


@pytest.mark.parametrize("style", CAPTION_STYLES)
@pytest.mark.parametrize(
    "options",
    [
        pytest.param(CaptionOptions(text_color=GREEN), id="text"),
        pytest.param(CaptionOptions(stroke_color=WHITE), id="stroke"),
        pytest.param(CaptionOptions(highlight_color=YELLOW), id="highlight"),
        *(pytest.param(CaptionOptions(placement=p), id=p) for p in ("top", "center")),
    ],
)
def test_each_option_changes_every_style(style: CaptionStyle, options: CaptionOptions) -> None:
    """Each option changes what it names in every style, and nothing it doesn't name."""
    own = ass_subtitles(LINES, style=style)
    document = ass_subtitles(LINES, style=style, options=options)
    events = " ".join(texts(document))
    positions = [int(y) for y in re.findall(r"\\pos\(\d+,(\d+)\)", events)]

    if options.text_color is not None:
        # Green (&H..00FF00 in blue-green-red order) in the style's fill colours; the
        # events are untouched.
        assert "&H0000FF00" in style_line(document)[3:5]
        assert texts(document) == texts(own)
    elif options.stroke_color is not None:
        assert style_line(document)[5].endswith("FFFFFF")  # the outline colour, white
        assert texts(document) == texts(own)
    elif options.highlight_color is not None:
        # Yellow on the word being spoken: an override in the events, or karaoke's primary.
        assert r"\1c&H00FFFF&" in events or style_line(document)[3] == "&H0000FFFF"
        assert style_line(document)[4:6] == style_line(own)[4:6]
    elif options.placement == "top":
        assert positions
        assert all(y < 960 / 2 for y in positions)  # in the top half, not at the bottom
        assert style_line(document) == style_line(own)
    else:
        assert options.placement == "center"
        assert positions
        assert all(y == 960 for y in positions)  # the 1920 px frame's middle
        assert style_line(document) == style_line(own)


def test_colours_are_written_in_the_subtitle_format_s_blue_green_red_order() -> None:
    options = CaptionOptions(
        text_color="#123456", stroke_color="#ABCDEF", highlight_color="#0A0B0C"
    )
    document = ass_subtitles(LINES, style="bold", options=options)

    # Style colours are &HAABBGGRR, override colours &HBBGGRR&.
    assert style_line(document)[3:6] == ["&H00563412", "&H00563412", "&H00EFCDAB"]
    assert texts(document)[0] == r"{\1c&H0C0B0A&}NO{\r} WAY THAT"


def test_karaoke_green_text_with_a_white_stroke_turns_yellow_as_it_is_spoken() -> None:
    document = ass_subtitles(LINES, style="karaoke", options=STYLED)

    # Words still to come are drawn in the secondary colour and turn to the primary as they're
    # spoken, so the text colour is the secondary and the highlight the primary.
    primary, secondary, outline, back = style_line(document)[3:7]
    assert (primary, secondary, outline) == ("&H0000FFFF", "&H0000FF00", "&H00FFFFFF")
    assert back == "&H64000000"  # the shadow keeps the style's own colour
    assert texts(document) == [r"{\k50}no {\k50}way {\k40}that"]  # timing unchanged


def test_karaoke_text_colour_alone_keeps_its_green_highlight() -> None:
    document = ass_subtitles(LINES, style="karaoke", options=CaptionOptions(text_color="#FF0000"))

    assert style_line(document)[3:6] == ["&H0080DE4A", "&H000000FF", "&H00000000"]


def test_bold_lights_the_spoken_word_in_the_highlight_colour() -> None:
    document = ass_subtitles(LINES, style="bold", options=STYLED)

    assert style_line(document)[3:6] == ["&H0000FF00", "&H0000FF00", "&H00FFFFFF"]
    assert texts(document) == [
        r"{\1c&H00FFFF&}NO{\r} WAY THAT",
        r"NO {\1c&H00FFFF&}WAY{\r} THAT",
        r"NO WAY {\1c&H00FFFF&}THAT{\r}",
    ]


def test_classic_lights_the_spoken_word_only_with_a_highlight_colour() -> None:
    coloured = ass_subtitles(LINES, style="classic", options=CaptionOptions(text_color=GREEN))
    lit = ass_subtitles(LINES, style="classic", options=STYLED)

    # A text colour alone keeps classic's one event per line.
    assert texts(coloured) == ["no way that"]
    assert style_line(coloured)[3:6] == ["&H0000FF00", "&H0000FF00", "&H00000000"]
    # With a highlight colour, one event per word, as bold draws it.
    assert style_line(lit)[3:6] == ["&H0000FF00", "&H0000FF00", "&H00FFFFFF"]
    assert texts(lit) == [
        r"{\1c&H00FFFF&}no{\r} way that",
        r"no {\1c&H00FFFF&}way{\r} that",
        r"no way {\1c&H00FFFF&}that{\r}",
    ]


def test_minimal_keeps_its_halo_transparent_and_blurred() -> None:
    document = ass_subtitles(LINES, style="minimal", options=STYLED)

    # A white halo, still 50 % transparent (alpha 80), blurred again after each reset.
    assert style_line(document)[3:7] == ["&H0000FF00", "&H0000FF00", "&H80FFFFFF", "&H66000000"]
    assert texts(document)[1] == r"{\blur3}no {\1c&H00FFFF&}way{\r\blur3} that"


def test_boxed_stroke_outlines_the_text_and_highlight_lights_the_spoken_word() -> None:
    document = ass_subtitles(LINES, style="boxed", options=STYLED)
    plain = ass_subtitles(LINES, style="boxed")

    # Boxed has no outline on its own; a stroke colour gives its text a thin one (4 px at
    # 1920 px), while the box keeps its own dark colour and has none.
    fields, own = style_line(document), style_line(plain)
    assert fields[3:6] == ["&H0000FF00", "&H0000FF00", "&H00FFFFFF"]
    assert (own[16], fields[16]) == ("0", "4")
    box, *words = texts(document)
    assert box == texts(plain)[0]
    assert r"\bord0\shad0\1c&H141414&\1a&H26&\p1}" in box
    assert words == [
        r"{\an5\pos(540,1408)\q2}{\1c&H00FFFF&}no{\r} way that",
        r"{\an5\pos(540,1408)\q2}no {\1c&H00FFFF&}way{\r} that",
        r"{\an5\pos(540,1408)\q2}no way {\1c&H00FFFF&}that{\r}",
    ]
    # One box for the line, under every word's event.
    rows = [row for row in document.splitlines() if row.startswith("Dialogue: ")]
    assert [row.split(",")[0] for row in rows] == ["Dialogue: 0", *["Dialogue: 1"] * 3]


def test_boxed_lights_words_across_its_two_rows() -> None:
    words = tuple(
        Word(text, 0.3 * i, 0.3 * i + 0.25)
        for i, text in enumerate(["wait", "wait", "wait", "what", "happened"])
    )
    line = CaptionLine("wait wait wait what happened", 0.0, 1.5, words)

    events = texts(ass_subtitles([line], style="boxed", options=STYLED))[1:]

    assert len(events) == 5
    assert events[3].endswith(r"wait wait wait\N{\1c&H00FFFF&}what{\r} happened")
    assert events[4].endswith(r"wait wait wait\Nwhat {\1c&H00FFFF&}happened{\r}")


def test_boxed_shrunk_text_is_shrunk_again_after_the_lit_word() -> None:
    line = CaptionLine("W" * 20, 0.0, 1.0, (Word("W" * 20, 0.0, 1.0),))

    (_, text) = texts(ass_subtitles([line], style="boxed", options=STYLED))

    shrink = re.search(r"\\q2(\\fscx[\d.]+\\fscy[\d.]+)}", text)
    assert shrink is not None
    assert text.endswith(rf"{{\1c&H00FFFF&}}{'W' * 20}{{\r{shrink.group(1)}}}")


@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_a_line_without_word_timings_is_plain_text_in_the_text_colour(
    style: CaptionStyle,
) -> None:
    line = CaptionLine("no way", 0.0, 1.0)

    document = ass_subtitles([line], style=style, options=STYLED)

    assert texts(document)[-1].endswith(("no way", "NO WAY"))
    assert r"\1c&H00FFFF&" not in document  # nothing to light


# --- Placement ---------------------------------------------------------------------------------

# Each style's one-row caption of "no way that" on the 1080x1920 frame: the text's height (the
# font size; boxed: its box) and how far its outline, shadow and blur reach past it.
BLOCKS: dict[CaptionStyle, tuple[int, float]] = {
    "classic": (84, 7 + 2),
    "bold": (100, 10 + 3),
    "karaoke": (88, 6 + 2),
    "boxed": (104, 0),
    "minimal": (64, 3 + 2 + 3),
}


def block(style: CaptionStyle, document: str) -> tuple[float, float]:
    """The top and bottom rows of `style`'s placed caption, its outline included."""
    ((alignment, _, y),) = anchors(document)
    height, reach = BLOCKS[style]
    if style == "boxed":
        alignment = 5  # the box is always placed by its middle
    top = {8: y, 5: y - height / 2, 2: y - height}[alignment]
    return top - reach, top + height + reach


# Where each style's caption stands on its own: its text's bottom this far above the frame's.
OWN_BOTTOM_PX: dict[CaptionStyle, int] = {
    "classic": 460,
    "bold": 460,
    "karaoke": 460,
    "boxed": 460,
    "minimal": 370,
}


@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_every_offered_placement_is_a_different_height(style: CaptionStyle) -> None:
    # The pickers offer Default (the style's own place), Top and Middle (#353): each must look
    # different, so no two are within a caption's height of each other.
    height, _ = BLOCKS[style]
    own = ass_subtitles(LINES, style=style)
    # Default: the style's bottom margin (MarginV) places it; boxed places its box by hand.
    assert style_line(own)[-2] == str(OWN_BOTTOM_PX[style])
    own_middle = (
        sum(block(style, own)) / 2 if anchors(own) else 1920 - OWN_BOTTOM_PX[style] - height / 2
    )
    assert own_middle == 1920 - OWN_BOTTOM_PX[style] - height / 2
    middles: dict[str, float] = {"default": own_middle}
    for placement in CAPTION_PLACEMENTS:
        options = CaptionOptions(placement=placement)
        top, bottom = block(style, ass_subtitles(LINES, style=style, options=options))
        middles[placement] = (top + bottom) / 2
    assert list(middles) == ["default", "top", "center"]
    rows = sorted(middles.values())
    assert all(lower - upper >= height for upper, lower in itertools.pairwise(rows)), middles


def box_height(document: str) -> int:
    """The height of a ``boxed`` document's (first) box drawing."""
    drawing = texts(document)[0].split("}", 1)[1]
    return max(int(n) for n in re.findall(r"-?\d+", drawing)[1::2])


@pytest.mark.parametrize("style", CAPTION_STYLES)
@pytest.mark.parametrize(
    ("placement", "tall", "wide"),
    [
        pytest.param("top", (8, 540, 300), (8, 960, 169), id="top"),
        pytest.param("center", (5, 540, 960), (5, 960, 540), id="center"),
    ],
)
def test_top_and_center_on_a_one_pane_frame(
    style: CaptionStyle,
    placement: CaptionPlacement,
    tall: tuple[int, int, int],
    wide: tuple[int, int, int],
) -> None:
    options = CaptionOptions(placement=placement)

    for play_res, expected in (((1080, 1920), tall), ((1920, 1080), wide)):
        document = ass_subtitles(LINES, style=style, play_res=play_res, options=options)
        if style == "boxed":
            # The box (and the text on it) is placed by its middle; top hangs the box itself
            # from the row.
            ((alignment, x, y),) = anchors(document)
            assert (alignment, x) == (5, expected[1])
            if placement == "top":
                assert y - box_height(document) / 2 == pytest.approx(expected[2], abs=1)
            else:
                assert y == expected[2]
        else:
            assert anchors(document) == {expected}
        # The style itself (font, colours, outline, margins) doesn't change.
        assert style_line(document) == style_line(
            ass_subtitles(LINES, style=style, play_res=play_res)
        )


def test_placement_heights_scale_with_the_frame() -> None:
    assert (PLACEMENT_TOP_PX, SEAM_CLEARANCE_PX) == (300, 24)
    for height in (960, 1080, 1920, 3840):
        width = round(height * 9 / 16)
        top = ass_subtitles(
            LINES,
            style="classic",
            play_res=(width, height),
            options=CaptionOptions(placement="top"),
        )
        assert anchors(top) == {(8, round(width / 2), round(300 * height / 1920))}


@pytest.mark.parametrize("style", CAPTION_STYLES)
@pytest.mark.parametrize(
    ("play_res", "share", "expected_y"),
    [((1080, 1920), 0.25, 480), ((1920, 1080), 0.9, 972)],
)
def test_placement_y_centres_every_style_at_that_height(
    style: CaptionStyle,
    play_res: tuple[int, int],
    share: float,
    expected_y: int,
) -> None:
    width, _ = play_res
    document = ass_subtitles(
        LINES, style=style, play_res=play_res, options=CaptionOptions(placement_y=share)
    )

    assert anchors(document) == {(5, round(width / 2), expected_y)}


@pytest.mark.parametrize("style", CAPTION_STYLES)
def test_placement_y_keeps_the_block_inside_the_frame(style: CaptionStyle) -> None:
    for share in (0.0, 0.02, 0.98, 1.0):
        document = ass_subtitles(LINES, style=style, options=CaptionOptions(placement_y=share))

        ((alignment, _, y),) = anchors(document)

        assert alignment == 5
        assert 0 <= y <= 1920

    top_y = next(
        iter(anchors(ass_subtitles(LINES, style=style, options=CaptionOptions(placement_y=0.0))))
    )
    bottom_y = next(
        iter(anchors(ass_subtitles(LINES, style=style, options=CaptionOptions(placement_y=1.0))))
    )
    assert top_y[2] < 0.15 * 1920
    assert bottom_y[2] > 0.85 * 1920


def test_placement_wins_over_placement_y_and_replaces_the_center_row() -> None:
    both = CaptionOptions(placement="top", placement_y=0.25)
    assert ass_subtitles(LINES, style="classic", options=both) == ass_subtitles(
        LINES, style="classic", options=CaptionOptions(placement="top")
    )
    placed = ass_subtitles(
        LINES, style="classic", center_y=608, options=CaptionOptions(placement_y=0.25)
    )
    assert anchors(placed) == {(5, 540, 480)}


def test_an_explicit_placement_replaces_the_screenshare_seam() -> None:
    seam = CaptionSeam(608, facecam_below=True)

    placed: tuple[tuple[CaptionPlacement, tuple[int, int, int]], ...] = (
        ("top", (8, 540, 300)),
        ("center", (5, 540, 960)),
    )
    for placement, expected in placed:
        document = ass_subtitles(
            LINES,
            style="classic",
            center_y=608,
            options=CaptionOptions(placement=placement),
            seam=seam,
        )
        assert anchors(document) == {expected}


LAYOUTS: dict[str, tuple[Layout, tuple[int, int]]] = {
    "fill": (CenterCrop(), (1920, 1080)),
    "region": (FixedRegion(0.2, 0.0, 0.32, 1.0, fit="crop"), (1920, 1080)),
    "gameplay": (FitLayout(), (1920, 1080)),
    "split": (StackedLayout(facecam=CAM), (1920, 1080)),
    "split-small-cam": (StackedLayout(facecam=CAM, facecam_fraction=0.15), (1920, 1080)),
    "split-half": (StackedLayout(facecam=CAM, facecam_fraction=0.5), (1920, 1080)),
    "split-big-cam": (StackedLayout(facecam=CAM, facecam_fraction=0.7), (1920, 1080)),
    "screenshare": (ScreenShareLayout(facecam=CAM), (1920, 1080)),
    "screenshare-4-3": (ScreenShareLayout(facecam=CAM), (1440, 1080)),
    "screenshare-tall": (ScreenShareLayout(facecam=CAM), (1080, 960)),
    "screenshare-portrait": (ScreenShareLayout(facecam=CAM), (1080, 1920)),
}


def planned(name: str) -> tuple[Layout, AnyReframePlan]:
    layout, (width, height) = LAYOUTS[name]
    return layout, plan_reframe(layout, width, height)


# A clip framed in parts (#301): the facecam over the gameplay with a facecam pane whose seam
# (346 px) a plain top caption (300 px) would cross, then a 9:16 crop on the streamer.
PARTS = TimedLayout(
    (
        LayoutPart(0.0, 1.2, StackedLayout(facecam=CAM, facecam_fraction=0.18)),
        LayoutPart(1.2, 3.0, CenterCrop(focus=0.4)),
    )
)


def test_a_clip_framed_in_parts_keeps_clear_of_its_split_parts_seam() -> None:
    """#313: one caption position for the whole clip, clear of the facecam parts' seam."""
    plan = plan_reframe(PARTS, 1920, 1080)

    assert caption_seam(PARTS, plan) == CaptionSeam(346, facecam_below=False)
    # Parts without a split have no seam to keep clear of.
    crops = TimedLayout(
        (LayoutPart(0.0, 1.2, CenterCrop()), LayoutPart(1.2, 3.0, CenterCrop(focus=0.3)))
    )
    assert caption_seam(crops, plan_reframe(crops, 1920, 1080)) is None


def test_the_seam_is_between_a_split_layout_s_panes() -> None:
    assert caption_seam(*planned("split")) == CaptionSeam(672, facecam_below=False)
    assert caption_seam(*planned("split-small-cam")) == CaptionSeam(288, facecam_below=False)
    assert caption_seam(*planned("screenshare")) == CaptionSeam(608, facecam_below=True)
    assert caption_seam(*planned("screenshare-portrait")) == CaptionSeam(1248, facecam_below=True)
    for name in ("fill", "region", "gameplay"):
        assert caption_seam(*planned(name)) is None


@pytest.mark.parametrize(
    ("name", "placement", "expected"),
    [
        # Classic's one row is 84 px with 9 px of outline and shadow, so it keeps
        # 24 + 9 = 33 px from the seam.
        # A small facecam pane (288 px): top would touch the seam, so it hangs just below it.
        pytest.param("split-small-cam", "top", (8, 540, 288 + 33), id="top-below-a-low-seam"),
        # Seam at 960: the middle is as near one side as the other, so it goes off the face,
        # which is on top in Split facecam...
        pytest.param("split-half", "center", (5, 540, 960 + 33 + 42), id="center-below"),
        # ...and below in ScreenShare.
        pytest.param("screenshare-tall", "center", (5, 540, 960 - 33 - 42), id="center-above"),
    ],
)  # fmt: skip
def test_a_placement_moves_just_clear_of_the_seam(
    name: str, placement: CaptionPlacement, expected: tuple[int, int, int]
) -> None:
    layout, plan = planned(name)

    document = ass_subtitles(
        LINES,
        style="classic",
        center_y=caption_center_y(layout, plan),
        options=CaptionOptions(placement=placement),
        seam=caption_seam(layout, plan),
    )

    assert anchors(document) == {expected}


@pytest.mark.parametrize("style", CAPTION_STYLES)
@pytest.mark.parametrize("placement", CAPTION_PLACEMENTS)
def test_every_placement_stays_in_the_frame_and_off_any_seam(
    style: CaptionStyle, placement: CaptionPlacement
) -> None:
    options = CaptionOptions(placement=placement)
    height, reach = BLOCKS[style]
    # How far a caption may move to clear a seam: its height and twice its clearance.
    most = height + 2 * (reach + SEAM_CLEARANCE_PX)
    for seam_y in range(200, 1500, 2):
        for facecam_below in (False, True):
            seam = CaptionSeam(seam_y, facecam_below)
            document = ass_subtitles(LINES, style=style, options=options, seam=seam)
            top, bottom = block(style, document)
            assert 0 <= top < bottom <= 1920
            # Clear of the seam (to within the rounding of the anchor to a whole row).
            clear = SEAM_CLEARANCE_PX - 1
            assert bottom <= seam_y - clear or top >= seam_y + clear, (seam_y, top, bottom)
            # Never further from the asked-for place than it takes to clear the seam.
            text_top, text_bottom = top + reach, bottom - reach
            if placement == "top":
                assert 0 <= text_top - PLACEMENT_TOP_PX <= most
            else:
                assert abs((text_top + text_bottom) / 2 - 960) <= most / 2 + 1


def test_every_line_of_a_document_shares_one_place() -> None:
    # A two-row line and a one-row line: both hang from the same row, so captions don't jump.
    lines = [CaptionLine("wait wait wait what happened", 0.0, 2.0), CaptionLine("ok", 2.5, 3.0)]

    document = ass_subtitles(lines, style="bold", options=CaptionOptions(placement="top"))

    assert anchors(document) == {(8, 540, 300)}
    # Near a seam, the tallest line decides: two rows of bold reach 300 + 200 + 13 px.
    near = ass_subtitles(
        lines,
        style="bold",
        options=CaptionOptions(placement="top"),
        seam=CaptionSeam(530, facecam_below=True),
    )
    assert anchors(near) == {(8, 540, 530 + 24 + 13)}


# --- Clip export: the options reach the document ----------------------------------------------


class CachedWords:
    """A transcript cache that already has `SPOKEN`, so no audio is extracted."""

    def get_clip_words(self, start_s: float, end_s: float) -> Sequence[Word]:
        return SPOKEN


def never_transcribe(wav: Path, /) -> list[Word]:
    raise AssertionError("the cached words are used")


def documents_written(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    layout: Layout,
    source_size: tuple[int, int],
    *,
    caption_style: CaptionStyle = "classic",
    caption_options: CaptionOptions | None = None,
) -> list[str]:
    """The ASS documents `export_clip_with_captions` burns in for `layout`, without FFmpeg."""
    written: list[str] = []

    def fake_export(
        request: ExportRequest,
        *,
        filters_for_cut: Callable[[Interval, AnyReframePlan], Sequence[str]],
        **_: object,
    ) -> ExportResult:
        plan = plan_reframe(request.layout, *source_size)
        (subtitles,) = filters_for_cut(request.interval, plan)
        ass = next((tmp_path / "work").glob("*/captions.ass"), None)
        assert ass is not None, subtitles
        written.append(ass.read_text(encoding="utf-8"))
        return ExportResult(
            output=request.output,
            cut=CutPlan(
                requested=request.interval,
                padding=ContextPadding(),
                actual=request.interval,
                clamped_start=False,
                clamped_end=False,
            ),
            layout=request.layout,
            reframe=plan,
            duration_s=request.interval.duration_s,
            width=1080,
            height=1920,
            video_codec="h264",
            audio_codec="aac",
            silent_audio=False,
        )

    (tmp_path / "work").mkdir()
    monkeypatch.setattr(captions_mod.tempfile, "tempdir", str(tmp_path / "work"))
    monkeypatch.setattr(captions_mod, "export_clip", fake_export)
    request = ExportRequest(tmp_path / "vod.mp4", Interval(0.0, 3.0), tmp_path / "out.mp4", layout)
    export_clip_with_captions(
        request,
        transcriber=never_transcribe,
        has_audio=lambda _: True,
        transcript_cache=CachedWords(),
        caption_style=caption_style,
        caption_options=caption_options,
    )
    return written


def test_the_clip_export_renders_its_options_clear_of_the_seam(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    layout = StackedLayout(facecam=CAM, facecam_fraction=0.15)

    (document,) = documents_written(
        monkeypatch,
        tmp_path,
        layout,
        (1920, 1080),
        caption_style="karaoke",
        caption_options=CaptionOptions(
            text_color=GREEN, stroke_color=WHITE, highlight_color=YELLOW, placement="top"
        ),
    )

    assert style_line(document)[3:6] == ["&H0000FFFF", "&H0000FF00", "&H00FFFFFF"]
    # Karaoke's 88 px row keeps 24 + 6 + 2 px from the 288 px seam.
    assert anchors(document) == {(8, 540, 288 + 32)}


def test_the_clip_export_framed_in_parts_places_its_captions_clear_of_the_seam(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (document,) = documents_written(
        monkeypatch, tmp_path, PARTS, (1920, 1080), caption_options=CaptionOptions(placement="top")
    )

    # As on the split layout alone: classic keeps 24 + 9 px below the 346 px seam, in every part.
    assert anchors(document) == {(8, 540, 346 + 33)}


def test_the_clip_export_without_options_is_unchanged(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (document,) = documents_written(
        monkeypatch, tmp_path, ScreenShareLayout(facecam=CAM), (1920, 1080), caption_style="bold"
    )

    assert document == ass_subtitles(LINES, style="bold", center_y=608)


# --- Rendered on synthetic speech media --------------------------------------------------------


@pytest.fixture
def libass() -> None:
    """Skip a render test on an FFmpeg built without libass (no ``subtitles`` filter).

    A missing FFmpeg is still the `ffmpeg` marker's business (tests/conftest.py): it fails
    in CI before this fixture runs.
    """
    if not ffmpeg_supports_subtitles():
        pytest.skip("this FFmpeg has no subtitles filter (it was built without libass)")


def gray_video_with_tone(path: Path, seconds: float = 4.0, size: str = "640x360") -> Path:
    """A mid-gray video with a 440 Hz tone, so white, green and yellow text all stand out."""
    if path.exists():
        return path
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
    stream = ffmpeg_mod.probe(video).video_streams[0]
    raw = tmp_path / f"{video.stem}-{at_s:.2f}.rgb"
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


def render(
    tmp_path: Path,
    name: str,
    layout: Layout,
    options: CaptionOptions,
    style: CaptionStyle = "classic",
) -> Path:
    source = gray_video_with_tone(tmp_path / "vod.mp4")
    request = ExportRequest(source, Interval(0.5, 3.5), tmp_path / f"{name}.mp4", layout)
    result = export_clip_with_captions(
        request, transcriber=FixedWords(), caption_style=style, caption_options=options
    )
    return result.output


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
def test_a_styled_karaoke_clip_renders_green_with_a_white_stroke_turning_yellow(
    tmp_path: Path,
) -> None:
    options = CaptionOptions(
        text_color=GREEN, stroke_color=WHITE, highlight_color=YELLOW, placement="top"
    )
    video = render(tmp_path, "karaoke", CenterCrop(), options, style="karaoke")
    early, late = frame(video, 0.7, tmp_path), frame(video, 1.7, tmp_path)

    # At 0.7 s "no" is lit yellow, left of the green words still to come.
    assert yellow(early).sum() > 300
    assert green(early).sum() > yellow(early).sum()
    assert center_x(yellow(early)) < center_x(green(early))
    # A white stroke around the letters instead of the black outline: only karaoke's own soft
    # drop shadow, 2 px down and to the right, is still dark.
    top, bottom, left, right = bbox(green(early) | yellow(early))
    around = early[top - 10 : bottom + 10, left - 10 : right + 10]
    assert white(around).sum() > 1500
    assert dark(around).sum() < 0.2 * white(around).sum()
    # At the top: the text's top edge hangs from 300 px.
    assert 296 <= bbox(green(early) | yellow(early) | white(early))[0] <= 330
    # By 1.7 s every word is lit.
    assert yellow(late).sum() > 2 * yellow(early).sum()
    assert green(late).sum() < 0.1 * green(early).sum()


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
def test_a_highlight_colour_lights_classic_s_spoken_word(tmp_path: Path) -> None:
    options = CaptionOptions(highlight_color=YELLOW)
    video = render(tmp_path, "classic-lit", CenterCrop(), options)
    first, last = frame(video, 0.7, tmp_path), frame(video, 1.7, tmp_path)

    assert yellow(first).sum() > 200
    assert center_x(yellow(first)) < center_x(white(first))
    assert center_x(yellow(last)) > center_x(white(last))


RENDER_LAYOUTS: dict[str, Layout] = {
    "fill": CenterCrop(),
    "split": StackedLayout(facecam=CAM),
    "screenshare": ScreenShareLayout(facecam=CAM),
}
SEAMS = {"fill": None, "split": 672, "screenshare": 608}


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
@pytest.mark.parametrize("layout_name", list(RENDER_LAYOUTS))
@pytest.mark.parametrize("placement", CAPTION_PLACEMENTS)
def test_each_placement_lands_where_it_says_on_each_layout(
    layout_name: str, placement: CaptionPlacement, tmp_path: Path
) -> None:
    video = render(
        tmp_path, placement, RENDER_LAYOUTS[layout_name], CaptionOptions(placement=placement)
    )

    rgb = frame(video, 1.2, tmp_path)
    top, bottom, left, right = bbox(white(rgb))
    if placement == "top":
        assert 296 <= top <= 330
    elif placement == "center":
        assert (top + bottom) / 2 == pytest.approx(960, abs=20)
    else:
        assert 1440 <= bottom <= 1470
    assert (left + right) / 2 == pytest.approx(540, abs=12)
    seam = SEAMS[layout_name]
    if seam is not None:  # the text and its outline stay clear of the seam
        assert bottom + 9 < seam - 12 or top - 9 > seam + 12


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
def test_a_centered_caption_moves_off_a_seam_in_the_middle(tmp_path: Path) -> None:
    layout = StackedLayout(facecam=CAM, facecam_fraction=0.5)  # seam at 960

    video = render(tmp_path, "half", layout, CaptionOptions(placement="center"))

    top, bottom, _, _ = bbox(white(frame(video, 1.2, tmp_path)))
    # Below the seam, off the facecam on top, and only as far as it must go.
    assert 960 + 24 <= top <= 960 + 24 + 40
    assert bottom < 960 + 24 + 84 + 40


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
def test_a_clip_framed_in_parts_shows_its_caption_in_one_place_clear_of_the_seam(
    tmp_path: Path,
) -> None:
    """#313: the caption doesn't jump at a part's edge and never sits on the facecam seam."""
    video = render(tmp_path, "parts", PARTS, CaptionOptions(placement="top"))

    split, crop = frame(video, 0.7, tmp_path), frame(video, 1.7, tmp_path)

    split_top, split_bottom, _, _ = bbox(white(split))
    crop_top, crop_bottom, _, _ = bbox(white(crop))
    # Hung just below the 346 px seam (the plain top, 300 px, would cross it), outline included.
    assert 346 + 24 <= split_top <= 346 + 24 + 30
    # The same place after the framing changed to the crop.
    assert abs(crop_top - split_top) <= 4
    assert abs(crop_bottom - split_bottom) <= 12


@pytest.mark.ffmpeg
@pytest.mark.usefixtures("libass")
def test_the_highlights_video_renders_the_caption_options(tmp_path: Path) -> None:
    source = gray_video_with_tone(tmp_path / "vod.mp4", size="1280x720")

    rendered = render_highlights(
        HighlightsRequest(
            source=source,
            segments=[Segment("c001", 0.5, 3.0)],
            output=tmp_path / "out.mp4",
            captions=True,
            caption_style="bold",
            caption_options=CaptionOptions(
                text_color=GREEN, stroke_color=WHITE, highlight_color=YELLOW, placement="top"
            ),
        ),
        transcriber=FixedWords(),
    )

    rgb = frame(rendered.output, 0.7, tmp_path)
    assert (rendered.width, rendered.height) == (1920, 1080)
    # "NO" lit yellow, left of the green words, with a white stroke.
    assert yellow(rgb).sum() > 100
    assert green(rgb).sum() > yellow(rgb).sum()
    assert center_x(yellow(rgb)) < center_x(green(rgb))
    assert white(rgb).sum() > 500
    # The top of the 16:9 frame: 300 * 1080 / 1920 = 169 px down.
    assert 165 <= bbox(green(rgb) | yellow(rgb) | white(rgb))[0] <= 190
