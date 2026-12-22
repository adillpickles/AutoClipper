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


def test_a_cache_directory_that_cant_be_read_raises_a_face_model_error(tmp_path: Path) -> None:
    blocked = tmp_path / "blocked"
    blocked.write_text("not a directory", encoding="utf-8")

    with pytest.raises(FaceModelError, match="can't read the face model cache"):
        ensure_yunet_model(blocked, expected_sha256=WEIGHTS_SHA, client=Server().client())


def test_a_default_http_client_is_closed_after_the_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    created: list[httpx.Client] = []
    real_client = httpx.Client

    def factory(**kwargs: object) -> httpx.Client:
        assert kwargs["follow_redirects"] is True
        assert kwargs["timeout"] == face_model.DOWNLOAD_TIMEOUT_S
        client = real_client(
            follow_redirects=True,
            timeout=face_model.DOWNLOAD_TIMEOUT_S,
            transport=httpx.MockTransport(lambda _request: httpx.Response(200, content=WEIGHTS)),
        )
        created.append(client)
        return client

    monkeypatch.setattr(face_model.httpx, "Client", factory)

    path = ensure_yunet_model(tmp_path, expected_sha256=WEIGHTS_SHA)

    assert path.read_bytes() == WEIGHTS
    assert len(created) == 1
    assert created[0].is_closed


class _FakeYuNet:
    def __init__(self, faces: object) -> None:
        self.faces = faces
        self.sizes: list[tuple[int, int]] = []
        self.images: list[np.ndarray] = []

    def setInputSize(self, size: tuple[int, int]) -> None:
        self.sizes.append(size)

    def detect(self, image: np.ndarray) -> tuple[int, object]:
        self.images.append(image)
        return 0 if self.faces is None else 1, self.faces


def _fake_yunet(monkeypatch: pytest.MonkeyPatch, faces: object) -> list[_FakeYuNet]:
    import cv2

    created: list[_FakeYuNet] = []

    class Factory:
        @staticmethod
        def create(*_args: object) -> _FakeYuNet:
            instance = _FakeYuNet(faces)
            created.append(instance)
            return instance

    monkeypatch.setattr(cv2, "FaceDetectorYN", Factory)
    return created


def test_yunet_boxes_are_rounded_clipped_and_small_boxes_dropped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(face_model, "_YUNET_INSTANCES", {})
    faces = np.array(
        [
            [10, 20, 30, 40, 0.9],
            [-5, -5, 20, 20, 0.8],
            [100, 100, 2, 2, 0.7],
            [700, 400, 50, 50, 0.9],
        ],
        dtype=np.float32,
    )
    # A box, then the eyes, the nose and the mouth's corners, then how sure it is.
    points = np.tile(np.array([0, 0, 0, 0, 0, 0, 15, 50, 35, 52], dtype=np.float32), (4, 1))
    faces = np.hstack([faces[:, :4], points, faces[:, 4:]])
    created = _fake_yunet(monkeypatch, faces)
    model = tmp_path / YUNET_MODEL_FILENAME
    detector = YuNetFaceDetector(model)

    boxes = detector(np.full((360, 640), 90, dtype=np.uint8))

    assert boxes == [(10, 20, 30, 40), (0, 0, 15, 15)]
    assert detector.marks(np.zeros((360, 640), dtype=np.uint8))[0].mouth == (25, 51)
    assert len(created) == 1
    # The thread's detector is reused, with its input size set for each frame.
    assert created[0].sizes == [(320, 180), (640, 360), (640, 360)]
    assert created[0].images[0].shape == (360, 640, 3)

    assert detector(np.full((360, 640, 3), 90, dtype=np.uint8)) == boxes
    assert len(created) == 1
    assert created[0].sizes[-1] == (640, 360)


def test_yunet_with_no_faces_returns_an_empty_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(face_model, "_YUNET_INSTANCES", {})
    _fake_yunet(monkeypatch, None)

    detector = YuNetFaceDetector(tmp_path / YUNET_MODEL_FILENAME)

    assert detector(np.zeros((180, 320, 3), dtype=np.uint8)) == []


def test_settings_failures_fall_back_to_haar_without_downloading(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging
    from pathlib import Path as RealPath

    import autoclipper.config as config

    def broken() -> object:
        raise RuntimeError("bad .env")

    monkeypatch.setattr(config, "get_settings", broken)
    calls: list[tuple[object, object]] = []

    def fake_ensure(
        cache_dir: Path,
        *,
        download: bool,
        client: httpx.Client | None = None,
        **_kwargs: object,
    ) -> Path:
        calls.append((cache_dir, download))
        raise FaceModelError("no model")

    monkeypatch.setattr(face_model, "ensure_yunet_model", fake_ensure)

    with caplog.at_level(logging.WARNING, logger="autoclipper.export.face_model"):
        first = default_face_detector()
        reset_default_face_detector()
        second = default_face_detector(artifacts_dir=tmp_path)

    assert first is haar_face_detector
    assert second is haar_face_detector
    assert calls == [
        (face_model.face_model_dir(RealPath("artifacts")), False),
        (face_model.face_model_dir(tmp_path), False),
    ]
    assert any("falls back to the Haar cascade" in record.getMessage() for record in caplog.records)


def test_a_working_yunet_model_is_chosen_and_logged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    monkeypatch.setattr(face_model, "_YUNET_INSTANCES", {})
    _fake_yunet(monkeypatch, None)
    model = tmp_path / YUNET_MODEL_FILENAME
    model.write_bytes(WEIGHTS)
    seen: list[tuple[Path, bool]] = []

    def fake_ensure(cache_dir: Path, *, download: bool, client: httpx.Client | None = None) -> Path:
        seen.append((cache_dir, download))
        return model

    monkeypatch.setattr(face_model, "ensure_yunet_model", fake_ensure)

    with caplog.at_level(logging.INFO, logger="autoclipper.export.face_model"):
        detector = default_face_detector(artifacts_dir=tmp_path, download=False)

    assert isinstance(detector, YuNetFaceDetector)
    assert detector_name(detector) == "yunet"
    assert seen == [(face_model.face_model_dir(tmp_path), False)]
    assert any("uses the YuNet face model" in record.getMessage() for record in caplog.records)
