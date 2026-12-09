"""The app's shipped scorer (#47): find it, download and verify it once, load it once.

The default ranking of `autoclipper analyze` and ``autoclipper serve`` scores windows with a
trained model when one is available, and falls back to ``chat_loudness`` with the ranking rules
when it isn't (`autoclipper.analyze`). The model is a bundle folder (`load_app_model`):

```text
lightgbm-v1/
  scorer.json, members/seed<N>/...   a scorer `load_scorer` reads (the 5-seed `EnsembleScorer`)
  app.json                           how the app uses it (`AppModel`); optional
  MODEL_CARD.md, build.json          what it is and how it was built (scripts/build_app_model.py)
```

It is not in git. `AppModelResolver` finds it, in this order:

1. ``AUTOCLIPPER_MODEL_DIR``: a bundle (or any saved trained run) on disk, used as it is.
2. ``<artifacts dir>/cache/models/<model id>/``, unpacked from the release asset earlier.
3. The release asset (`APP_MODEL_URL`), downloaded once when ``AUTOCLIPPER_MODEL_DOWNLOAD`` is on
   (the default): checked against `APP_MODEL_SHA256` before anything is unpacked, unpacked into
   a staging folder, loaded once to prove it works, then moved into place. Two processes
   fetching at once never leave a broken folder.

The loaded model is kept for the process. A failure is remembered for `RETRY_AFTER_S`, so an
offline laptop doesn't wait on a download per analysis; the caller falls back meanwhile. The
first load imports LightGBM (several seconds); ``autoclipper serve`` does it in the background at
startup (`AppModelResolver.warm_in_background`).
"""

import hashlib
import json
import logging
import shutil
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Final

import httpx
import numpy as np

from autoclipper.fsutil import retry_windows_lock
from autoclipper.models.base import Scorer, ScorerError, load_scorer

log = logging.getLogger(__name__)

APP_MODEL_ID: Final = "lightgbm-v1"
"""The shipped bundle's folder name and ``ScorerInfo.run_id``."""
APP_MODEL_TAG: Final = "model-lightgbm-v1"
"""The GitHub release that holds the bundle."""
APP_MODEL_URL: Final = (
    f"https://github.com/adillpickles/AutoClipper/releases/download/{APP_MODEL_TAG}/"
    f"{APP_MODEL_ID}.zip"
)
APP_MODEL_SHA256: Final = "22be777cdfd4b1f6b24526db03f2fce1259e2cc322157cb888dde945882810e4"
"""SHA-256 of the release asset, as scripts/build_app_model.py printed it."""
APP_FILE: Final = "app.json"
SOURCE_FILE: Final = ".source-sha256"
"""Written into an unpacked bundle: the checksum of the archive it came from."""
DOWNLOAD_TIMEOUT_S: Final = 60.0
RETRY_AFTER_S: Final = 300.0
"""How long a failed lookup is remembered before the next analysis tries again."""
MAX_ARCHIVE_BYTES: Final = 64 * 1024 * 1024


class AppModelError(Exception):
    """The app model can't be used; the analysis falls back.

    Attributes:
        reason: A short code for the log: ``not_downloaded``, ``download_failed``,
            ``checksum_mismatch``, ``bad_archive``, ``load_failed`` or ``not_configured``.
        detail: What went wrong, for the log.
    """

    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


DISPLAY_LOW_QUANTILE: Final = 0.9
"""The default within-VOD scale's zero point: the VOD's 90th-percentile window score (exp-008)."""


@dataclass(frozen=True, slots=True)
class DisplayScale:
    """Maps a candidate's final ranking score to the 0-100 number on its card.

    Piecewise linear through ``(scores[i], levels[i])``, clamped at both ends. Both lists rise,
    so the number never disagrees with the ranking: a higher score never shows a lower number.
    `within_vod_scale` builds the app's one (docs/ml/scores-and-grades.md).
    """

    scores: tuple[float, ...]
    levels: tuple[float, ...]

    def __post_init__(self) -> None:
        if len(self.scores) < 2 or len(self.scores) != len(self.levels):
            raise ValueError("a display scale needs at least two points, as many levels")
        if not all(np.isfinite(self.scores)) or not all(np.isfinite(self.levels)):
            raise ValueError("display scale points must be finite")
        if any(b <= a for a, b in zip(self.scores, self.scores[1:], strict=False)):
            raise ValueError("display scale scores must strictly increase")
        if any(b < a for a, b in zip(self.levels, self.levels[1:], strict=False)):
            raise ValueError("display scale levels must not decrease")
        if self.levels[0] < 0 or self.levels[-1] > 100:
            raise ValueError("display scale levels must lie in 0-100")

    def __call__(self, score: float) -> int:
        """The card's number for `score`, 0-100."""
        return round(float(np.interp(score, self.scores, self.levels)))


def within_vod_scale(
    window_scores: Sequence[float] | np.ndarray, low_quantile: float = DISPLAY_LOW_QUANTILE
) -> DisplayScale | None:
    """The VOD's own scale: its `low_quantile` window score is 0, its top window score 100.

    A pick's number says how far it rises above the stream's busiest tenth (by default),
    measured against the stream's strongest moment, so #1 is usually 100 and the rest follow
    the rank. Returns None when the scores are too flat to spread (the caller keeps the
    grade-based number).
    """
    values = np.asarray(window_scores, dtype=np.float64)
    values = values[np.isfinite(values)]
    if values.size < 2:
        return None
    low, high = float(np.quantile(values, low_quantile)), float(values.max())
    if not high - low > 1e-9:
        return None
    return DisplayScale((low, high), (0.0, 100.0))


@dataclass(frozen=True, slots=True)
class AppModel:
    """A loaded model and how the app uses it.

    Attributes:
        scorer: Scores windows (a trained model, usually the 5-seed `EnsembleScorer`).
        name: ``ScorerInfo.name`` in results, e.g. ``lightgbm_5seed``.
        model_id: ``ScorerInfo.run_id`` in results, e.g. ``lightgbm-v1``.
        ranking_rules: Whether the #192 ranking rules apply on top of its scores (exp-008).
        display_low_quantile: The zero point of the within-VOD 0-100 number
            (`within_vod_scale`); None keeps the grade-based number.
    """

    scorer: Scorer
    name: str
    model_id: str
    ranking_rules: bool
    display_low_quantile: float | None


def load_app_model(directory: Path) -> AppModel:
    """Load a bundle (or a plain saved trained run, which has no ``app.json``).

    Without ``app.json`` the model is named after its scorer, identified by its folder name,
    ranks without the ranking rules and keeps the grade-based number.

    ``app.json``: ``{"name": str, "model_id": str, "ranking_rules": bool,
    "display_low_quantile": float | null}``, every key optional.

    Raises:
        AppModelError: ``load_failed``: the scorer or ``app.json`` can't be read, or the scorer
            isn't a trained model.
    """
    try:
        scorer = load_scorer(directory)
    except (ScorerError, OSError, ImportError) as exc:
        raise AppModelError("load_failed", f"{directory}: {exc}") from exc
    if scorer.kind != "trained_model":
        raise AppModelError("load_failed", f"{directory}: {scorer.name} isn't a trained model")
    path = directory / APP_FILE
    if not path.is_file():
        return AppModel(scorer, scorer.name, directory.name, False, None)
    try:
        data: object = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")
        name, model_id = data.get("name", scorer.name), data.get("model_id", directory.name)
        rules = data.get("ranking_rules", False)
        if not isinstance(name, str) or not name or not isinstance(model_id, str) or not model_id:
            raise ValueError("name and model_id must be non-empty strings")
        if not isinstance(rules, bool):
            raise ValueError("ranking_rules must be true or false")
        display = data.get("display_low_quantile")
        if display is not None and (
            isinstance(display, bool)
            or not isinstance(display, int | float)
            or not 0.0 <= float(display) < 1.0
        ):
            raise ValueError("display_low_quantile must be a number in [0, 1) or null")
    except (OSError, ValueError) as exc:
        raise AppModelError("load_failed", f"{path}: {exc}") from exc
    return AppModel(scorer, name, model_id, rules, None if display is None else float(display))


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _unpack(archive: Path, staging: Path, model_id: str) -> Path:
    """Unpack `archive` into `staging`; every entry must sit under ``<model_id>/``."""
    try:
        with zipfile.ZipFile(archive) as bundle:
            for info in bundle.infolist():
                parts = PurePosixPath(info.filename).parts
                if not parts or parts[0] != model_id or ".." in parts or "\\" in info.filename:
                    raise AppModelError("bad_archive", f"unexpected entry {info.filename!r}")
            bundle.extractall(staging)
    except (zipfile.BadZipFile, OSError) as exc:
        raise AppModelError("bad_archive", str(exc)) from exc
    return staging / model_id


def ensure_app_model(
    cache_dir: Path,
    *,
    url: str = APP_MODEL_URL,
    sha256: str = APP_MODEL_SHA256,
    model_id: str = APP_MODEL_ID,
    download: bool = True,
    timeout_s: float = DOWNLOAD_TIMEOUT_S,
    client: httpx.Client | None = None,
) -> Path:
    """The unpacked bundle in `cache_dir`, downloaded and unpacked first if needed.

    A cached bundle counts only when it came from an archive with the pinned checksum (its
    `SOURCE_FILE`), so pinning a new release replaces it.

    Raises:
        AppModelError: The bundle is missing and `download` is off (``not_downloaded``), or the
            download (``download_failed``), its checksum (``checksum_mismatch``), the archive
            (``bad_archive``) or the bundle itself (``load_failed``) is bad.
    """
    target = cache_dir / model_id
    source = target / SOURCE_FILE
    if source.is_file() and source.read_text("utf-8").strip() == sha256:
        return target
    if not download:
        raise AppModelError("not_downloaded", f"{target} is missing and downloads are off")
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise AppModelError("download_failed", f"can't create {cache_dir}: {exc}") from exc
    staging = Path(tempfile.mkdtemp(prefix=f".{model_id}-", dir=cache_dir))
    try:
        archive = staging / f"{model_id}.zip"
        owned = client is None
        http = client or httpx.Client(timeout=timeout_s, follow_redirects=True)
        try:
            with http.stream("GET", url) as response:
                response.raise_for_status()
                size = 0
                with archive.open("wb") as handle:
                    for chunk in response.iter_bytes():
                        size += len(chunk)
                        if size > MAX_ARCHIVE_BYTES:
                            raise AppModelError("download_failed", "the archive is too large")
                        handle.write(chunk)
        except httpx.HTTPError as exc:
            raise AppModelError("download_failed", f"{url}: {exc}") from exc
        finally:
            if owned:
                http.close()
        actual = _sha256(archive)
        if actual != sha256:
            raise AppModelError(
                "checksum_mismatch", f"{url}: expected SHA-256 {sha256}, got {actual}"
            )
        unpacked = _unpack(archive, staging / "unpacked", model_id)
        load_app_model(unpacked)  # prove it loads before it replaces anything
        (unpacked / SOURCE_FILE).write_text(sha256 + "\n", encoding="utf-8")
        if target.exists():
            shutil.rmtree(target)
        retry_windows_lock(lambda: unpacked.rename(target))
        log.info("app model downloaded model_id=%s bytes=%d dir=%s", model_id, size, target)
        return target
    finally:
        shutil.rmtree(staging, ignore_errors=True)


class AppModelResolver:
    """Finds, loads and keeps the app model for the process; thread-safe.

    Calling it returns the loaded `AppModel` or raises `AppModelError` (the same error again,
    without trying, until `RETRY_AFTER_S` has passed). It never logs at WARNING itself: the
    analysis that falls back logs one line (`autoclipper.analyze`).
    """

    def __init__(
        self,
        *,
        cache_dir: Path,
        model_dir: Path | None = None,
        download: bool = True,
        url: str = APP_MODEL_URL,
        sha256: str = APP_MODEL_SHA256,
        model_id: str = APP_MODEL_ID,
        client_factory: Callable[[], httpx.Client] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.cache_dir = cache_dir
        self.model_dir = model_dir
        self.download = download
        self.url = url
        self.sha256 = sha256
        self.model_id = model_id
        self._client_factory = client_factory
        self._clock = clock
        self._lock = threading.Lock()
        self._model: AppModel | None = None
        self._error: AppModelError | None = None
        self._failed_at = 0.0

    def __call__(self) -> AppModel:
        """The loaded model.

        Raises:
            AppModelError: It can't be found, fetched or loaded.
        """
        with self._lock:
            if self._model is not None:
                return self._model
            if self._error is not None and self._clock() - self._failed_at < RETRY_AFTER_S:
                raise self._error
            started = time.perf_counter()
            try:
                self._model = load_app_model(self._directory())
            except AppModelError as exc:
                self._error, self._failed_at = exc, self._clock()
                log.info("app model unavailable reason=%s detail=%s", exc.reason, exc.detail)
                raise
            self._error = None
            log.info(
                "app model ready name=%s model_id=%s rules=%s load_s=%.2f",
                self._model.name,
                self._model.model_id,
                self._model.ranking_rules,
                time.perf_counter() - started,
            )
            return self._model

    def _directory(self) -> Path:
        if self.model_dir is not None:
            return self.model_dir
        if self.sha256 == "TBD":
            raise AppModelError("not_configured", "no release checksum is pinned yet")
        client = self._client_factory() if self._client_factory is not None else None
        try:
            return ensure_app_model(
                self.cache_dir,
                url=self.url,
                sha256=self.sha256,
                model_id=self.model_id,
                download=self.download,
                client=client,
            )
        finally:
            if client is not None:
                client.close()

    def warm_in_background(self) -> threading.Thread:
        """Find and load the model on a daemon thread, so the first analysis doesn't wait.

        A failure is logged once at WARNING here (the server's start), then each analysis
        that falls back logs its own line.
        """

        def warm() -> None:
            try:
                self()
            except AppModelError as exc:
                log.warning(
                    "app model unavailable at startup reason=%s detail=%s; analyses use "
                    "chat_loudness until it is",
                    exc.reason,
                    exc.detail,
                )
            except Exception:  # a bug must not take the server down
                log.exception("app model warm-up failed unexpectedly")

        thread = threading.Thread(target=warm, name="autoclipper-app-model", daemon=True)
        thread.start()
        return thread
