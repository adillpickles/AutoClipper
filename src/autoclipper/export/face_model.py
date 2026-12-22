"""The face detector behind facecam detection (#301): YuNet, with the Haar cascade as fallback.

YuNet (OpenCV Zoo's ``face_detection_yunet_2023mar``, MIT) is a 230 KB ONNX model that OpenCV
runs on the CPU (`cv2.FaceDetectorYN`, about 10 ms for a 640x360 frame). It finds angled,
half-turned and dimly lit faces that OpenCV's bundled frontal-face Haar cascade misses, and those
are most faces in a webcam overlay.

The weights are not in git: `ensure_yunet_model` downloads them on first use into
``<artifacts dir>/cache/models`` and checks them against a pinned SHA-256 digest, as the audio
event weights are (`autoclipper.features.audio_events`). `default_face_detector` decides once
per process: YuNet when the weights are on disk or can be fetched (``AUTOCLIPPER_FACE_MODEL_
DOWNLOAD``, on by default), otherwise the Haar cascade, with a warning. A failed download is
tried again after `RETRY_AFTER_S`, so going offline for a while doesn't stall every render on
a download timeout. Tests never download: their settings turn downloads off.
"""

import hashlib
import logging
import tempfile
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import httpx
import numpy as np
import numpy.typing as npt

from autoclipper.fsutil import replace_with_retry

log = logging.getLogger(__name__)

YUNET_REVISION: Final = "3cc26e7f1014a5ee5d74a42acee58bafc9d0a310"
YUNET_MODEL_FILENAME: Final = "face_detection_yunet_2023mar.onnx"
YUNET_MODEL_URL: Final = (
    f"https://huggingface.co/opencv/face_detection_yunet/resolve/{YUNET_REVISION}/"
    f"{YUNET_MODEL_FILENAME}"
)
YUNET_MODEL_SHA256: Final = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
# A face needs at least this YuNet score. Faces in webcams score 0.75-0.95; 0.6 keeps
# half-turned ones and drops most faces drawn in games and thumbnails.
YUNET_SCORE_THRESHOLD: Final = 0.6
_NMS_THRESHOLD: Final = 0.3
_TOP_K: Final = 50
DOWNLOAD_TIMEOUT_S: Final = 20.0
# After a failed download, the Haar cascade is used for this long before trying again.
RETRY_AFTER_S: Final = 600.0
_CHUNK_BYTES: Final = 1 << 16

type Frame = npt.NDArray[np.uint8]
# A face as (x, y, width, height) in frame pixels.
type FaceBox = tuple[int, int, int, int]
type FaceDetector = Callable[[Frame], Sequence[FaceBox]]


class FaceModelError(RuntimeError):
    """The face detector's weights couldn't be fetched, verified or loaded."""


def face_model_dir(artifacts_dir: Path) -> Path:
    """Where the face detector's weights are kept: ``<artifacts dir>/cache/models``."""
    return artifacts_dir / "cache" / "models"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(_CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_yunet_model(
    cache_dir: Path,
    *,
    url: str = YUNET_MODEL_URL,
    expected_sha256: str = YUNET_MODEL_SHA256,
    timeout_s: float = DOWNLOAD_TIMEOUT_S,
    client: httpx.Client | None = None,
    download: bool = True,
) -> Path:
    """The verified YuNet weights in `cache_dir`, downloaded first if they're missing.

    A cached file whose checksum doesn't match is downloaded again. The download goes to a
    temporary file in `cache_dir` and replaces the target only once its checksum matches, so
    two processes fetching at once never leave a broken file.

    Args:
        cache_dir: Where the weights are kept. Created if needed.
        url: Where to download them from.
        expected_sha256: The lowercase hex SHA-256 the file must have.
        timeout_s: The HTTP timeout.
        client: An ``httpx.Client`` to download with (tests pass one with a mock transport).
        download: Whether a missing or damaged file may be downloaded.

    Raises:
        FaceModelError: The file is missing (or damaged) and `download` is off, or the
            download, its checksum or the cache directory failed.
    """
    target = cache_dir / YUNET_MODEL_FILENAME
    try:
        if target.is_file():
            actual = _sha256(target)
            if actual == expected_sha256:
                return target
            log.warning(
                "face model checksum mismatch path=%s expected=%s actual=%s",
                target,
                expected_sha256,
                actual,
            )
        if not download:
            raise FaceModelError(f"the face model isn't in {cache_dir} and downloads are off")
        cache_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise FaceModelError(f"can't read the face model cache {cache_dir}: {exc}") from exc
    tmp: Path | None = None
    http = client if client is not None else httpx.Client(follow_redirects=True, timeout=timeout_s)
    try:
        with tempfile.NamedTemporaryFile(
            dir=cache_dir, prefix=".yunet-", suffix=".tmp", delete=False
        ) as handle:
            tmp = Path(handle.name)
            digest = hashlib.sha256()
            log.info("downloading the face model url=%s dest=%s", url, target)
            with http.stream("GET", url) as response:
                response.raise_for_status()
                for chunk in response.iter_bytes(_CHUNK_BYTES):
                    handle.write(chunk)
                    digest.update(chunk)
        actual = digest.hexdigest()
        if actual != expected_sha256:
            raise FaceModelError(
                f"the downloaded face model failed its SHA-256 check (expected "
                f"{expected_sha256}, got {actual})"
            )
        replace_with_retry(tmp, target)
        tmp = None
        return target
    except (httpx.HTTPError, OSError) as exc:
        raise FaceModelError(f"couldn't download the face model from {url}: {exc}") from exc
    finally:
        if client is None:
            http.close()
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def to_bgr(frame: Frame) -> Frame:
    """`frame` as 3-channel BGR (a grayscale frame is repeated in each channel)."""
    if frame.ndim == 3:
        return frame
    return np.repeat(frame[:, :, None], 3, axis=2)


def to_gray(frame: Frame) -> Frame:
    """`frame` as grayscale (a BGR frame weighted as OpenCV's ``BGR2GRAY`` does)."""
    if frame.ndim == 2:
        return frame
    weights = np.array([0.114, 0.587, 0.299], dtype=np.float32)
    return np.clip(frame.astype(np.float32) @ weights + 0.5, 0, 255).astype(np.uint8)


@dataclass(frozen=True, slots=True)
class FaceMarks:
    """A face with where its mouth is, in frame pixels."""

    box: FaceBox
    mouth: tuple[float, float]


@dataclass(frozen=True, slots=True)
class YuNetFaceDetector:
    """Faces in a frame with YuNet (`cv2.FaceDetectorYN`), on the CPU.

    OpenCV's detector object keeps the input size between calls, so each thread gets its own
    (render workers detect in parallel).

    Raises:
        FaceModelError: The weights can't be loaded (checked when the detector is created).
    """

    model_path: Path
    score_threshold: float = YUNET_SCORE_THRESHOLD
    detector_name: str = "yunet"

    def __post_init__(self) -> None:
        self._instance((320, 180))  # fail now, not on the first frame

    def _instance(self, size: tuple[int, int]) -> object:
        import cv2

        local = _YUNET_INSTANCES.setdefault(self.model_path, threading.local())
        instance = getattr(local, "detector", None)
        if instance is None:
            try:
                instance = cv2.FaceDetectorYN.create(
                    str(self.model_path), "", size, self.score_threshold, _NMS_THRESHOLD, _TOP_K
                )
            except cv2.error as exc:
                raise FaceModelError(
                    f"couldn't load the face model {self.model_path}: {exc}"
                ) from exc
            local.detector = instance
        instance.setInputSize(size)
        return instance

    def __call__(self, frame: Frame) -> list[FaceBox]:
        """The faces in `frame` (grayscale or BGR), as pixel boxes."""
        return [face.box for face in self.marks(frame)]

    def marks(self, frame: Frame) -> list[FaceMarks]:
        """The faces in `frame` (grayscale or BGR), with the middle of each one's mouth."""
        image = np.ascontiguousarray(to_bgr(frame))
        height, width = image.shape[:2]
        detector = self._instance((width, height))
        _, faces = detector.detect(image)  # pyright: ignore[reportAttributeAccessIssue]
        if faces is None:
            return []
        found: list[FaceMarks] = []
        for face in faces:
            x, y, w, h = (round(float(v)) for v in face[:4])
            x0, y0 = max(0, x), max(0, y)
            x1, y1 = min(width, x + w), min(height, y + h)
            if x1 - x0 >= 4 and y1 - y0 >= 4:
                # After the box come five points: the eyes, the nose and the mouth's corners.
                mouth = (float(face[10] + face[12]) / 2, float(face[11] + face[13]) / 2)
                found.append(FaceMarks((x0, y0, x1 - x0, y1 - y0), mouth))
        return found


_YUNET_INSTANCES: dict[Path, threading.local] = {}


@dataclass
class _Choice:
    detector: FaceDetector | None = None
    retry_at: float = 0.0
    fetching: bool = False


_choice = _Choice()
_choice_lock = threading.Lock()


def default_face_detector(
    *,
    artifacts_dir: Path | None = None,
    download: bool | None = None,
    client: httpx.Client | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> FaceDetector:
    """The face detector facecam detection uses: YuNet if it can be had, else the Haar cascade.

    Decided once per process and reused. Without the weights (no download allowed, offline,
    or a failed checksum) it's the Haar cascade, and the download is tried again after
    `RETRY_AFTER_S`. The lock is never held across the download: while one caller fetches,
    the others get the Haar cascade at once instead of waiting on the network.

    Args:
        artifacts_dir: Where ``cache/models`` lives; defaults to the configured artifacts dir.
        download: Whether the weights may be downloaded; defaults to
            ``AUTOCLIPPER_FACE_MODEL_DOWNLOAD``.
        client: Passed to `ensure_yunet_model` (tests).
        clock: Monotonic seconds, for the retry delay (tests).
    """
    from autoclipper.export.facecam import haar_face_detector

    with _choice_lock:
        current = _choice.detector
        if current is not None and (
            getattr(current, "detector_name", "") == "yunet" or clock() < _choice.retry_at
        ):
            return current
        if _choice.fetching:
            return current or haar_face_detector
        _choice.fetching = True
    try:
        root, allowed = artifacts_dir, download
        if root is None or allowed is None:
            try:
                from autoclipper.config import get_settings

                settings = get_settings()
                root = settings.artifacts_dir if root is None else root
                allowed = settings.face_model_download if allowed is None else allowed
            except Exception:  # an invalid .env must not stop detection; it falls back
                root = Path("artifacts") if root is None else root
                allowed = False if allowed is None else allowed
        retry_at = 0.0
        try:
            path = ensure_yunet_model(face_model_dir(root), download=allowed, client=client)
            detector: FaceDetector = YuNetFaceDetector(path)
            log.info("facecam detection uses the YuNet face model path=%s", path)
        except FaceModelError as exc:
            log.warning("facecam detection falls back to the Haar cascade: %s", exc)
            detector = haar_face_detector
            retry_at = clock() + RETRY_AFTER_S
        with _choice_lock:
            _choice.detector = detector
            _choice.retry_at = retry_at
        return detector
    finally:
        with _choice_lock:
            _choice.fetching = False


def reset_default_face_detector() -> None:
    """Forget the detector `default_face_detector` chose (tests, or after fetching weights)."""
    with _choice_lock:
        _choice.detector = None
        _choice.retry_at = 0.0
        _choice.fetching = False


def detector_name(detector: Callable[..., object]) -> str:
    """A short name for `detector`, part of the facecam cache key: ``yunet``, ``haar``, ..."""
    from autoclipper.export.facecam import haar_face_detector

    if detector is haar_face_detector:
        return "haar"
    return str(getattr(detector, "detector_name", "custom"))
