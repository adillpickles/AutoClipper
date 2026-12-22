"""Tests for channel VOD listing (GET /api/v1/channels/vods) and bulk job queuing."""

import json
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from autoclipper.analyze import result_path
from autoclipper.api import mock
from autoclipper.api.app import create_app
from autoclipper.api.channels import (
    ChannelVodsQuery,
    _has_saved_analysis,
    _SharedHelix,
    list_channel_vods,
    lookup_vod,
)
from autoclipper.api.service import ApiException, MockService, SampleMedia
from autoclipper.config import MissingSettingError, TwitchCredentials
from autoclipper.features.chat import load_lexicon
from autoclipper.ingest.twitch_api import HelixClient, RetryPolicy
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import CreateJobRequest, parse_channel

API = "/api/v1"
FIXTURES = Path(__file__).parent.parent / "ingest" / "fixtures"
ZERO_RETRY = RetryPolicy(
    max_rate_limit_retries=0,
    max_transient_retries=0,
    backoff_base_s=0.0,
    backoff_max_s=0.0,
)
OFFLINE_STREAMS = {"data": []}


def _load_fixture(name: str) -> dict[str, object]:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def _fake_helix(*responses: httpx.Response | Exception) -> HelixClient:
    queue = list(responses)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "id.twitch.tv":
            return httpx.Response(
                200,
                json={
                    "access_token": "fake-token",
                    "expires_in": 3600,
                    "token_type": "bearer",
                },
            )
        reply = queue.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    return HelixClient(
        TwitchCredentials(SecretStr("fake-client-id"), SecretStr("fake-client-secret")),
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
        clock=lambda: datetime(2026, 10, 21, 12, 0, tzinfo=UTC),
        sleep=lambda _: None,
        retry_policy=ZERO_RETRY,
    )


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


# --- Channel parsing ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("user_001", "user_001"),
        ("  User_001  ", "user_001"),
        ("https://www.twitch.tv/user_001", "user_001"),
        ("http://twitch.tv/User_001/", "user_001"),
        ("twitch.tv/user_001", "user_001"),
        ("m.twitch.tv/User_001/videos?filter=archives&sort=time", "user_001"),
        ("https://www.twitch.tv/user_001/about#bio", "user_001"),
        ("https://www.twitch.tv/user_001/home", "user_001"),
        ("https://www.twitch.tv/user_001/schedule", "user_001"),
        ("https://www.twitch.tv/user_001/clips", "user_001"),
    ],
)
def test_parse_channel_accepts_logins_and_urls(raw: str, expected: str) -> None:
    assert parse_channel(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "   ",
        "9000000001",
        "https://www.twitch.tv/videos/9000000001",
        "twitch.tv/videos/9000000001",
        "twitch.tv/videos",
        "https://www.twitch.tv/directory",
        "https://clips.twitch.tv/SomeClipSlug",
        "https://www.twitch.tv/user_001/clip/SomeClipSlug",
        "https://www.youtube.com/@user_001",
        "bad name",
        "a" * 26,
        "_leading_underscore",
        "twitch.tv/9000000001",
    ],
)
def test_parse_channel_rejects_invalid_inputs(raw: str) -> None:
    assert parse_channel(raw) is None


# --- Helix-backed endpoint ---------------------------------------------------------------------


def test_list_channel_vods_paginates_and_marks_analyzed(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    # Pre-seed an on-disk analysis JSON for one VOD and finish an in-memory job for another.
    analysis_dir = tmp_path / "analysis"
    analysis_dir.mkdir(parents=True, exist_ok=True)
    (analysis_dir / "9100000002.json").write_text("{}", encoding="utf-8")
    done_job, _ = service.create_job(CreateJobRequest(vod="9100000003"))

    page1 = _load_fixture("helix_videos_archive_page1.json")
    page2 = _load_fixture("helix_videos_archive_page2.json")
    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_load_fixture("helix_users.json")),
                httpx.Response(200, json=OFFLINE_STREAMS),
                httpx.Response(200, json=page1),
                httpx.Response(200, json=page2),
            ),
        )
    )

    response = client.get(
        f"{API}/channels/vods",
        params={"channel": "https://www.twitch.tv/User_001/videos?filter=archives", "limit": 10},
    )

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["channel"] == {
        "platform": "twitch",
        "broadcaster_id": "9000000001",
        "login": "user_001",
        "display_name": "User_001",
        "profile_image_url": "https://example.invalid/profile.png",
    }
    assert body["truncated"] is False
    assert [v["video_id"] for v in body["vods"]] == ["9100000003", "9100000002", "9100000001"]
    first, second, third = body["vods"]
    assert first["thumbnail_url"] == "https://example.invalid/thumb-320x180.jpg"
    assert first["url"] == "https://www.twitch.tv/videos/9100000003"
    assert first["duration_s"] == 2700.0
    assert first["analyzed"] is True
    assert first["last_job_id"] == done_job.job_id
    # On-disk analysis JSON marks analyzed=True even without an in-memory job.
    assert second["analyzed"] is True
    assert second["last_job_id"] is None
    assert third["analyzed"] is False
    assert third["last_job_id"] is None


def test_list_channel_vods_excludes_in_progress_live_broadcast(
    tmp_path: Path, samples: SampleMedia
) -> None:
    """An active live broadcast's in-progress archive is excluded before applying limit."""
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    # 9100000003 has stream_id 9200000003 in helix_videos_archive_page1.json.
    live_stream = {"data": [{"id": "9200000003", "user_id": "9000000001", "type": "live"}]}
    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_load_fixture("helix_users.json")),
                httpx.Response(200, json=live_stream),
                httpx.Response(200, json=_load_fixture("helix_videos_archive_page1.json")),
            ),
        )
    )

    response = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": 1})

    assert response.status_code == 200
    body = response.json()
    # The in-progress broadcast (9100000003) is skipped, so the latest completed VOD appears.
    assert [v["video_id"] for v in body["vods"]] == ["9100000002"]
    assert body["truncated"] is True


def test_list_channel_vods_reads_done_jobs_after_twitch_lookup(
    tmp_path: Path, samples: SampleMedia
) -> None:
    """A job that finishes while the Twitch lookup is in flight is reflected in the response."""
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    users = _load_fixture("helix_users.json")
    videos = _load_fixture("helix_videos_archive_page1.json")
    videos["pagination"] = {}
    finished_job_id: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "id.twitch.tv":
            return httpx.Response(
                200, json={"access_token": "tok", "expires_in": 3600, "token_type": "bearer"}
            )
        if request.url.path == "/helix/users":
            return httpx.Response(200, json=users)
        if request.url.path == "/helix/streams":
            return httpx.Response(200, json=OFFLINE_STREAMS)
        if request.url.path == "/helix/videos":
            job, _ = service.create_job(CreateJobRequest(vod="9100000003"))
            finished_job_id.append(job.job_id)
            return httpx.Response(200, json=videos)
        raise AssertionError(request.url.path)

    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: HelixClient(
                TwitchCredentials(SecretStr("id"), SecretStr("secret")),
                http_client=httpx.Client(transport=httpx.MockTransport(handler)),
                clock=lambda: datetime(2026, 10, 21, 12, 0, tzinfo=UTC),
                sleep=lambda _: None,
                retry_policy=ZERO_RETRY,
            ),
        )
    )

    body = client.get(f"{API}/channels/vods", params={"channel": "user_001"}).json()
    assert len(finished_job_id) == 1
    assert body["vods"][0]["video_id"] == "9100000003"
    assert body["vods"][0]["analyzed"] is True
    assert body["vods"][0]["last_job_id"] == finished_job_id[0]


def test_shared_helix_reuses_app_token_across_lookups(tmp_path: Path, samples: SampleMedia) -> None:
    """Session-cached HelixClient fetches one OAuth token across repeated channel lookups."""
    token_requests = 0
    users = _load_fixture("helix_users.json")

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal token_requests
        if request.url.host == "id.twitch.tv":
            token_requests += 1
            return httpx.Response(
                200, json={"access_token": "cached-tok", "expires_in": 3600, "token_type": "bearer"}
            )
        if request.url.path == "/helix/users":
            return httpx.Response(200, json=users)
        if request.url.path == "/helix/streams":
            return httpx.Response(200, json=OFFLINE_STREAMS)
        if request.url.path == "/helix/videos":
            return httpx.Response(200, json={"data": [], "pagination": {}})
        raise AssertionError(request.url.path)

    http = httpx.Client(transport=httpx.MockTransport(handler))
    creds = TwitchCredentials(SecretStr("id"), SecretStr("secret"))
    shared = _SharedHelix(
        credentials_provider=lambda: creds,
        client_builder=lambda c: HelixClient(
            c,
            http_client=http,
            clock=lambda: datetime(2026, 10, 21, 12, 0, tzinfo=UTC),
            sleep=lambda _: None,
            retry_policy=ZERO_RETRY,
        ),
    )
    service = MockService(
        samples=samples,
        output_dir=tmp_path,
        step_s=0.0,
        synchronous=True,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path,
        lexicon=load_lexicon(Path(__file__).resolve().parents[2] / "configs" / "lexicon.yaml"),
        tools_for=lambda: IngestTools(),
        segment_fetcher=lambda *_: (_ for _ in ()).throw(AssertionError("unused")),
    )
    try:
        first = list_channel_vods(service, "user_001", shared_helix=shared)
        second = list_channel_vods(service, "user_001", shared_helix=shared)
        assert first.channel.login == "user_001"
        assert second.channel.login == "user_001"
        assert token_requests == 1
    finally:
        shared.close()
        http.close()


def test_list_channel_vods_respects_limit_and_reports_truncated(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_load_fixture("helix_users.json")),
                httpx.Response(200, json=OFFLINE_STREAMS),
                httpx.Response(200, json=_load_fixture("helix_videos_archive_page1.json")),
            ),
        )
    )

    response = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": 1})

    assert response.status_code == 200
    body = response.json()
    assert [v["video_id"] for v in body["vods"]] == ["9100000003"]
    assert body["truncated"] is True


def test_list_channel_vods_empty_channel_returns_200_empty_list(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_load_fixture("helix_users.json")),
                httpx.Response(200, json=OFFLINE_STREAMS),
                httpx.Response(200, json={"data": [], "pagination": {}}),
            ),
        )
    )

    response = client.get(f"{API}/channels/vods", params={"channel": "user_001"})

    assert response.status_code == 200
    body = response.json()
    assert body["channel"]["login"] == "user_001"
    assert body["vods"] == []
    assert body["truncated"] is False


def test_list_channel_vods_missing_credentials_returns_503(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)

    def missing_creds() -> HelixClient:
        raise MissingSettingError(
            ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"],
            needed_for="calling the Twitch API",
            docs="docs/development/setup.md",
        )

    client = TestClient(create_app(service, helix_factory=missing_creds))

    response = client.get(f"{API}/channels/vods", params={"channel": "user_001"})

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "twitch_credentials_missing"
    assert response.json()["error"]["details"] == {
        "missing": ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]
    }


def test_list_channel_vods_unknown_channel_returns_404(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(httpx.Response(200, json={"data": []})),
        )
    )

    response = client.get(f"{API}/channels/vods", params={"channel": "nobody_here"})

    assert response.status_code == 404
    assert response.json()["error"]["code"] == "channel_not_found"


def test_list_channel_vods_maps_twitch_auth_rate_limit_and_server_errors(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)

    auth_client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(401, json={"status": 401, "message": "Invalid OAuth token"}),
                httpx.Response(401, json={"status": 401, "message": "Invalid OAuth token"}),
            ),
        )
    )
    auth_resp = auth_client.get(f"{API}/channels/vods", params={"channel": "user_001"})
    assert auth_resp.status_code == 502
    assert auth_resp.json()["error"]["code"] == "twitch_auth_failed"

    rate_client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(429, json={"status": 429, "message": "Too many requests"})
            ),
        )
    )
    rate_resp = rate_client.get(f"{API}/channels/vods", params={"channel": "user_001"})
    assert rate_resp.status_code == 503
    assert rate_resp.json()["error"]["code"] == "upstream_unavailable"

    err_client = TestClient(
        create_app(
            service,
            helix_factory=lambda: _fake_helix(
                httpx.Response(503, json={"status": 503, "message": "Service unavailable"})
            ),
        )
    )
    err_resp = err_client.get(f"{API}/channels/vods", params={"channel": "user_001"})
    assert err_resp.status_code == 502
    assert err_resp.json()["error"]["code"] == "upstream_unavailable"


@pytest.mark.parametrize(
    ("channel_param", "expected_hint"),
    [
        ("https://www.twitch.tv/videos/9000000001", "VOD"),
        ("9000000001", "VOD"),
        ("https://youtube.com/playlist?list=PL123", "channel"),
        ("@login", "channel"),
        ("   ", "channel"),
    ],
)
def test_list_channel_vods_rejects_invalid_channel_input(
    tmp_path: Path, samples: SampleMedia, channel_param: str, expected_hint: str
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(create_app(service))

    response = client.get(f"{API}/channels/vods", params={"channel": channel_param})

    assert response.status_code == 422
    err = response.json()["error"]
    assert err["code"] == "invalid_channel"
    assert expected_hint in err["message"]


def test_list_channel_vods_validates_query_parameters(tmp_path: Path, samples: SampleMedia) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(create_app(service))

    missing = client.get(f"{API}/channels/vods")
    assert missing.status_code == 422
    assert missing.json()["error"]["code"] == "invalid_request"

    too_big = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": 101})
    assert too_big.status_code == 422
    assert too_big.json()["error"]["code"] == "invalid_request"

    zero = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": 0})
    assert zero.status_code == 422
    assert zero.json()["error"]["code"] == "invalid_request"

    non_int = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": "1.0"})
    assert non_int.status_code == 422
    assert non_int.json()["error"]["code"] == "invalid_request"

    unknown_param = client.get(f"{API}/channels/vods", params={"channel": "user_001", "lmit": 1})
    assert unknown_param.status_code == 422
    assert unknown_param.json()["error"]["code"] == "invalid_request"
    assert "query.lmit" in unknown_param.json()["error"]["details"]["fields"]


# --- Mock mode scenarios -----------------------------------------------------------------------


def test_mock_channel_vods_scenarios_and_done_job_tracking(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(create_app(service))

    normal = client.get(f"{API}/channels/vods", params={"channel": "twitch.tv/User_001"})
    assert normal.status_code == 200
    body = normal.json()
    assert body["channel"]["login"] == "user_001"
    # Named as the mock results name the broadcaster, so Library and Channels agree.
    assert body["channel"]["display_name"] == "user_001"
    assert body["truncated"] is False
    assert len(body["vods"]) == 5
    by_id = {v["video_id"]: v for v in body["vods"]}
    assert by_id["9000000001"]["analyzed"] is False
    assert by_id["9000000002"]["analyzed"] is True

    # Analyzing 9000000001 marks it analyzed, records last_job_id, and matches result metadata.
    created = client.post(f"{API}/jobs", json={"vod": by_id["9000000001"]["url"]})
    assert created.status_code == 201
    job_id = created.json()["job_id"]
    result_vod = client.get(f"{API}/jobs/{job_id}/result").json()["vod"]
    assert by_id["9000000001"]["title"] == result_vod["title"]
    assert by_id["9000000001"]["duration_s"] == result_vod["duration_s"]
    assert by_id["9000000001"]["created_at"] == result_vod["created_at"]

    after = client.get(f"{API}/channels/vods", params={"channel": "user_001"}).json()
    by_id_after = {v["video_id"]: v for v in after["vods"]}
    assert by_id_after["9000000001"]["analyzed"] is True
    assert by_id_after["9000000001"]["last_job_id"] == job_id

    # Truncation when limit is smaller than available mock VODs.
    limited = client.get(f"{API}/channels/vods", params={"channel": "user_001", "limit": 2}).json()
    assert len(limited["vods"]) == 2
    assert limited["truncated"] is True

    # Special mock channels cover empty, unknown, missing-credentials and Twitch-error states.
    empty = client.get(f"{API}/channels/vods", params={"channel": "empty_channel"})
    assert empty.status_code == 200
    assert empty.json()["vods"] == []

    unknown = client.get(f"{API}/channels/vods", params={"channel": "unknown_channel"})
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "channel_not_found"

    no_creds = client.get(f"{API}/channels/vods", params={"channel": "no_credentials"})
    assert no_creds.status_code == 503
    assert no_creds.json()["error"]["code"] == "twitch_credentials_missing"

    twitch_err = client.get(f"{API}/channels/vods", params={"channel": "twitch_error"})
    assert twitch_err.status_code == 502
    assert twitch_err.json()["error"]["code"] == "upstream_unavailable"


def test_mock_youtube_channel_scenarios(tmp_path: Path, samples: SampleMedia) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    client = TestClient(create_app(service))

    def get(channel: str, **params: int) -> dict[str, Any]:
        query = {"channel": channel, **params}
        return client.get(f"{API}/channels/vods", params=query).json()

    body = get("https://www.youtube.com/@MockVideos")
    assert body["channel"]["platform"] == "youtube"
    assert body["channel"]["display_name"] == "Mock Videos"
    assert [v["was_live"] for v in body["vods"]] == [True, False, True, False]
    assert all(v["created_at_estimated"] for v in body["vods"])
    # Its key lists the same channel, and the Twitch channel of that name is another one.
    channel_id = body["channel"]["broadcaster_id"]
    assert get(f"yt:{channel_id}") == body
    assert get("mock_videos")["channel"]["platform"] == "twitch"

    video = body["vods"][0]
    created = client.post(f"{API}/jobs", json={"vod": video["url"]})
    assert created.status_code == 201
    job_id = created.json()["job_id"]
    result_vod = client.get(f"{API}/jobs/{job_id}/result").json()["vod"]
    assert result_vod["title"] == video["title"]
    assert result_vod["duration_s"] == video["duration_s"]
    assert result_vod["broadcaster_id"] == channel_id
    after = get("@mockvideos", limit=1)
    assert after["truncated"] is True
    assert after["vods"][0]["analyzed"] is True
    assert after["vods"][0]["last_job_id"] == job_id
    # The Library's filter for the channel finds the analysis.
    jobs = client.get(f"{API}/jobs", params={"channel": f"yt:{channel_id}"}).json()
    assert [job["job_id"] for job in jobs["items"]] == [job_id]

    empty = get("@empty_channel")
    assert empty["vods"] == []
    assert get(f"yt:{empty['channel']['broadcaster_id']}") == empty
    assert get("@unknown_channel")["error"]["code"] == "channel_not_found"
    assert get("@youtube_error")["error"]["code"] == "upstream_unavailable"


# --- YouTube channels --------------------------------------------------------------------------


def _youtube_tab(entries: list[dict[str, object]]) -> dict[str, object]:
    return {
        "channel_id": "UCMockVideos000000000000",
        "channel": "Mock Videos",
        "uploader_id": "@MockVideos",
        "thumbnails": [],
        "entries": entries,
    }


def _youtube_entry(youtube_id: str, timestamp: int | None) -> dict[str, object]:
    return {
        "id": youtube_id,
        "title": f"Synthetic {youtube_id}",
        "duration": 3600,
        "timestamp": timestamp,
        "view_count": 12,
        "url": f"https://www.youtube.com/watch?v={youtube_id}",
    }


def test_youtube_channel_lists_without_twitch_keys_and_marks_analyzed(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = _pipeline_service(tmp_path, samples)
    saved = result_path(tmp_path / "artifacts", "yt-MockVideo02")
    saved.parent.mkdir(parents=True)
    saved.write_text("{}", encoding="utf-8")
    asked: list[str] = []

    def tab(url: str) -> dict[str, object]:
        asked.append(url)
        if url.endswith("/streams"):
            return _youtube_tab([_youtube_entry("MockStream1", 1_790_000_100)])
        return _youtube_tab(
            [_youtube_entry("MockVideo02", 1_789_000_100), _youtube_entry("MockVideo01", None)]
        )

    app = create_app(service, youtube_tab=tab)
    with TestClient(app) as client:
        first = client.get(f"{API}/channels/vods", params={"channel": "@MockVideos"})
        by_key = client.get(
            f"{API}/channels/vods", params={"channel": "yt:UCMockVideos000000000000"}
        )
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    body = first.json()
    assert body["channel"] == {
        "platform": "youtube",
        "broadcaster_id": "UCMockVideos000000000000",
        "login": "mockvideos",
        "display_name": "Mock Videos",
        "profile_image_url": None,
    }
    assert [
        (v["video_id"], v["was_live"], v["analyzed"], v["created_at_estimated"])
        for v in body["vods"]
    ] == [
        ("yt-MockStream1", True, False, True),
        ("yt-MockVideo02", False, True, True),
        ("yt-MockVideo01", False, False, False),
    ]
    assert body["vods"][2]["created_at"] is None
    assert body["vods"][0]["url"] == "https://www.youtube.com/watch?v=MockStream1"
    # The page asks by key from then on, which the kept listing answers.
    assert by_key.json() == body
    assert len(asked) == 2


@pytest.mark.parametrize(
    ("message", "status", "code"),
    [
        ("ERROR: [youtube:tab] @x: HTTP Error 404: Not Found", 404, "channel_not_found"),
        ("Sign in to confirm you're not a bot", 502, "upstream_unavailable"),
        ("ERROR: something new", 502, "upstream_unavailable"),
    ],
)
def test_youtube_channel_errors_use_contract_codes(
    tmp_path: Path, samples: SampleMedia, message: str, status: int, code: str
) -> None:
    def tab(url: str) -> dict[str, object]:
        raise RuntimeError(message)

    client = TestClient(create_app(_pipeline_service(tmp_path, samples), youtube_tab=tab))
    response = client.get(f"{API}/channels/vods", params={"channel": "@mockvideos"})
    assert response.status_code == status
    error = response.json()["error"]
    assert error["code"] == code
    assert "ERROR" not in error["message"]


# --- Bulk job queuing concurrency guarantee ----------------------------------------------------


def test_bulk_queued_analysis_jobs_run_sequentially_fifo(
    tmp_path: Path, samples: SampleMedia
) -> None:
    """Queuing multiple VODs at once executes strictly one analysis job at a time in FIFO order."""
    active = 0
    max_active = 0
    order: list[str] = []
    lock = threading.Lock()
    done_all = threading.Event()

    def slow_analyze(
        video_id: str,
        **kwargs: object,
    ) -> object:
        nonlocal active, max_active
        with lock:
            active += 1
            max_active = max(max_active, active)
            order.append(video_id)
        try:
            time.sleep(0.03)
            scenario = mock.scenario_for(video_id)
            assert scenario.result is not None
            return scenario.result
        finally:
            with lock:
                active -= 1
                if len(order) == 3 and active == 0:
                    done_all.set()

    service = MockService(
        samples=samples,
        output_dir=tmp_path,
        step_s=0.0,
        synchronous=False,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path,
        lexicon=load_lexicon(Path(__file__).resolve().parents[2] / "configs" / "lexicon.yaml"),
        tools_for=lambda: IngestTools(),
        segment_fetcher=lambda *_: (_ for _ in ()).throw(AssertionError("unused")),
        analyze=slow_analyze,  # type: ignore[arg-type]
    )
    try:
        client = TestClient(create_app(service))
        vod_ids = ["9000000001", "9000000002", "9000000003"]
        job_ids = []
        for vod_id in vod_ids:
            resp = client.post(f"{API}/jobs", json={"vod": vod_id})
            assert resp.status_code == 201
            job_ids.append(resp.json()["job_id"])

        assert done_all.wait(timeout=5.0)
        states: list[str] = []
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            states = [client.get(f"{API}/jobs/{jid}").json()["state"] for jid in job_ids]
            if all(state == "done" for state in states):
                break
            time.sleep(0.01)
        assert states == ["done", "done", "done"]
        assert max_active == 1
        assert order == vod_ids
    finally:
        service.close()


# --- Lookup, query model and shared Helix ------------------------------------------------------


LEXICON_PATH = Path(__file__).resolve().parents[2] / "configs" / "lexicon.yaml"
YT_ID = "AbCdEfGhIjK"
YT_VIDEO_ID = f"yt-{YT_ID}"
YT_LINK = f"https://www.youtube.com/watch?v={YT_ID}"


def _pipeline_service(tmp_path: Path, samples: SampleMedia) -> MockService:
    return MockService(
        samples=samples,
        output_dir=tmp_path,
        step_s=0.0,
        synchronous=True,
        job_runner="pipeline",
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        lexicon=load_lexicon(LEXICON_PATH),
        tools_for=lambda: IngestTools(),
        segment_fetcher=lambda *_: (_ for _ in ()).throw(AssertionError("unused")),
    )


def _video_fixture(**overrides: object) -> dict[str, object]:
    body = cast(dict[str, Any], _load_fixture("helix_videos_by_id.json"))
    video = body["data"][0]
    assert isinstance(video, dict)
    video.update(overrides)
    return body


def _yt_info(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "id": YT_ID,
        "title": "A YouTube replay",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "uploader_id": "@SomeChannel",
        "duration": 3600,
        "live_status": "was_live",
        "timestamp": 1764000000,
        "thumbnail": "https://i.ytimg.com/vi/x/maxresdefault.jpg",
    }
    body.update(overrides)
    return body


def test_channel_query_model_accepts_ints_and_rejects_bools() -> None:
    query = ChannelVodsQuery(channel="user_001", limit=5)
    assert query.limit == 5
    with pytest.raises(ValidationError, match="limit must be an integer"):
        ChannelVodsQuery(channel="user_001", limit=True)  # type: ignore[arg-type]


def test_saved_analysis_check_rejects_a_malformed_video_id(tmp_path: Path) -> None:
    assert _has_saved_analysis(tmp_path, "9100000001") is False
    assert _has_saved_analysis(tmp_path, "not-a-video-id") is False


def test_shared_helix_rebuilds_and_closes_when_credentials_change() -> None:
    class FakeHelix:
        def __init__(self) -> None:
            self.closed = 0

        def close(self) -> None:
            self.closed += 1

    built: list[FakeHelix] = []

    def build(_: TwitchCredentials) -> HelixClient:
        client = FakeHelix()
        built.append(client)
        return cast("HelixClient", client)

    creds = iter(
        [
            TwitchCredentials(SecretStr("id-1"), SecretStr("secret-1")),
            TwitchCredentials(SecretStr("id-2"), SecretStr("secret-2")),
        ]
    )
    shared = _SharedHelix(credentials_provider=lambda: next(creds), client_builder=build)

    shared.run(lambda _: None)
    shared.run(lambda _: None)

    assert len(built) == 2
    assert built[0].closed == 1
    assert built[1].closed == 0
    shared.close()
    assert built[1].closed == 1
    shared.close()
    assert built[1].closed == 1


def test_mock_lookup_route_success_error_and_shutdown(tmp_path: Path, samples: SampleMedia) -> None:
    service = MockService(samples=samples, output_dir=tmp_path, step_s=0.0, synchronous=True)
    done_job, _ = service.create_job(CreateJobRequest(vod="9000000001"))

    info = lookup_vod(service, "9000000001")
    assert info.video_id == "9000000001"
    assert info.existing_job_id == done_job.job_id
    with pytest.raises(ApiException) as caught:
        lookup_vod(service, mock.LOOKUP_UNSUPPORTED_VIDEO_ID)
    assert caught.value.status == 422
    assert caught.value.error.code == "vod_unsupported"

    with TestClient(create_app(service)) as client:
        response = client.get(f"{API}/vods/lookup", params={"vod": "9000000001"})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["video_id"] == "9000000001"


def test_lookup_vod_twitch_success_uses_factory_or_shared_client(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = _pipeline_service(tmp_path / "factory", samples)

    def responses() -> tuple[httpx.Response, ...]:
        return (
            httpx.Response(200, json=_load_fixture("helix_videos_by_id.json")),
            httpx.Response(200, json=OFFLINE_STREAMS),
            httpx.Response(200, json=_load_fixture("helix_users.json")),
        )

    info = lookup_vod(
        service,
        "https://www.twitch.tv/videos/9100000001",
        helix_factory=lambda: _fake_helix(*responses()),
    )
    assert info.video_id == "9100000001"
    assert info.title == "Synthetic stream one"
    assert info.broadcaster_login == "user_001"
    assert info.thumbnail_url == "https://example.invalid/thumb-320x180.jpg"
    assert info.existing_job_id is None

    with TestClient(create_app(service, helix_factory=lambda: _fake_helix(*responses()))) as client:
        response = client.get(f"{API}/vods/lookup", params={"vod": "9100000001"})
        assert response.status_code == 200
        assert response.json()["video_id"] == "9100000001"

    shared = _SharedHelix(
        credentials_provider=lambda: TwitchCredentials(SecretStr("id"), SecretStr("secret")),
        client_builder=lambda _: _fake_helix(*responses()),
    )
    try:
        again = lookup_vod(service, "9100000001", shared_helix=shared)
        assert again.video_id == "9100000001"
        assert again.broadcaster_login == "user_001"
    finally:
        shared.close()


def test_lookup_vod_twitch_validation_errors(
    tmp_path: Path, samples: SampleMedia, caplog: pytest.LogCaptureFixture
) -> None:
    service = _pipeline_service(tmp_path, samples)

    with pytest.raises(ApiException) as caught:
        lookup_vod(service, "not a VOD link")
    assert caught.value.status == 422
    assert caught.value.error.code == "invalid_vod_link"

    # No credentials configured: the one-shot shared client's provider raises inside _run_helix.
    with pytest.raises(ApiException) as no_creds:
        lookup_vod(service, "9100000001")
    assert no_creds.value.status == 503
    assert no_creds.value.error.code == "twitch_credentials_missing"

    def missing_creds() -> HelixClient:
        raise MissingSettingError(
            ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"],
            needed_for="calling the Twitch API",
            docs="docs/development/setup.md",
        )

    with pytest.raises(ApiException) as missing:
        lookup_vod(service, "9100000001", helix_factory=missing_creds)
    assert missing.value.status == 503
    assert missing.value.error.code == "twitch_credentials_missing"
    assert missing.value.error.details == {"missing": ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"]}

    with pytest.raises(ApiException) as not_found:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(404, json={"status": 404, "message": "Not Found"})
            ),
        )
    assert not_found.value.status == 404
    assert not_found.value.error.code == "vod_unavailable"

    with pytest.raises(ApiException) as auth:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(401, json={"status": 401, "message": "Invalid OAuth token"}),
                httpx.Response(401, json={"status": 401, "message": "Invalid OAuth token"}),
            ),
        )
    assert auth.value.status == 502
    assert auth.value.error.code == "twitch_auth_failed"

    with pytest.raises(ApiException) as rate:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(429, json={"status": 429, "message": "Too many requests"})
            ),
        )
    assert rate.value.status == 503
    assert rate.value.error.code == "upstream_unavailable"

    with pytest.raises(ApiException) as api:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(503, json={"status": 503, "message": "Service unavailable"})
            ),
        )
    assert api.value.status == 502
    assert api.value.error.code == "upstream_unavailable"

    with pytest.raises(ApiException) as highlight:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_video_fixture(type="highlight"))
            ),
        )
    assert highlight.value.status == 422
    assert highlight.value.error.code == "vod_unsupported"

    live = {"data": [{"id": "9200000001", "user_id": "9000000001", "type": "live"}]}
    with pytest.raises(ApiException) as recording:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_video_fixture()),
                httpx.Response(200, json=live),
            ),
        )
    assert recording.value.status == 422
    assert recording.value.error.code == "vod_unsupported"
    assert recording.value.error.details == {"reason": "live"}

    with pytest.raises(ApiException) as live_rate:
        lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_video_fixture()),
                httpx.Response(429, json={"status": 429, "message": "Too many requests"}),
            ),
        )
    assert live_rate.value.status == 503
    assert live_rate.value.error.code == "upstream_unavailable"

    with caplog.at_level("WARNING"):
        tolerated = lookup_vod(
            service,
            "9100000001",
            helix_factory=lambda: _fake_helix(
                httpx.Response(200, json=_video_fixture()),
                httpx.Response(503, json={"status": 503, "message": "Service unavailable"}),
                httpx.Response(200, json=_load_fixture("helix_users.json")),
            ),
        )
    assert tolerated.video_id == "9100000001"
    assert any(
        "could not check whether video_id=9100000001" in record.getMessage()
        for record in caplog.records
    )


@pytest.mark.parametrize(
    ("fetch_error", "overrides", "status", "code"),
    [
        ("ERROR: [youtube] x: Private video", None, 404, "vod_unavailable"),
        (None, {"live_status": "is_live"}, 422, "vod_unsupported"),
        (
            "ERROR: [youtube] x: Sign in to confirm you're not a bot",
            None,
            502,
            "upstream_unavailable",
        ),
    ],
)
def test_lookup_youtube_errors_use_contract_codes(
    tmp_path: Path,
    samples: SampleMedia,
    fetch_error: str | None,
    overrides: dict[str, object] | None,
    status: int,
    code: str,
) -> None:
    service = _pipeline_service(tmp_path, samples)

    def fetch(_: str) -> dict[str, object]:
        if fetch_error is not None:
            raise RuntimeError(fetch_error)
        return _yt_info(**(overrides or {}))

    with pytest.raises(ApiException) as caught:
        lookup_vod(service, YT_LINK, youtube_info=fetch)
    assert caught.value.status == status
    assert caught.value.error.code == code


def test_lookup_youtube_success_through_direct_call_and_route(
    tmp_path: Path, samples: SampleMedia
) -> None:
    service = _pipeline_service(tmp_path, samples)
    asked: list[str] = []

    def fetch(url: str) -> dict[str, object]:
        asked.append(url)
        return _yt_info()

    info = lookup_vod(service, f"https://youtu.be/{YT_ID}", youtube_info=fetch)
    assert info.video_id == YT_VIDEO_ID
    assert info.broadcaster_login == "somechannel"
    assert info.profile_image_url is None
    assert info.thumbnail_url == "https://i.ytimg.com/vi/x/maxresdefault.jpg"

    with TestClient(create_app(service, youtube_info=fetch)) as client:
        response = client.get(f"{API}/vods/lookup", params={"vod": YT_LINK})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["video_id"] == YT_VIDEO_ID
    assert YT_LINK in asked
