"""Tests for downloading several HLS fragments at once (`autoclipper.ingest.hls`).

The real yt-dlp fetches a made-up playlist from 127.0.0.1. Threads are held at the moments that
matter, so each test hits its case every time.
"""

import json
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from yt_dlp.downloader.hls import HlsFD
from yt_dlp.utils import DownloadError

from autoclipper.ingest import hls
from autoclipper.ingest.media import (
    PART_BYTES,
    PART_FRAGMENT,
    TWITCH_CONCURRENT_FRAGMENTS,
    DownloadNetworkError,
    DownloadRequest,
    YtDlpDownloader,
    classify_download_error,
)

STEM = "9000000001.download"
SEGMENTS = [bytes([n]) * (1000 + n) for n in range(12)]
AUDIO = b"".join(SEGMENTS)
LIMIT_S = 20.0

MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2"\naudio.m3u8\n'
PLAYLIST = "\n".join(
    [
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:10",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        *(line for n in range(len(SEGMENTS)) for line in ("#EXTINF:10.0,", f"{n}.ts")),
        "#EXT-X-ENDLIST\n",
    ]
)


def wait_until(condition: Callable[[], bool]) -> None:
    deadline = time.monotonic() + LIMIT_S
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.005)


@dataclass
class Server:
    """A playlist of `SEGMENTS`.

    Attributes:
        url: The master playlist.
        status: The error a segment is answered with, by its number.
        before: Called before a segment is answered, by its number.
        halfway: Called once half of a segment is sent, by its number.
        requested: The segments asked for, in order.
    """

    url: str = ""
    status: dict[int, int] = field(default_factory=dict)
    before: dict[int, Callable[[], None]] = field(default_factory=dict)
    halfway: dict[int, Callable[[], None]] = field(default_factory=dict)
    requested: list[int] = field(default_factory=list)


@pytest.fixture
def server() -> Iterator[Server]:
    state = Server()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            name = self.path.removeprefix("/")
            if name.endswith(".m3u8"):
                body = (MASTER if name == "master.m3u8" else PLAYLIST).encode()
            else:
                n = int(name.removesuffix(".ts"))
                state.requested.append(n)
                state.before.get(n, lambda: None)()
                if n in state.status:
                    self.send_error(state.status[n])
                    return
                body = SEGMENTS[n]
                start = int((self.headers.get("Range") or "bytes=0-")[len("bytes=") : -1])
                if start >= len(body):  # as Twitch answers a request for "the rest" of it
                    self.send_error(416)
                    return
                if start:
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
                    self.send_header("Content-Length", str(len(body) - start))
                    self.end_headers()
                    self.wfile.write(body[start:])
                    return
                if n in state.halfway:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body[: len(body) // 2])
                    state.halfway[n]()
                    self.wfile.write(body[len(body) // 2 :])
                    return
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.apple.mpegurl")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    class Httpd(ThreadingHTTPServer):
        # All segments are asked for at once. Python's 5 waiting connections are too few on macOS,
        # which resets the rest, where Linux tries them again by itself.
        request_queue_size = 64

    httpd = Httpd(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    state.url = f"http://127.0.0.1:{httpd.server_port}/master.m3u8"
    try:
        yield state
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(5)


def download(server: Server, output_dir: Path, **options: object) -> bytes:
    fast = {"http": lambda n: 0, "fragment": lambda n: 0}
    downloader = YtDlpDownloader(
        {"retries": 1, "fragment_retries": 1, "retry_sleep_functions": fast, **options}
    )
    return downloader(DownloadRequest(server.url, output_dir, STEM)).path.read_bytes()


def when_reading(
    monkeypatch: pytest.MonkeyPatch, number: int, action: Callable[[dict[str, Any]], None]
) -> None:
    """Call `action` when the 1-based fragment `number` is about to be appended."""
    # Any: yt-dlp's context dict.
    original: Any = HlsFD._read_fragment  # pyright: ignore[reportAttributeAccessIssue]

    def read(self: HlsFD, ctx: dict[str, Any]) -> bytes | None:
        content = original(self, ctx)
        if ctx["fragment_filename_sanitized"].endswith(f"-Frag{number}"):
            action(ctx)
        return content

    monkeypatch.setattr(HlsFD, "_read_fragment", read)


def test_fragments_download_at_once_and_join_in_order(server: Server, tmp_path: Path) -> None:
    # The first segment is answered only once the last of the first eight has been asked for.
    server.before[0] = lambda: wait_until(
        lambda: TWITCH_CONCURRENT_FRAGMENTS - 1 in server.requested
    )
    daemons: set[bool] = set()

    def hook(status: dict[str, object]) -> None:
        if status["status"] == "downloading":
            daemons.add(threading.current_thread().daemon)

    assert download(server, tmp_path, progress_hooks=[hook]) == AUDIO

    assert sorted(server.requested) == list(range(len(SEGMENTS)))
    assert daemons == {True}  # closing the app doesn't wait for them
    assert [path.name for path in tmp_path.iterdir()] == [f"{STEM}.mp4"]


def test_a_resumed_download_continues_after_the_last_joined_fragment(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Segments 3 to 11 finish while segment 1 is being joined; then segment 2 fails for good.
    finished = [0]

    def hook(status: dict[str, Any]) -> None:
        finished[0] = max(finished[0], status.get("fragment_index") or 0)

    part = tmp_path / f"{STEM}.mp4.part"
    joined = len(SEGMENTS[0] + SEGMENTS[1])
    server.before[2] = lambda: wait_until(lambda: part.stat().st_size == joined)
    server.status[2] = 404
    with monkeypatch.context() as patched:
        when_reading(patched, 2, lambda _ctx: wait_until(lambda: finished[0] >= 11))
        with pytest.raises(DownloadError, match="404"):
            download(server, tmp_path, progress_hooks=[hook])
    assert part.read_bytes() == SEGMENTS[0] + SEGMENTS[1]
    server.status.clear()
    server.requested.clear()

    assert download(server, tmp_path) == AUDIO

    assert server.requested == [2]  # the ones already on disk aren't fetched again


def test_a_failed_fragment_loses_none_of_the_earlier_ones(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Segment 2 fails for good, which closes the file, just before segment 1 is joined.
    server.status[2] = 403
    with monkeypatch.context() as patched:
        when_reading(patched, 2, lambda ctx: wait_until(lambda: ctx["dest_stream"].closed))
        with pytest.raises(DownloadError) as failed:
            download(server, tmp_path)
    # The failed request is what's reported, not the closed file.
    assert isinstance(classify_download_error(failed.value, "9000000001"), DownloadNetworkError)
    server.status.clear()

    assert download(server, tmp_path) == AUDIO


@pytest.mark.parametrize("joined", [1, 3])
def test_closing_between_a_join_and_its_checkpoint_neither_repeats_nor_restarts(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, joined: int
) -> None:
    checkpoints: list[Path] = []

    def replace(new: Path, path: Path) -> None:
        checkpoints.append(new)
        if len(checkpoints) == joined + 1:  # the first is written before any segment
            raise KeyboardInterrupt
        new.replace(path)

    with monkeypatch.context() as patched:
        patched.setattr(hls, "replace_with_retry", replace)
        with pytest.raises(KeyboardInterrupt):
            download(server, tmp_path)
    part = tmp_path / f"{STEM}.mp4.part"
    assert part.read_bytes() == b"".join(SEGMENTS[:joined])  # one more than the checkpoint says
    server.requested.clear()

    assert download(server, tmp_path) == AUDIO

    assert not set(range(joined - 1)) & set(server.requested)


def test_a_partial_file_shorter_than_its_checkpoint_starts_again(
    server: Server, tmp_path: Path
) -> None:
    server.status[2] = 404
    with pytest.raises(DownloadError):
        download(server, tmp_path)
    part = tmp_path / f"{STEM}.mp4.part"
    part.write_bytes(part.read_bytes()[:-1])
    server.status.clear()

    assert download(server, tmp_path) == AUDIO


@pytest.mark.parametrize("ended_by", ["failure", "ctrl-c"])
def test_an_ended_download_stops_the_other_fragments(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ended_by: str
) -> None:
    # Every segment after the second is waiting a minute to be tried again.
    waiting = threading.Event()

    def sleep_s(_n: int) -> float:
        waiting.set()
        return 60.0

    server.status = dict.fromkeys(range(2, len(SEGMENTS)), 503)
    if ended_by == "failure":
        server.before[1] = lambda: wait_until(waiting.is_set)
        server.status[1] = 404

    def interrupt(_ctx: object) -> None:
        wait_until(waiting.is_set)
        raise KeyboardInterrupt

    started = time.monotonic()
    with monkeypatch.context() as patched:
        if ended_by == "ctrl-c":
            when_reading(patched, 2, interrupt)
        with pytest.raises(DownloadError if ended_by == "failure" else KeyboardInterrupt):
            download(
                server,
                tmp_path,
                retry_sleep_functions={"http": sleep_s, "fragment": lambda n: 0},
            )

    assert time.monotonic() - started < LIMIT_S
    assert not [t for t in threading.enumerate() if t.name.startswith("audio-fragment")]
    server.status.clear()
    assert download(server, tmp_path) == AUDIO


def test_a_fragment_that_only_lacked_its_name_is_fetched_again(
    server: Server, tmp_path: Path
) -> None:
    # Stopped after segment 5's last byte: asking for the rest of it is answered 416 every time.
    server.status[2] = 404
    with pytest.raises(DownloadError):
        download(server, tmp_path)
    server.status.clear()
    finished = tmp_path / f"{STEM}.mp4.part-Frag6"
    finished.unlink(missing_ok=True)
    finished.with_name(f"{finished.name}.part").write_bytes(SEGMENTS[5])

    assert download(server, tmp_path) == AUDIO


def test_an_ended_download_stops_a_fragment_that_is_halfway(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Segment 0 fails for good while segment 1 is halfway; the rest of 1 comes once the
    # download is waiting for its threads to end.
    halfway, ending = threading.Event(), threading.Event()
    shutdown = hls._FragmentPool.shutdown  # pyright: ignore[reportPrivateUsage]

    def end(self: hls._FragmentPool) -> None:  # pyright: ignore[reportPrivateUsage]
        ending.set()
        shutdown(self)

    def pause() -> None:
        halfway.set()
        wait_until(ending.is_set)

    server.halfway[1] = pause
    server.before[0] = lambda: wait_until(halfway.is_set)
    server.status[0] = 404
    with monkeypatch.context() as patched:
        patched.setattr(hls._FragmentPool, "shutdown", end)  # pyright: ignore[reportPrivateUsage]
        with pytest.raises(DownloadError, match="404"):
            download(server, tmp_path)

    assert not (tmp_path / f"{STEM}.mp4.part-Frag2").exists()
    server.status.clear()
    server.before.clear()
    server.halfway.clear()
    assert download(server, tmp_path) == AUDIO


def test_a_checkpoint_an_earlier_version_moved_on_keeps_all_the_audio(
    server: Server, tmp_path: Path
) -> None:
    # This version joined segments 0 and 1. The one before it then joined 2 and 3 and moved the
    # fragment number on, but left the byte count as it was.
    (tmp_path / f"{STEM}.mp4.part").write_bytes(b"".join(SEGMENTS[:4]))
    state = {PART_BYTES: len(SEGMENTS[0] + SEGMENTS[1]), PART_FRAGMENT: 2}
    checkpoint = {"downloader": {"current_fragment": {"index": 4}, "extra_state": state}}
    (tmp_path / f"{STEM}.mp4.ytdl").write_text(json.dumps(checkpoint), encoding="utf-8")

    assert download(server, tmp_path) == AUDIO

    assert sorted(server.requested) == list(range(4, len(SEGMENTS)))


def test_another_download_in_the_folder_can_lose_files_meanwhile(
    server: Server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Another VOD's fragment is listed, then joined and gone before anyone looks at it.
    (tmp_path / "9000000002.download.mp4.part-Frag7").write_bytes(b"x")
    listed = Path.iterdir

    def iterdir(self: Path) -> Iterator[Path]:
        for path in list(listed(self)):
            if path.name.startswith("9000000002"):
                path.unlink(missing_ok=True)
            yield path

    monkeypatch.setattr(Path, "iterdir", iterdir)

    assert download(server, tmp_path) == AUDIO
