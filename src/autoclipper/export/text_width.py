"""Estimate how wide a line of bold caption text renders, without loading a font.

The ``boxed`` caption style (`autoclipper.export.captions`) draws its rounded box as an ASS
shape, so it needs the text's width before libass renders it; ``bold`` and ``karaoke`` use it
to shrink a word too wide for the frame. The captions use Arial Bold, so a table of its advance
widths gives the width to within kerning. On Linux, libass gets "Arial" from fontconfig, which
maps it to a metric-compatible font (Liberation Sans, Arimo) only when one is installed
(``fonts-liberation``); otherwise it falls back to a wider font such as DejaVu Sans, and text
renders wider than measured here. Characters outside the table (other scripts, emoji) count as
`FALLBACK_ADVANCE`.

Sizes follow libass: an ASS font size is the font's ``usWinAscent + usWinDescent`` (VSFilter's
convention), 2288 units for Arial, so a character `advance` units wide is
``advance * font_size / 2288`` pixels.
"""

from typing import Final

# Arial Bold's ``usWinAscent + usWinDescent``, in font units (2048 per em).
SIZE_UNITS: Final = 2288
# Advance widths in font units for U+0020-U+007E and U+00A0-U+00FF.
_ASCII: Final[tuple[int, ...]] = (
    569, 682, 971, 1139, 1139, 1821, 1479, 487, 682, 682, 797, 1196, 569, 682, 569, 569,
    1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 682, 682, 1196, 1196, 1196,
    1251, 1997, 1479, 1479, 1479, 1479, 1366, 1251, 1593, 1479, 569, 1139, 1479, 1251, 1706,
    1479, 1593, 1366, 1593, 1479, 1366, 1251, 1479, 1366, 1933, 1366, 1366, 1251, 682, 569,
    682, 1196, 1139, 682, 1139, 1251, 1139, 1251, 1139, 682, 1251, 1251, 569, 569, 1139,
    569, 1821, 1251, 1251, 1251, 1251, 797, 1139, 682, 1251, 1139, 1593, 1139, 1139, 1024,
    797, 573, 797, 1196,
)  # fmt: skip
_LATIN1: Final[tuple[int, ...]] = (
    569, 682, 1139, 1139, 1139, 1139, 573, 1139, 682, 1509, 758, 1139, 1196, 682, 1509,
    1131, 819, 1124, 682, 682, 682, 1180, 1139, 682, 682, 682, 748, 1139, 1708, 1708, 1708,
    1251, 1479, 1479, 1479, 1479, 1479, 1479, 2048, 1479, 1366, 1366, 1366, 1366, 569, 569,
    569, 569, 1479, 1479, 1593, 1593, 1593, 1593, 1593, 1196, 1593, 1479, 1479, 1479, 1479,
    1366, 1366, 1251, 1139, 1139, 1139, 1139, 1139, 1139, 1821, 1139, 1139, 1139, 1139,
    1139, 569, 569, 569, 569, 1251, 1251, 1251, 1251, 1251, 1251, 1251, 1124, 1251, 1251,
    1251, 1251, 1251, 1139, 1251, 1139,
)  # fmt: skip
# A wide-ish guess for anything else, so the box errs on the roomy side.
FALLBACK_ADVANCE: Final = 1400


def _advance(char: str) -> int:
    code = ord(char)
    if 0x20 <= code <= 0x7E:
        return _ASCII[code - 0x20]
    if 0xA0 <= code <= 0xFF:
        return _LATIN1[code - 0xA0]
    return FALLBACK_ADVANCE


def bold_text_width(text: str, font_size: float) -> float:
    """The rendered width in pixels of `text` in Arial Bold at ASS size `font_size`."""
    return sum(_advance(char) for char in text) * font_size / SIZE_UNITS
