"""Tests for `autoclipper.models.app_model`: the app's shipped scorer (#47)."""

import hashlib
import io
import json
import logging
import zipfile
from pathlib import Path

import httpx
import numpy as np
import polars as pl
import pytest

from autoclipper.models.app_model import (
    RETRY_AFTER_S,
    SOURCE_FILE,
    AppModelError,
    AppModelResolver,
    DisplayScale,
    ensure_app_model,
    load_app_model,
    within_vod_scale,
)
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.trained import LightGBMScorer

MODEL_ID = "test-model"
URL = "https://example.invalid/test-model.zip"


def _bundle(root: Path, *, app: dict[str, object] | None = None) -> Path:
    """A two-member ensemble bundle in ``root/MODEL_ID``."""
    rng = np.random.default_rng(0)
    x = rng.normal(size=(200, 2))
    features = pl.DataFrame(
        {"window_id": [f"v:w{i:03d}" for i in range(200)], "chat_a": x[:, 0], "audio_b": x[:, 1]}
    )
    labels = pl.Series(x[:, 0] + x[:, 1] > 0)
    bundle = root / MODEL_ID
    for seed in (0, 1):
        LightGBMScorer(n_estimators=5, seed=seed).fit(features, labels).save(
            bundle / "members" / f"seed{seed}"
        )
    EnsembleScorer(["members/seed0", "members/seed1"]).save(bundle)
    if app is not None:
        (bundle / "app.json").write_text(json.dumps(app), encoding="utf-8")
    return bundle


def _zip(bundle: Path, *, extra: dict[str, bytes] | None = None) -> bytes:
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


APP = {"name": "lightgbm_5seed", "model_id": MODEL_ID, "ranking_rules": False}


def test_a_bundle_loads_with_how_the_app_uses_it(tmp_path: Path) -> None:
    bundle = _bundle(tmp_path, app={**APP, "display_low_quantile": 0.9})

    model = load_app_model(bundle)

    assert isinstance(model.scorer, EnsembleScorer)
    assert (model.name, model.model_id, model.ranking_rules) == ("lightgbm_5seed", MODEL_ID, False)
    assert model.display_low_quantile == 0.9


def test_a_plain_run_loads_with_plain_defaults(tmp_path: Path) -> None:
    run = _bundle(tmp_path) / "members" / "seed0"

    model = load_app_model(run)

    assert (model.name, model.model_id, model.ranking_rules) == ("lightgbm", "seed0", False)
    assert model.display_low_quantile is None


@pytest.mark.parametrize(
    "app",
    [
        {"ranking_rules": "yes"},
        {"display_low_quantile": 1.5},
        {"display_low_quantile": True},
        {"name": ""},
        ["not", "an", "object"],
    ],
)
def test_a_bad_app_file_fails_to_load(tmp_path: Path, app: object) -> None:
    bundle = _bundle(tmp_path)
    (bundle / "app.json").write_text(json.dumps(app), encoding="utf-8")
    with pytest.raises(AppModelError) as caught:
        load_app_model(bundle)
    assert caught.value.reason == "load_failed"


def test_a_heuristic_or_missing_scorer_is_not_an_app_model(tmp_path: Path) -> None:
    from autoclipper.models.base import make_scorer

    make_scorer("chat_loudness").save(tmp_path / "heuristic")
    for directory in (tmp_path / "heuristic", tmp_path / "missing"):
        with pytest.raises(AppModelError) as caught:
            load_app_model(directory)
        assert caught.value.reason == "load_failed"


def test_the_bundle_is_downloaded_checked_unpacked_and_then_reused(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    digest = hashlib.sha256(payload).hexdigest()
    cache = tmp_path / "cache"
    calls: list[str] = []

    first = ensure_app_model(
        cache, url=URL, sha256=digest, model_id=MODEL_ID, client=_client(payload, calls)
    )
    again = ensure_app_model(
        cache, url=URL, sha256=digest, model_id=MODEL_ID, client=_client(payload, calls)
    )

    assert first == again == cache / MODEL_ID
    assert calls == [URL]  # the second call found it on disk
    assert (first / SOURCE_FILE).read_text("utf-8").strip() == digest
    assert load_app_model(first).name == "lightgbm_5seed"
    assert [p.name for p in cache.iterdir()] == [MODEL_ID]  # no staging folder left behind


def test_a_new_pinned_checksum_replaces_the_cached_bundle(tmp_path: Path) -> None:
    old = _zip(_bundle(tmp_path / "old", app=APP))
    new = _zip(_bundle(tmp_path / "new", app={**APP, "name": "newer"}))
    cache = tmp_path / "cache"
    for payload in (old, new):
        ensure_app_model(
            cache,
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
        )
    assert load_app_model(cache / MODEL_ID).name == "newer"


def test_a_wrong_checksum_leaves_nothing_in_place(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    cache = tmp_path / "cache"
    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            cache, url=URL, sha256="0" * 64, model_id=MODEL_ID, client=_client(payload, [])
        )
    assert caught.value.reason == "checksum_mismatch"
    assert not (cache / MODEL_ID).exists()
    assert list(cache.iterdir()) == []


def test_an_archive_with_an_entry_outside_the_bundle_is_refused(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP), extra={"../evil.txt": b"x"})
    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
        )
    assert caught.value.reason == "bad_archive"
    assert not (tmp_path / "evil.txt").exists()


def test_downloads_off_or_failing_say_so(tmp_path: Path) -> None:
    with pytest.raises(AppModelError) as off:
        ensure_app_model(tmp_path / "cache", sha256="0" * 64, model_id=MODEL_ID, download=False)
    assert off.value.reason == "not_downloaded"
    with pytest.raises(AppModelError) as missing:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256="0" * 64,
            model_id=MODEL_ID,
            client=_client(b"", [], status=404),
        )
    assert missing.value.reason == "download_failed"


def test_the_resolver_loads_once_and_remembers_a_failure_for_a_while(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    now = [0.0]
    calls: list[str] = []
    status = [404]
    resolver = AppModelResolver(
        cache_dir=tmp_path / "cache",
        url=URL,
        sha256=hashlib.sha256(payload).hexdigest(),
        model_id=MODEL_ID,
        client_factory=lambda: _client(payload, calls, status=status[0]),
        clock=lambda: now[0],
    )
    with pytest.raises(AppModelError):
        resolver()
    status[0] = 200
    now[0] = RETRY_AFTER_S - 1
    with pytest.raises(AppModelError):  # remembered: no new download yet
        resolver()
    assert len(calls) == 1
    now[0] = RETRY_AFTER_S + 1

    model = resolver()

    assert resolver() is model  # loaded once, kept
    assert len(calls) == 2


def test_the_resolver_uses_a_configured_folder_and_needs_a_pinned_release(
    tmp_path: Path,
) -> None:
    bundle = _bundle(tmp_path, app=APP)
    assert AppModelResolver(cache_dir=tmp_path / "cache", model_dir=bundle)().model_id == MODEL_ID
    with pytest.raises(AppModelError) as caught:
        AppModelResolver(cache_dir=tmp_path / "cache", sha256="TBD")()
    assert caught.value.reason == "not_configured"


def test_a_failed_warm_up_logs_one_warning(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    resolver = AppModelResolver(cache_dir=tmp_path / "cache", sha256="0" * 64, download=False)
    with caplog.at_level(logging.INFO, logger="autoclipper.models.app_model"):
        resolver.warm_in_background().join(timeout=30)
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "reason=not_downloaded" in warnings[0].getMessage()


def test_the_within_vod_scale_runs_from_the_90th_percentile_to_the_top() -> None:
    scores = np.arange(101, dtype=np.float64)  # p90 = 90, top = 100
    scale = within_vod_scale(scores)
    assert scale is not None
    assert [scale(s) for s in (-5.0, 90.0, 95.0, 100.0, 120.0)] == [0, 0, 50, 100, 100]
    ranked = sorted((float(s) for s in np.random.default_rng(1).normal(size=50)), reverse=True)
    other = within_vod_scale(ranked)
    assert other is not None
    shown = [other(s) for s in ranked]
    assert shown == sorted(shown, reverse=True)  # follows the rank
    assert within_vod_scale([1.0, 1.0, 1.0]) is None  # flat: nothing to spread
    assert within_vod_scale([2.0]) is None


def test_a_display_scale_must_rise() -> None:
    with pytest.raises(ValueError, match="increase"):
        DisplayScale((1.0, 1.0), (0.0, 100.0))
    with pytest.raises(ValueError, match="0-100"):
        DisplayScale((0.0, 1.0), (0.0, 120.0))
