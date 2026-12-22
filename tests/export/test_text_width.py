"""Direct unit tests for the Arial Bold caption width estimate."""

import pytest

from autoclipper.export.text_width import FALLBACK_ADVANCE, SIZE_UNITS, bold_text_width


def test_constants_match_the_documented_metrics() -> None:
    assert SIZE_UNITS == 2288
    assert FALLBACK_ADVANCE == 1400


@pytest.mark.parametrize("font_size", [0.0, 1.0, 48.0, 100.0])
def test_empty_text_has_zero_width(font_size: float) -> None:
    assert bold_text_width("", font_size) == 0.0


def test_zero_font_size_has_zero_width() -> None:
    assert bold_text_width("Loud chat moment", 0.0) == 0.0


@pytest.mark.parametrize(
    ("char", "advance"),
    [
        pytest.param(" ", 569, id="space-start-of-ascii-table"),
        pytest.param("A", 1479, id="uppercase-a"),
        pytest.param("~", 1196, id="tilde-end-of-ascii-table"),
        pytest.param("\u007f", FALLBACK_ADVANCE, id="del-outside-table"),
        pytest.param("\u009f", FALLBACK_ADVANCE, id="c1-control-outside-table"),
        pytest.param("\u00a0", 569, id="nbsp-start-of-latin1-table"),
        pytest.param("\u00ff", 1139, id="y-diaeresis-end-of-latin1-table"),
        pytest.param("\u0100", FALLBACK_ADVANCE, id="first-char-after-table"),
        pytest.param("\u4e00", FALLBACK_ADVANCE, id="cjk-fallback"),
        pytest.param("\U0001f600", FALLBACK_ADVANCE, id="emoji-fallback"),
        pytest.param("\n", FALLBACK_ADVANCE, id="newline-fallback"),
        pytest.param("\u0301", FALLBACK_ADVANCE, id="combining-mark-fallback"),
    ],
)
def test_single_character_width_at_full_font_size(char: str, advance: int) -> None:
    assert bold_text_width(char, SIZE_UNITS) == pytest.approx(float(advance))


def test_ascii_digits_all_share_one_advance() -> None:
    assert bold_text_width("0123456789", SIZE_UNITS) == pytest.approx(10 * 1139)


def test_width_scales_linearly_with_font_size() -> None:
    text = "Loud audio & laughing chat"
    base = bold_text_width(text, 48.0)
    assert base == pytest.approx(bold_text_width(text, 96.0) / 2)
    assert base == pytest.approx(bold_text_width(text, 2288.0) * 48.0 / SIZE_UNITS)


def test_width_is_additive_across_characters() -> None:
    assert bold_text_width("ab", 72.0) == pytest.approx(
        bold_text_width("a", 72.0) + bold_text_width("b", 72.0)
    )
    assert bold_text_width("Hi! \u00e9", 72.0) == pytest.approx(
        sum(bold_text_width(ch, 72.0) for ch in "Hi! \u00e9")
    )


def test_mixed_text_uses_fallback_for_unknown_characters() -> None:
    known = bold_text_width("AB", 100.0)
    unknown = bold_text_width("\u4e16\u754c", 100.0)
    assert unknown == pytest.approx(2 * FALLBACK_ADVANCE * 100.0 / SIZE_UNITS)
    assert bold_text_width("AB\u4e16\u754c", 100.0) == pytest.approx(known + unknown)
