"""yt-dlp's HLS download with several fragments at once, safe to stop and resume.

yt-dlp fetches fragments in parallel with its own option (``concurrent_fragment_downloads``) and
appends them to the ``.part`` file in playlist order. Its fragment downloader
(``yt_dlp/downloader/fragment.py`` of yt-dlp 2026.11.23) has gaps that only show with more than
one at a time, so `ParallelHlsFD` closes them:

- **The checkpoint.** The ``.ytdl`` file must say how many fragments the ``.part`` file holds,
  but the threads write their own count of finished fragments into the same field, so it could
  name one that isn't appended yet. A resumed download would then skip audio without an error.
  Finished fragments are also appended in bursts, so closing the app is more likely to land
  between an append and its checkpoint, or halfway through writing one. The checkpoint
  therefore also says how many bytes of the ``.part`` file it covers (`PART_BYTES`), for the
  next run to cut off the rest, and replaces the last one in one step.
- **A fragment that fails for good.** Its thread closes the ``.part`` file, which may still be
  getting earlier fragments. Their checkpoint was written anyway, and the error reported was the
  closed file, not the failed request.
- **Stopping.** After an error or Ctrl+C the other threads went on through all their retries, up
  to minutes each. Python also waits for a `ThreadPoolExecutor`'s threads when it exits, so
  closing the app would have waited for the rest of the VOD.

Importing this module imports yt-dlp, which takes about a second: import it where it's used.
"""

import contextlib
import json
import queue
import threading
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Mapping
from concurrent.futures import Executor, Future, wait
from pathlib import Path
from typing import Any, Final

from yt_dlp import YoutubeDL
from yt_dlp.downloader import get_suitable_downloader
from yt_dlp.downloader.hls import HlsFD
from yt_dlp.utils import DownloadCancelled

from autoclipper.fsutil import replace_with_retry
from autoclipper.ingest.media import PART_BYTES, PART_FRAGMENT

# How often a wait for a fragment looks up: on Windows, Ctrl+C can't interrupt an endless wait.
_WAIT_S: Final = 0.2


class _FragmentPool(Executor):
    """The threads that fetch fragments.

    They are daemon threads, so a download never keeps the app from closing: like the
    analysis's own thread, they end with it, and the next run resumes. Leaving the ``with``
    block with an error sets `stop`, which ends the fragments in hand (`ParallelHlsFD`).
    """

    def __init__(self, workers: int, stop: threading.Event) -> None:
        self._stop = stop
        self._work: queue.SimpleQueue[Callable[[], None] | None] = queue.SimpleQueue()
        self._threads = [
            threading.Thread(target=self._run, name=f"audio-fragment-{n}", daemon=True)
            for n in range(1, workers + 1)
        ]
        for thread in self._threads:
            thread.start()

    def _run(self) -> None:
        while (work := self._work.get()) is not None:
            work()

    # Any: the arguments and results are yt-dlp's own.
    def submit(self, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Future[Any]:  # noqa: ANN401
        future: Future[Any] = Future()

        def work() -> None:
            if not future.set_running_or_notify_cancel():
                return
            try:
                result = fn(*args, **kwargs)
            except BaseException as exc:  # raised again where the result is read
                future.set_exception(exc)
            else:
                future.set_result(result)

        self._work.put(work)
        return future

    def map(  # pyright: ignore[reportIncompatibleMethodOverride]
        self, fn: Callable[..., Any], fragments: Iterable[Any]
    ) -> Iterator[Any]:
        """`fn`'s results in the fragments' order; what hasn't started is dropped at the end."""
        futures = deque(self.submit(fn, fragment) for fragment in fragments)
        try:
            while futures:
                while not futures[0].done():
                    wait([futures[0]], timeout=_WAIT_S)
                yield futures.popleft().result()
        finally:
            for future in futures:
                future.cancel()

    def shutdown(self, wait: bool = True, *, cancel_futures: bool = False) -> None:
        for _ in self._threads:
            self._work.put(None)
        if wait:
            for thread in self._threads:
                thread.join()

    def __exit__(self, exc_type: object, exc_val: object, exc_tb: object) -> None:
        if exc_type is not None:
            self._stop.set()
        self.shutdown()


class ParallelHlsFD(HlsFD):
    """yt-dlp's HLS downloader, safe with several fragments at once (see the module docstring)."""

    def __init__(self, ydl: YoutubeDL, params: Mapping[str, Any]) -> None:
        self._stop = threading.Event()
        self._workers: int = params.get("concurrent_fragment_downloads") or 1
        sleeps = params.get("retry_sleep_functions") or {}
        super().__init__(
            ydl,
            {  # pyright: ignore[reportArgumentType]
                **params,
                "retry_sleep_functions": {
                    kind: self._interruptible(sleep_s) for kind, sleep_s in sleeps.items()
                },
            },
        )
        self.add_progress_hook(self._end_if_stopped)

    def _end_if_stopped(self, _status: object = None) -> None:
        # yt-dlp calls its progress hooks for every block it reads, on the fragment's thread.
        if self._stop.is_set():
            raise DownloadCancelled

    def _interruptible(self, sleep_s: Callable[[int], float]) -> Callable[[int], float]:
        """`sleep_s`, but doing the waiting itself, so that a stop ends it."""

        def sleep(n: int) -> float:
            self._stop.wait(sleep_s(n))
            self._end_if_stopped()
            return 0.0  # nothing left for yt-dlp to sleep

        return sleep

    # Any: the arguments are forwarded to yt-dlp unchanged.
    def download_and_append_fragments(self, *args: Any, **kwargs: Any) -> bool:  # noqa: ANN401
        """Fetch the fragments and append them in order, as yt-dlp does, on our own threads."""
        if self._workers > 1:
            kwargs["tpe"] = _FragmentPool(self._workers, self._stop)
        return super().download_and_append_fragments(*args, **kwargs)

    def _append_fragment(self, ctx: dict[str, Any], frag_content: bytes) -> None:
        # The fragment's own number, from the name yt-dlp gave its file ("<name>.part-Frag12"):
        # `ctx["fragment_index"]` may already be another thread's count.
        path: str = ctx["fragment_filename_sanitized"]
        index = int(path.rpartition("-Frag")[2])
        try:
            size = ctx["dest_stream"].tell() + len(frag_content)
            ctx["dest_stream"].write(frag_content)
        except ValueError:
            # A later fragment failed for good and closed the file. This one stays on disk for
            # the next run, and yt-dlp raises the failure when it gets to that fragment.
            return
        with contextlib.suppress(ValueError):  # closed since the write, which flushed it
            ctx["dest_stream"].flush()
        self._write_ytdl_file({**ctx, "fragment_index": index, PART_BYTES: size})
        self.try_remove(path)

    def _write_ytdl_file(self, ctx: dict[str, Any]) -> None:
        # yt-dlp's format, but never half written: `extra_state` is its field for the like.
        # yt-dlp itself only calls this at the start, before anything is appended.
        path = Path(self.ytdl_filename(ctx["filename"]))
        index = ctx["fragment_index"]
        checkpoint = {
            "current_fragment": {"index": index},
            "extra_state": {PART_BYTES: ctx.get(PART_BYTES, 0), PART_FRAGMENT: index},
        }
        new = path.with_name(f"{path.name}.new")
        new.write_text(json.dumps({"downloader": checkpoint}), encoding="utf-8")
        replace_with_retry(new, path)


class HlsYoutubeDL(YoutubeDL):
    """`YoutubeDL` that downloads HLS with `ParallelHlsFD`; yt-dlp has no option to choose it."""

    # Any: yt-dlp's info dict. The ignored attributes are missing from Pyright's yt-dlp stubs.
    def dl(self, name: str, info: Any, subtitle: bool = False, test: bool = False) -> bool:  # noqa: ANN401
        """Download one format to `name`, as `YoutubeDL.dl` does."""
        if test or get_suitable_downloader(info, self.params) is not HlsFD:
            return super().dl(name, info, subtitle, test)
        downloader = ParallelHlsFD(self, self.params)
        for hook in self._progress_hooks:  # pyright: ignore[reportAttributeAccessIssue]
            downloader.add_progress_hook(hook)
        info = self._copy_infodict(info)  # pyright: ignore[reportAttributeAccessIssue]
        if info.get("http_headers") is None:
            info["http_headers"] = self._calc_headers(info)  # pyright: ignore[reportAttributeAccessIssue]
        return downloader.download(name, info, subtitle)
