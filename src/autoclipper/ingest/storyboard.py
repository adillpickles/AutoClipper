"""Pictures of a whole video, before anything of it is downloaded.

Twitch and YouTube keep small pictures of a video, taken every few seconds, for their players' seek
bars: sheets of them in a grid, which yt-dlp lists as "storyboard" formats. `storyboard_from_info`
picks the one to use and `film_strip` puts evenly spaced pictures side by side in one JPEG, for the
setup page's range strip (docs/architecture/api-contract.md § 3.10a). Nothing is saved.
"""

import logging
import math
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

import httpx

if TYPE_CHECKING:
    import numpy as np
    import numpy.typing as npt

log = logging.getLogger(__name__)

FRAME_WIDTH: Final = 160
FRAME_HEIGHT: Final = 90
MIN_FRAMES: Final = 1
MAX_FRAMES: Final = 24
DEFAULT_FRAMES: Final = 8

_TIMEOUT_S: Final = 10.0
_MAX_SHEET_BYTES: Final = 8 * 1024 * 1024
_MAX_DOWNLOADS: Final = 6

type SheetFetcher = Callable[[str], bytes]
"""Downloads one sheet of pictures; tests pass a fake."""


class StoryboardError(Exception):
    """None of the pictures could be read."""


@dataclass(frozen=True)
class Storyboard:
    """A video's seek pictures: `sheets` (https URLs), each a grid of pictures read row by row."""

    sheets: tuple[str, ...]
    columns: int
    rows: int
    width: int
    height: int
    pictures_per_s: float


def storyboard_from_info(info: Mapping[str, object]) -> Storyboard | None:
    """The seek pictures in yt-dlp's info dict, or None when the site has none for the video.

    The smallest ones at least `FRAME_HEIGHT` tall, else the tallest.
    """
    formats = info.get("formats")
    if not isinstance(formats, Sequence):
        return None
    found = [board for f in formats if (board := _storyboard(f)) is not None]
    if not found:
        return None
    tall = [board for board in found if board.height >= FRAME_HEIGHT]
    if tall:
        return min(tall, key=lambda board: board.height)
    return max(found, key=lambda board: board.height)


def _storyboard(entry: object) -> Storyboard | None:
    if not isinstance(entry, Mapping) or entry.get("format_note") != "storyboard":
        return None
    fragments = entry.get("fragments")
    if not isinstance(fragments, Sequence):
        return None
    sheets = [f.get("url") for f in fragments if isinstance(f, Mapping)]
    columns, rows, width, height = (entry.get(k) for k in ("columns", "rows", "width", "height"))
    rate = entry.get("fps")
    if (
        not sheets
        or not all(isinstance(url, str) and url.startswith("https://") for url in sheets)
        or not all(isinstance(n, int) and n > 0 for n in (columns, rows, width, height))
        or not isinstance(rate, int | float)
        or not math.isfinite(rate)
        or rate <= 0
    ):
        return None
    return Storyboard(
        sheets=tuple(str(url) for url in sheets),
        columns=int(str(columns)),
        rows=int(str(rows)),
        width=int(str(width)),
        height=int(str(height)),
        pictures_per_s=float(rate),
    )


def film_strip(
    board: Storyboard,
    duration_s: float,
    count: int = DEFAULT_FRAMES,
    *,
    fetch: SheetFetcher | None = None,
) -> bytes:
    """`count` pictures side by side as a JPEG, each from the middle of its share of the video.

    A picture that can't be read shows its nearest neighbour.

    Raises:
        ValueError: `count` is outside `MIN_FRAMES`-`MAX_FRAMES`, or `duration_s` isn't positive.
        StoryboardError: None of the pictures could be read.
    """
    import cv2  # Deferred, as everywhere: importing OpenCV takes a while.

    if not MIN_FRAMES <= count <= MAX_FRAMES:
        raise ValueError(f"count must be {MIN_FRAMES}-{MAX_FRAMES}, got {count}")
    if not (math.isfinite(duration_s) and duration_s > 0):
        raise ValueError(f"duration_s must be positive, got {duration_s}")
    per_sheet = board.columns * board.rows
    last = len(board.sheets) * per_sheet - 1
    picks = [
        min(int((k + 0.5) / count * duration_s * board.pictures_per_s), last) for k in range(count)
    ]
    needed = sorted({pick // per_sheet for pick in picks})
    download = _download_sheet if fetch is None else fetch
    with ThreadPoolExecutor(min(_MAX_DOWNLOADS, len(needed))) as pool:
        sheets = dict(
            zip(
                needed,
                pool.map(lambda i: _read_sheet(board.sheets[i], download), needed),
                strict=True,
            )
        )
    frames = [_picture(sheets[pick // per_sheet], pick % per_sheet, board) for pick in picks]
    readable = [i for i, frame in enumerate(frames) if frame is not None]
    if not readable:
        raise StoryboardError("none of the video's preview pictures could be read")
    row = [frames[min(readable, key=lambda j, i=i: abs(j - i))] for i in range(count)]
    ok, encoded = cv2.imencode(".jpg", cv2.hconcat(row), [cv2.IMWRITE_JPEG_QUALITY, 80])  # pyright: ignore[reportArgumentType, reportCallIssue]
    if not ok:
        raise StoryboardError("the preview pictures couldn't be written as a JPEG")
    return encoded.tobytes()


def _download_sheet(url: str) -> bytes:
    with httpx.Client(timeout=_TIMEOUT_S, follow_redirects=True) as http:
        response = http.get(url)
    response.raise_for_status()
    return response.content


def _read_sheet(url: str, fetch: SheetFetcher) -> "npt.NDArray[np.uint8] | None":
    import cv2
    import numpy as np

    try:
        data = fetch(url)
        if len(data) > _MAX_SHEET_BYTES:
            raise ValueError(f"{len(data)} bytes")
        image: Any = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    except Exception as exc:  # the network or a file that isn't a picture: the strip does without
        log.warning("couldn't read a sheet of preview pictures: %s", type(exc).__name__)
        return None
    return image


def _picture(
    sheet: "npt.NDArray[np.uint8] | None", index: int, board: Storyboard
) -> "npt.NDArray[np.uint8] | None":
    """Picture `index` of a sheet, cropped to 16:9 and `FRAME_WIDTH` x `FRAME_HEIGHT`.

    A last sheet can have fewer rows than the rest, so the size comes from the sheet's width.
    """
    import cv2

    if sheet is None:
        return None
    width = sheet.shape[1] // board.columns
    height = round(width * board.height / board.width)
    row, column = divmod(index, board.columns)
    cell = sheet[row * height : (row + 1) * height, column * width : (column + 1) * width]
    if width == 0 or height == 0 or cell.shape[0] < height:
        return None
    crop_w = min(width, round(height * FRAME_WIDTH / FRAME_HEIGHT))
    crop_h = min(height, round(width * FRAME_HEIGHT / FRAME_WIDTH))
    top, left = (height - crop_h) // 2, (width - crop_w) // 2
    cropped = cell[top : top + crop_h, left : left + crop_w]
    resized: Any = cv2.resize(cropped, (FRAME_WIDTH, FRAME_HEIGHT), interpolation=cv2.INTER_AREA)
    return resized
