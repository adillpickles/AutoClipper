"""What the caption tests share: the spoken words, the render timeout, and readers of the ASS
documents `autoclipper.export.captions.ass_subtitles` writes.

Imported by ``test_caption_styles.py`` and ``test_caption_options.py`` (``tests/export`` is put
on the import path by its ``conftest.py``).
"""

from typing import Final

from autoclipper.export.captions import Word

TIMEOUT_S: Final = 240.0
"""How long one real FFmpeg render in these tests may take."""

SPOKEN: Final = (Word("no", 0.5, 0.9), Word("way", 1.0, 1.4), Word("that", 1.5, 1.9))
""""no way that" spoken word by word, then a pause; clip time. One row in every style."""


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


def texts(document: str) -> list[str]:
    """Each event's text (its tenth field, commas kept)."""
    return [fields[9] for fields in dialogues(document)]
