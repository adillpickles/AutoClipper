"""The app's shipped scorer (#47): find it, download and verify it once, load it once.

The default ranking of `autoclipper analyze` and ``autoclipper serve`` scores windows with a
trained model when one is available, and falls back to ``chat_loudness`` with the ranking rules
when it isn't (`autoclipper.analyze`). The model is a bundle folder (`load_app_model`):

```text
view-ranker-v1/
  scorer.json, model-<n>.txt, ...   a scorer `load_scorer` reads (the 5-seed `ViewRankScorer`)
  app.json                          how the app uses it (`AppModel`); optional
  MODEL_CARD.md, build.json         what it is and how it was built (scripts/build_app_model.py)
```

It is not in git. `AppModelResolver` finds it, in this order:

1. ``AUTOCLIPPER_MODEL_DIR``: a bundle (or any saved trained run) on disk, used as it is.
2. ``<artifacts dir>/cache/models/<model id>/``, unpacked from the release asset earlier.
3. The release asset (`APP_MODEL_URL`), downloaded once when ``AUTOCLIPPER_MODEL_DOWNLOAD`` is on
   (the default): checked against `APP_MODEL_SHA256` before anything is unpacked, unpacked into
   a staging folder, loaded once to prove it works, then moved into place. Two processes
   fetching at once never leave a broken folder.

A cached bundle that fails to load is downloaded again, even when its checksum marker is valid
(a file damaged after it was unpacked). The download has an overall time limit
(`DOWNLOAD_DEADLINE_S`), so a slow connection can't hold up an analysis for long.

The loaded model is kept for the process. Every failure (a missing bundle, a failed download, a
bundle LightGBM can't read, a disk error) is remembered for `RETRY_AFTER_S` as an
`AppModelError`, so an offline laptop doesn't wait on a download per analysis; the caller falls
back meanwhile. The first load imports LightGBM (several seconds); ``autoclipper serve`` does it
in the background at startup (`AppModelResolver.warm_in_background`).

The model only fits features computed the way its training data's were. The pinned bundle's
feature versions are pinned beside it (`APP_MODEL_FEATURE_VERSIONS`), and a bundle from
``AUTOCLIPPER_MODEL_DIR`` brings them in its ``build.json`` (`build_feature_versions`); the
analysis compares them with the run's (`autoclipper.analyze`) and falls back on a mismatch.
"""

import hashlib
import json
import logging
import shutil
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath
from types import MappingProxyType
from typing import Final

import httpx
import numpy as np

from autoclipper.fsutil import retry_windows_lock
from autoclipper.models.base import Scorer, load_scorer

log = logging.getLogger(__name__)

APP_MODEL_ID: Final = "view-ranker-v1"
"""The shipped bundle's folder name and ``ScorerInfo.run_id``."""
APP_MODEL_TAG: Final = "model-view-ranker-v1"
"""The GitHub release that holds the bundle."""
APP_MODEL_URL: Final = (
    f"https://github.com/adillpickles/AutoClipper/releases/download/{APP_MODEL_TAG}/"
    f"{APP_MODEL_ID}.zip"
)
APP_MODEL_SHA256: Final = "f9fcb00b92aa489bb908fe7580b17fb555d1b4f5c3fa13e347eee4b65995c2e6"
"""SHA-256 of the release asset, as scripts/build_app_model.py printed it."""
APP_MODEL_FEATURE_VERSIONS: Final[Mapping[str, str]] = MappingProxyType(
    {
        "chat": "chat-v2+lexicon-v2",
        "audio": "audio-v1",
        "reactions": "reactions-v1+lexicon-v2",
    }
)
"""The ``feature_version`` per family the pinned bundle was trained on (its ``build.json``).
Pinned in code because the released bundle can't change: update it with `APP_MODEL_SHA256` when a
new bundle is pinned. A run whose features differ falls back."""
APP_FILE: Final = "app.json"
BUILD_FILE: Final = "build.json"
SOURCE_FILE: Final = ".source-sha256"
"""Written into an unpacked bundle: the checksum of the archive it came from."""
DOWNLOAD_TIMEOUT_S: Final = 15.0
"""The longest any single connect or read of the download may take."""
DOWNLOAD_DEADLINE_S: Final = 45.0
"""The whole download's time limit (the archive is about 0.5 MB), checked between reads: with
`DOWNLOAD_TIMEOUT_S`, a slow connection holds an analysis up for about a minute at most."""
RETRY_AFTER_S: Final = 300.0
"""How long a failed lookup is remembered before the next analysis tries again."""
MAX_ARCHIVE_BYTES: Final = 64 * 1024 * 1024


class AppModelError(Exception):
    """The app model can't be used; the analysis falls back.

    Attributes:
        reason: A short code for the log: ``not_downloaded``, ``download_failed``,
            ``checksum_mismatch``, ``bad_archive``, ``load_failed`` or ``not_configured``
            (``feature_mismatch`` is the analysis's own, `autoclipper.analyze`).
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
        scorer: Scores windows (a trained model).
        name: ``ScorerInfo.name`` in results, e.g. ``view_ranker``.
        model_id: ``ScorerInfo.run_id`` in results, e.g. ``view-ranker-v1``.
        ranking_rules: Whether the #192 ranking rules apply on top of its scores (exp-008).
        display_low_quantile: The zero point of the within-VOD 0-100 number
            (`within_vod_scale`); None keeps the grade-based number.
        feature_versions: The ``feature_version`` per family (``chat``, ``audio``,
            ``reactions``) the model was trained on, which the run's features must match; None
            when unknown (not checked). `AppModelResolver` sets it.
    """

    scorer: Scorer
    name: str
    model_id: str
    ranking_rules: bool
    display_low_quantile: float | None
    feature_versions: Mapping[str, str] | None = None


def load_app_model(directory: Path) -> AppModel:
    """Load a bundle (or a plain saved trained run, which has no ``app.json``).

    Without ``app.json`` the model is named after its scorer, identified by its folder name,
    ranks without the ranking rules and keeps the grade-based number.

    ``app.json``: ``{"name": str, "model_id": str, "ranking_rules": bool,
    "display_low_quantile": float | null}``, every key optional.

    Raises:
        AppModelError: ``load_failed``: the scorer or ``app.json`` can't be read (a missing or
            damaged file, a model LightGBM rejects), or the scorer isn't a trained model.
    """
    try:
        scorer = load_scorer(directory)
    except Exception as exc:  # ScorerError, OSError, ValueError, LightGBMError, ...
        raise AppModelError("load_failed", f"{directory}: {type(exc).__name__}: {exc}") from exc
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


def build_feature_versions(directory: Path) -> dict[str, str] | None:
    """The feature versions a bundle's ``build.json`` records, or None when it has none.

    ``build.json`` (scripts/build_app_model.py) lists them as
    ``versions.feature_versions.features_chat`` / ``features_audio``, each a list holding one
    version, and ``features_reactions`` for a model that reads the reaction features. Anything
    else (no file, unreadable, another shape, several versions) is None: the versions can't be
    checked.
    """
    try:
        data: object = json.loads((directory / BUILD_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    versions = data.get("versions") if isinstance(data, dict) else None
    tables = versions.get("feature_versions") if isinstance(versions, dict) else None
    if not isinstance(tables, dict):
        return None
    found: dict[str, str] = {}
    families = ["chat", "audio", *(["reactions"] if "features_reactions" in tables else [])]
    for family in families:
        listed = tables.get(f"features_{family}")
        if not (isinstance(listed, list) and len(listed) == 1 and isinstance(listed[0], str)):
            return None
        found[family] = listed[0]
    return found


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
    force: bool = False,
    timeout_s: float = DOWNLOAD_TIMEOUT_S,
    deadline_s: float = DOWNLOAD_DEADLINE_S,
    client: httpx.Client | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> Path:
    """The unpacked bundle in `cache_dir`, downloaded and unpacked first if needed.

    A cached bundle counts only when it came from an archive with the pinned checksum (its
    `SOURCE_FILE`), so pinning a new release replaces it. `force` downloads it again even then
    (`AppModelResolver` does when the cached files don't load).

    Raises:
        AppModelError: The bundle is missing and `download` is off (``not_downloaded``), or the
            download (``download_failed``, also for a disk error or the `deadline_s` passing),
            its checksum (``checksum_mismatch``), the archive (``bad_archive``) or the bundle
            itself (``load_failed``) is bad. Nothing else escapes.
    """
    target = cache_dir / model_id
    if not force and _cached_checksum(target) == sha256:
        return target
    if not download:
        state = "doesn't load" if force else "is missing"
        raise AppModelError("not_downloaded", f"{target} {state} and downloads are off")
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=f".{model_id}-", dir=cache_dir))
    except OSError as exc:
        raise AppModelError("download_failed", f"can't write to {cache_dir}: {exc}") from exc
    try:
        archive = staging / f"{model_id}.zip"
        size = _download(url, archive, client, timeout_s, deadline_s, clock)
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
    except OSError as exc:  # the disk, while writing, checking or moving it into place
        raise AppModelError("download_failed", f"{cache_dir}: {exc}") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _cached_checksum(target: Path) -> str | None:
    """The checksum marker of an unpacked bundle, or None when it's missing or unreadable."""
    try:
        return (target / SOURCE_FILE).read_text("utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None


def _download(
    url: str,
    archive: Path,
    client: httpx.Client | None,
    timeout_s: float,
    deadline_s: float,
    clock: Callable[[], float],
) -> int:
    """Stream `url` into `archive` within `deadline_s`; the bytes written."""
    owned = client is None
    http = client or httpx.Client(timeout=timeout_s, follow_redirects=True)
    started = clock()
    try:
        with http.stream("GET", url) as response:
            response.raise_for_status()
            size = 0
            with archive.open("wb") as handle:
                for chunk in response.iter_bytes():
                    size += len(chunk)
                    if size > MAX_ARCHIVE_BYTES:
                        raise AppModelError("download_failed", "the archive is too large")
                    if clock() - started > deadline_s:
                        raise AppModelError(
                            "download_failed", f"{url}: not done within {deadline_s:.0f} s"
                        )
                    handle.write(chunk)
            return size
    except httpx.HTTPError as exc:
        raise AppModelError("download_failed", f"{url}: {exc}") from exc
    finally:
        if owned:
            http.close()


class AppModelResolver:
    """Finds, loads and keeps the app model for the process; thread-safe.

    Calling it returns the loaded `AppModel` or raises `AppModelError` (the same error again,
    without trying, until `RETRY_AFTER_S` has passed). Any failure counts, also an unexpected
    one, so a broken bundle is never fetched or loaded again per analysis. It never logs at
    WARNING itself, except once for a ``model_dir`` bundle whose feature versions can't be
    checked: the analysis that falls back logs one line (`autoclipper.analyze`).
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
        feature_versions: Mapping[str, str] = APP_MODEL_FEATURE_VERSIONS,
        client_factory: Callable[[], httpx.Client] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.cache_dir = cache_dir
        self.model_dir = model_dir
        self.download = download
        self.url = url
        self.sha256 = sha256
        self.model_id = model_id
        self.feature_versions = dict(feature_versions)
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
                self._model = self._load()
            except Exception as exc:  # every failure is remembered, so it backs off
                error = (
                    exc
                    if isinstance(exc, AppModelError)
                    else AppModelError("load_failed", f"{type(exc).__name__}: {exc}")
                )
                self._error, self._failed_at = error, self._clock()
                log.info("app model unavailable reason=%s detail=%s", error.reason, error.detail)
                if error is exc:
                    raise
                raise error from exc
            self._error = None
            log.info(
                "app model ready name=%s model_id=%s rules=%s load_s=%.2f",
                self._model.name,
                self._model.model_id,
                self._model.ranking_rules,
                time.perf_counter() - started,
            )
            return self._model

    def _load(self) -> AppModel:
        if self.model_dir is not None:
            model = load_app_model(self.model_dir)
            versions = build_feature_versions(self.model_dir)
            if versions is None:
                log.warning(
                    "app model feature versions can't be checked dir=%s: its %s doesn't list "
                    "them; make sure it was trained on features like this run's",
                    self.model_dir,
                    BUILD_FILE,
                )
            return replace(model, feature_versions=versions)
        if self.sha256 == "TBD":
            raise AppModelError("not_configured", "no release checksum is pinned yet")
        try:
            model = load_app_model(self._ensure(force=False))
        except AppModelError as exc:
            if exc.reason != "load_failed" or not self.download:
                raise
            # The marker matched but the files don't load (damaged after unpacking): fetch again.
            log.info("app model in the cache doesn't load, downloading it again: %s", exc.detail)
            model = load_app_model(self._ensure(force=True))
        return replace(model, feature_versions=dict(self.feature_versions))

    def _ensure(self, *, force: bool) -> Path:
        client = self._client_factory() if self._client_factory is not None else None
        try:
            return ensure_app_model(
                self.cache_dir,
                url=self.url,
                sha256=self.sha256,
                model_id=self.model_id,
                download=self.download,
                force=force,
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
