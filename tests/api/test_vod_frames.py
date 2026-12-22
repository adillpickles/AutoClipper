"""``GET /vods/{video_id}/frames`` (§ 3.10a): the setup page's strip of pictures.

No network: yt-dlp's info dict and the sheets of pictures are fakes.
"""

from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any, Literal

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools

type JobRunner = Literal["mock", "pipeline"]

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
YT = "AbCdEfGhIjK"
TWITCH_ID = "2941757172"


def info(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "id": YT,
        "title": "A YouTube video",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "uploader_id": "@SomeChannel",
        "duration": 400,
        "live_status": "not_live",
        "timestamp": 1764000000,
        "formats": [
            {
                "format_note": "storyboard",
                "columns": 2,
                "rows": 2,
                "width": 160,
                "height": 90,
                "fps": 0.01,
                "fragments": [{"url": "https://img.example/sheet.jpg"}],
            }
        ],
    }
    base.update(overrides)
    return base


def picture_sheet(_: str) -> bytes:
    ok, data = cv2.imencode(".png", np.full((180, 320, 3), 90, dtype=np.uint8))
    assert ok
    return data.tobytes()


def unused_fetcher(video_id: str, begin_s: float, end_s: float) -> VideoSegment:
    raise AssertionError(f"no job runs here ({video_id} {begin_s}-{end_s})")


class Pages:
    """A fake yt-dlp that remembers which pages were read."""

    def __init__(self, answer: Mapping[str, object] | Exception) -> None:
        self.answer = answer
        self.asked: list[str] = []

    def __call__(self, url: str) -> Mapping[str, object]:
        self.asked.append(url)
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


@pytest.fixture
def make_client(tmp_path: Path) -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []
    sample = tmp_path / "preview.mp4"
    sample.write_bytes(b"preview" * 100)

    def make(
        pages: Pages,
        *,
        fetch: Callable[[str], bytes] = picture_sheet,
        runner: JobRunner = "pipeline",
    ) -> TestClient:
        service = MockService(
            samples=SampleMedia(sample),
            output_dir=tmp_path / "artifacts",
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            job_runner=runner,
            lexicon=load_lexicon(LEXICON_PATH),
            tools_for=IngestTools,
            segment_fetcher=unused_fetcher,
            step_s=0.0,
            synchronous=True,
        )
        client = TestClient(create_app(service, youtube_info=pages, sheet_fetcher=fetch))
        client.__enter__()
        clients.append(client)
        return client

    yield make
    for client in clients:
        client.__exit__(None, None, None)


def width_of(content: bytes) -> int:
    image: Any = cv2.imdecode(np.frombuffer(content, dtype=np.uint8), cv2.IMREAD_COLOR)
    return int(image.shape[1])


def test_a_youtube_strip_reuses_the_page_the_lookup_read(
    make_client: Callable[..., TestClient],
) -> None:
    pages = Pages(info())
    client = make_client(pages)
    lookup = client.get(f"{API}/vods/lookup", params={"vod": f"https://youtu.be/{YT}"})
    assert lookup.status_code == 200, lookup.text

    response = client.get(f"{API}/vods/{lookup.json()['video_id']}/frames", params={"count": 5})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpeg"
    assert response.headers["cache-control"] == "private, max-age=3600"
    assert width_of(response.content) == 5 * 160
    assert len(pages.asked) == 1


def test_a_twitch_strip_reads_the_vod_page_once(make_client: Callable[..., TestClient]) -> None:
    pages = Pages(info())
    client = make_client(pages)
    first = client.get(f"{API}/vods/{TWITCH_ID}/frames")
    again = client.get(f"{API}/vods/{TWITCH_ID}/frames", params={"count": 3})
    assert width_of(first.content) == 8 * 160
    assert width_of(again.content) == 3 * 160
    assert pages.asked == [f"https://www.twitch.tv/videos/{TWITCH_ID}"]


@pytest.mark.parametrize("answer", [info(formats=[]), RuntimeError("offline")])
def test_a_video_without_pictures_answers_204(
    make_client: Callable[..., TestClient], answer: Mapping[str, object] | Exception
) -> None:
    response = make_client(Pages(answer)).get(f"{API}/vods/{TWITCH_ID}/frames")
    assert response.status_code == 204
    assert response.content == b""
    assert response.headers["cache-control"] == "no-store"


def test_expired_picture_links_are_read_again(make_client: Callable[..., TestClient]) -> None:
    pages = Pages(info())
    broken = True

    def fetch(url: str) -> bytes:
        if broken:
            raise OSError("403")
        return picture_sheet(url)

    client = make_client(pages, fetch=fetch)
    assert client.get(f"{API}/vods/{TWITCH_ID}/frames").status_code == 204
    broken = False
    assert client.get(f"{API}/vods/{TWITCH_ID}/frames").status_code == 200
    assert len(pages.asked) == 2


def test_the_mock_has_no_pictures_and_asks_nobody(make_client: Callable[..., TestClient]) -> None:
    pages = Pages(info())
    client = make_client(pages, runner="mock")
    assert client.get(f"{API}/vods/9000000001/frames").status_code == 204
    assert pages.asked == []


@pytest.mark.parametrize(
    ("path", "code"),
    [
        ("not-a-vod/frames", "invalid_vod_link"),
        (f"{TWITCH_ID}/frames?count=0", "invalid_request"),
        (f"{TWITCH_ID}/frames?count=25", "invalid_request"),
        (f"{TWITCH_ID}/frames?size=3", "invalid_request"),
    ],
)
def test_bad_requests_use_the_error_envelope(
    make_client: Callable[..., TestClient], path: str, code: str
) -> None:
    pages = Pages(info())
    response = make_client(pages).get(f"{API}/vods/{path}")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == code
    assert pages.asked == []
