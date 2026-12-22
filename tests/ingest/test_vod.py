"""Tests for `autoclipper ingest`: the four steps, the catalog, re-runs and failures (mocked)."""

import dataclasses
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
import polars as pl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from pydantic import SecretStr
from typer.testing import CliRunner

from autoclipper import tables
from autoclipper.cli import ExitCode, app
from autoclipper.config import TwitchCredentials
from autoclipper.disk_space import InsufficientDiskSpaceError
from autoclipper.ffmpeg import FFmpegCommand, FFmpegError, FFmpegNotFoundError, FFmpegTimeoutError
from autoclipper.ingest import vod as vod_module
from autoclipper.ingest.catalog import (
    CatalogEntry,
    catalog_path,
    read_catalog,
    record,
    write_table_atomically,
)
from autoclipper.ingest.chat import (
    PINNED_TOOL_VERSION,
    ChatReplay,
    CommandResult,
    chat_download_timeout_s,
    parse_chat_json,
)
from autoclipper.ingest.chat_coverage import ChatCoverage
from autoclipper.ingest.media import (
    DownloadedMedia,
    DownloadRequest,
    NormalizedAudio,
    VodAccessRestrictedError,
    VodUnavailableError,
    normalized_audio_path,
)
from autoclipper.ingest.twitch_api import Broadcaster, HelixClient
from autoclipper.ingest.vod import (
    CHAT_STAGE_VERSION,
    LOCAL_FILE_TOOL,
    STAGE_VERSION,
    STEPS,
    IngestReport,
    IngestTools,
    MediaLengthError,
    StepResult,
    _retry_partly_missing,  # pyright: ignore[reportPrivateUsage]
    _write_chat,  # pyright: ignore[reportPrivateUsage]
    _write_vod,  # pyright: ignore[reportPrivateUsage]
    audio_source_path,
    broadcasters_path,
    chat_path,
    clips_dir,
    ingest_vod,
    raw_chat_path,
    read_broadcaster,
    read_broadcaster_login,
    read_vod,
    vods_path,
    write_broadcaster,
)
from autoclipper.ingest.youtube import (
    fetch_youtube_video,
    to_broadcaster,
    to_vod,
    write_youtube_meta,
    youtube_meta_path,
)

FIXTURES = Path(__file__).parent / "fixtures"
VIDEO_ID = "9000000100"  # the chat fixture's VOD
BROADCASTER_ID = "9000000000"
SALT = SecretStr("fake-salt-5b1e")
VOD_CREATED = datetime(2026, 10, 1, 18, 0, 0, tzinfo=UTC)
NOW = datetime(2026, 10, 10, 12, 0, 0, tzinfo=UTC)
BANNER = f"TwitchDownloaderCLI {PINNED_TOOL_VERSION} Copyright (c) lay295 and contributors\n"
# Names in the chat fixture; none of them may reach the data directory.
CHATTER_NAMES = ("user_001", "User_001", "user_002", "User_002")


def video_record(created_at: datetime = VOD_CREATED, duration: str = "1h0m0s") -> dict[str, object]:
    return {
        "id": VIDEO_ID,
        "stream_id": "9200000100",
        "user_id": BROADCASTER_ID,
        "user_login": "streamer_000",
        "user_name": "Streamer_000",
        "title": "Synthetic test stream",
        "description": "",
        "created_at": created_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "published_at": created_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "url": f"https://www.twitch.tv/videos/{VIDEO_ID}",
        "thumbnail_url": "",
        "viewable": "public",
        "view_count": 10,
        "language": "en",
        "type": "archive",
        "duration": duration,
        "muted_segments": [{"duration": 30, "offset": 120}],
    }


def clip_record(index: int, created_at: datetime) -> dict[str, object]:
    return {
        "id": f"SyntheticClip{index:03d}",
        "broadcaster_id": BROADCASTER_ID,
        "creator_id": f"{9300000000 + index}",
        "video_id": VIDEO_ID,
        "game_id": "509658",
        "language": "en",
        "title": f"synthetic clip {index}",
        "view_count": 10 * index,
        "created_at": created_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "duration": 30.0,
        "vod_offset": 60 * index,
        "is_featured": False,
    }


class FakeTwitch:
    """Answers the token, Get Videos and Get Clips requests; can be told to fail."""

    def __init__(self, *, video: dict[str, object] | None = None, clips_status: int = 200) -> None:
        self.video = video if video is not None else video_record()
        self.clips_status = clips_status
        self.paths: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == "id.twitch.tv":
            return httpx.Response(
                200, json={"access_token": "fake-token", "expires_in": 3600, "token_type": "bearer"}
            )
        self.paths.append(request.url.path)
        if request.url.path == "/helix/videos":
            if not self.video:
                return httpx.Response(404, json={"error": "Not Found", "status": 404})
            return httpx.Response(200, json={"data": [self.video], "pagination": {}})
        assert request.url.path == "/helix/clips"
        if self.clips_status != 200:
            return httpx.Response(self.clips_status, json={"error": "Bad Request", "status": 400})
        clips = [clip_record(i, VOD_CREATED + timedelta(minutes=i)) for i in (1, 2)]
        return httpx.Response(200, json={"data": clips, "pagination": {}})


def helix_for(fake: FakeTwitch) -> HelixClient:
    credentials = TwitchCredentials(SecretStr("fake-client-id"), SecretStr("fake-client-secret"))
    http = httpx.Client(transport=httpx.MockTransport(fake))
    return HelixClient(credentials, http_client=http, clock=lambda: NOW, sleep=lambda _: None)


class FakeChatTool:
    """Plays TwitchDownloaderCLI: writes the chat fixture (or garbage) to --output."""

    def __init__(self, payload: bytes | None = None, returncode: int = 0) -> None:
        self.payload = (
            payload if payload is not None else (FIXTURES / "chat_replay.json").read_bytes()
        )
        self.returncode = returncode
        self.calls = 0

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.calls += 1
        Path(args[list(args).index("--output") + 1]).write_bytes(self.payload)
        return CommandResult(self.returncode, BANNER, "")


class FakeDownloader:
    """Copies a generated audio file into place like yt-dlp, or raises."""

    def __init__(self, source: Path | None, error: Exception | None = None) -> None:
        self.source = source
        self.error = error
        self.calls = 0

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        self.calls += 1
        if self.error is not None:
            raise self.error
        assert self.source is not None
        path = request.output_dir / f"{request.stem}.m4a"
        shutil.copyfile(self.source, path)
        return DownloadedMedia(path, 3.0)


@pytest.fixture
def chat_binary(tmp_path: Path) -> Path:
    # shutil.which finds only executables with a PATHEXT extension on Windows.
    name = "TwitchDownloaderCLI.exe" if sys.platform == "win32" else "TwitchDownloaderCLI"
    binary = tmp_path / "bin" / name
    binary.parent.mkdir()
    binary.write_bytes(b"")
    binary.chmod(0o755)
    return binary


@pytest.fixture
def audio_source(make_test_media: Callable[..., Path]) -> Path:
    return make_test_media("source.m4a", duration_s=3.0, video_size=None)


def tools(
    chat_binary: Path,
    *,
    twitch: FakeTwitch | None = None,
    chat: FakeChatTool | None = None,
    downloader: FakeDownloader | None = None,
    salt: SecretStr | None = SALT,
    clock: Callable[[], datetime] = lambda: NOW,
) -> IngestTools:
    return IngestTools(
        helix=helix_for(twitch or FakeTwitch()),
        salt=salt,
        chat_runner=chat or FakeChatTool(),
        chat_binary=chat_binary,
        downloader=downloader,
        clock=clock,
    )


def outcomes(report: IngestReport) -> dict[str, str]:
    return {step.step: step.outcome for step in report.steps}


def test_the_partly_missing_chat_retry_lets_a_disk_space_failure_propagate() -> None:
    replay = ChatReplay(
        video_id=VIDEO_ID,
        messages=(),
        malformed_reasons={},
        format_version="1.4.0",
        third_party_emotes_detectable=False,
    )
    coverage = ChatCoverage(
        duration_s=3600.0,
        n_messages=0,
        n_stretches=12,
        n_covered=0,
        gaps=((0.0, 3600.0),),
        suspect_gaps=((0.0, 3600.0),),
    )

    def download() -> ChatReplay:
        raise InsufficientDiskSpaceError(
            what="download the chat replay",
            needed_bytes=320_000_000,
            free_bytes=10_000_000,
        )

    with pytest.raises(InsufficientDiskSpaceError):
        _retry_partly_missing(VIDEO_ID, replay, coverage, download)


@pytest.mark.ffmpeg
def test_a_full_drive_keeps_the_audio_cache_when_the_source_changed(
    tmp_path: Path,
    chat_binary: Path,
    make_test_media: Callable[..., Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    data = tmp_path / "data"
    three_seconds = FakeTwitch(video=video_record(duration="0h0m3s"))
    local_a = make_test_media("local-a.mp4", duration_s=3.0, tone_hz=440)
    local_b = make_test_media("local-b.mp4", duration_s=3.0, tone_hz=880)
    no_download = FakeDownloader(None, AssertionError("must not download"))
    first = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )
    assert outcomes(first)["audio"] == "ok"
    wav = normalized_audio_path(data, VIDEO_ID)
    source_meta = audio_source_path(data, VIDEO_ID)
    wav_bytes = wav.read_bytes()
    assert source_meta.is_file()

    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    with pytest.raises(InsufficientDiskSpaceError) as downloaded:
        ingest_vod(
            VIDEO_ID,
            data_dir=data,
            tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        )
    assert downloaded.value.message.startswith(
        "Not enough disk space to download this video's audio."
    )
    with pytest.raises(InsufficientDiskSpaceError) as converted:
        ingest_vod(
            VIDEO_ID,
            data_dir=data,
            tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
            media_file=local_b,
        )
    assert converted.value.message.startswith(
        "Not enough disk space to convert this video's audio."
    )

    entry = read_catalog(data)[("audio", VIDEO_ID)]
    assert entry.status == "ok"
    assert entry.tool == "local-file"
    assert wav.read_bytes() == wav_bytes
    assert source_meta.is_file()


def test_a_full_drive_stops_ingest_before_the_chat_download(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        free = 10 * 1024 * 1024
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    chat = FakeChatTool()
    data = tmp_path / "data"

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=chat))

    assert caught.value.message.startswith("Not enough disk space to download the chat replay.")
    assert "GB" in caught.value.message
    assert chat.calls == 0
    assert read_catalog(data).get(("chat", VIDEO_ID)) is None
    assert read_catalog(data).get(("vod_meta", VIDEO_ID)) is not None


def test_a_full_drive_stops_ingest_before_the_audio_download(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No room for both downloads at once, so one by one: room for the chat, none for the audio.
    answers = iter([10 * 1024 * 1024, 10**12, 10 * 1024 * 1024])

    def disk_usage(_path: object) -> SimpleNamespace:
        free = next(answers)
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    chat = FakeChatTool()
    downloads: list[DownloadRequest] = []

    def downloader(request: DownloadRequest) -> DownloadedMedia:
        downloads.append(request)
        raise AssertionError("the audio download must not start")

    data = tmp_path / "data"

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        ingest_vod(
            VIDEO_ID,
            data_dir=data,
            tools=tools(chat_binary, chat=chat, downloader=downloader),  # type: ignore[arg-type]
        )

    assert caught.value.message.startswith("Not enough disk space to download this video's audio.")
    assert "GB" in caught.value.message
    assert chat.calls == 1
    assert chat_path(data, VIDEO_ID).is_file()
    assert downloads == []
    assert read_catalog(data).get(("audio", VIDEO_ID)) is None


def files_under(directory: Path) -> list[Path]:
    return sorted(p for p in directory.rglob("*") if p.is_file())


# --- A full run --------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_run_saves_metadata_clips_chat_and_audio(
    tmp_path: Path, chat_binary: Path, audio_source: Path
) -> None:
    data = tmp_path / "data"

    report = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=FakeDownloader(audio_source))
    )

    assert outcomes(report) == {"vod_meta": "ok", "clips": "ok", "chat": "ok", "audio": "ok"}
    vods = pl.read_parquet(vods_path(data))
    assert vods["video_id"].to_list() == [VIDEO_ID]
    assert vods["muted_segments"].to_list() == [[{"offset_s": 120.0, "duration_s": 30.0}]]
    (snapshot,) = clips_dir(data).glob("*.parquet")
    assert snapshot.name == f"{VIDEO_ID}-20261010T120000Z.parquet"
    clips = pl.read_parquet(snapshot)
    assert sorted(clips["clip_id"].to_list()) == ["SyntheticClip001", "SyntheticClip002"]
    assert clips["video_id"].dtype == pl.String
    manifest = json.loads(snapshot.with_suffix(".json").read_text(encoding="utf-8"))
    assert manifest["snapshot_id"] == snapshot.stem
    assert manifest["capture_started_at"] == "2026-10-10T12:00:00Z"
    assert manifest["n_clips"] == 2
    assert manifest["complete"] is True
    assert manifest["mature"] is True  # 8.75 days old
    chat = pl.read_parquet(chat_path(data, VIDEO_ID))
    assert len(chat) > 0
    assert set(chat["video_id"]) == {VIDEO_ID}
    assert not raw_chat_path(data, VIDEO_ID).exists()
    assert normalized_audio_path(data, VIDEO_ID).is_file()
    catalog = read_catalog(data)
    assert {key: entry.status for key, entry in catalog.items()} == {
        ("audio", VIDEO_ID): "ok",
        ("chat", VIDEO_ID): "ok",
        ("clips", VIDEO_ID): "ok",
        ("vod_meta", VIDEO_ID): "ok",
    }
    assert catalog[("chat", VIDEO_ID)].tool == f"TwitchDownloaderCLI@{PINNED_TOOL_VERSION}"
    assert catalog[("audio", VIDEO_ID)].tool.startswith("yt-dlp@")
    assert all(entry.error is None for entry in catalog.values())


@pytest.mark.ffmpeg
def test_no_chatter_username_is_written_to_disk(
    tmp_path: Path, chat_binary: Path, audio_source: Path
) -> None:
    data = tmp_path / "data"

    ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=FakeDownloader(audio_source))
    )

    for path in files_under(data):
        if path.suffix == ".wav":
            continue
        content = path.read_bytes()
        if path.suffix == ".parquet":  # compare decoded values, not compressed bytes
            content = pl.read_parquet(path).write_ndjson().encode()
        for name in CHATTER_NAMES:
            assert name.encode() not in content, f"{name} in {path}"


def test_a_failed_chat_parse_leaves_no_raw_file(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    broken = FakeChatTool(payload=b'{"comments": [{"commenter": {"name": "user_001"}}]}')

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(
            chat_binary, chat=broken, downloader=FakeDownloader(None, RuntimeError("offline"))
        ),
    )

    assert outcomes(report)["chat"] == "failed"
    assert not raw_chat_path(data, VIDEO_ID).exists()
    assert not chat_path(data, VIDEO_ID).exists()
    assert "ChatDownloadError" in (read_catalog(data)[("chat", VIDEO_ID)].error or "")


def busy_chat_payload(offsets_s: Sequence[float]) -> bytes:
    """The chat fixture with its first comment copied to each of `offsets_s`."""
    root = json.loads((FIXTURES / "chat_replay.json").read_text(encoding="utf-8"))
    template = root["comments"][0]
    root["comments"] = [
        {**template, "_id": f"comment-{i}", "content_offset_seconds": offset}
        for i, offset in enumerate(offsets_s)
    ]
    return json.dumps(root).encode()


class SequenceChatTool(FakeChatTool):
    """Writes the next payload of `payloads` on each call (the last one repeats)."""

    def __init__(self, *payloads: bytes) -> None:
        super().__init__(payload=payloads[0])
        self.payloads = payloads
        self.timeout_s: float | None = None

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.timeout_s = timeout_s
        self.payload = self.payloads[min(self.calls, len(self.payloads) - 1)]
        return super().__call__(args, timeout_s=timeout_s)


# Busy chat in the first and last 10 minutes of the hour-long fake VOD, none in between.
GAPPY = busy_chat_payload([i * 1.0 for i in range(600)] + [3000.0 + i for i in range(600)])
WHOLE = busy_chat_payload([i * 3.0 for i in range(1200)])


def chat_step(report: IngestReport) -> StepResult:
    (step,) = [s for s in report.steps if s.step == "chat"]
    return step


def ingest_chat(data: Path, chat_binary: Path, chat: FakeChatTool) -> IngestReport:
    return ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, chat=chat, downloader=FakeDownloader(None, OSError("off"))),
    )


def test_a_replay_that_stays_gappy_is_retried_once_then_saved_and_noted(
    tmp_path: Path, chat_binary: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """#240: a busy replay with a 40-minute hole is downloaded once more, then kept."""
    chat = SequenceChatTool(GAPPY)

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        report = ingest_chat(tmp_path / "data", chat_binary, chat)

    step = chat_step(report)
    assert chat.calls == 2  # one retry, not more
    assert step.outcome == "ok"  # recorded, not failed: analyze warns chat_partly_missing
    assert "chat in 4 of 12 five-minute stretches, none in 10-50 min" in step.detail
    assert "gaps_min=10-50 " in caplog.text  # one key=value token, parseable
    assert "trying once more" in caplog.text
    assert "hello" not in caplog.text  # counts only, never chat text
    assert not raw_chat_path(tmp_path / "data", VIDEO_ID).exists()


def test_a_retry_that_fills_the_gaps_is_kept(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    chat = SequenceChatTool(GAPPY, WHOLE)

    step = chat_step(ingest_chat(data, chat_binary, chat))

    assert chat.calls == 2
    assert step.detail.endswith("; chat in 12 of 12 five-minute stretches")
    assert pl.read_parquet(chat_path(data, VIDEO_ID)).height == 1200


def test_a_failed_retry_keeps_the_first_download(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    chat = SequenceChatTool(GAPPY, b"not json")

    step = chat_step(ingest_chat(data, chat_binary, chat))

    assert chat.calls == 2
    assert step.outcome == "ok"
    assert "none in 10-50 min" in step.detail
    assert pl.read_parquet(chat_path(data, VIDEO_ID)).height == 1200
    assert not raw_chat_path(data, VIDEO_ID).exists()


# Chat in stretches 0, 1, 5, 10 and 11: more than GAPPY's 4, still with two 15+ minute holes.
LESS_GAPPY = busy_chat_payload(
    [i * 1.0 for i in range(600)]
    + [1500.0 + i for i in range(300)]
    + [3000.0 + i for i in range(600)]
)


def save_legacy_gappy_replay(data: Path, chat_binary: Path) -> bytes:
    """A gappy replay saved under a pre-#240 chat row (stage_version "1"); its file's bytes."""
    ingest_chat(data, chat_binary, SequenceChatTool(GAPPY))
    entry = read_catalog(data)[("chat", VIDEO_ID)]
    assert entry.stage_version == CHAT_STAGE_VERSION == "2"
    record(data, dataclasses.replace(entry, stage_version="1"))
    return chat_path(data, VIDEO_ID).read_bytes()


def test_a_fresh_gappy_replay_is_not_downloaded_again_on_later_runs(
    tmp_path: Path, chat_binary: Path
) -> None:
    """Review of #251: a replay gappy on Twitch's side was fetched twice on every analysis."""
    data = tmp_path / "data"
    first = SequenceChatTool(GAPPY)
    ingest_chat(data, chat_binary, first)
    later = SequenceChatTool(WHOLE)

    step = chat_step(ingest_chat(data, chat_binary, later))

    assert first.calls == 2  # the download and its one retry
    assert later.calls == 0
    assert step.outcome == "skipped"


def test_a_legacy_gappy_replay_is_downloaded_again_once(
    tmp_path: Path, chat_binary: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """A replay saved before #240's fix is repaired by ingesting (or analyzing) again."""
    data = tmp_path / "data"
    save_legacy_gappy_replay(data, chat_binary)
    again = SequenceChatTool(WHOLE)

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        step = chat_step(ingest_chat(data, chat_binary, again))

    assert again.calls == 1
    assert step.outcome == "ok"
    assert step.detail.startswith("downloaded again (the saved replay had chat in 4 of 12")
    assert step.detail.endswith("; chat in 12 of 12 five-minute stretches")
    assert "saved by an older stage; downloading it again" in caplog.text
    assert read_catalog(data)[("chat", VIDEO_ID)].stage_version == CHAT_STAGE_VERSION
    third = SequenceChatTool(WHOLE)
    assert chat_step(ingest_chat(data, chat_binary, third)).outcome == "skipped"
    assert third.calls == 0


def test_a_better_but_still_gappy_redownload_replaces_the_saved_replay(
    tmp_path: Path, chat_binary: Path
) -> None:
    data = tmp_path / "data"
    saved = save_legacy_gappy_replay(data, chat_binary)
    again = SequenceChatTool(LESS_GAPPY)

    step = chat_step(ingest_chat(data, chat_binary, again))

    assert again.calls == 2  # the redo is gappy too, so it gets its one retry
    assert step.outcome == "ok"
    assert chat_path(data, VIDEO_ID).read_bytes() != saved
    assert pl.read_parquet(chat_path(data, VIDEO_ID)).height == 1500
    assert step.detail.startswith("downloaded again (the saved replay had chat in 4 of 12")
    assert "chat in 5 of 12 five-minute stretches, none in 10-25, 30-50 min" in step.detail


@pytest.mark.parametrize(
    ("second", "calls", "why"),
    [
        (b"not json", 1, "downloading it again failed (ChatDownloadError)"),
        (GAPPY, 2, "downloading it again found no more chat (chat in 4 of 12 stretches)"),
    ],
    ids=["download fails", "no better"],
)
def test_a_legacy_gappy_replay_is_kept_and_never_retried_when_downloading_again_does_not_help(
    tmp_path: Path, chat_binary: Path, second: bytes, calls: int, why: str
) -> None:
    """The gappy replay is still the best chat there is: the step stays ok, the file stays,
    and the new row's stage version stops later runs from downloading it again."""
    data = tmp_path / "data"
    saved = save_legacy_gappy_replay(data, chat_binary)
    again = SequenceChatTool(second)

    step = chat_step(ingest_chat(data, chat_binary, again))

    assert again.calls == calls  # a failed download isn't retried; a gappy one is, once
    assert step.outcome == "ok"
    assert step.detail.startswith(f"kept the saved replay in {chat_path(data, VIDEO_ID)}: {why}")
    assert "none in 10-50 min" in step.detail
    assert chat_path(data, VIDEO_ID).read_bytes() == saved
    entry = read_catalog(data)[("chat", VIDEO_ID)]
    assert (entry.status, entry.stage_version) == ("ok", CHAT_STAGE_VERSION)
    assert not raw_chat_path(data, VIDEO_ID).exists()
    third = SequenceChatTool(WHOLE)
    ingest_chat(data, chat_binary, third)
    assert third.calls == 0


def test_a_vod_deleted_after_the_first_ingest_keeps_its_saved_replay(
    tmp_path: Path, chat_binary: Path
) -> None:
    """The metadata step is done, so ingest only learns from the chat tool that the VOD is gone:
    one failed download (the tool tried three times, as for any crash), and the saved replay is
    kept."""
    data = tmp_path / "data"
    saved = save_legacy_gappy_replay(data, chat_binary)
    deleted = SequenceChatTool(WHOLE)
    deleted.returncode = 1  # TwitchDownloaderCLI fails on a deleted VOD

    step = chat_step(ingest_chat(data, chat_binary, deleted))

    assert deleted.calls == 3  # CHAT_RETRY_DELAYS_S: two more tries after the first
    assert step.outcome == "ok"
    assert "downloading it again failed (ChatDownloadError)" in step.detail
    assert chat_path(data, VIDEO_ID).read_bytes() == saved


def test_a_legacy_gappy_replay_is_left_alone_without_the_salt(
    tmp_path: Path, chat_binary: Path
) -> None:
    """No download can run, so the saved replay isn't thrown away for a step that would fail."""
    data = tmp_path / "data"
    save_legacy_gappy_replay(data, chat_binary)
    again = SequenceChatTool(WHOLE)

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, chat=again, salt=None, downloader=FakeDownloader(None, OSError())),
    )

    assert again.calls == 0
    assert chat_step(report).outcome == "skipped"
    assert read_catalog(data)[("chat", VIDEO_ID)].status == "ok"


def test_a_saved_whole_replay_is_skipped_on_the_next_run(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    ingest_chat(data, chat_binary, SequenceChatTool(WHOLE))
    again = SequenceChatTool(WHOLE)

    step = chat_step(ingest_chat(data, chat_binary, again))

    assert again.calls == 0
    assert step.outcome == "skipped"


def test_without_vod_metadata_the_chat_step_has_no_coverage_note(
    tmp_path: Path, chat_binary: Path
) -> None:
    """The VOD's length is unknown: nothing to measure, no retry, the unknown-length bound."""
    data = tmp_path / "data"
    chat = SequenceChatTool(GAPPY)
    no_helix = IngestTools(
        helix=None, salt=SALT, chat_runner=chat, chat_binary=chat_binary, clock=lambda: NOW
    )

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=no_helix)

    step = chat_step(report)
    assert outcomes(report)["vod_meta"] == "failed"
    assert step.outcome == "ok"
    assert step.detail == f"1200 messages in {chat_path(data, VIDEO_ID)}"
    assert chat.calls == 1
    assert chat.timeout_s == chat_download_timeout_s(None)


def test_a_replay_covering_the_vod_is_noted_without_a_warning(
    tmp_path: Path, chat_binary: Path, caplog: pytest.LogCaptureFixture
) -> None:
    chat = SequenceChatTool(WHOLE)

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        step = chat_step(ingest_chat(tmp_path / "data", chat_binary, chat))

    assert chat.calls == 1
    assert step.detail.endswith("; chat in 12 of 12 five-minute stretches")
    assert "partly missing" not in caplog.text


# --- Re-runs -----------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_rerun_skips_finished_steps_and_retries_failed_ones(
    tmp_path: Path, chat_binary: Path, audio_source: Path
) -> None:
    data = tmp_path / "data"
    twitch = FakeTwitch()
    chat = FakeChatTool()
    offline = FakeDownloader(None, RuntimeError("network down"))

    first = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=twitch, chat=chat, downloader=offline),
    )
    calls_after_first = list(twitch.paths)
    assert "network down" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")
    downloader = FakeDownloader(audio_source)
    later = lambda: NOW + timedelta(hours=1)  # noqa: E731
    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=twitch, chat=chat, downloader=downloader, clock=later),
    )

    assert outcomes(first) == {"vod_meta": "ok", "clips": "ok", "chat": "ok", "audio": "failed"}
    assert outcomes(second) == {
        "vod_meta": "skipped",
        "clips": "skipped",
        "chat": "skipped",
        "audio": "ok",
    }
    assert twitch.paths == calls_after_first  # no new Helix calls: one snapshot, never retaken
    assert chat.calls == 1
    assert downloader.calls == 1
    assert len(list(clips_dir(data).glob("*.parquet"))) == 1
    assert read_catalog(data)[("audio", VIDEO_ID)].status == "ok"


def test_a_removed_output_is_fetched_again(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    chat = FakeChatTool()
    no_audio = FakeDownloader(None, RuntimeError("offline"))
    ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=chat, downloader=no_audio))
    chat_path(data, VIDEO_ID).unlink()

    report = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=chat, downloader=no_audio)
    )

    assert outcomes(report)["chat"] == "ok"
    assert chat.calls == 2
    assert chat_path(data, VIDEO_ID).is_file()


# --- Failures are recorded, not fatal -----------------------------------------------------------


def test_a_deleted_vod_is_unavailable_everywhere_and_not_retried(
    tmp_path: Path, chat_binary: Path
) -> None:
    data = tmp_path / "data"
    twitch = FakeTwitch(video={})
    chat = FakeChatTool()
    downloader = FakeDownloader(None, AssertionError("must not download"))

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=twitch, chat=chat, downloader=downloader),
    )
    again = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=twitch, chat=chat, downloader=downloader),
    )

    assert set(outcomes(report).values()) == {"unavailable"}
    assert not report.failed  # nothing to retry: the command exits 0
    assert set(outcomes(again).values()) == {"skipped"}
    assert twitch.paths.count("/helix/videos") == 1
    assert (chat.calls, downloader.calls) == (0, 0)


@pytest.mark.ffmpeg
def test_a_local_file_recovers_audio_twitch_refused(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    short = FakeTwitch(video=video_record(duration="0h0m2s"))
    restricted = FakeDownloader(None, VodAccessRestrictedError(VIDEO_ID, "subscriber-only"))
    ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, twitch=short, downloader=restricted)
    )
    video = make_test_media("my copy.mp4", duration_s=2.0)

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=short, downloader=restricted),
        media_file=video,
    )

    assert outcomes(report)["audio"] == "ok"
    assert read_catalog(data)[("audio", VIDEO_ID)].tool == "local-file"


@pytest.mark.ffmpeg
def test_a_local_file_of_the_wrong_length_is_refused(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    clip = make_test_media("a clip.mp4", duration_s=2.0)  # the VOD is an hour long

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, downloader=FakeDownloader(None, AssertionError("no"))),
        media_file=clip,
    )

    assert outcomes(report)["audio"] == "failed"
    assert "MediaLengthError" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")
    assert not normalized_audio_path(data, VIDEO_ID).exists()


def test_an_interrupted_chat_download_leaves_no_raw_file(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"

    class Interrupted(FakeChatTool):
        def __call__(
            self,
            args: Sequence[str],
            *,
            timeout_s: float | None = None,
            on_progress: Callable[[float], None] | None = None,
        ) -> CommandResult:
            super().__call__(args)  # the raw file, with usernames, is on disk now
            raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=Interrupted()))

    assert not raw_chat_path(data, VIDEO_ID).exists()


def test_a_timed_out_chat_download_fails_the_step_and_the_audio_still_runs(
    tmp_path: Path, chat_binary: Path
) -> None:
    """A stalled chatdownload is bounded (#89): the step fails with the timeout message, the
    raw file is gone, the audio step still runs, and a re-run retries only the chat step."""
    data = tmp_path / "data"

    class Stalled(FakeChatTool):
        def __init__(self) -> None:
            super().__init__()
            self.timeout_s: float | None = None

        def __call__(
            self,
            args: Sequence[str],
            *,
            timeout_s: float | None = None,
            on_progress: Callable[[float], None] | None = None,
        ) -> CommandResult:
            self.timeout_s = timeout_s
            super().__call__(args)  # a partial raw file is on disk now
            raise subprocess.TimeoutExpired(list(args), 2.0)

    chat = Stalled()
    offline = FakeDownloader(None, RuntimeError("offline"))

    report = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=chat, downloader=offline)
    )

    assert outcomes(report)["chat"] == "failed"
    assert "timed out after 2 s and was killed" in (
        read_catalog(data)[("chat", VIDEO_ID)].error or ""
    )
    assert chat.timeout_s == chat_download_timeout_s(3600.0)  # the fake VOD is one hour long
    assert not raw_chat_path(data, VIDEO_ID).exists()
    assert outcomes(report)["audio"] == "failed"  # the run continued past the chat step
    assert "offline" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")


class WaitingChatTool(FakeChatTool):
    """A chat download that ends only once `audio` is set, or after 20 s."""

    def __init__(self, audio: threading.Event) -> None:
        super().__init__()
        self.audio = audio
        self.audio_came = False

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.audio_came = self.audio.wait(20)
        return super().__call__(args)


@pytest.mark.ffmpeg
def test_retrying_a_failed_chat_leaves_the_finished_audio_alone(
    tmp_path: Path, chat_binary: Path, audio_source: Path
) -> None:
    data = tmp_path / "data"
    downloader = FakeDownloader(audio_source)
    failing = FakeChatTool(payload=b"not json")
    first = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=failing, downloader=downloader)
    )
    assert (outcomes(first)["chat"], outcomes(first)["audio"]) == ("failed", "ok")
    wav = normalized_audio_path(data, VIDEO_ID)
    made = wav.stat().st_mtime_ns

    again = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=downloader))

    assert (outcomes(again)["chat"], outcomes(again)["audio"]) == ("ok", "skipped")
    assert wav.stat().st_mtime_ns == made


@pytest.mark.ffmpeg
def test_without_room_for_both_the_audio_downloads_after_the_chat(
    tmp_path: Path, chat_binary: Path, audio_source: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    order: list[str] = []

    class Chat(FakeChatTool):
        def __call__(
            self,
            args: Sequence[str],
            *,
            timeout_s: float | None = None,
            on_progress: Callable[[float], None] | None = None,
        ) -> CommandResult:
            time.sleep(0.3)  # an audio download started early would come first
            order.append("chat")
            return super().__call__(args)

    class Audio(FakeDownloader):
        def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
            order.append("audio")
            return super().__call__(request)

    def no_room(_data_dir: Path, _duration_s: float | None) -> bool:
        return False

    monkeypatch.setattr(vod_module, "_room_for_chat_and_audio", no_room)
    report = ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        tools=tools(chat_binary, chat=Chat(), downloader=Audio(audio_source)),
    )

    assert set(outcomes(report).values()) == {"ok"}
    assert order == ["chat", "audio"]


@pytest.mark.ffmpeg
def test_the_audio_downloads_while_the_chat_does_and_is_reported_after_it(
    tmp_path: Path, chat_binary: Path, audio_source: Path
) -> None:
    downloading = threading.Event()
    events: list[str] = []

    class Reporting(FakeDownloader):
        def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
            assert request.on_progress is not None
            request.on_progress(0.5)
            downloading.set()
            return super().__call__(request)

    chat = WaitingChatTool(downloading)
    report = ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        tools=tools(chat_binary, chat=chat, downloader=Reporting(audio_source)),
        on_step=lambda step: events.append(step.step),
        on_audio_progress=lambda fraction: events.append(f"audio {fraction}"),
    )

    assert chat.audio_came
    assert set(outcomes(report).values()) == {"ok"}
    assert events == ["vod_meta", "clips", "chat", "audio 0.5", "audio"]


def test_a_failing_run_waits_for_the_audio_download_it_started(
    tmp_path: Path, chat_binary: Path
) -> None:
    """A run started right after it would write the same files."""
    downloading = threading.Event()
    ended: list[bool] = []

    class Slow(FakeDownloader):
        def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
            downloading.set()
            time.sleep(0.3)
            ended.append(True)
            raise RuntimeError("offline")

    def on_step(step: StepResult) -> None:
        if step.step == "chat":
            raise RuntimeError("the caller stopped")

    chat = WaitingChatTool(downloading)
    with pytest.raises(RuntimeError, match="the caller stopped"):
        ingest_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            tools=tools(chat_binary, chat=chat, downloader=Slow(None)),
            on_step=on_step,
        )

    assert ended == [True]


def test_a_leftover_raw_chat_file_is_removed_even_when_chat_is_done(
    tmp_path: Path, chat_binary: Path
) -> None:
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))
    ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))
    raw = raw_chat_path(data, VIDEO_ID)
    raw.parent.mkdir(parents=True, exist_ok=True)
    raw.write_text('{"commenter": "user_001"}', encoding="utf-8")  # e.g. from a killed run

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))

    assert outcomes(report)["chat"] == "skipped"
    assert not raw.exists()


def test_a_failed_manifest_write_leaves_no_unpinned_snapshot(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"
    real_write_text = Path.write_text

    def failing_write_text(self: Path, *args: object, **kwargs: object) -> int:
        if self.name.endswith(".json.part"):
            raise OSError(28, "No space left on device")
        return real_write_text(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "write_text", failing_write_text)
    offline = FakeDownloader(None, RuntimeError("offline"))

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))

    assert outcomes(report)["clips"] == "failed"
    assert list(clips_dir(data).iterdir()) == []


def test_a_subscriber_only_vod_has_unavailable_audio(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    restricted = FakeDownloader(None, VodAccessRestrictedError(VIDEO_ID, "subscriber-only"))

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=restricted))

    assert outcomes(report)["audio"] == "unavailable"
    assert read_catalog(data)[("audio", VIDEO_ID)].status == "unavailable"


def test_failed_clips_and_missing_settings_are_recorded(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    twitch = FakeTwitch(clips_status=400)
    offline = FakeDownloader(None, RuntimeError("offline"))

    report = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, twitch=twitch, downloader=offline)
    )
    unsalted = ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path / "other",
        tools=tools(chat_binary, downloader=offline, salt=None),
    )

    assert outcomes(report)["clips"] == "failed"
    assert report.failed
    assert outcomes(unsalted)["vod_meta"] == "ok"
    assert outcomes(unsalted)["clips"] == "failed"
    assert outcomes(unsalted)["chat"] == "failed"
    errors = read_catalog(tmp_path / "other")
    assert "AUTOCLIPPER_CHAT_HASH_SALT" in (errors[("chat", VIDEO_ID)].error or "")


def test_a_young_vod_is_flagged_in_the_manifest(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    young = FakeTwitch(video=video_record(created_at=NOW - timedelta(days=2)))

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=young, downloader=FakeDownloader(None, RuntimeError("x"))),
    )

    (manifest,) = clips_dir(data).glob("*.json")
    assert json.loads(manifest.read_text(encoding="utf-8"))["mature"] is False
    clips_step = next(step for step in report.steps if step.step == "clips")
    assert "flagged" in clips_step.detail


@pytest.mark.ffmpeg
def test_cached_local_audio_is_length_checked_once_the_vod_length_is_known(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    six_seconds = make_test_media("six seconds.mp4", duration_s=6.0)
    no_helix = IngestTools(
        salt=SALT, chat_runner=FakeChatTool(), chat_binary=chat_binary, clock=lambda: NOW
    )
    # Run 1: metadata fails, so the local file's audio can't be checked against the VOD yet.
    first = ingest_vod(VIDEO_ID, data_dir=data, tools=no_helix, media_file=six_seconds)
    assert outcomes(first)["audio"] == "ok"

    # Run 2: the metadata says the VOD lasts a minute.
    one_minute = FakeTwitch(video=video_record(duration="0h1m0s"))
    no_download = FakeDownloader(None, AssertionError("must not download"))
    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=one_minute, downloader=no_download),
        media_file=six_seconds,
    )

    assert outcomes(second)["vod_meta"] == "ok"
    assert outcomes(second)["audio"] == "failed"
    entry = read_catalog(data)[("audio", VIDEO_ID)]
    assert entry.status == "failed"
    assert "MediaLengthError" in (entry.error or "")
    assert "60.0 s" in (entry.error or "")
    assert not normalized_audio_path(data, VIDEO_ID).exists()
    # Without --media, the next run doesn't keep it either: it downloads instead.
    third = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=one_minute, downloader=no_download),
    )
    assert outcomes(third)["audio"] == "failed"
    assert no_download.calls == 1


@pytest.mark.parametrize("problem", ["missing", "slow"])
def test_cached_local_audio_is_kept_when_its_check_cannot_run(
    tmp_path: Path, chat_binary: Path, problem: str
) -> None:
    data = tmp_path / "data"
    wav = normalized_audio_path(data, VIDEO_ID)
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"cached wav")
    media = tmp_path / "video.mp4"
    media.write_bytes(b"video")
    identity = vod_module._local_file_identity(media)  # pyright: ignore[reportPrivateUsage]
    vod_module._write_audio_source(audio_source_path(data, VIDEO_ID), identity)  # pyright: ignore[reportPrivateUsage]
    record(data, CatalogEntry("audio", VIDEO_ID, "ok", LOCAL_FILE_TOOL, STAGE_VERSION, NOW, None))

    def broken_tool(command: FFmpegCommand, /, *, timeout_s: float) -> object:
        error: FFmpegError = (
            FFmpegNotFoundError(command.program)
            if problem == "missing"
            else FFmpegTimeoutError(command, timeout_s, b"")
        )
        raise error

    ingest = replace(tools(chat_binary), runner=broken_tool)
    report = ingest_vod(VIDEO_ID, data_dir=data, tools=ingest, media_file=media)

    assert outcomes(report)["audio"] == "skipped"
    assert wav.read_bytes() == b"cached wav"
    assert audio_source_path(data, VIDEO_ID).is_file()
    assert read_catalog(data)[("audio", VIDEO_ID)].status == "ok"


@pytest.mark.ffmpeg
def test_unreadable_cached_local_audio_is_recorded_not_fatal(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    two_seconds = make_test_media("two seconds.mp4", duration_s=2.0)
    no_helix = IngestTools(
        salt=SALT, chat_runner=FakeChatTool(), chat_binary=chat_binary, clock=lambda: NOW
    )
    ingest_vod(VIDEO_ID, data_dir=data, tools=no_helix, media_file=two_seconds)
    normalized_audio_path(data, VIDEO_ID).write_bytes(b"not a wav")  # e.g. damaged on disk

    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=FakeTwitch(video=video_record(duration="0h0m2s"))),
        media_file=two_seconds,
    )

    assert outcomes(second)["audio"] == "failed"
    assert read_catalog(data)[("audio", VIDEO_ID)].status == "failed"
    assert not normalized_audio_path(data, VIDEO_ID).exists()
    assert not audio_source_path(data, VIDEO_ID).exists()


@pytest.mark.ffmpeg
def test_switching_audio_sources_or_local_files_invalidates_the_cached_wav(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    """Switching between downloaded audio and a same-length local file, or changing the local
    file (path or contents), replaces the cached WAV instead of reusing stale audio."""
    data = tmp_path / "data"
    three_seconds = FakeTwitch(video=video_record(duration="0h0m3s"))
    downloaded_src = make_test_media("downloaded.m4a", duration_s=3.0, video_size=None, tone_hz=220)
    local_a = make_test_media("local-a.mp4", duration_s=3.0, tone_hz=440)
    local_b = make_test_media("local-b.mp4", duration_s=3.0, tone_hz=880)
    wav = normalized_audio_path(data, VIDEO_ID)
    source_meta = audio_source_path(data, VIDEO_ID)

    # 1. Downloaded audio from Twitch.
    downloader = FakeDownloader(downloaded_src)
    first = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=downloader),
    )
    assert outcomes(first)["audio"] == "ok"
    wav_downloaded = wav.read_bytes()
    assert not source_meta.exists()

    # 2. Switch to a same-length local file with different audio: must re-normalize.
    no_download = FakeDownloader(None, AssertionError("must not download"))
    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )
    assert outcomes(second)["audio"] == "ok"
    wav_local_a = wav.read_bytes()
    assert wav_local_a != wav_downloaded
    assert read_catalog(data)[("audio", VIDEO_ID)].tool == "local-file"
    assert source_meta.is_file()

    # 3. Re-run with the same unmodified local file: cache hit (skipped).
    third = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )
    assert outcomes(third)["audio"] == "skipped"
    assert wav.read_bytes() == wav_local_a

    # 4. Switch to a different same-length local file: must re-normalize.
    fourth = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_b,
    )
    assert outcomes(fourth)["audio"] == "ok"
    wav_local_b = wav.read_bytes()
    assert wav_local_b != wav_local_a

    # 5. Modify local_b in place with local_a's content (same path & duration): must re-normalize.
    shutil.copyfile(local_a, local_b)
    fifth = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_b,
    )
    assert outcomes(fifth)["audio"] == "ok"
    assert wav.read_bytes() == wav_local_a

    # 6. Switch back from local file to downloaded audio: must invalidate local WAV and download.
    redownload = FakeDownloader(downloaded_src)
    sixth = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=redownload),
    )
    assert outcomes(sixth)["audio"] == "ok"
    assert wav.read_bytes() == wav_downloaded
    assert read_catalog(data)[("audio", VIDEO_ID)].tool.startswith("yt-dlp@")
    assert not source_meta.exists()


@pytest.mark.ffmpeg
def test_interrupted_audio_source_switch_invalidates_cache_before_replacing_wav(
    tmp_path: Path,
    chat_binary: Path,
    make_test_media: Callable[..., Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An interrupt after replacing the WAV but before writing its new sidecar leaves the audio
    step failed so a retry with the earlier source rebuilds instead of skipping."""
    data = tmp_path / "data"
    three_seconds = FakeTwitch(video=video_record(duration="0h0m3s"))
    local_a = make_test_media("local-a.mp4", duration_s=3.0, tone_hz=440)
    local_b = make_test_media("local-b.mp4", duration_s=3.0, tone_hz=880)
    no_download = FakeDownloader(None, AssertionError("must not download"))
    wav = normalized_audio_path(data, VIDEO_ID)

    ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )
    wav_a = wav.read_bytes()

    def interrupt_sidecar(*_args: object, **_kwargs: object) -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr("autoclipper.ingest.vod._write_audio_source", interrupt_sidecar)
    with pytest.raises(KeyboardInterrupt):
        ingest_vod(
            VIDEO_ID,
            data_dir=data,
            tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
            media_file=local_b,
        )
    assert read_catalog(data)[("audio", VIDEO_ID)].status == "failed"

    monkeypatch.undo()
    retry = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )
    assert outcomes(retry)["audio"] == "ok"
    assert wav.read_bytes() == wav_a


@pytest.mark.ffmpeg
def test_audio_failure_is_recorded_even_if_sidecar_cleanup_fails(
    tmp_path: Path,
    chat_binary: Path,
    make_test_media: Callable[..., Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An OS error while removing the sidecar during failure cleanup never hides the audio
    failure or aborts ingest."""
    data = tmp_path / "data"
    three_seconds = FakeTwitch(video=video_record(duration="0h0m3s"))
    local_a = make_test_media("local-a.mp4", duration_s=3.0, tone_hz=440)
    no_download = FakeDownloader(None, AssertionError("must not download"))

    def locked_write(*_args: object, **_kwargs: object) -> None:
        raise PermissionError("sidecar locked")

    real_unlink = Path.unlink

    def locked_unlink(self: Path, *args: object, **kwargs: object) -> None:
        if self.name.endswith(".source.json"):
            raise PermissionError("sidecar locked")
        real_unlink(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr("autoclipper.ingest.vod._write_audio_source", locked_write)
    monkeypatch.setattr(Path, "unlink", locked_unlink)

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=local_a,
    )

    assert outcomes(report)["audio"] == "failed"
    assert "PermissionError" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")


@pytest.mark.ffmpeg
def test_local_media_aliasing_the_cached_wav_is_reused_without_rewriting(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    """Passing the existing normalized WAV itself as --media records its identity cleanly and
    skips re-normalization on the next run."""
    data = tmp_path / "data"
    three_seconds = FakeTwitch(video=video_record(duration="0h0m3s"))
    downloaded_src = make_test_media("downloaded.m4a", duration_s=3.0, video_size=None, tone_hz=220)
    ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=FakeDownloader(downloaded_src)),
    )
    wav = normalized_audio_path(data, VIDEO_ID)
    no_download = FakeDownloader(None, AssertionError("must not download"))

    first = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=wav,
    )
    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=three_seconds, downloader=no_download),
        media_file=wav,
    )

    assert outcomes(first)["audio"] == "ok"
    assert outcomes(second)["audio"] == "skipped"
    assert wav.is_file()


@pytest.mark.ffmpeg
def test_cached_local_audio_of_the_right_length_is_kept(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    two_seconds = make_test_media("two seconds.mp4", duration_s=2.0)
    no_helix = IngestTools(
        salt=SALT, chat_runner=FakeChatTool(), chat_binary=chat_binary, clock=lambda: NOW
    )
    ingest_vod(VIDEO_ID, data_dir=data, tools=no_helix, media_file=two_seconds)

    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=FakeTwitch(video=video_record(duration="0h0m2s"))),
        media_file=two_seconds,
    )

    assert outcomes(second)["audio"] == "skipped"
    assert normalized_audio_path(data, VIDEO_ID).is_file()


@pytest.mark.ffmpeg
def test_a_local_media_file_is_used_instead_of_downloading(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path]
) -> None:
    data = tmp_path / "data"
    video = make_test_media("my vod.mp4", duration_s=2.0)
    downloader = FakeDownloader(None, AssertionError("must not download"))
    two_seconds = FakeTwitch(video=video_record(duration="0h0m2s"))

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=two_seconds, downloader=downloader),
        media_file=video,
    )

    assert outcomes(report)["audio"] == "ok"
    assert downloader.calls == 0
    assert read_catalog(data)[("audio", VIDEO_ID)].tool == "local-file"
    assert normalized_audio_path(data, VIDEO_ID).is_file()


def test_the_catalog_keeps_one_row_per_object(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))

    for _ in range(3):
        ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))

    table = pl.read_parquet(catalog_path(data))
    assert len(table) == 4
    assert table.filter(pl.col("object_type") == "audio")["status"].to_list() == ["failed"]


def _write_chat_row_by_row(path: Path, replay: ChatReplay) -> None:
    """The chat writer before #115, kept as the reference the column-wise writer must match."""
    rows = [
        {**dataclasses.asdict(message), "emote_ids": list(message.emote_ids)}
        for message in replay.messages
    ]
    write_table_atomically(pa.Table.from_pylist(rows, schema=tables.CHAT_MESSAGES), path)


def _chat_replays() -> dict[str, ChatReplay]:
    fixture = parse_chat_json(
        (FIXTURES / "chat_replay.json").read_bytes(), video_id=VIDEO_ID, salt=SALT
    )
    base = fixture.messages[0]
    edge_cases = (
        replace(base, is_subscriber=None, is_moderator=None),
        replace(base, emote_ids=("25", "305954156", "25"), n_emotes=4, bits=100),
        replace(base, text="", emote_ids=(), offset_s=0.0, is_subscriber=True),
    )
    return {
        "empty": replace(fixture, messages=()),
        "fixture": fixture,
        "edge cases": replace(fixture, messages=fixture.messages + edge_cases),
    }


@pytest.mark.parametrize("replay", _chat_replays().values(), ids=_chat_replays().keys())
def test_the_chat_table_is_written_exactly_as_the_row_by_row_writer_did(
    tmp_path: Path, replay: ChatReplay
) -> None:
    old, new = tmp_path / "old.parquet", tmp_path / "new.parquet"
    _write_chat_row_by_row(old, replay)

    _write_chat(new, replay)

    assert new.read_bytes() == old.read_bytes()
    table = pq.read_table(new)
    assert table.schema.equals(tables.CHAT_MESSAGES, check_metadata=True)
    rows = table.to_pylist()
    assert len(rows) == len(replay.messages)
    for row, message in zip(rows, replay.messages, strict=True):
        assert row == {**dataclasses.asdict(message), "emote_ids": list(message.emote_ids)}


def test_write_and_read_broadcaster_upserts_by_broadcaster_id(tmp_path: Path) -> None:
    data = tmp_path / "data"
    assert read_broadcaster(data, "9000000001") is None

    first = Broadcaster("9000000002", "caseoh_", "CaseOh", "partner", NOW)
    second = Broadcaster("9000000001", "jynxzi", "Jynxzi", "partner", NOW)
    write_broadcaster(data, first)
    write_broadcaster(data, second)
    updated = Broadcaster("9000000002", "caseoh_", "CaseOh_", "partner", NOW + timedelta(days=1))
    write_broadcaster(data, updated)

    assert broadcasters_path(data).is_file()
    assert read_broadcaster(data, "9000000002") == updated
    assert read_broadcaster(data, "9000000001") == second
    assert read_broadcaster(data, "9999999999") is None
    assert read_broadcaster_login(data, "9000000002") == "caseoh_"
    table = pl.read_parquet(broadcasters_path(data))
    assert table["broadcaster_id"].to_list() == ["9000000001", "9000000002"]


def test_broadcaster_cache_reads_and_writes_coordinate_across_threads(tmp_path: Path) -> None:
    """Concurrent login lookups never block atomic broadcaster upserts on Windows."""
    import threading

    data = tmp_path / "data"
    write_broadcaster(data, Broadcaster("1", "caseoh_", "CaseOh", "partner", NOW))
    started = threading.Event()
    stop = threading.Event()
    read_errors: list[BaseException] = []

    def reader() -> None:
        try:
            while not stop.is_set():
                assert read_broadcaster_login(data, "1") == "caseoh_"
                started.set()
        except BaseException as exc:
            read_errors.append(exc)

    thread = threading.Thread(target=reader)
    thread.start()
    started.wait(timeout=5.0)
    try:
        for i in range(40):
            write_broadcaster(
                data, Broadcaster("2", f"channel_{i}", f"Channel {i}", "partner", NOW)
            )
    finally:
        stop.set()
        thread.join(timeout=5.0)

    assert not read_errors
    assert read_broadcaster_login(data, "2") == "channel_39"


# --- Concurrent ingest (#262) --------------------------------------------------------------------


def test_concurrent_writes_of_the_shared_tables_keep_every_row(tmp_path: Path) -> None:
    """Threads upserting catalog, VOD and broadcaster rows at once lose none of them."""
    import threading

    data = tmp_path / "data"
    writers, rounds = 8, 6
    video_ids = [f"{9000000200 + n}" for n in range(writers)]
    errors: list[BaseException] = []
    start = threading.Barrier(writers + 1)
    stop = threading.Event()

    def write(video_id: str) -> None:
        twitch = FakeTwitch(video={**video_record(), "id": video_id})
        (vod,) = helix_for(twitch).get_videos([video_id])
        try:
            start.wait(timeout=10.0)
            for n in range(rounds):
                for step in ("vod_meta", "clips", "chat", "audio"):
                    entry = CatalogEntry(step, video_id, "ok", "test", "1", NOW, None)
                    record(data, entry)
                _write_vod(data, replace(vod, view_count=n))
                write_broadcaster(
                    data, Broadcaster(video_id, f"login_{video_id}", "Name", "partner", NOW)
                )
        except BaseException as exc:
            errors.append(exc)

    def read() -> None:
        try:
            start.wait(timeout=10.0)
            while not stop.is_set():
                read_catalog(data)
                read_vod(data, video_ids[0])
                read_broadcaster(data, video_ids[0])
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=write, args=(video_id,)) for video_id in video_ids]
    reader = threading.Thread(target=read)
    for thread in (*threads, reader):
        thread.start()
    for thread in threads:
        thread.join(timeout=60.0)
    stop.set()
    reader.join(timeout=10.0)

    assert not errors
    catalog = read_catalog(data)
    assert len(catalog) == writers * 4
    assert {key[1] for key in catalog} == set(video_ids)
    vods = pl.read_parquet(vods_path(data))
    assert sorted(vods["video_id"].to_list()) == video_ids
    assert set(vods["view_count"].to_list()) == {rounds - 1}  # each VOD's last write won
    assert sorted(pl.read_parquet(broadcasters_path(data))["broadcaster_id"]) == video_ids
    assert not list((data / "processed").glob(".*.part"))  # no temporary file left behind


@pytest.mark.skipif(sys.platform != "win32", reason="Windows file locking")
@pytest.mark.parametrize("table", ["catalog", "broadcasters"])
def test_a_shared_table_another_process_holds_open_is_still_updated(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, table: str
) -> None:
    """A scanner holding a shared table open for a moment delays its update, never fails it.

    Windows refuses to replace a file while any handle has it open (#246); a plain open from
    another thread stands in for the antivirus scanner or search indexer. It lets go as soon as
    the replace has been refused, so the retry succeeds without depending on timing.
    """
    import threading

    data = tmp_path / "data"

    def write(n: int) -> None:
        if table == "catalog":
            record(data, CatalogEntry("chat", f"{VIDEO_ID}{n}", "ok", "test", "1", NOW, None))
        else:
            write_broadcaster(data, Broadcaster(f"{n}", f"login_{n}", "Name", "partner", NOW))

    write(0)
    path = catalog_path(data) if table == "catalog" else broadcasters_path(data)
    opened, release = threading.Event(), threading.Event()

    def hold() -> None:
        with path.open("rb"):
            opened.set()
            release.wait(timeout=5.0)

    holder = threading.Thread(target=hold)
    holder.start()
    assert opened.wait(timeout=5.0)
    real_replace = os.replace
    refusals: list[PermissionError] = []

    def replace_then_let_go(src: str | os.PathLike[str], dst: str | os.PathLike[str]) -> None:
        try:
            real_replace(src, dst)
        except PermissionError as exc:  # refused while the table is open: let go, then retry
            refusals.append(exc)
            release.set()
            holder.join(timeout=5.0)
            raise

    monkeypatch.setattr(os, "replace", replace_then_let_go)
    try:
        write(1)
    finally:
        release.set()
        holder.join(timeout=5.0)

    assert refusals  # the update really was refused while the table was open
    if table == "catalog":
        assert len(read_catalog(data)) == 2
    else:
        assert read_broadcaster_login(data, "1") == "login_1"
        assert read_broadcaster(data, "0") is not None
    assert not list(path.parent.glob(f".{path.name}.*.part"))


def test_shared_table_reads_wait_out_a_brief_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each reader of a shared table tries again when Windows refuses to open it (#246)."""
    from autoclipper import fsutil

    data = tmp_path / "data"
    twitch = FakeTwitch()
    (vod,) = helix_for(twitch).get_videos([VIDEO_ID])
    record(data, CatalogEntry("vod_meta", VIDEO_ID, "ok", "helix", "1", NOW, None))
    _write_vod(data, vod)
    write_broadcaster(data, Broadcaster("1", "login_1", "Name", "partner", NOW))

    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", True)  # the Windows behaviour, everywhere
    real_read = pq.read_table
    refused: list[str] = []

    def read_once_refused(source: object, *args: object, **kwargs: object) -> pa.Table:
        name = Path(str(source)).name
        if name not in refused:
            refused.append(name)
            raise PermissionError(13, "[WinError 32] being used by another process")
        return real_read(source, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(pq, "read_table", read_once_refused)

    assert read_catalog(data)[("vod_meta", VIDEO_ID)].status == "ok"
    vod_read = read_vod(data, VIDEO_ID)
    assert vod_read is not None
    assert vod_read.video_id == VIDEO_ID
    assert read_broadcaster_login(data, "1") == "login_1"
    refused.remove("broadcasters.parquet")  # refuse the other broadcaster reader once too
    broadcaster = read_broadcaster(data, "1")
    assert broadcaster is not None
    assert broadcaster.login == "login_1"
    assert sorted(refused) == ["broadcasters.parquet", "catalog.parquet", "vods.parquet"]


def test_two_vods_ingested_at_once_are_both_in_the_shared_tables(
    tmp_path: Path, chat_binary: Path
) -> None:
    """Two `ingest_vod` runs that overlap leave both VODs' rows (the API's two workers)."""
    import threading

    data = tmp_path / "data"
    other_id = "9000000101"
    both_downloading = threading.Barrier(2)

    class OverlappingChatTool(FakeChatTool):
        def __call__(
            self,
            args: Sequence[str],
            *,
            timeout_s: float | None = None,
            on_progress: Callable[[float], None] | None = None,
        ) -> CommandResult:
            both_downloading.wait(timeout=10.0)  # both runs are past their metadata step
            return super().__call__(args, timeout_s=timeout_s)

    def chat_of(video_id: str) -> bytes:
        """The chat fixture as the chat of `video_id` (ingest checks whose chat it is)."""
        root = json.loads((FIXTURES / "chat_replay.json").read_text(encoding="utf-8"))
        root["video"]["id"] = video_id
        for comment in root["comments"]:
            if isinstance(comment, dict) and comment.get("content_id") == VIDEO_ID:
                comment["content_id"] = video_id
        return json.dumps(root).encode()

    reports: dict[str, IngestReport] = {}
    errors: list[BaseException] = []

    def run(video_id: str) -> None:
        twitch = FakeTwitch(video={**video_record(), "id": video_id})
        offline = FakeDownloader(None, RuntimeError("offline"))
        try:
            reports[video_id] = ingest_vod(
                video_id,
                data_dir=data,
                tools=tools(
                    chat_binary,
                    twitch=twitch,
                    chat=OverlappingChatTool(chat_of(video_id)),
                    downloader=offline,
                ),
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(vid,)) for vid in (VIDEO_ID, other_id)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60.0)

    assert not errors
    assert set(reports) == {VIDEO_ID, other_id}
    for report in reports.values():
        assert outcomes(report)["vod_meta"] == "ok"
        assert outcomes(report)["chat"] == "ok"  # both chat downloads met at the barrier
    catalog = read_catalog(data)
    assert sorted(catalog) == sorted(
        (step, video_id) for step in STEPS for video_id in (VIDEO_ID, other_id)
    )
    assert sorted(pl.read_parquet(vods_path(data))["video_id"]) == [VIDEO_ID, other_id]
    assert read_vod(data, other_id) is not None


# --- CLI ---------------------------------------------------------------------------------------


runner = CliRunner()


def test_the_cli_rejects_a_bad_link_and_a_missing_media_file(tmp_path: Path) -> None:
    bad = runner.invoke(app, ["ingest", "twitch.tv/someone"])
    missing = runner.invoke(app, ["ingest", VIDEO_ID, "--media", str(tmp_path / "nope.mp4")])

    assert bad.exit_code == ExitCode.USER_ERROR
    assert missing.exit_code == ExitCode.USER_ERROR
    assert "media file not found" in missing.output


def test_the_cli_reports_steps_and_fails_without_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PATH", str(tmp_path))  # no TwitchDownloaderCLI, no yt-dlp network

    def no_network(*_: object, **__: object) -> object:
        raise RuntimeError("no network in tests")

    monkeypatch.setattr("autoclipper.ingest.vod.prepare_vod_audio", no_network)

    result = runner.invoke(app, ["ingest", f"https://www.twitch.tv/videos/{VIDEO_ID}"])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "vod_meta: failed" in result.output
    assert "TWITCH_CLIENT_ID" in result.output
    assert "run the same command again" in result.output
    assert read_catalog(tmp_path / "data")[("chat", VIDEO_ID)].status == "failed"


# --- Live --------------------------------------------------------------------------------------


@pytest.mark.live
def test_ingest_a_real_vod(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Ingest a real VOD into a temporary data dir.

    Needs Twitch credentials, the salt, TwitchDownloaderCLI, FFmpeg and network. Set
    AUTOCLIPPER_TEST_VOD to a public VOD ID in the environment (not in .env, which accepts only
    settings): ``AUTOCLIPPER_TEST_VOD=<id> uv run pytest -m live tests/ingest/test_vod.py``.
    """
    video_id = os.environ.get("AUTOCLIPPER_TEST_VOD")
    if not video_id:
        pytest.skip("set AUTOCLIPPER_TEST_VOD to a public Twitch VOD ID")
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))

    result = runner.invoke(app, ["ingest", video_id])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    catalog = read_catalog(tmp_path / "data")
    assert {entry.status for entry in catalog.values()} <= {"ok", "unavailable"}


def test_chat_message_fields_match_the_chat_table_columns() -> None:
    # `_write_chat` reads each column by attribute name, so the two must stay in step.
    from autoclipper.ingest.chat import ChatMessage

    assert [f.name for f in dataclasses.fields(ChatMessage)] == tables.CHAT_MESSAGES.names


class ProgressChatTool(FakeChatTool):
    """A `FakeChatTool` that records the progress callback it gets and reports through it."""

    def __init__(self) -> None:
        super().__init__()
        self.on_progress: list[Callable[[float], None] | None] = []

    def __call__(
        self,
        args: Sequence[str],
        *,
        timeout_s: float | None = None,
        on_progress: Callable[[float], None] | None = None,
    ) -> CommandResult:
        self.on_progress.append(on_progress)
        if on_progress is not None:
            on_progress(0.5)
        return super().__call__(args, timeout_s=timeout_s)


@pytest.mark.parametrize(("chat_progress", "reported"), [(True, [0.5]), (False, [])])
def test_the_chat_download_reports_progress_unless_switched_off(
    tmp_path: Path, chat_binary: Path, chat_progress: bool, reported: list[float]
) -> None:
    """#333: `on_chat_progress` gets the tool's fraction; `IngestTools.chat_progress` off (the
    kill switch) passes the tool no callback, so it runs as before."""
    chat = ProgressChatTool()
    fractions: list[float] = []
    offline = FakeDownloader(None, error=RuntimeError("no audio in this test"))

    report = ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        tools=replace(
            tools(chat_binary, chat=chat, downloader=offline), chat_progress=chat_progress
        ),
        on_chat_progress=fractions.append,
    )

    assert outcomes(report)["chat"] == "ok"
    assert fractions == reported
    assert (chat.on_progress[0] is None) is (not chat_progress)


# --- Coverage edge cases -------------------------------------------------------------------------

YOUTUBE_ID = "yt-AbCdEfGhIjK"


def youtube_info(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "id": "AbCdEfGhIjK",
        "title": "A YouTube replay",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "uploader_id": "@SomeChannel",
        "duration": 120,
        "live_status": "was_live",
        "timestamp": 1764000000,
        "heatmap": [{"start_time": 0.0, "end_time": 6.0, "value": 1.0}],
    }
    base.update(overrides)
    return base


def test_a_missing_media_file_raises_before_any_step(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="media file not found"):
        ingest_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            tools=IngestTools(),
            media_file=tmp_path / "nope.mp4",
        )


def test_a_metadata_lookup_error_is_recorded_as_failed(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    twitch = FakeTwitch(video={"id": VIDEO_ID})  # missing required fields

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(
            chat_binary,
            twitch=twitch,
            salt=None,
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
    )

    assert outcomes(report)["vod_meta"] == "failed"
    assert outcomes(report)["clips"] == "failed"
    entry = read_catalog(data)[("vod_meta", VIDEO_ID)]
    assert entry.status == "failed"
    assert "TwitchResponseError" in (entry.error or "")


def test_clips_without_helix_uses_the_missing_helix_message(
    tmp_path: Path, chat_binary: Path
) -> None:
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))
    first = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, salt=None, downloader=offline)
    )
    assert outcomes(first)["vod_meta"] == "ok"
    assert outcomes(first)["clips"] == "failed"
    no_helix = IngestTools(
        salt=None, chat_runner=FakeChatTool(), chat_binary=chat_binary, downloader=offline
    )

    second = ingest_vod(VIDEO_ID, data_dir=data, tools=no_helix)

    assert outcomes(second)["vod_meta"] == "skipped"
    assert outcomes(second)["clips"] == "failed"
    clips_step = next(step for step in second.steps if step.step == "clips")
    assert clips_step.detail == no_helix.missing_helix
    assert read_catalog(data)[("clips", VIDEO_ID)].error == no_helix.missing_helix


def test_skipped_steps_are_reported_to_on_step(tmp_path: Path, chat_binary: Path) -> None:
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))
    chat = FakeChatTool()
    first = ingest_vod(
        VIDEO_ID, data_dir=data, tools=tools(chat_binary, chat=chat, downloader=offline)
    )
    assert outcomes(first)["clips"] == "ok"
    assert outcomes(first)["chat"] == "ok"
    seen: list[StepResult] = []

    second = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, chat=chat, downloader=offline),
        on_step=seen.append,
    )

    assert outcomes(second)["vod_meta"] == "skipped"
    assert outcomes(second)["clips"] == "skipped"
    assert outcomes(second)["chat"] == "skipped"
    assert [step.step for step in seen] == ["vod_meta", "clips", "chat", "audio"]
    assert [step.outcome for step in seen[:3]] == ["skipped", "skipped", "skipped"]


def test_a_catalog_write_failure_for_a_non_video_step_is_raised(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken_record(_data_dir: Path, _entry: CatalogEntry) -> None:
        raise OSError("read-only folder")

    monkeypatch.setattr(vod_module, "record", broken_record)

    with pytest.raises(OSError, match="read-only folder"):
        ingest_vod(VIDEO_ID, data_dir=tmp_path / "data", tools=tools(chat_binary))


def disk_full() -> OSError:
    """What Windows raises when a drive is full (elsewhere it's a plain ENOSPC)."""
    return OSError(28, "No space left on device")


def test_a_full_drive_found_by_the_catalog_write_is_the_disk_space_error(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def full(_data_dir: Path, _entry: CatalogEntry) -> None:
        raise disk_full()

    monkeypatch.setattr(vod_module, "record", full)

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        ingest_vod(VIDEO_ID, data_dir=tmp_path / "data", tools=tools(chat_binary))
    assert caught.value.message.startswith("Not enough disk space to save this video's details.")


@pytest.mark.parametrize("video_id", [VIDEO_ID, "yt-AbCdEfGhIjK"], ids=["twitch", "youtube"])
def test_details_a_full_drive_has_no_room_for_are_the_disk_space_error(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch, video_id: str
) -> None:
    def full(*_args: object) -> None:
        raise disk_full()

    monkeypatch.setattr(vod_module, "_write_vod", full)
    ingest = replace(tools(chat_binary), youtube_info=lambda _: youtube_info())

    with pytest.raises(InsufficientDiskSpaceError) as caught:
        ingest_vod(video_id, data_dir=tmp_path / "data", tools=ingest)
    assert caught.value.message.startswith("Not enough disk space to save this video's details.")


@pytest.mark.parametrize("video_id", [VIDEO_ID, "yt-AbCdEfGhIjK"], ids=["twitch", "youtube"])
def test_details_that_cannot_be_saved_are_a_failed_step(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch, video_id: str
) -> None:
    def refused(*_args: object) -> None:
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(vod_module, "_write_vod", refused)
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))
    ingest = replace(
        tools(chat_binary, downloader=offline),
        youtube_info=lambda _: youtube_info(),
        youtube_live_chat=lambda *_: False,
    )

    report = ingest_vod(video_id, data_dir=data, tools=ingest)

    assert outcomes(report)["vod_meta"] == "failed"
    error = read_catalog(data)[("vod_meta", video_id)].error or ""
    assert error.startswith("the video's details couldn't be saved")


def test_a_raw_chat_file_still_in_use_does_not_stop_the_run(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"
    offline = FakeDownloader(None, RuntimeError("offline"))
    ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))
    raw = raw_chat_path(data, VIDEO_ID)
    raw.parent.mkdir(parents=True, exist_ok=True)
    raw.write_text("{}", encoding="utf-8")
    real_unlink = Path.unlink

    def unlink_refused(self: Path, missing_ok: bool = False) -> None:
        if self == raw:
            raise PermissionError(13, "The process cannot access the file")
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", unlink_refused)

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(chat_binary, downloader=offline))

    assert outcomes(report)["chat"] == "skipped"  # the chat saved earlier is still used


def test_a_legacy_saved_chat_that_cannot_be_read_is_kept_and_skipped(
    tmp_path: Path,
    chat_binary: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    data = tmp_path / "data"
    ingest_chat(data, chat_binary, SequenceChatTool(WHOLE))
    entry = read_catalog(data)[("chat", VIDEO_ID)]
    record(data, dataclasses.replace(entry, stage_version="1"))
    chat_path(data, VIDEO_ID).write_bytes(b"not a parquet file")
    again = SequenceChatTool(WHOLE)

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        report = ingest_chat(data, chat_binary, again)

    step = chat_step(report)
    assert again.calls == 0
    assert step.outcome == "skipped"
    assert "saved chat unreadable" in caplog.text


@pytest.mark.parametrize("aliases_wav", [False, True], ids=["other-file", "aliases-wav"])
def test_a_local_file_whose_identity_cannot_be_read_fails_early(
    tmp_path: Path,
    chat_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
    aliases_wav: bool,
) -> None:
    data = tmp_path / "data"
    wav = normalized_audio_path(data, VIDEO_ID)
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"existing wav")
    source = audio_source_path(data, VIDEO_ID)
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text("{}", encoding="utf-8")
    media = wav if aliases_wav else tmp_path / "video.mp4"
    if not aliases_wav:
        media.write_bytes(b"video")

    def unreadable(_path: Path) -> dict[str, object]:
        raise OSError("unreadable media")

    monkeypatch.setattr(vod_module, "_local_file_identity", unreadable)

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(
            chat_binary,
            salt=None,
            downloader=FakeDownloader(None, AssertionError("must not download")),
        ),
        media_file=media,
    )

    assert outcomes(report)["audio"] == "failed"
    assert "OSError: unreadable media" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")
    assert not source.exists()
    assert wav.exists() is aliases_wav


def test_cached_local_audio_aliasing_the_wav_is_kept_when_the_length_is_wrong(
    tmp_path: Path, chat_binary: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"
    wav = normalized_audio_path(data, VIDEO_ID)
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"cached wav")
    identity = vod_module._local_file_identity(wav)  # pyright: ignore[reportPrivateUsage]
    vod_module._write_audio_source(audio_source_path(data, VIDEO_ID), identity)  # pyright: ignore[reportPrivateUsage]
    (vod,) = helix_for(FakeTwitch()).get_videos([VIDEO_ID])
    _write_vod(data, vod)
    record(data, CatalogEntry("vod_meta", VIDEO_ID, "ok", "helix", STAGE_VERSION, NOW, None))
    record(data, CatalogEntry("audio", VIDEO_ID, "ok", LOCAL_FILE_TOOL, STAGE_VERSION, NOW, None))
    monkeypatch.setattr(
        vod_module, "probe", lambda _path, runner=None: SimpleNamespace(duration_s=10.0)
    )

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(
            chat_binary,
            salt=None,
            downloader=FakeDownloader(None, AssertionError("must not download")),
        ),
        media_file=wav,
    )

    step = next(step for step in report.steps if step.step == "audio")
    assert step.outcome == "failed"
    assert "MediaLengthError" in (read_catalog(data)[("audio", VIDEO_ID)].error or "")
    assert wav.exists()
    assert not audio_source_path(data, VIDEO_ID).exists()


@pytest.mark.parametrize(
    ("error", "outcome"),
    [
        (VodAccessRestrictedError(VIDEO_ID, "subscriber-only"), "unavailable"),
        (VodUnavailableError(VIDEO_ID, "gone"), "unavailable"),
        (MediaLengthError("wrong length"), "failed"),
        (RuntimeError("boom"), "failed"),
    ],
    ids=["access-restricted", "unavailable", "wrong-length", "unexpected"],
)
def test_a_local_wav_aliasing_media_keeps_the_wav_when_normalization_fails(
    tmp_path: Path,
    chat_binary: Path,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    outcome: str,
) -> None:
    data = tmp_path / "data"
    wav = normalized_audio_path(data, VIDEO_ID)
    wav.parent.mkdir(parents=True, exist_ok=True)
    wav.write_bytes(b"cached wav")
    source = audio_source_path(data, VIDEO_ID)
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text("{}", encoding="utf-8")

    def boom(*_args: object, **_kwargs: object) -> NormalizedAudio:
        raise error

    def enough_space(*_args: object, **_kwargs: object) -> None:
        return None  # the placeholder WAV can't be probed

    monkeypatch.setattr(vod_module, "normalize_audio", boom)
    monkeypatch.setattr(vod_module, "check_audio_conversion_space", enough_space)

    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(
            chat_binary,
            salt=None,
            downloader=FakeDownloader(None, AssertionError("must not download")),
        ),
        media_file=wav,
    )

    step = next(step for step in report.steps if step.step == "audio")
    assert step.outcome == outcome
    assert type(error).__name__ in (read_catalog(data)[("audio", VIDEO_ID)].error or "")
    assert wav.is_file()
    assert not source.exists()


def test_read_audio_source_handles_missing_and_unreadable_files(tmp_path: Path) -> None:
    assert vod_module._read_audio_source(tmp_path / "missing.json") is None  # pyright: ignore[reportPrivateUsage]
    bad = tmp_path / "bad.json"
    bad.write_text("not json", encoding="utf-8")
    assert vod_module._read_audio_source(bad) is None  # pyright: ignore[reportPrivateUsage]
    list_json = tmp_path / "list.json"
    list_json.write_text("[]", encoding="utf-8")
    assert vod_module._read_audio_source(list_json) is None  # pyright: ignore[reportPrivateUsage]


def test_paths_match_falls_back_when_samefile_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.write_bytes(b"a")
    b.write_bytes(b"b")

    def broken(_self: Path, _other: Path) -> bool:
        raise OSError("cannot compare")

    monkeypatch.setattr(Path, "samefile", broken)

    assert vod_module._paths_match(a, a) is True  # pyright: ignore[reportPrivateUsage]
    assert vod_module._paths_match(a, b) is False  # pyright: ignore[reportPrivateUsage]


def test_write_audio_source_removes_partial_file_when_replace_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "audio.source.json"

    def fail_replace(_src: Path, _dst: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(vod_module, "replace_with_retry", fail_replace)

    with pytest.raises(OSError, match="disk full"):
        vod_module._write_audio_source(target, {"kind": "local_file"})  # pyright: ignore[reportPrivateUsage]

    assert not target.exists()
    assert not any(path.name.endswith(".part") for path in tmp_path.iterdir())


def test_read_broadcaster_login_handles_missing_bad_and_unknown_rows(tmp_path: Path) -> None:
    data = tmp_path / "data"
    assert read_broadcaster_login(data, BROADCASTER_ID) is None
    write_table_atomically(
        pa.table({"broadcaster_id": ["9000000001"], "login": [None]}), broadcasters_path(data)
    )
    assert read_broadcaster_login(data, "9000000001") is None
    assert read_broadcaster_login(data, "9000000002") is None


def test_snapshot_exists_rejects_manifests_without_a_parquet_or_damaged_files(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    data = tmp_path / "data"
    directory = clips_dir(data)
    directory.mkdir(parents=True)
    manifest = directory / f"{VIDEO_ID}-20260101T000000Z.json"
    manifest.write_text("{}", encoding="utf-8")
    assert vod_module._snapshot_exists(data, VIDEO_ID) is False  # pyright: ignore[reportPrivateUsage]
    manifest.with_suffix(".parquet").write_bytes(b"not parquet")

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        assert vod_module._snapshot_exists(data, VIDEO_ID) is False  # pyright: ignore[reportPrivateUsage]

    assert "clip snapshot unreadable" in caplog.text


def test_an_unexpected_youtube_lookup_error_is_recorded_as_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(*_args: object, **_kwargs: object) -> dict[str, object]:
        raise RuntimeError("boom")

    monkeypatch.setattr(vod_module, "fetch_youtube_video", boom)
    data = tmp_path / "data"
    ingest = IngestTools(
        downloader=FakeDownloader(None, RuntimeError("offline")),
        clock=lambda: NOW,
        youtube_info=lambda _: {},
        youtube_live_chat=lambda *_: False,
    )

    report = ingest_vod(YOUTUBE_ID, data_dir=data, tools=ingest)

    assert outcomes(report) == {
        "vod_meta": "failed",
        "clips": "skipped",
        "chat": "unavailable",
        "audio": "failed",
        "video": "failed",
    }
    catalog = read_catalog(data)
    assert "RuntimeError: boom" in (catalog[("vod_meta", YOUTUBE_ID)].error or "")
    assert "needs the video's audio" in (catalog[("video", YOUTUBE_ID)].error or "")


def test_a_youtube_video_youtube_wont_show_is_unavailable_everywhere(tmp_path: Path) -> None:
    def private(_url: str) -> dict[str, object]:
        raise RuntimeError(
            "ERROR: [youtube] AbCdEfGhIjK: Private video. Sign in if you've been granted access"
        )

    data = tmp_path / "data"

    report = ingest_vod(
        YOUTUBE_ID,
        data_dir=data,
        tools=IngestTools(clock=lambda: NOW, youtube_info=private),
    )

    assert outcomes(report) == {
        "vod_meta": "unavailable",
        "clips": "skipped",
        "chat": "unavailable",
        "audio": "unavailable",
        "video": "unavailable",
    }
    catalog = read_catalog(data)
    assert catalog[("vod_meta", YOUTUBE_ID)].status == "unavailable"
    assert catalog[("audio", YOUTUBE_ID)].status == "unavailable"
    assert catalog[("video", YOUTUBE_ID)].status == "unavailable"
    assert catalog[("video", YOUTUBE_ID)].error == "needs the video's audio, which isn't here"


def test_a_youtube_video_download_refusal_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"

    def fake_prepare(
        video_id: str,
        *,
        data_dir: Path,
        downloader: object = None,
        runner: object = None,
        on_progress: object = None,
        duration_s: object = None,
    ) -> NormalizedAudio:
        del downloader, runner, on_progress, duration_s
        path = normalized_audio_path(data_dir, video_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"RIFF")
        return NormalizedAudio(path, 120.0)

    monkeypatch.setattr(vod_module, "prepare_vod_audio", fake_prepare)
    monkeypatch.setattr(
        vod_module, "download_audio", lambda *_args, **_kwargs: tmp_path / "source.m4a"
    )

    def refuse(*_args: object, **_kwargs: object) -> Path:
        raise VodUnavailableError(YOUTUBE_ID, "gone")

    monkeypatch.setattr(vod_module, "download_youtube_video", refuse)
    ingest = IngestTools(
        clock=lambda: NOW,
        youtube_info=lambda _: youtube_info(),
        youtube_live_chat=lambda *_: False,
    )

    report = ingest_vod(YOUTUBE_ID, data_dir=data, tools=ingest)

    assert outcomes(report)["vod_meta"] == "ok"
    assert outcomes(report)["audio"] == "ok"
    assert outcomes(report)["video"] == "unavailable"
    entry = read_catalog(data)[("video", YOUTUBE_ID)]
    assert entry.status == "unavailable"
    assert "VodUnavailableError" in (entry.error or "")


def test_a_failed_youtube_curve_recheck_keeps_saved_metadata(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    data = tmp_path / "data"
    video = fetch_youtube_video(
        YOUTUBE_ID, fetch_info=lambda _: youtube_info(heatmap=None), clock=lambda: NOW
    )
    _write_vod(data, to_vod(video))
    write_broadcaster(data, to_broadcaster(video))
    write_youtube_meta(data, video)
    record(
        data, CatalogEntry("vod_meta", YOUTUBE_ID, "ok", "yt-dlp@test", STAGE_VERSION, NOW, None)
    )

    def failing_fetch(_url: str) -> dict[str, object]:
        raise RuntimeError("lookup failed")

    def offline_prepare(*_args: object, **_kwargs: object) -> NormalizedAudio:
        raise RuntimeError("offline")

    monkeypatch.setattr(vod_module, "prepare_vod_audio", offline_prepare)
    later = NOW + timedelta(hours=2)
    ingest = IngestTools(
        clock=lambda: later, youtube_info=failing_fetch, youtube_live_chat=lambda *_: False
    )

    with caplog.at_level("WARNING", logger="autoclipper.ingest.vod"):
        report = ingest_vod(YOUTUBE_ID, data_dir=data, tools=ingest)

    assert outcomes(report)["vod_meta"] == "skipped"
    step = next(step for step in report.steps if step.step == "vod_meta")
    assert step.detail == "done in an earlier run"
    assert "youtube curve recheck failed" in caplog.text
    assert read_vod(data, YOUTUBE_ID) is not None
    assert read_catalog(data)[("vod_meta", YOUTUBE_ID)].error is None
    assert youtube_meta_path(data, YOUTUBE_ID).is_file()


def test_a_curve_recheck_that_cannot_be_saved_keeps_the_saved_details(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"
    video = fetch_youtube_video(
        YOUTUBE_ID, fetch_info=lambda _: youtube_info(heatmap=None), clock=lambda: NOW
    )
    _write_vod(data, to_vod(video))
    write_broadcaster(data, to_broadcaster(video))
    write_youtube_meta(data, video)
    record(data, CatalogEntry("vod_meta", YOUTUBE_ID, "ok", "yt-dlp", STAGE_VERSION, NOW, None))

    def refused(*_args: object) -> None:
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(vod_module, "_write_vod", refused)
    ingest = IngestTools(
        clock=lambda: NOW + timedelta(hours=2),
        downloader=FakeDownloader(None, RuntimeError("offline")),
        youtube_info=lambda _: youtube_info(),
        youtube_live_chat=lambda *_: False,
    )

    report = ingest_vod(YOUTUBE_ID, data_dir=data, tools=ingest)

    assert outcomes(report)["vod_meta"] == "skipped"
    assert read_vod(data, YOUTUBE_ID) is not None


# --- Asking YouTube again for a chat replay it didn't have ----------------------------------------

LIVE_CHAT = (FIXTURES / "youtube_live_chat.jsonl").read_bytes()


class LiveChat:
    """YouTube's chat replay: `payload` once published, or no replay (None), or a failure."""

    def __init__(self, payload: bytes | None = None, error: Exception | None = None) -> None:
        self.payload = payload
        self.error = error
        self.calls = 0

    def __call__(self, _video_id: str, raw_path: Path) -> bool:
        self.calls += 1
        if self.error is not None:
            raise self.error
        if self.payload is None:
            return False
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        raw_path.write_bytes(self.payload)
        return True


def youtube_chat_run(
    data: Path,
    live_chat: LiveChat,
    *,
    after: timedelta = timedelta(0),
    live_status: str = "was_live",
    salt: SecretStr | None = SALT,
) -> StepResult:
    """One ingest of the YouTube video `after` the first; its chat step."""
    report = ingest_vod(
        YOUTUBE_ID,
        data_dir=data,
        tools=IngestTools(
            salt=salt,
            clock=lambda: NOW + after,
            downloader=FakeDownloader(None, RuntimeError("offline")),
            youtube_info=lambda _: youtube_info(live_status=live_status),
            youtube_live_chat=live_chat,
        ),
    )
    return chat_step(report)


def test_a_chat_youtube_publishes_later_is_found_after_an_hour(tmp_path: Path) -> None:
    data = tmp_path / "data"
    assert youtube_chat_run(data, LiveChat()).outcome == "unavailable"

    published = LiveChat(LIVE_CHAT)
    # The answer is still fresh: YouTube isn't asked again.
    assert youtube_chat_run(data, published, after=timedelta(minutes=59)).outcome == "skipped"
    assert published.calls == 0
    assert youtube_chat_run(data, published, after=timedelta(hours=1)).outcome == "ok"
    assert pl.read_parquet(chat_path(data, YOUTUBE_ID)).height == 5
    # Found: it is never asked for again.
    assert youtube_chat_run(data, published, after=timedelta(days=9)).outcome == "skipped"
    assert published.calls == 1


@pytest.mark.parametrize("salt", [SALT, None], ids=["with-salt", "without-salt"])
def test_still_no_chat_is_believed_for_another_hour(tmp_path: Path, salt: SecretStr | None) -> None:
    data = tmp_path / "data"
    none = LiveChat()
    youtube_chat_run(data, none, salt=salt)
    youtube_chat_run(data, none, after=timedelta(hours=2), salt=salt)
    assert none.calls == 2

    step = youtube_chat_run(data, none, after=timedelta(hours=2, minutes=59), salt=salt)

    assert step.outcome == "skipped"
    assert none.calls == 2


@pytest.mark.parametrize("salt", [SALT, None], ids=["with-salt", "without-salt"])
def test_asking_again_without_an_answer_keeps_the_no_chat_answer(
    tmp_path: Path, salt: SecretStr | None
) -> None:
    data = tmp_path / "data"
    youtube_chat_run(data, LiveChat(), salt=salt)
    before = read_catalog(data)[("chat", YOUTUBE_ID)]
    offline = LiveChat(error=RuntimeError("network failed"))

    step = youtube_chat_run(data, offline, after=timedelta(hours=2), salt=salt)

    assert offline.calls == 1
    assert step.outcome == "skipped"
    assert read_catalog(data)[("chat", YOUTUBE_ID)] == before  # so the next run asks again


def test_a_video_that_was_never_live_is_not_asked_about_again(tmp_path: Path) -> None:
    data = tmp_path / "data"
    none = LiveChat()
    youtube_chat_run(data, none, live_status="not_live")

    step = youtube_chat_run(data, none, after=timedelta(days=3), live_status="not_live")

    assert step.outcome == "skipped"
    assert none.calls == 1
