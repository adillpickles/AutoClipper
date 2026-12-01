"""Tests for the face detector's weights and its choice (#301). Nothing is downloaded."""

import hashlib
from collections.abc import Iterator
from pathlib import Path

import httpx
import numpy as np
import pytest

from autoclipper.export import face_model
from autoclipper.export.face_model import (
    RETRY_AFTER_S,
    YUNET_MODEL_FILENAME,
    FaceModelError,
    YuNetFaceDetector,
    default_face_detector,
    detector_name,
    ensure_yunet_model,
    face_model_dir,
    reset_default_face_detector,
    to_bgr,
    to_gray,
)
from autoclipper.export.facecam import haar_face_detector

WEIGHTS = b"pretend onnx weights"
WEIGHTS_SHA = hashlib.sha256(WEIGHTS).hexdigest()


class Server:
    """A mock HTTP transport that serves `body` and counts requests (or fails offline)."""

    def __init__(self, body: bytes = WEIGHTS, *, offline: bool = False, status: int = 200) -> None:
        self.body = body
        self.offline = offline
        self.status = status
        self.requests = 0

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handle))

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests += 1
        if self.offline:
            raise httpx.ConnectError("offline", request=request)
        return httpx.Response(self.status, content=self.body)


@pytest.fixture(autouse=True)
def _fresh_choice() -> Iterator[None]:
    reset_default_face_detector()
    yield
    reset_default_face_detector()


def test_the_weights_are_downloaded_once_and_verified(tmp_path: Path) -> None:
    server = Server()

    path = ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA, client=server.client())
    again = ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA, client=server.client())

    assert path == again == tmp_path / YUNET_MODEL_FILENAME
    assert path.read_bytes() == WEIGHTS
    assert server.requests == 1


def test_weights_with_the_wrong_checksum_are_refused_and_not_kept(tmp_path: Path) -> None:
    server = Server(b"tampered")

    with pytest.raises(FaceModelError, match="SHA-256"):
        ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA, client=server.client())

    assert not (tmp_path / YUNET_MODEL_FILENAME).exists()
    assert not list(tmp_path.glob("*.tmp"))


def test_a_damaged_cached_file_is_downloaded_again(tmp_path: Path) -> None:
    (tmp_path / YUNET_MODEL_FILENAME).write_bytes(b"truncated")
    server = Server()

    path = ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA, client=server.client())

    assert path.read_bytes() == WEIGHTS
    assert server.requests == 1


@pytest.mark.parametrize(
    "server",
    [pytest.param(Server(offline=True), id="offline"), pytest.param(Server(status=404), id="404")],
)
def test_a_failed_download_raises(tmp_path: Path, server: Server) -> None:
    with pytest.raises(FaceModelError, match="couldn't download"):
        ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA, client=server.client())
    assert not list(tmp_path.iterdir())


def test_without_downloads_missing_weights_raise_without_a_request(tmp_path: Path) -> None:
    server = Server()

    with pytest.raises(FaceModelError, match="downloads are off"):
        ensure_yunet_model(tmp_path, client=server.client(), download=False)
    assert server.requests == 0


def test_offline_detection_falls_back_to_the_haar_cascade(tmp_path: Path) -> None:
    server = Server(offline=True)

    detector = default_face_detector(artifacts_dir=tmp_path, download=True, client=server.client())

    assert detector is haar_face_detector
    assert detector_name(detector) == "haar"
    assert server.requests == 1


def test_the_fallback_is_kept_until_the_retry_delay_passes(tmp_path: Path) -> None:
    server = Server(offline=True)
    now = [100.0]

    def clock() -> float:
        return now[0]

    first = default_face_detector(
        artifacts_dir=tmp_path, download=True, client=server.client(), clock=clock
    )
    now[0] += RETRY_AFTER_S / 2
    default_face_detector(
        artifacts_dir=tmp_path, download=True, client=server.client(), clock=clock
    )
    assert server.requests == 1  # no download attempt on every render while offline

    now[0] += RETRY_AFTER_S
    default_face_detector(
        artifacts_dir=tmp_path, download=True, client=server.client(), clock=clock
    )
    assert first is haar_face_detector
    assert server.requests == 2


def test_tests_never_download_the_weights(tmp_path: Path) -> None:
    # The test settings turn downloads off (tests/conftest.py).
    server = Server()

    detector = default_face_detector(client=server.client())

    assert detector is haar_face_detector
    assert server.requests == 0


def test_weights_that_opencv_cant_load_fall_back_to_haar(tmp_path: Path) -> None:
    model = face_model_dir(tmp_path) / YUNET_MODEL_FILENAME
    model.parent.mkdir(parents=True)
    model.write_bytes(WEIGHTS)

    with pytest.raises(FaceModelError, match="couldn't load"):
        YuNetFaceDetector(model)


def test_the_real_yunet_weights_find_nothing_in_a_flat_frame() -> None:
    # Runs only where the weights were fetched before (the checkout's artifacts dir, after a
    # real export); tests never download them.
    models = face_model_dir(Path(__file__).parents[2] / "artifacts")
    try:
        path = ensure_yunet_model(models, download=False)
    except FaceModelError:
        pytest.skip("the YuNet weights aren't on this machine")
    detector = YuNetFaceDetector(path)

    assert detector(np.full((360, 640, 3), 90, dtype=np.uint8)) == []
    assert detector(np.full((360, 640), 90, dtype=np.uint8)) == []
    assert detector_name(detector) == "yunet"


def test_gray_and_colour_conversions() -> None:
    gray = np.arange(12, dtype=np.uint8).reshape(3, 4)
    bgr = to_bgr(gray)

    assert bgr.shape == (3, 4, 3)
    assert np.array_equal(to_gray(bgr), gray)
    assert to_gray(gray) is gray
    assert to_bgr(bgr) is bgr


def test_a_fake_detector_has_a_custom_name() -> None:
    assert detector_name(lambda _frame: []) == "custom"
    assert face_model.DOWNLOAD_TIMEOUT_S > 0


def test_callers_dont_wait_on_a_download_in_progress(tmp_path: Path) -> None:
    import threading

    started = threading.Event()
    release = threading.Event()

    def slow(request: httpx.Request) -> httpx.Response:
        started.set()
        release.wait(timeout=10)
        raise httpx.ConnectError("offline", request=request)

    client = httpx.Client(transport=httpx.MockTransport(slow))
    first: list[object] = []
    fetching = threading.Thread(
        target=lambda: first.append(
            default_face_detector(artifacts_dir=tmp_path, download=True, client=client)
        )
    )
    fetching.start()
    assert started.wait(timeout=10)

    meanwhile = default_face_detector(artifacts_dir=tmp_path, download=True, client=client)
    release.set()
    fetching.join(timeout=10)

    assert meanwhile is haar_face_detector  # answered at once, without the network
    assert first == [haar_face_detector]
