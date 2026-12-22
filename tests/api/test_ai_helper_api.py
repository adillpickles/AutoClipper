"""The AI helper's settings endpoints and its run inside pipeline jobs (#385, § 9.11).

The provider is always an `httpx.MockTransport` handed to the service; nothing calls a real API.
The end-to-end tests run the real `analyze_vod` on the synthetic dataset, as in
``test_analysis_options_api.py``.
"""

import json
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import polars as pl
import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult
from autoclipper.api import ai_settings, mock
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.media import VideoSegment
from autoclipper.ingest.vod import IngestTools
from autoclipper.synthetic import generate_dataset

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
VIDEO_ID = "9100000001"  # the synthetic dataset's first VOD
KEY = "sk-test-0123456789abcdef"
OTHER_KEY = "sk-other-fedcba9876543210"


def _no_segments(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
    raise AssertionError(f"no segment should be fetched here ({video_id} {begin_s}-{end_s})")


class Provider:
    """A fake provider: records requests and answers each with `handler`."""

    def __init__(self, handler: Callable[[httpx.Request], httpx.Response] | None = None) -> None:
        self.requests: list[httpx.Request] = []
        self.handler = handler or self.answer_all

    @staticmethod
    def answer_all(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/models":
            return httpx.Response(200, json={"object": "list", "data": []})
        body = json.loads(request.content)
        moments = json.loads(body["messages"][1]["content"])["moments"]
        content = json.dumps(
            {
                "moments": [
                    {"id": m["id"], "summary": f"Moment {m['id']} gets a big reaction", "nudge": 0}
                    for m in moments
                ]
            }
        )
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    def transport(self) -> httpx.MockTransport:
        def record(request: httpx.Request) -> httpx.Response:
            self.requests.append(request)
            return self.handler(request)

        return httpx.MockTransport(record)


class FakeAnalysis:
    """Stands in for `analyze_vod`, recording the keyword arguments of each call."""

    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    def __call__(self, video_id: str, *, on_stage: Callable[[str], None], **options: object) -> Any:  # noqa: ANN401
        self.calls.append(options)
        on_stage("resolving_vod")
        result = mock.scenario_for("9000000001").result
        assert result is not None
        return result.model_copy(
            update={"vod": result.vod.model_copy(update={"video_id": video_id})}
        )


@pytest.fixture
def make(tmp_path: Path) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    clients: list[TestClient] = []
    sample = tmp_path / "samples" / "preview.mp4"
    sample.parent.mkdir()
    sample.write_bytes(b"preview.mp4" * 100)

    def build(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": SampleMedia(sample),
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "auto_export_top": 0,
            "job_runner": "pipeline",
            "data_dir": tmp_path / "data",
            "artifacts_dir": tmp_path / "artifacts",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "segment_fetcher": _no_segments,
        }
        options.update(kwargs)
        service = MockService(**options)  # type: ignore[arg-type]
        client = TestClient(create_app(service), raise_server_exceptions=False)
        client.__enter__()
        clients.append(client)
        return client, service

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def put(client: TestClient, body: dict[str, object], **headers: str) -> httpx.Response:
    return client.put(f"{API}/ai-helper", json=body, headers=headers)  # type: ignore[return-value]


def code(response: httpx.Response) -> str:
    return response.json()["error"]["code"]


# --- Settings ------------------------------------------------------------------------------------


def test_the_helper_is_off_by_default_and_lists_its_provider(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make()

    response = client.get(f"{API}/ai-helper")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "enabled": False,
        "provider": "deepseek",
        "key_saved": False,
        "providers": [
            {"provider": "deepseek", "label": "DeepSeek", "model_label": "DeepSeek V4.1 Flash"}
        ],
    }


def test_the_key_is_saved_only_in_its_file_and_never_returned(
    make: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    client, _ = make()

    saved = put(client, {"enabled": True, "provider": "deepseek", "api_key": f"  {KEY} "})

    assert saved.status_code == 200, saved.text
    assert saved.json()["enabled"] is True
    assert saved.json()["key_saved"] is True
    assert KEY not in saved.text
    assert KEY not in client.get(f"{API}/ai-helper").text
    path = tmp_path / "artifacts" / ai_settings.FILE_NAME
    assert json.loads(path.read_text(encoding="utf-8"))["api_key"] == KEY
    # Nowhere else under the artifacts folder (the library database included).
    for other in (tmp_path / "artifacts").rglob("*"):
        if other.is_file() and other != path:
            assert KEY.encode() not in other.read_bytes(), other
    # A restarted server still has it.
    restarted, _ = make()
    assert restarted.get(f"{API}/ai-helper").json()["key_saved"] is True


def test_leaving_the_key_out_keeps_it_and_a_blank_one_removes_it(
    make: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    client, _ = make()
    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})

    off = put(client, {"enabled": False, "provider": "deepseek"})
    cleared = put(client, {"enabled": False, "provider": "deepseek", "api_key": ""})

    assert off.json()["key_saved"] is True
    assert off.json()["enabled"] is False
    assert cleared.json()["key_saved"] is False
    raw = json.loads((tmp_path / "artifacts" / ai_settings.FILE_NAME).read_text("utf-8"))
    assert raw["api_key"] is None


def test_turning_it_on_needs_a_key_and_a_bad_key_is_refused_without_echoing_it(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make()

    no_key = put(client, {"enabled": True, "provider": "deepseek"})
    spaced = put(client, {"enabled": True, "provider": "deepseek", "api_key": "sk bad key 123"})
    unknown = put(client, {"enabled": True, "provider": "other", "api_key": KEY})

    assert (no_key.status_code, code(no_key)) == (422, "ai_helper_key_missing")
    assert (spaced.status_code, code(spaced)) == (422, "invalid_api_key")
    assert "sk bad key" not in spaced.text
    assert (unknown.status_code, code(unknown)) == (422, "invalid_request")
    assert KEY not in unknown.text
    assert client.get(f"{API}/ai-helper").json()["enabled"] is False


def test_changes_and_key_checks_from_other_origins_are_refused(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    provider = Provider()
    client, _ = make(ai_transport=provider.transport())
    body = {"enabled": True, "provider": "deepseek", "api_key": KEY}

    foreign = put(client, body, origin="https://evil.example")
    check = client.post(
        f"{API}/ai-helper/test",
        json={"provider": "deepseek"},
        headers={"origin": "https://evil.example"},
    )
    local = put(client, body, origin="http://localhost:3000")

    assert (foreign.status_code, code(foreign)) == (403, "origin_not_allowed")
    assert (check.status_code, code(check)) == (403, "origin_not_allowed")  # type: ignore[arg-type]
    assert local.status_code == 200
    assert provider.requests == []


def test_a_damaged_settings_file_leaves_the_helper_off(
    make: Callable[..., tuple[TestClient, MockService]], tmp_path: Path
) -> None:
    path = tmp_path / "artifacts" / ai_settings.FILE_NAME
    path.parent.mkdir(parents=True)
    path.write_text("{not json", encoding="utf-8")

    client, service = make()

    assert client.get(f"{API}/ai-helper").json()["enabled"] is False
    assert service.ai_helper_config() is None


# --- Key check -----------------------------------------------------------------------------------


def test_the_key_check_uses_the_given_or_saved_key_and_saves_nothing(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    provider = Provider()
    client, _ = make(ai_transport=provider.transport())

    nothing = client.post(f"{API}/ai-helper/test", json={"provider": "deepseek"})
    given = client.post(f"{API}/ai-helper/test", json={"provider": "deepseek", "api_key": KEY})
    put(client, {"enabled": False, "provider": "deepseek", "api_key": OTHER_KEY})
    saved = client.post(f"{API}/ai-helper/test", json={"provider": "deepseek"})

    assert nothing.json() == {"ok": False, "message": "Paste an API key first."}
    assert given.json() == {"ok": True, "message": "DeepSeek accepted the key."}
    assert saved.json()["ok"] is True
    assert [r.headers["authorization"] for r in provider.requests] == [
        f"Bearer {KEY}",
        f"Bearer {OTHER_KEY}",
    ]
    # Checking a key didn't save it: the saved one is still the other key.
    assert client.get(f"{API}/ai-helper").json()["enabled"] is False


def test_a_refused_key_is_reported_plainly(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    provider = Provider(lambda _: httpx.Response(401, json={"error": {"message": KEY}}))
    client, _ = make(ai_transport=provider.transport())

    response = client.post(f"{API}/ai-helper/test", json={"provider": "deepseek", "api_key": KEY})

    assert response.status_code == 200
    assert response.json()["ok"] is False
    assert "didn't accept the API key" in response.json()["message"]
    assert KEY not in response.text


# --- In pipeline jobs ----------------------------------------------------------------------------


def test_the_analysis_gets_the_helper_only_when_it_is_on(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    analysis = FakeAnalysis()
    client, _ = make(analyze=analysis)

    client.post(f"{API}/jobs", json={"vod": "9000000001"})
    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})
    client.post(f"{API}/jobs", json={"vod": "9000000002"})

    off, on = analysis.calls
    assert "ai_helper" not in off
    helper = on["ai_helper"]
    assert helper.provider.provider_id == "deepseek"  # type: ignore[attr-defined]
    assert KEY not in repr(helper)


@pytest.fixture
def synthetic(tmp_path: Path) -> Path:
    """The synthetic dataset as an ingested data dir, with VIDEO_ID's clip snapshot."""
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    ).filter(pl.col("video_id") == VIDEO_ID)
    snapshot_id = f"{VIDEO_ID}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    captured = "2026-10-10T12:00:00Z"
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": VIDEO_ID,
        "broadcaster_id": str(clips["broadcaster_id"][0]),
        "file": parquet.name,
        "capture_started_at": captured,
        "capture_ended_at": captured,
        "search_started_at": captured,
        "search_ended_at": captured,
        "n_ranges_queried": 1,
        "saturated_ranges": [],
        "complete": True,
        "n_clips": clips.height,
        "n_without_vod_offset": int(clips.filter(pl.col("vod_offset_s").is_null()).height),
        "vod_created_at": captured,
        "vod_age_days": 9.0,
        "mature": True,
        "stage_version": "1",
    }
    parquet.with_suffix(".json").write_text(json.dumps(manifest) + "\n", encoding="utf-8")
    return root


def _run(client: TestClient, again: str | None = None) -> dict[str, Any]:
    """Analyze VIDEO_ID (or re-analyze job `again`) and return the result with its job ID."""
    if again is None:
        job = client.post(f"{API}/jobs", json={"vod": VIDEO_ID}).json()
    else:
        job = client.post(f"{API}/jobs/{again}/reanalyze").json()
    job = client.get(f"{API}/jobs/{job['job_id']}").json()
    assert job["state"] == "done", job["error"]
    result = client.get(f"{API}/jobs/{job['job_id']}/result").json()
    return {**result, "_job_id": job["job_id"]}


def test_a_real_analysis_with_the_helper_on_adds_summaries_and_sends_text_only(
    make: Callable[..., tuple[TestClient, MockService]], synthetic: Path
) -> None:
    provider = Provider()
    client, _ = make(data_dir=synthetic, ai_transport=provider.transport())
    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})

    result = _run(client)

    AnalysisResult.model_validate({k: v for k, v in result.items() if k != "_job_id"})
    info = result["ai_helper"]
    assert info["provider"] == "deepseek"
    assert info["state"] == "used"
    assert 1 <= info["n_requests"] <= 2
    helped = [c for c in result["candidates"] if "ai_summary" in c]
    assert helped
    assert len(helped) == info["n_summaries"] <= 10
    assert all(c["reason"] for c in helped)  # the deterministic reason stays as the fallback
    assert KEY not in json.dumps(result)
    for request in provider.requests:
        body = json.loads(request.content)
        sent = json.dumps(body)
        # Text only: no paths, no channel or VOD title, no chatter hashes.
        assert str(synthetic) not in sent
        assert "\\\\" not in sent
        assert result["vod"]["title"] not in sent
        assert result["vod"]["broadcaster_id"] not in sent
        moments = json.loads(body["messages"][1]["content"])["moments"]
        assert {k for m in moments for k in m} <= {
            "id",
            "duration_s",
            "draft_title",
            "reason",
            "chat",
            "streamer_said",
        }


def test_a_real_analysis_is_unchanged_when_the_helper_is_off_or_fails(
    make: Callable[..., tuple[TestClient, MockService]], synthetic: Path
) -> None:
    provider = Provider(lambda _: httpx.Response(500))
    client, _ = make(data_dir=synthetic, ai_transport=provider.transport())

    plain = _run(client)
    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})
    failed = _run(client, again=plain["_job_id"])

    assert "ai_helper" not in plain
    assert len(provider.requests) == 1  # only the run with it on, and one batch after failing
    assert failed["ai_helper"]["state"] == "failed"
    assert "problem on its side" in failed["ai_helper"]["message"]

    def ranking(result: dict[str, Any]) -> list[tuple[str, float, str | None]]:
        return [(c["candidate_id"], c["score"], c.get("reason")) for c in result["candidates"]]

    assert ranking(failed) == ranking(plain)
    assert all("ai_summary" not in c for c in failed["candidates"])


# --- Hardening (L10): the settings file and what never leaks ------------------------------------


def test_a_key_too_long_for_the_request_is_refused_without_echoing_it(
    make: Callable[..., tuple[TestClient, MockService]],
) -> None:
    client, _ = make()
    long_key = "sk-" + "a" * 2000

    response = put(client, {"enabled": True, "provider": "deepseek", "api_key": long_key})
    check = client.post(f"{API}/ai-helper/test", json={"provider": "deepseek", "api_key": long_key})

    assert (response.status_code, code(response)) == (422, "invalid_request")
    assert "a" * 50 not in response.text
    assert check.status_code == 422
    assert "a" * 50 not in check.text


def test_the_key_never_reaches_the_server_logs(
    make: Callable[..., tuple[TestClient, MockService]], caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level("DEBUG")
    provider = Provider(lambda r: httpx.Response(401, text=r.headers["authorization"]))
    client, _ = make(ai_transport=provider.transport())

    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})
    put(client, {"enabled": True, "provider": "deepseek", "api_key": "bad key with spaces"})
    client.post(f"{API}/ai-helper/test", json={"provider": "deepseek"})
    client.post(f"{API}/ai-helper/test", json={"provider": "deepseek", "api_key": OTHER_KEY})

    assert len(provider.requests) == 2
    assert KEY not in caplog.text
    assert OTHER_KEY not in caplog.text
    assert "bad key with spaces" not in caplog.text


@pytest.mark.parametrize(
    "raw",
    [
        {"enabled": True, "provider": "deepseek", "api_key": "sk-0123456789\n"},
        {"enabled": True, "provider": "deepseek", "api_key": "sk short"},
        {"enabled": True, "provider": "deepseek", "api_key": 12345678901},
        {"enabled": "yes", "provider": "deepseek", "api_key": KEY},
        {"enabled": True, "provider": "elsewhere", "api_key": KEY},
        ["enabled"],
    ],
)
def test_a_settings_file_that_isnt_right_never_turns_the_helper_on(
    tmp_path: Path, raw: object
) -> None:
    path = tmp_path / ai_settings.FILE_NAME
    path.write_text(json.dumps(raw), encoding="utf-8")

    saved = ai_settings.load(path)

    assert saved.config() is None
    assert saved.enabled is False


def test_saving_replaces_the_file_whole_and_keeps_the_old_one_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pydantic import SecretStr

    path = tmp_path / "data" / ai_settings.FILE_NAME
    first = ai_settings.SavedAiHelper(enabled=True, api_key=SecretStr(KEY))
    ai_settings.save(path, first)

    def broken(_source: Path, _target: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(ai_settings, "replace_with_retry", broken)
    with pytest.raises(OSError, match="disk full"):
        ai_settings.save(path, ai_settings.SavedAiHelper(api_key=SecretStr(OTHER_KEY)))

    assert [p.name for p in path.parent.iterdir()] == [ai_settings.FILE_NAME]
    assert ai_settings.load(path).api_key is not None
    assert ai_settings.load(path).config() is not None
    assert KEY in path.read_text(encoding="utf-8")
    assert KEY not in repr(ai_settings.load(path))


@pytest.mark.skipif(not hasattr(__import__("os"), "getuid"), reason="POSIX permissions")
def test_the_settings_file_is_owner_only_on_posix(tmp_path: Path) -> None:
    import os
    import stat

    from pydantic import SecretStr

    old = os.umask(0)
    try:
        path = tmp_path / ai_settings.FILE_NAME
        ai_settings.save(path, ai_settings.SavedAiHelper(api_key=SecretStr(KEY)))
    finally:
        os.umask(old)

    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_with_the_helper_off_an_analysis_makes_no_network_call(
    make: Callable[..., tuple[TestClient, MockService]],
    synthetic: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A key saved but the helper off: nothing reaches the helper's HTTP code or any socket."""
    import socket

    from autoclipper.models import ai_helper

    def no_call(*_args: object, **_kwargs: object) -> bytes:
        raise AssertionError("the AI helper made a request while off")

    real_connect = socket.socket.connect

    def loopback_only(sock: socket.socket, address: Any) -> None:  # noqa: ANN401
        # The event loop's own socket pair (Windows) connects on loopback; nothing else may.
        if not (isinstance(address, tuple) and address[0] in ("127.0.0.1", "::1")):
            raise AssertionError(f"a network connection was opened to {address!r}")
        real_connect(sock, address)

    monkeypatch.setattr(ai_helper, "request_json", no_call)
    monkeypatch.setattr(socket.socket, "connect", loopback_only)
    provider = Provider()
    client, service = make(data_dir=synthetic, ai_transport=provider.transport())
    put(client, {"enabled": True, "provider": "deepseek", "api_key": KEY})
    put(client, {"enabled": False, "provider": "deepseek"})

    result = _run(client)

    assert service.ai_helper_config() is None
    assert "ai_helper" not in result
    assert provider.requests == []
