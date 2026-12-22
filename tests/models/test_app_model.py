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

from autoclipper.features.audio import AUDIO_FEATURE_VERSION
from autoclipper.features.chat import load_lexicon
from autoclipper.features.reactions import reaction_feature_version
from autoclipper.models import app_model as app_model_module
from autoclipper.models.app_model import (
    APP_MODEL_FEATURE_VERSIONS,
    RETRY_AFTER_S,
    SOURCE_FILE,
    AppModelError,
    AppModelResolver,
    DisplayScale,
    build_feature_versions,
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


def _resolver(
    tmp_path: Path, payload: bytes, calls: list[str], **kwargs: object
) -> AppModelResolver:
    return AppModelResolver(
        cache_dir=tmp_path / "cache",
        url=URL,
        sha256=hashlib.sha256(payload).hexdigest(),
        model_id=MODEL_ID,
        client_factory=lambda: _client(payload, calls),
        **kwargs,  # pyright: ignore[reportArgumentType]
    )


def test_a_cached_bundle_that_no_longer_loads_is_downloaded_again(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    calls: list[str] = []
    _resolver(tmp_path, payload, calls)()  # downloads and caches it
    model_file = tmp_path / "cache" / MODEL_ID / "members" / "seed0" / "model.txt"
    model_file.write_text("not a LightGBM model", encoding="utf-8")  # damaged; marker still valid

    model = _resolver(tmp_path, payload, calls)()  # a new process

    assert model.name == "lightgbm_5seed"
    assert calls == [URL, URL]
    assert model_file.read_text(encoding="utf-8").startswith("tree")  # replaced by a good copy


def test_a_damaged_cache_with_downloads_off_is_a_remembered_failure(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    _resolver(tmp_path, payload, [])()
    (tmp_path / "cache" / MODEL_ID / "members" / "seed1" / "model.txt").unlink()
    resolver = AppModelResolver(
        cache_dir=tmp_path / "cache",
        sha256=hashlib.sha256(payload).hexdigest(),
        model_id=MODEL_ID,
        download=False,
    )
    with pytest.raises(AppModelError) as caught:
        resolver()
    assert caught.value.reason == "load_failed"
    with pytest.raises(AppModelError) as again:
        resolver()
    assert again.value is caught.value  # remembered, not tried again


def test_an_unreadable_checksum_marker_counts_as_no_cache(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    calls: list[str] = []
    _resolver(tmp_path, payload, calls)()
    marker = tmp_path / "cache" / MODEL_ID / SOURCE_FILE
    marker.unlink()
    marker.mkdir()  # reading it raises an OSError

    assert _resolver(tmp_path, payload, calls)().name == "lightgbm_5seed"
    assert calls == [URL, URL]


@pytest.mark.parametrize(
    "error", [OSError("disk gone"), RuntimeError("LightGBMError: bad model"), ValueError("x")]
)
def test_every_failure_is_remembered_as_an_app_model_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    tries: list[int] = []

    def broken(*args: object, **kwargs: object) -> Path:
        tries.append(1)
        raise error

    monkeypatch.setattr(app_model_module, "ensure_app_model", broken)
    now = [0.0]
    resolver = AppModelResolver(cache_dir=tmp_path / "cache", clock=lambda: now[0])

    with pytest.raises(AppModelError) as caught:
        resolver()
    assert caught.value.reason == "load_failed"
    assert type(error).__name__ in caught.value.detail
    now[0] = RETRY_AFTER_S - 1
    with pytest.raises(AppModelError):
        resolver()
    assert tries == [1]  # backed off: no second try within RETRY_AFTER_S
    now[0] = RETRY_AFTER_S + 1
    with pytest.raises(AppModelError):
        resolver()
    assert tries == [1, 1]


def test_a_download_that_runs_past_its_time_limit_fails(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))
    ticks = iter(float(i) for i in range(10_000))  # every look at the clock is a second later
    with pytest.raises(AppModelError) as caught:
        ensure_app_model(
            tmp_path / "cache",
            url=URL,
            sha256=hashlib.sha256(payload).hexdigest(),
            model_id=MODEL_ID,
            client=_client(payload, []),
            deadline_s=0.5,
            clock=lambda: next(ticks),
        )
    assert caught.value.reason == "download_failed"
    assert "not done within" in caught.value.detail
    assert not (tmp_path / "cache" / MODEL_ID).exists()


def test_the_released_bundle_carries_the_pinned_feature_versions(tmp_path: Path) -> None:
    payload = _zip(_bundle(tmp_path / "src", app=APP))  # its build.json, if any, isn't read
    model = _resolver(tmp_path, payload, [])()
    assert model.feature_versions == dict(APP_MODEL_FEATURE_VERSIONS)


def test_the_pinned_feature_versions_are_this_codes_own() -> None:
    """A lexicon or audio feature change makes the shipped model fall back (feature_mismatch):
    this test says so before anyone ships it by accident."""
    lexicon = load_lexicon(Path(__file__).parents[2] / "configs" / "lexicon.yaml")
    assert dict(APP_MODEL_FEATURE_VERSIONS) == {
        "chat": lexicon.feature_version,
        "audio": AUDIO_FEATURE_VERSION,
        "reactions": reaction_feature_version(lexicon),
    }


def test_a_model_dir_bundle_brings_its_feature_versions_or_says_they_cant_be_checked(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    bundle = _bundle(tmp_path, app=APP)
    with caplog.at_level(logging.INFO, logger="autoclipper.models.app_model"):
        unchecked = AppModelResolver(cache_dir=tmp_path / "cache", model_dir=bundle)()
    assert unchecked.feature_versions is None
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "feature versions can't be checked" in warnings[0]

    build = {
        "versions": {
            "feature_versions": {
                "features_chat": ["chat-v2+lexicon-v9"],
                "features_audio": ["audio-v1"],
            }
        }
    }
    (bundle / "build.json").write_text(json.dumps(build), encoding="utf-8")
    checked = AppModelResolver(cache_dir=tmp_path / "cache", model_dir=bundle)()
    assert checked.feature_versions == {"chat": "chat-v2+lexicon-v9", "audio": "audio-v1"}

    build["versions"]["feature_versions"]["features_reactions"] = ["reactions-v1+lexicon-v9"]
    (bundle / "build.json").write_text(json.dumps(build), encoding="utf-8")
    versions = build_feature_versions(bundle)
    assert versions is not None
    assert versions["reactions"] == "reactions-v1+lexicon-v9"


@pytest.mark.parametrize(
    "text",
    [
        "not json",
        json.dumps({"versions": {}}),
        json.dumps({"versions": {"feature_versions": {"features_chat": ["a", "b"]}}}),
        json.dumps([1]),
    ],
)
def test_a_build_file_without_usable_versions_gives_none(tmp_path: Path, text: str) -> None:
    (tmp_path / "build.json").write_text(text, encoding="utf-8")
    assert build_feature_versions(tmp_path) is None
    assert build_feature_versions(tmp_path / "missing") is None
