"""The setup page's strip of pictures (§ 3.10a): picking the seek pictures and joining them.

No network: the sheets are made here, each picture one flat grey level.
"""

import math
from typing import Any

import cv2
import numpy as np
import pytest

from autoclipper.ingest.storyboard import (
    FRAME_HEIGHT,
    FRAME_WIDTH,
    MAX_FRAMES,
    Storyboard,
    StoryboardError,
    film_strip,
    storyboard_from_info,
)


def entry(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "format_note": "storyboard",
        "columns": 5,
        "rows": 5,
        "width": 160,
        "height": 90,
        "fps": 0.1,
        "fragments": [{"url": "https://img.example/a.jpg", "duration": 250.0}],
    }
    base.update(overrides)
    return base


def sheet(levels: list[int], *, columns: int, width: int = 160, height: int = 90) -> bytes:
    """A sheet whose pictures are flat grey, `levels` read row by row."""
    rows = math.ceil(len(levels) / columns)
    image = np.zeros((rows * height, columns * width, 3), dtype=np.uint8)
    for i, level in enumerate(levels):
        row, column = divmod(i, columns)
        image[row * height : (row + 1) * height, column * width : (column + 1) * width] = level
    ok, data = cv2.imencode(".png", image)
    assert ok
    return data.tobytes()


def levels_of(strip: bytes) -> list[int]:
    """The grey level in the middle of each picture of a strip."""
    image: Any = cv2.imdecode(np.frombuffer(strip, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert image.shape[0] == FRAME_HEIGHT
    assert image.shape[1] % FRAME_WIDTH == 0
    count = image.shape[1] // FRAME_WIDTH
    return [
        int(image[FRAME_HEIGHT // 2, i * FRAME_WIDTH + FRAME_WIDTH // 2, 0]) for i in range(count)
    ]


def board(sheets: int = 2, **overrides: int) -> Storyboard:
    size = {"columns": 2, "rows": 2, "width": 160, "height": 90} | overrides
    urls = tuple(f"https://img.example/{i}.jpg" for i in range(sheets))
    return Storyboard(sheets=urls, pictures_per_s=0.1, **size)


def test_the_smallest_pictures_tall_enough_are_used() -> None:
    info = {
        "formats": [
            {"format_note": "1080p", "height": 1080, "url": "https://img.example/v.mp4"},
            entry(width=48, height=27),
            entry(width=320, height=180),
            entry(width=160, height=90),
        ]
    }
    found = storyboard_from_info(info)
    assert found is not None
    assert (found.width, found.height) == (160, 90)
    assert found.pictures_per_s == 0.1

    # Without any that tall, the tallest there is.
    small = storyboard_from_info({"formats": [entry(width=48, height=27), entry(height=45)]})
    assert small is not None
    assert small.height == 45


@pytest.mark.parametrize(
    "info",
    [
        {},
        {"formats": None},
        {"formats": [{"format_note": "1080p"}, None]},
        {"formats": [entry(fragments=[])]},
        {"formats": [entry(fragments=None)]},
        {"formats": [entry(fragments=[{"url": "http://img.example/a.jpg"}])]},
        {"formats": [entry(fragments=[{"duration": 5}])]},
        {"formats": [entry(columns=0)]},
        {"formats": [entry(rows=None)]},
        {"formats": [entry(fps=0)]},
        {"formats": [entry(fps=math.nan)]},
        {"formats": [entry(fps=None)]},
    ],
)
def test_a_video_without_usable_seek_pictures_has_none(info: dict[str, object]) -> None:
    assert storyboard_from_info(info) is None


def test_a_strip_takes_pictures_evenly_from_the_whole_video() -> None:
    # 8 pictures, one every 10 s of an 80 s video, on two sheets.
    data = {
        "https://img.example/0.jpg": sheet([10, 40, 70, 100], columns=2),
        "https://img.example/1.jpg": sheet([130, 160, 190, 220], columns=2),
    }
    strip = film_strip(board(), 80.0, 4, fetch=data.__getitem__)
    assert strip.startswith(b"\xff\xd8")
    # The middles of the four quarters are 10, 30, 50 and 70 s.
    assert levels_of(strip) == pytest.approx([40, 100, 160, 220], abs=4)


def test_only_the_sheets_the_strip_needs_are_downloaded() -> None:
    asked: list[str] = []

    def fetch(url: str) -> bytes:
        asked.append(url)
        return sheet([50, 50, 50, 50], columns=2)

    film_strip(board(sheets=20), 800.0, 2, fetch=fetch)
    assert sorted(asked) == ["https://img.example/15.jpg", "https://img.example/5.jpg"]


def test_a_sheet_that_cannot_be_read_shows_its_neighbour() -> None:
    def fetch(url: str) -> bytes:
        if url.endswith("0.jpg"):
            raise OSError("offline")
        return sheet([130, 160, 190, 220], columns=2)

    strip = film_strip(board(), 80.0, 4, fetch=fetch)
    assert levels_of(strip) == pytest.approx([160, 160, 160, 220], abs=4)


def test_a_short_last_sheet_and_pictures_past_the_end_are_fine() -> None:
    # The last sheet has one row instead of two; the video runs a little past its pictures.
    data = {
        "https://img.example/0.jpg": sheet([10, 40, 70, 100], columns=2),
        "https://img.example/1.jpg": sheet([130, 160], columns=2),
    }
    strip = film_strip(board(), 70.0, 7, fetch=data.__getitem__)
    assert levels_of(strip) == pytest.approx([10, 40, 70, 100, 130, 160, 160], abs=4)


def test_a_tall_picture_is_cropped_to_16_9() -> None:
    tall = np.full((400, 200, 3), 200, dtype=np.uint8)
    tall[:100] = 0
    tall[300:] = 0
    ok, data = cv2.imencode(".png", tall)
    assert ok
    one = board(sheets=1, columns=1, rows=1, width=100, height=200)
    strip = film_strip(one, 10.0, 1, fetch=lambda _: data.tobytes())
    image: Any = cv2.imdecode(np.frombuffer(strip, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert image.shape == (FRAME_HEIGHT, FRAME_WIDTH, 3)
    assert image.min() > 180  # only the middle, none of the black above and below


@pytest.mark.parametrize("data", [b"", b"not a picture"])
def test_no_readable_sheet_is_an_error(data: bytes) -> None:
    with pytest.raises(StoryboardError):
        film_strip(board(), 80.0, 4, fetch=lambda _: data)


@pytest.mark.parametrize(
    ("duration_s", "count"),
    [(80.0, 0), (80.0, MAX_FRAMES + 1), (0.0, 4), (math.inf, 4)],
)
def test_nonsense_requests_are_refused(duration_s: float, count: int) -> None:
    with pytest.raises(ValueError, match=r"count|duration_s"):
        film_strip(board(), duration_s, count, fetch=lambda _: b"")
