"""Edge cases of `autoclipper.models.app_model`: defensive paths and downloads."""

import hashlib
import io
import logging
import zipfile
from collections.abc import Callable
from pathlib import Path

import httpx
import polars as pl
import pytest

from autoclipper.models import app_model as app_model_module
from autoclipper.models.app_model import (
    SOURCE_FILE,
    AppModel,
    AppModelError,
    AppModelResolver,
    DisplayScale,
    ensure_app_model,
    within_vod_scale,
)
from autoclipper.models.trained import LogisticRegressionScorer

MODEL_ID = "test-model"
URL = "https://example.invalid/test-model.zip"


def _bundle(root: Path) -> Path:
    """A small saved trained run in ``root/MODEL_ID``."""
    features = pl.DataFrame(
        {
            "window_id": ["w0", "w1", "w2", "w3"],
            "chat_a": [0.0, 1.0, 2.0, 3.0],
            "audio_b": [1.0, 0.0, 1.0, 0.0],
        }
    )
    labels = pl.Series([False, False, True, True])
    bundle = root / MODEL_ID
    LogisticRegressionScorer().fit(features, labels).save(bundle)
    return bundle


def _zip(bundle: Path, extra: dict[str, bytes] | None = None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for path in sorted(p for p in bundle.rglob("*") if p.is_file()):
            archive.write(path, f"{MODEL_ID}/{path.relative_to(bundle).as_posix()}")
        for name, data in (extra or {}).items():
            archive.writestr(name, data)
    return buffer.getvalue()


def _client(payload: bytes, calls: list[str], status: int = 200) -> httpx.Client:
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(status, content=payload)

    return httpx.Client(transport=httpx.MockTransport(handler))


def test_display_scale_validates_its_points() -> None:
    with pytest.raises(ValueError, match="at least two points"):
        DisplayScale((1.0,), (0.0,))
    with pytest.raises(ValueError, match="at least two points"):
        DisplayScale((0.0, 1.0), (0.0,))
    with pytest.raises(ValueError, match="finite"):
        DisplayScale((0.0, float("inf")), (0.0, 100.0))
    with pytest.raises(ValueError, match="strictly increase"):
        DisplayScale((0.0, 0.0), (0.0, 100.0))
    with pytest.raises(ValueError, match="must not decrease"):
        DisplayScale((0.0, 1.0), (50.0, 40.0))
    with pytest.raises(ValueError, match="0-100"):
        DisplayScale((0.0, 1.0), (-1.0, 50.0))


def test_within_vod_scale_filters_non_finite_scores() -> None:
    assert within_vod_scale([float("nan"), 1.0, float("inf")]) is None

    scale = within_vod_scale([float("nan"), *range(10)])

    assert scale is not None
    assert scale(8.1) == 0
    assert scale(9.0) == 100


@pytest.mark.parametrize(
    "extra",
    [
        {"other/file.txt": b"x"},
        {"/abs.txt": b"x"},
    ],
    ids=["wrong-top-folder", "absolute"],
)
def test_unpack_rejects_entries_outside_the_bundle(tmp_path: Path, extra: dict[str, bytes]) -> None:
    payload = _zip(_bundle(tmp_path / "src"), extra)

    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
        )

    assert caught.value.reason == "bad_archive"
    assert not (tmp_path / "cache" / MODEL_ID).exists()


def test_ensure_app_model_reports_a_non_zip_archive(tmp_path: Path) -> None:
    payload = b"not a zip archive"

    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
        )

    assert caught.value.reason == "bad_archive"


def test_ensure_app_model_reports_disk_errors_before_and_during_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _zip(_bundle(tmp_path / "src"))
    digest = hashlib.sha256(payload).hexdigest()
    blocked = tmp_path / "blocked"
    blocked.write_text("a file, not a directory", encoding="utf-8")

    with pytest.raises(AppModelError) as before:
        ensure_app_model(
            blocked,
            url=URL,
            sha256=digest,
            model_id=MODEL_ID,
            client=_client(payload, []),
        )

    assert before.value.reason == "download_failed"
    assert "can't write" in before.value.detail

    def refuse_move(_action: Callable[[], object]) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(app_model_module, "retry_windows_lock", refuse_move)
    cache = tmp_path / "cache"
    with pytest.raises(AppModelError) as during:
        ensure_app_model(
            cache,
            url=URL,
            sha256=digest,
            model_id=MODEL_ID,
            client=_client(payload, []),
        )

    assert during.value.reason == "download_failed"
    assert "disk full" in during.value.detail
    assert list(cache.iterdir()) == []


def test_download_rejects_an_oversized_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app_model_module, "MAX_ARCHIVE_BYTES", 10)
    payload = b"x" * 11

    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
        )

    assert caught.value.reason == "download_failed"
    assert "too large" in caught.value.detail


def test_download_without_a_supplied_client_closes_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _zip(_bundle(tmp_path / "src"))
    closed: list[bool] = []
    real_client = httpx.Client

    class ClosingClient(real_client):
        def close(self) -> None:
            closed.append(True)
            super().close()

    def handler(request: httpx.Request) -> httpx.Response:
        del request
        return httpx.Response(200, content=payload)

    def factory(*, timeout: float = 5.0, follow_redirects: bool = False) -> httpx.Client:
        return ClosingClient(
            transport=httpx.MockTransport(handler),
            timeout=timeout,
            follow_redirects=follow_redirects,
        )

    monkeypatch.setattr(app_model_module.httpx, "Client", factory)
    target = ensure_app_model(
        tmp_path / "cache",
        url=URL,
        sha256=hashlib.sha256(payload).hexdigest(),
        model_id=MODEL_ID,
    )

    assert target == tmp_path / "cache" / MODEL_ID
    assert closed == [True]


def test_an_undecodable_checksum_marker_forces_a_new_download(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src"))
    digest = hashlib.sha256(payload).hexdigest()
    calls: list[str] = []
    ensure_app_model(
        tmp_path / "cache",
        url=URL,
        sha256=digest,
        model_id=MODEL_ID,
        client=_client(payload, calls),
    )
    marker = tmp_path / "cache" / MODEL_ID / SOURCE_FILE
    marker.write_bytes(b"\xff\xfe")

    ensure_app_model(
        tmp_path / "cache",
        url=URL,
        sha256=digest,
        model_id=MODEL_ID,
        client=_client(payload, calls),
    )

    assert calls == [URL, URL]
    assert marker.read_text("utf-8").strip() == digest


def test_force_with_downloads_off_says_the_bundle_doesnt_load(tmp_path: Path) -> None:
    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            model_id=MODEL_ID,
            download=False,
            force=True,
        )

    assert caught.value.reason == "not_downloaded"
    assert "doesn't load" in caught.value.detail


def test_warm_in_background_loads_and_logs_an_unexpected_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    bundle = _bundle(tmp_path)
    resolver = AppModelResolver(cache_dir=tmp_path / "cache", model_dir=bundle)

    resolver.warm_in_background().join(timeout=30)
    assert isinstance(resolver(), AppModel)

    def boom(self: AppModelResolver) -> AppModel:
        raise RuntimeError("warm boom")

    monkeypatch.setattr(AppModelResolver, "__call__", boom)
    failing = AppModelResolver(cache_dir=tmp_path / "cache")
    with caplog.at_level(logging.ERROR, logger="autoclipper.models.app_model"):
        failing.warm_in_background().join(timeout=30)
    assert "warm-up failed unexpectedly" in caplog.text
    assert "RuntimeError: warm boom" in caplog.text
