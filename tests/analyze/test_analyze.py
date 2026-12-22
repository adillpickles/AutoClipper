"""Tests for the analyze pipeline (#44): ingest → windows → features → scoring → candidates.

The ingest steps run against the same fakes as ``tests/ingest/test_vod.py`` (a fake Helix
transport, a fake TwitchDownloaderCLI and a fake downloader), and the synthetic dataset
covers the post-ingest stages end to end on real (generated) data.
"""

import contextlib
import json
import logging
import math
import os
import sys
from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import polars as pl
import pytest
from pydantic import SecretStr
from typer.testing import CliRunner

from autoclipper import analyze as analyze_module
from autoclipper.analysis import AnalysisRange, AnalysisResult, ScorerInfo, VodSummary, rank_key
from autoclipper.analyze import (
    AUDIO_DOWNLOAD_SHARE,
    CHAT_DOWNLOAD_SHARE,
    AnalyzeError,
    analyze_vod,
    result_path,
)
from autoclipper.cli import ExitCode, app
from autoclipper.config import TwitchCredentials
from autoclipper.features.activity import mark_missing_chat
from autoclipper.features.audio import AUDIO_FEATURE_VERSION
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.features.reactions import reaction_feature_version
from autoclipper.ffmpeg import ffmpeg_command, probe, run_command
from autoclipper.ingest import vod as vod_module
from autoclipper.ingest.catalog import CatalogEntry, Status, read_catalog
from autoclipper.ingest.chat import PINNED_TOOL_VERSION, CommandResult
from autoclipper.ingest.chat_coverage import ChatCoverage
from autoclipper.ingest.media import (
    DownloadedMedia,
    DownloadRequest,
    normalized_audio_path,
)
from autoclipper.ingest.twitch_api import HelixClient
from autoclipper.ingest.vod import IngestTools, chat_path
from autoclipper.models.app_model import AppModel, AppModelError
from autoclipper.models.base import Scorer
from autoclipper.synthetic import generate_dataset

FIXTURES = Path(__file__).parents[1] / "ingest" / "fixtures"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
VIDEO_ID = "9000000100"  # the chat fixture's VOD
BROADCASTER_ID = "9000000000"
SALT = SecretStr("fake-salt-5b1e")
VOD_CREATED = datetime(2026, 10, 1, 18, 0, 0, tzinfo=UTC)
NOW = datetime(2026, 10, 10, 12, 0, 0, tzinfo=UTC)
BANNER = f"TwitchDownloaderCLI {PINNED_TOOL_VERSION} Copyright (c) lay295 and contributors\n"


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


# --- The fakes (mirroring tests/ingest/test_vod.py) ---------------------------------------------


def video_record(
    created_at: datetime = VOD_CREATED, duration: str = "1h0m0s", type_: str = "archive"
) -> dict[str, object]:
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
        "type": type_,
        "duration": duration,
        "muted_segments": [{"duration": 30, "offset": 120}],
    }


def user_record() -> dict[str, object]:
    return {
        "id": BROADCASTER_ID,
        "login": "streamer_000",
        "display_name": "Streamer_000",
        "broadcaster_type": "partner",
        "created_at": "2000-01-01T00:00:00Z",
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


class _Missing:
    """Sentinel for FakeTwitch's knobs: use the default fixture (None means "Twitch 404s")."""


_MISSING = _Missing()


class FakeTwitch:
    """Answers the token, Get Users (by id), Get Videos and Get Clips requests.

    A knob left as `_MISSING` serves the standard fixture; ``video=None`` makes Get Videos
    answer 404, ``clips=[]`` serves no clips and ``users=None`` makes Get Users 404.
    """

    def __init__(
        self,
        *,
        video: dict[str, object] | _Missing | None = _MISSING,
        clips: list[dict[str, object]] | _Missing = _MISSING,
        users: dict[str, object] | _Missing | None = _MISSING,
        videos_status: int = 200,
    ) -> None:
        self.video = video_record() if isinstance(video, _Missing) else video
        self.clips = (
            [clip_record(i, VOD_CREATED + timedelta(minutes=i)) for i in (1, 2)]
            if isinstance(clips, _Missing)
            else clips
        )
        self.users = user_record() if isinstance(users, _Missing) else users
        self.videos_status = videos_status
        self.paths: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.paths.append(request.url.path)
        if request.url.host == "id.twitch.tv":
            return httpx.Response(
                200,
                json={"access_token": "fake-token", "expires_in": 3600, "token_type": "bearer"},
            )
        if request.url.path == "/helix/users":
            if self.users is None:
                return httpx.Response(404, json={"error": "Not Found", "status": 404})
            return httpx.Response(200, json={"data": [self.users], "pagination": {}})
        if request.url.path == "/helix/videos":
            if self.videos_status != 200:
                return httpx.Response(
                    self.videos_status, json={"error": "Server Error", "status": self.videos_status}
                )
            if not self.video:
                return httpx.Response(404, json={"error": "Not Found", "status": 404})
            return httpx.Response(200, json={"data": [self.video], "pagination": {}})
        assert request.url.path == "/helix/clips"
        return httpx.Response(200, json={"data": self.clips, "pagination": {}})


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
        Path(args[args.index("--output") + 1]).write_bytes(self.payload)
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
        path.parent.mkdir(parents=True, exist_ok=True)
        import shutil

        shutil.copyfile(self.source, path)
        return DownloadedMedia(path, 3.0)


@pytest.fixture
def chat_binary(tmp_path: Path) -> Path:
    # shutil.which finds only executables with a PATHEXT extension on Windows.
    import sys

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
) -> IngestTools:
    return IngestTools(
        helix=helix_for(twitch or FakeTwitch()),
        salt=salt,
        chat_runner=chat or FakeChatTool(),
        chat_binary=chat_binary,
        downloader=downloader,
        clock=lambda: NOW,
    )


def warning_codes(result: AnalysisResult) -> list[str]:
    return [warning.code for warning in result.warnings]


# --- A full run ----------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_full_run_ranks_candidates_and_writes_the_result(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    data = tmp_path / "data"
    artifacts = tmp_path / "artifacts"
    caplog.set_level(logging.INFO)

    result = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=artifacts,
        tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.vod == VodSummary(
        video_id=VIDEO_ID,
        title="Synthetic test stream",
        broadcaster_id=BROADCASTER_ID,
        broadcaster_display_name="Streamer_000",  # Get Users by ID
        duration_s=3600.0,
        created_at=VOD_CREATED,
    )
    assert result.scorer == ScorerInfo(kind="heuristic", name="chat_loudness", run_id=None)
    assert result.n_viewer_clips_total == 2
    # The fake VOD mutes a segment; everything else arrived.
    assert warning_codes(result) == ["audio_partly_muted"]
    assert result.candidates, "the planted signals should produce candidates"
    assert [c.rank for c in result.candidates] == list(range(1, len(result.candidates) + 1))
    assert [rank_key(c) for c in result.candidates] == sorted(
        rank_key(c) for c in result.candidates
    )
    assert all(0 <= c.start_s < c.end_s <= 3600.0 for c in result.candidates)
    assert any(c.source == "viewer_clips" or c.source == "both" for c in result.candidates)
    # How long each stage took is logged.
    assert "analyze stage=ingest elapsed_s=" in caplog.text
    assert "analyze stage=scoring elapsed_s=" in caplog.text
    # The written JSON is the same result, and nothing partial is left behind.
    path = result_path(artifacts, VIDEO_ID)
    assert path.is_file()
    assert AnalysisResult.model_validate_json(path.read_text(encoding="utf-8")) == result
    assert not list(artifacts.rglob("*.part"))


def chat_bursts(bursts: dict[float, int]) -> bytes:
    """A TwitchDownloaderCLI replay of the fixture VOD: `count` messages, one every 0.1 s and
    each from another viewer, from each burst's offset in seconds."""
    root = json.loads((FIXTURES / "chat_replay.json").read_text(encoding="utf-8"))
    template = root["comments"][0]
    comments: list[dict[str, object]] = []
    for start_s, count in bursts.items():
        for i in range(count):
            n = len(comments) + 1
            comments.append(
                {
                    **template,
                    "_id": f"00000000-0000-4000-8000-{n:012d}",
                    "content_offset_seconds": start_s + i * 0.1,
                    "commenter": {
                        **template["commenter"],
                        "_id": f"{9400000000 + i}",
                        "name": f"viewer_{i:03d}",
                        "display_name": f"Viewer_{i:03d}",
                    },
                    "message": {
                        **template["message"],
                        "body": "LUL no way",
                        "fragments": [{"text": "LUL no way", "emoticon": None}],
                        "emoticons": [],
                    },
                }
            )
    return json.dumps({**root, "comments": comments}).encode("utf-8")


@pytest.mark.ffmpeg
def test_a_ranged_run_ranks_only_the_range_and_says_where_its_edges_are(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#265 end to end on the 1-hour VOD: candidates stay inside 10:00.5-30:00, a burst in the
    range's first or last 3 minutes is ranked lower with the "selected range" wording, and a
    viewer clip reaching into the range by less than a window is dropped quietly."""
    import logging

    caplog.set_level(logging.INFO)
    # Bursts before the range, at its start, in its middle and at its end.
    chat = FakeChatTool(chat_bursts({300.0: 60, 700.0: 60, 1200.0: 60, 1740.0: 60}))
    clips = [
        {**clip_record(1, VOD_CREATED), "vod_offset": 605},  # 575-605 s: the range's edge
        {**clip_record(2, VOD_CREATED), "vod_offset": 1215},  # 1185-1215 s: the middle burst
    ]
    twitch = FakeTwitch(clips=clips)

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, twitch=twitch, chat=chat, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
        range_start_s=600.5,
        range_end_s=1800.0,
    )

    assert result.analysis_range == AnalysisRange(start_s=600.5, end_s=1800.0)
    assert result.n_windows == 119  # 610-1800 s
    assert result.n_viewer_clips_total == 2  # whole-VOD, like the chat count
    # The mute at 120 s is outside the range, and so is the replay's chatless last half hour
    # (#240's check sees a gap from 30:00, which only touches the range).
    assert warning_codes(result) == []
    assert result.candidates
    assert all(600.5 <= c.start_s < c.end_s <= 1800.0 for c in result.candidates)

    def holding(offset_s: float) -> str:
        (candidate,) = [c for c in result.candidates if c.start_s <= offset_s < c.end_s]
        assert candidate.reason is not None
        return candidate.reason

    assert "ranked lower: near the start of the selected range" in holding(705.0)
    assert "ranked lower: near the end of the selected range" in holding(1745.0)
    assert "ranked lower" not in holding(1205.0)
    assert not any("of the stream" in (c.reason or "") for c in result.candidates)
    middle = next(c for c in result.candidates if c.start_s <= 1205.0 < c.end_s)
    assert middle.source == "both"
    assert middle.rank == 1
    # The edge clip can't become a candidate of its own, and isn't warned about.
    assert not [
        r
        for r in caplog.records
        if r.name == "autoclipper.models.candidates" and r.levelno >= logging.WARNING
    ]


def test_a_vod_with_zero_viewer_clips_is_not_a_warning(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"
    twitch = FakeTwitch(clips=[])

    result = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, twitch=twitch, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.n_viewer_clips_total == 0
    assert "viewer_clips_missing" not in warning_codes(result)
    assert result.candidates
    assert all(candidate.source == "discovered" for candidate in result.candidates)
    assert all(candidate.n_viewer_clips == 0 for candidate in result.candidates)
    # Nobody clipping the VOD yet isn't a D for every moment: the grade is unavailable, and
    # says why (the result's clip total reaches the explanations, #302).
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.viewer_clips.grade is None
        assert "Nobody has clipped this VOD yet" in candidate.grades.viewer_clips.note
    # The progress screen's counts (#188): every chat message read, every 10 s window scored.
    assert result.n_chat_messages == pl.read_parquet(chat_path(data, VIDEO_ID)).height > 0
    assert result.n_windows == 360  # a 3600 s VOD in 10 s windows
    # The timeline's activity (#213): 3600 s fits in 300 points at 20 s.
    activity = result.activity
    assert activity is not None
    assert activity.step_s == 20.0
    assert activity.chat is not None
    assert len(activity.chat) == 180
    assert activity.loudness is not None
    assert len(activity.loudness) == 180
    assert any(v is not None and v > 0 for v in activity.chat)


# --- Missing signals degrade the result (api-contract.md § 3.5) ---------------------------------


@pytest.mark.ffmpeg
def test_missing_chat_warns_and_degrades_the_scorer(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"

    result = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(audio_source),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert "chat_missing" in warning_codes(result)
    # A failed download is said plainly, by cause; the tool, the exception and its exit code
    # stay in the log (the final QA showed the raw "ChatDownloadError: ... exit code ...").
    (chat,) = [w for w in result.warnings if w.code == "chat_missing"]
    assert chat.message == (
        "The chat couldn't be downloaded from Twitch, so moments were ranked without it. "
        "Re-analyze to try again."
    )
    assert chat.reason == "download_failed"
    assert '"reason":"download_failed"' in chat.model_dump_json()
    # Each clip's Chat grade says the same: a failed download, not a VOD without a replay.
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.chat.grade is None
        assert candidate.grades.chat.note == (
            "The chat replay couldn't be downloaded, so the score leaves chat out"
        )
    assert result.scorer.name == "loudness"  # chat_loudness without chat
    assert result.scorer.kind == "heuristic"
    assert result.candidates
    assert result.activity is not None
    assert result.activity.chat is None  # missing, not zeros
    assert result.activity.loudness is not None


def test_a_full_drive_while_saving_the_details_is_insufficient_disk_space(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    def full(*_args: object) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(vod_module, "_write_vod", full)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert caught.value.code == "insufficient_disk_space"
    assert caught.value.message.startswith("Not enough disk space to save this video's details.")


@contextlib.contextmanager
def held_open(path: Path) -> Iterator[Callable[[], None]]:
    """`path` open in "another program" that lets nobody else read it; yields its close."""
    assert sys.platform == "win32"
    import _winapi

    handle = _winapi.CreateFile(str(path), _winapi.GENERIC_READ, 0, 0, _winapi.OPEN_EXISTING, 0, 0)
    closed = False

    def let_go() -> None:
        nonlocal closed
        if not closed:
            closed = True
            _winapi.CloseHandle(handle)

    try:
        yield let_go
    finally:
        let_go()


@pytest.mark.ffmpeg
@pytest.mark.skipif(sys.platform != "win32", reason="Windows file locking")
@pytest.mark.parametrize("brief", [True, False], ids=["for-a-moment", "all-along"])
def test_a_chat_file_another_program_has_open_does_not_stop_the_analysis(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
    brief: bool,
) -> None:
    data = tmp_path / "data"

    def analyze() -> AnalysisResult:
        return analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    first = analyze()
    with held_open(chat_path(data, VIDEO_ID)) as let_go:
        real_read = Path.read_bytes
        refusals: list[Path] = []

        def read(self: Path) -> bytes:
            try:
                return real_read(self)
            except PermissionError:
                refusals.append(self)
                if brief:  # let go as soon as a read was refused, so nothing depends on timing
                    let_go()
                raise

        monkeypatch.setattr(Path, "read_bytes", read)
        locked = analyze()

    assert refusals
    if brief:
        assert locked.n_chat_messages == first.n_chat_messages
        assert "chat_missing" not in warning_codes(locked)
        return
    (warning,) = [w for w in locked.warnings if w.code == "chat_missing"]
    assert warning.reason == "download_failed"
    assert locked.n_chat_messages is None
    assert locked.candidates
    # The chat isn't lost: the next analysis reads the same file.
    assert read_catalog(data)[("chat", VIDEO_ID)].status == "ok"
    assert analyze().n_chat_messages == first.n_chat_messages


def test_missing_audio_warns_and_degrades_the_scorer(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, downloader=FakeDownloader(None, RuntimeError("offline"))),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert "audio_missing" in warning_codes(result)
    (audio,) = [w for w in result.warnings if w.code == "audio_missing"]
    assert audio.reason == "download_failed"
    assert "RuntimeError" not in audio.message
    assert "offline" not in audio.message
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.audio.grade is None
        assert candidate.grades.audio.note == (
            "The audio couldn't be downloaded, so the score leaves audio out"
        )
    assert result.scorer.name == "chat_spike"  # chat_loudness without audio
    assert result.candidates
    assert result.n_chat_messages is not None
    assert result.n_windows == 360
    assert result.activity is not None
    assert result.activity.loudness is None
    assert result.activity.chat is not None


def test_without_any_signal_viewer_clips_rank_alone(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert warning_codes(result) == ["chat_missing", "audio_missing", "audio_partly_muted"]
    assert result.scorer == ScorerInfo(kind="heuristic", name="no_signals", run_id=None)
    assert result.n_viewer_clips_total == 2
    assert [candidate.source for candidate in result.candidates] == ["viewer_clips"] * 2
    assert all(candidate.score == 0.0 for candidate in result.candidates)
    # No chat was read and no window was scored, so the counts are unknown, not zero.
    assert result.n_chat_messages is None
    assert result.n_windows is None
    assert result.activity is None


def test_a_disk_space_failure_during_ingest_is_insufficient_disk_space(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.disk_space import InsufficientDiskSpaceError

    def no_space(*_args: object, **_kwargs: object) -> object:
        raise InsufficientDiskSpaceError(
            what="download the chat replay",
            needed_bytes=320_000_000,
            free_bytes=10_000_000,
        )

    monkeypatch.setattr(analyze_module, "ingest_vod", no_space)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert caught.value.code == "insufficient_disk_space"
    assert caught.value.message == (
        "Not enough disk space to download the chat replay. It needs about 0.3 GB and "
        "0.0 GB is free. Free some space and try again."
    )


def test_nothing_to_rank_after_transient_failures_is_upstream_unavailable(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(clips=[]),
                chat=FakeChatTool(returncode=1),
                downloader=FakeDownloader(None, RuntimeError("offline")),
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert "trying again later may work" in excinfo.value.message


def test_the_no_usable_signals_precedence() -> None:
    """§ 3.5 step 3: only a transient failure makes a rankless result upstream_unavailable."""
    from autoclipper.analyze import _nothing_to_rank

    def entry(status: Status) -> CatalogEntry:
        return CatalogEntry(
            "chat", VIDEO_ID, status, "tool", "1", NOW, None if status == "ok" else "x"
        )

    gone = {
        ("chat", VIDEO_ID): entry("unavailable"),
        ("audio", VIDEO_ID): entry("unavailable"),
        ("clips", VIDEO_ID): entry("ok"),
    }
    assert _nothing_to_rank(gone, VIDEO_ID).code == "no_usable_signals"

    failed = {**gone, ("audio", VIDEO_ID): entry("failed")}
    assert _nothing_to_rank(failed, VIDEO_ID).code == "upstream_unavailable"

    # A chosen scorer: only an input it needs decides whether a retry can help. Audio failing
    # doesn't bring chat back, so chat_spike is out of options for good.
    scorer = _nothing_to_rank(
        failed,
        VIDEO_ID,
        scorer_reason="the chat_spike scorer can't score this VOD",
        needed=("chat",),
    )
    assert scorer.code == "no_usable_signals"
    assert "chat_spike" in scorer.message
    retriable = _nothing_to_rank(
        failed,
        VIDEO_ID,
        scorer_reason="the loudness scorer can't score this VOD",
        needed=("audio",),
    )
    assert retriable.code == "upstream_unavailable"
    assert "loudness" in retriable.message


def test_which_steps_a_scorer_needs() -> None:
    """The retry advice depends on the scorer's own inputs, not on every step."""
    from autoclipper.analyze import _needed_steps
    from autoclipper.models.baselines import ChatLoudness, ChatSpike, Loudness, RandomScorer

    assert _needed_steps(ChatSpike()) == ("chat",)
    assert _needed_steps(Loudness()) == ("audio",)
    assert _needed_steps(ChatLoudness()) == ("audio", "chat")
    assert _needed_steps(RandomScorer(seed=1)) == ()


def test_a_named_scorer_without_its_signal_fails_with_the_precedence_codes(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """A named single-signal scorer doesn't degrade; its failure carries § 3.5's code:
    upstream when its input failed transiently, so a retry may help."""
    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                chat=FakeChatTool(returncode=1),  # chat failed: a retry may fix it
                downloader=FakeDownloader(audio_source),
            ),
            lexicon=lexicon,
            baseline="chat_spike",
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert "chat_spike" in excinfo.value.message
    assert "trying again later may work" in excinfo.value.message


def test_the_random_scorer_cannot_rank_an_inputless_vod(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """No chat, no audio, no viewer clips: nothing to rank for any scorer, random included."""
    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(clips=[]),
                chat=FakeChatTool(returncode=1),
                downloader=FakeDownloader(None, RuntimeError("offline")),
            ),
            lexicon=lexicon,
            baseline="random",
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "upstream_unavailable"


def test_moments_only_results_respect_the_candidate_limit(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """More moments than the contract's 200 candidates: the first 200 in stream order."""
    from autoclipper.analysis import MAX_CANDIDATES

    many_clips = [
        {
            "id": f"ManyClip{i:03d}",
            "broadcaster_id": BROADCASTER_ID,
            "creator_id": f"{9400000000 + i}",
            "video_id": VIDEO_ID,
            "game_id": "509658",
            "language": "en",
            "title": f"clip {i}",
            "view_count": 1,
            "created_at": (VOD_CREATED + timedelta(minutes=i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "duration": 1.0,
            "vod_offset": 15.0 * i,
            "is_featured": False,
        }
        for i in range(MAX_CANDIDATES + 20)
    ]
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(clips=many_clips),
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.scorer.name == "no_signals"
    assert len(result.candidates) == MAX_CANDIDATES
    assert [candidate.rank for candidate in result.candidates] == list(range(1, MAX_CANDIDATES + 1))


def test_viewer_clip_candidates_cover_the_stretch_each_clip_ends_at(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """Helix's vod_offset is a clip's end (#126): 100 s / 30 s is [70, 100], 10 s / 30 s [0, 10]."""
    records = [clip_record(1, VOD_CREATED), clip_record(2, VOD_CREATED)]
    records[0]["vod_offset"], records[1]["vod_offset"] = 100, 10
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(clips=records),
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.scorer.name == "no_signals"
    assert [(c.start_s, c.end_s, c.source) for c in result.candidates] == [
        (0.0, 10.0, "viewer_clips"),
        (70.0, 100.0, "viewer_clips"),
    ]


# --- The VOD itself (§ 3.5 step 1) ----------------------------------------------------------------


def test_a_video_that_is_not_a_past_broadcast_is_rejected(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=video_record(type_="highlight")),
                downloader=FakeDownloader(None, RuntimeError("offline")),
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "vod_unsupported"
    assert "highlight" in excinfo.value.message


def test_a_vod_twitch_does_not_have_is_unavailable(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"
    chat = FakeChatTool()
    downloader = FakeDownloader(None, AssertionError("must not download"))
    stages: list[str] = []
    seen_warnings: list[tuple[str, ...]] = []

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=None),
                chat=chat,
                downloader=downloader,
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
            on_stage=stages.append,
            on_warnings=lambda ws: seen_warnings.append(tuple(w.code for w in ws)),
        )

    assert excinfo.value.code == "vod_unavailable"
    assert "--video" not in excinfo.value.message
    assert stages == ["resolving_vod"]
    assert seen_warnings == []
    assert (chat.calls, downloader.calls) == (0, 0)
    assert set(read_catalog(data)) == {("vod_meta", VIDEO_ID)}

    # A second run hits the cached unavailable metadata entry and still fails at resolving_vod.
    stages.clear()
    with pytest.raises(AnalyzeError) as cached:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=None),
                chat=chat,
                downloader=downloader,
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
            on_stage=stages.append,
            on_warnings=lambda ws: seen_warnings.append(tuple(w.code for w in ws)),
        )

    assert cached.value.code == "vod_unavailable"
    assert "--video" not in cached.value.message
    assert stages == ["resolving_vod"]
    assert seen_warnings == []
    assert (chat.calls, downloader.calls) == (0, 0)


def test_expired_vod_ingested_earlier_still_fails_at_resolving_vod(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """Even if standalone ingest already marked all steps unavailable, analyze stops at
    resolving_vod instead of advancing to downloading_audio and advising --video."""
    from autoclipper.ingest.vod import ingest_vod

    data = tmp_path / "data"
    downloader = FakeDownloader(None, AssertionError("must not download"))
    ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(chat_binary, twitch=FakeTwitch(video=None), downloader=downloader),
    )
    stages: list[str] = []
    seen_warnings: list[tuple[str, ...]] = []

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary, twitch=FakeTwitch(video=None), downloader=downloader),
            lexicon=lexicon,
            clock=lambda: NOW,
            on_stage=stages.append,
            on_warnings=lambda ws: seen_warnings.append(tuple(w.code for w in ws)),
        )

    assert excinfo.value.code == "vod_unavailable"
    assert "--video" not in excinfo.value.message
    assert stages == ["resolving_vod"]
    assert seen_warnings == []


def test_missing_helix_credentials_stop_before_downloads(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """Uncached VOD with no Helix credentials fails at resolving_vod without downloading chat or
    audio."""
    data = tmp_path / "data"
    raw_chat = data / "raw" / "chat" / f"{VIDEO_ID}.json"
    raw_chat.parent.mkdir(parents=True)
    raw_chat.write_text('{"commenter": "user_001"}', encoding="utf-8")
    chat = FakeChatTool()
    downloader = FakeDownloader(None, AssertionError("must not download"))
    stages: list[str] = []
    seen_warnings: list[tuple[str, ...]] = []

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=IngestTools(
                helix=None,
                salt=SALT,
                chat_runner=chat,
                chat_binary=chat_binary,
                downloader=downloader,
                clock=lambda: NOW,
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
            on_stage=stages.append,
            on_warnings=lambda ws: seen_warnings.append(tuple(w.code for w in ws)),
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert "metadata" in excinfo.value.message
    assert stages == ["resolving_vod"]
    assert seen_warnings == []
    assert (chat.calls, downloader.calls) == (0, 0)
    assert set(read_catalog(data)) == {("vod_meta", VIDEO_ID)}
    assert not raw_chat.exists()


def test_media_twitch_refuses_is_vod_unavailable_without_a_user_file(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """§ 3.5: a VOD that isn't publicly viewable (deleted, expired or subscriber-only) is
    vod_unavailable, not a chat-only result nobody could ever preview or export."""
    from autoclipper.ingest.media import VodAccessRestrictedError

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                downloader=FakeDownloader(
                    None, VodAccessRestrictedError(VIDEO_ID, "subscriber-only")
                ),
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "vod_unavailable"
    assert "subscriber-only" in excinfo.value.message
    assert "--video" in excinfo.value.message


def test_metadata_that_keeps_failing_is_upstream_unavailable(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"
    chat = FakeChatTool()
    downloader = FakeDownloader(None, AssertionError("must not download"))
    stages: list[str] = []
    seen_warnings: list[tuple[str, ...]] = []

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(videos_status=500),
                chat=chat,
                downloader=downloader,
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
            on_stage=stages.append,
            on_warnings=lambda ws: seen_warnings.append(tuple(w.code for w in ws)),
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert "metadata" in excinfo.value.message
    assert stages == ["resolving_vod"]
    assert seen_warnings == []
    assert (chat.calls, downloader.calls) == (0, 0)
    assert set(read_catalog(data)) == {("vod_meta", VIDEO_ID)}


def test_a_local_video_of_another_length_is_video_mismatch(
    tmp_path: Path,
    chat_binary: Path,
    make_test_media: Callable[..., Path],
    lexicon: Lexicon,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    other_vod = make_test_media("other.mp4", duration_s=60.0)
    caplog.set_level(logging.WARNING)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary, downloader=FakeDownloader(None, RuntimeError("x"))),
            lexicon=lexicon,
            video_file=other_vod,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "video_mismatch"
    assert "is 60.0 s long but the VOD is 3600.0 s" in excinfo.value.message
    # API-facing message stays free of local filesystem paths; CLI/detail and logs retain them.
    assert str(other_vod) not in excinfo.value.message
    assert other_vod.name not in excinfo.value.message
    assert str(other_vod) in str(excinfo.value)
    assert str(other_vod) in caplog.text


@pytest.mark.ffmpeg
def test_an_unreadable_snapshot_is_taken_again(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A damaged clip snapshot (bad manifest or bad Parquet) is taken again by the next run, so
    re-analyzing brings the viewer clips back. If it still can't be read when the analysis
    reads it, that is a plain warning, not a crash, and it names no folder."""
    data = tmp_path / "data"

    def run() -> AnalysisResult:
        return analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    first = run()
    (manifest,) = (tmp_path / "data" / "processed" / "clips").glob(f"{VIDEO_ID}-*.json")
    (parquet,) = (tmp_path / "data" / "processed" / "clips").glob(f"{VIDEO_ID}-*.parquet")

    for damaged in (manifest, parquet):
        damaged.write_bytes(b"corrupt file, not the format it claims" * 8)

        result = run()

        assert "viewer_clips_missing" not in warning_codes(result)
        assert result.n_viewer_clips_total == first.n_viewer_clips_total

    import autoclipper.analyze as analyze_module

    monkeypatch.setattr(analyze_module, "_read_snapshot", lambda *_: None)
    result = run()

    (warning,) = [w for w in result.warnings if w.code == "viewer_clips_missing"]
    assert warning.message == (
        "This VOD's saved viewer clips couldn't be read, so no moment comes from them. "
        "Re-analyze to fetch them again."
    )
    assert "processed" not in warning.message
    assert result.n_viewer_clips_total is None
    assert all(candidate.source == "discovered" for candidate in result.candidates)
    # The clips couldn't be read, which the Viewer clips grade says (#302).
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.viewer_clips.grade is None
        assert "couldn't be fetched" in candidate.grades.viewer_clips.note


@pytest.mark.ffmpeg
def test_a_rejected_local_video_is_refused_before_any_download(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    """A --video file outside the contract's 2 s: the run stops at resolving_vod, before
    chat or audio is fetched, so no catalog row or file of theirs is left behind."""
    data = tmp_path / "data"
    sixty_three = make_test_media("sixty-three.mp4", duration_s=63.0)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
                downloader=FakeDownloader(None, AssertionError("never reached")),
            ),
            lexicon=lexicon,
            video_file=sixty_three,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "video_mismatch"
    catalog = read_catalog(data)
    assert set(catalog) == {("vod_meta", VIDEO_ID)}  # nothing else was fetched
    assert not list(data.rglob("*.wav"))


@pytest.mark.ffmpeg
def test_a_rejected_video_keeps_earlier_valid_audio(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    """A wrong --video file leaves earlier runs' work untouched: the rejection happens at
    resolving_vod, so the cached audio of a correct earlier file survives."""
    data = tmp_path / "data"
    sixty = make_test_media("sixty.mp4", duration_s=60.0)
    sixty_three = make_test_media("sixty-three.mp4", duration_s=63.0)
    sixty_vod = tools(
        chat_binary,
        twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
        downloader=FakeDownloader(None, AssertionError("not used")),
    )

    first = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=sixty_vod,
        lexicon=lexicon,
        video_file=sixty,
        clock=lambda: NOW,
    )
    assert first.candidates  # the correct file analyzed fine

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=sixty_vod,
            lexicon=lexicon,
            video_file=sixty_three,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "video_mismatch"
    assert normalized_audio_path(data, VIDEO_ID).is_file()  # the earlier audio survives
    audio = read_catalog(data)[("audio", VIDEO_ID)]
    assert audio.status == "ok"


def test_a_local_video_the_probe_cannot_read_is_invalid(
    tmp_path: Path,
    chat_binary: Path,
    lexicon: Lexicon,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    not_a_video = tmp_path / "not-a-video.mp4"
    not_a_video.write_bytes(b"definitely not an mp4")
    caplog.set_level(logging.WARNING)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(chat_binary, downloader=FakeDownloader(None, RuntimeError("x"))),
            lexicon=lexicon,
            video_file=not_a_video,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "invalid_video_path"
    assert str(not_a_video) not in excinfo.value.message
    assert str(not_a_video) in str(excinfo.value)
    assert str(not_a_video) in caplog.text


def test_a_matching_local_video_is_used_for_audio(
    tmp_path: Path, chat_binary: Path, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    """--video with the VOD's length: its audio is converted instead of downloaded."""
    whole_vod = make_test_media("whole.mp4", duration_s=60.0)

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
            downloader=FakeDownloader(None, AssertionError("not used")),
        ),
        lexicon=lexicon,
        video_file=whole_vod,
        clock=lambda: NOW,
    )

    assert result.candidates
    assert warning_codes(result) == ["audio_partly_muted"]


@pytest.mark.ffmpeg
def test_a_supplied_video_without_audio_is_not_called_a_failed_download(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """Nothing is downloaded for a supplied file, so neither the warning nor a clip's Audio
    grade may say a download failed."""
    silent = tmp_path / "silent.mp4"
    run_command(
        ffmpeg_command(
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=black:size=160x90:rate=5:duration=60",
            "-an",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            silent,
        ),
        timeout_s=60,
    )

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
            downloader=FakeDownloader(None, AssertionError("not used")),
        ),
        lexicon=lexicon,
        video_file=silent,
        clock=lambda: NOW,
    )

    (audio,) = [w for w in result.warnings if w.code == "audio_missing"]
    assert audio.reason is None
    assert "supplied video file" in audio.message
    assert result.candidates
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.audio.grade is None
        assert candidate.grades.audio.note == (
            "No audio was available for this VOD, so the score leaves audio out"
        )


@pytest.mark.ffmpeg
def test_switching_to_local_video_replaces_cached_audio_for_ranking(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """Analyzing from Twitch and then re-analyzing with a same-length local --video that has
    different audio re-normalizes the WAV so loudness ranking uses the local file's audio."""
    duration_s = 60.0
    twitch_audio = tmp_path / "twitch.m4a"
    local_video = tmp_path / "local.mp4"

    # Loud burst at 10-15 s in Twitch audio; loud burst at 45-50 s in the local video.
    run_command(
        ffmpeg_command(
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={duration_s:g}",
            "-af",
            "volume='if(between(t,10,15),1.0,0.02)':eval=frame",
            "-c:a",
            "aac",
            twitch_audio,
        ),
        timeout_s=60,
    )
    run_command(
        ffmpeg_command(
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=black:size=160x90:rate=5:duration={duration_s:g}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={duration_s:g}",
            "-af",
            "volume='if(between(t,45,50),1.0,0.02)':eval=frame",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-c:a",
            "aac",
            local_video,
        ),
        timeout_s=60,
    )

    class FullLengthDownloader(FakeDownloader):
        def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
            res = super().__call__(request)
            return DownloadedMedia(res.path, duration_s)

    data = tmp_path / "data"
    artifacts = tmp_path / "artifacts"
    one_minute = FakeTwitch(video=video_record(duration="0h1m0s"), clips=[])

    first = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=artifacts,
        tools=tools(chat_binary, twitch=one_minute, downloader=FullLengthDownloader(twitch_audio)),
        lexicon=lexicon,
        baseline="loudness",
        clock=lambda: NOW,
    )
    second = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=artifacts,
        tools=tools(
            chat_binary,
            twitch=one_minute,
            downloader=FakeDownloader(None, AssertionError("not used")),
        ),
        lexicon=lexicon,
        video_file=local_video,
        baseline="loudness",
        clock=lambda: NOW,
    )

    assert first.candidates
    assert second.candidates
    first_top = first.candidates[0]
    second_top = second.candidates[0]
    assert first_top.start_s <= 15.0 <= first_top.end_s
    assert second_top.start_s <= 45.0 <= second_top.end_s
    assert (first_top.start_s, first_top.end_s) != (second_top.start_s, second_top.end_s)


def _reset_video_source(tmp_path: Path, *, part_s: float = 15.0) -> Path:
    """Two MPEG-TS parts joined byte for byte whose timestamps restart halfway (#95)."""
    first = tmp_path / "part0.ts"
    second = tmp_path / "part1.ts"
    for path, color, tone in ((first, "black", 440), (second, "white", 880)):
        run_command(
            ffmpeg_command(
                "-y",
                *("-f", "lavfi", "-i", f"color={color}:size=320x180:rate=10:duration={part_s:g}"),
                *(
                    "-f",
                    "lavfi",
                    "-i",
                    f"sine=frequency={tone}:sample_rate=48000:duration={part_s:g}",
                ),
                *("-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-c:a", "aac"),
                *("-output_ts_offset", "0", "-f", "mpegts", path),
            ),
            timeout_s=60,
        )
    source = tmp_path / "reset.ts"
    source.write_bytes(first.read_bytes() + second.read_bytes())
    return source


@pytest.mark.ffmpeg
def test_a_local_video_whose_timestamps_restart_passes_video_mismatch(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """A whole-VOD file whose timestamps restart passes video_mismatch via the analysis
    timeline, while a genuinely wrong length still fails (#95)."""
    reset_vod = _reset_video_source(tmp_path, part_s=15.0)
    assert probe(reset_vod).duration_s < 20.0  # ffprobe sees only the first span

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data-ok",
        artifacts_dir=tmp_path / "artifacts-ok",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(video=video_record(duration="0h0m30s")),
            downloader=FakeDownloader(None, AssertionError("not used")),
        ),
        lexicon=lexicon,
        video_file=reset_vod,
        clock=lambda: NOW,
    )

    assert result.candidates
    assert probe(normalized_audio_path(tmp_path / "data-ok", VIDEO_ID)).duration_s == pytest.approx(
        30.0, abs=0.5
    )

    # A genuinely shorter file (30 s on the analysis timeline vs a 60 s VOD) still fails.
    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data-bad",
            artifacts_dir=tmp_path / "artifacts-bad",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
                downloader=FakeDownloader(None, AssertionError("not used")),
            ),
            lexicon=lexicon,
            video_file=reset_vod,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "video_mismatch"
    assert "but the VOD is 60.0 s" in excinfo.value.message


@pytest.mark.ffmpeg
def test_corrected_duration_is_skipped_when_ffprobe_matches(
    tmp_path: Path,
    chat_binary: Path,
    make_test_media: Callable[..., Path],
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The full-file timeline re-read only runs when the cheap ffprobe duration disagrees (#95)."""
    whole_vod = make_test_media("whole.mp4", duration_s=60.0)

    def should_not_run(*args: object, **kwargs: object) -> float:
        raise AssertionError("corrected_duration_s should not run when ffprobe agrees")

    monkeypatch.setattr("autoclipper.analyze.corrected_duration_s", should_not_run)

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(video=video_record(duration="0h1m0s")),
            downloader=FakeDownloader(None, AssertionError("not used")),
        ),
        lexicon=lexicon,
        video_file=whole_vod,
        clock=lambda: NOW,
    )

    assert result.candidates


def test_a_broadcaster_that_cannot_be_fetched_falls_back_to_the_id(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            twitch=FakeTwitch(users=None),  # Get Users answers 404
            downloader=FakeDownloader(audio_source),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.vod.broadcaster_display_name == BROADCASTER_ID


@pytest.mark.ffmpeg
def test_analyze_persists_broadcaster_login_and_reuses_it_without_helix(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """Analysis retains the canonical login from its single Get Users call in broadcasters.parquet
    even when display_name differs beyond case, and reuses the cached display name offline."""
    from autoclipper.ingest.vod import read_broadcaster

    data = tmp_path / "data"
    twitch = FakeTwitch(
        users={
            "id": BROADCASTER_ID,
            "login": "caseoh_",
            "display_name": "CaseOh",
            "broadcaster_type": "partner",
            "created_at": "2000-01-01T00:00:00Z",
        }
    )

    first = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, twitch=twitch, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert first.vod.broadcaster_display_name == "CaseOh"
    assert twitch.paths.count("/helix/users") == 1
    saved = read_broadcaster(data, BROADCASTER_ID)
    assert saved is not None
    assert saved.login == "caseoh_"
    assert saved.display_name == "CaseOh"

    # Re-analyzing the cached VOD without Helix credentials reuses the cached display name.
    second = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=IngestTools(clock=lambda: NOW),
        lexicon=lexicon,
        clock=lambda: NOW,
    )
    assert second.vod.broadcaster_display_name == "CaseOh"


@pytest.mark.ffmpeg
def test_broadcaster_cache_write_failure_does_not_fail_analysis(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    def fail_write(*_args: object, **_kwargs: object) -> None:
        raise OSError("read-only data dir")

    monkeypatch.setattr("autoclipper.analyze.write_broadcaster", fail_write)
    caplog.set_level(logging.WARNING)

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.vod.broadcaster_display_name == "Streamer_000"
    assert "broadcaster cache write failed" in caplog.text


# --- The synthetic dataset, post-ingest stages end to end ----------------------------------------


def test_analyze_the_synthetic_dataset_end_to_end(tmp_path: Path, lexicon: Lexicon) -> None:
    """The synthetic dataset is an ingested data dir (its catalog says every step ok), so
    analyze reads it without any network: features, scoring and candidates for real."""
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _adapt_clip_snapshot(root, video_id)

    result = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "artifacts",
        tools=IngestTools(),  # every step is done; no client is ever called
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.scorer == ScorerInfo(kind="heuristic", name="chat_loudness", run_id=None)
    assert result.vod.video_id == video_id
    assert result.vod.duration_s == float(vods["duration_s"][0])
    clips = pl.read_parquet(root / "processed" / "clips" / f"{video_id}-20261010T120000Z.parquet")
    with_offsets = clips.filter(pl.col("vod_offset_s").is_not_null())["clip_id"].n_unique()
    assert result.n_viewer_clips_total == with_offsets
    assert result.candidates, "the planted highlights should rank"
    assert all(c.title and c.reason for c in result.candidates)
    assert "chat_missing" not in warning_codes(result)
    assert "audio_missing" not in warning_codes(result)
    assert (
        AnalysisResult.model_validate_json(
            result_path(tmp_path / "artifacts", video_id).read_text(encoding="utf-8")
        )
        == result
    )


def test_analyze_explanations_preserve_candidate_order_and_scores(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Attaching deterministic explanations never reorders, drops or rescores candidates."""
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _adapt_clip_snapshot(root, video_id)

    with_explanations = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "artifacts-explained",
        tools=IngestTools(),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    monkeypatch.setattr(
        "autoclipper.analyze.explain_candidates",
        lambda candidates, **_kwargs: list(candidates),
    )
    without_explanations = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "artifacts-raw",
        tools=IngestTools(),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert len(with_explanations.candidates) == len(without_explanations.candidates)
    assert with_explanations.candidates
    for explained, raw in zip(
        with_explanations.candidates, without_explanations.candidates, strict=True
    ):
        assert explained.candidate_id == raw.candidate_id
        assert explained.rank == raw.rank
        assert explained.score == raw.score
        assert explained.start_s == raw.start_s
        assert explained.end_s == raw.end_s
        assert explained.source == raw.source
        assert explained.n_viewer_clips == raw.n_viewer_clips
        assert explained.top_signals == raw.top_signals
        assert explained.title is not None
        assert explained.reason is not None
        assert raw.title is None
        assert raw.reason is None


def test_analyze_writes_window_scores_for_whole_and_ranged_runs(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    """`analyze_vod` records the exact rule-adjusted 10 s rank scores, smoothed curve, raw/kept
    peaks and candidate peak indices inside the ranked span (#354)."""
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _adapt_clip_snapshot(root, video_id)

    whole = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "artifacts-whole",
        tools=IngestTools(),
        lexicon=lexicon,
        clock=lambda: NOW,
    )
    assert whole.window_scores is not None
    ws = whole.window_scores
    assert ws.start_s == 0.0
    assert ws.window_s == 10.0
    assert ws.stride_s == 10.0
    assert len(ws.scores) == whole.n_windows
    assert len(ws.smoothed) == len(ws.scores)
    assert ws.rules_applied is True
    assert set(ws.kept_peak_indices) <= set(ws.peak_indices)
    by_id = {cp.candidate_id: cp.window_index for cp in ws.candidate_peaks}
    assert set(by_id) == {c.candidate_id for c in whole.candidates}
    for cand in whole.candidates:
        assert ws.scores[by_id[cand.candidate_id]] == cand.score
    assert whole.viewer_moments is not None
    assert len(whole.viewer_moments) > 0

    # Non-grid range [13, 78): only the 5 wholly contained VOD-aligned windows [20, 70) are scored,
    # while `viewer_moments` stays whole-VOD (matching `activity` and `n_viewer_clips_total`).
    ranged = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "artifacts-ranged",
        tools=IngestTools(),
        lexicon=lexicon,
        range_start_s=13.0,
        range_end_s=78.0,
        clock=lambda: NOW,
    )
    assert ranged.n_windows == 5
    assert ranged.window_scores is not None
    assert ranged.window_scores.start_s == 20.0
    assert len(ranged.window_scores.scores) == 5
    assert ranged.viewer_moments == whole.viewer_moments


def test_analyze_saves_the_numbers_each_window_score_is_made_from(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    """The walkthrough fields rebuild every saved score exactly (#354): each z from its value
    and the VOD's mean and spread, the scorer's sum, then the rules' factor above the median."""
    from autoclipper.models.ranking_rules import RankingRules

    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _adapt_clip_snapshot(root, video_id)

    for range_start_s, range_end_s in ((None, None), (13.0, 78.0)):
        result = analyze_vod(
            video_id,
            data_dir=root,
            artifacts_dir=tmp_path / f"artifacts-{range_start_s}",
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: NOW,
            # Short edges, so the synthetic stream's first and last 30 s are its start and end.
            ranking_rules=RankingRules(intro_s=30.0, outro_s=30.0),
            range_start_s=range_start_s,
            range_end_s=range_end_s,
        )
        assert result.scorer.name == "chat_loudness"
        ws = result.window_scores
        assert ws is not None
        assert ws.signals is not None
        assert ws.base_scores is not None
        assert ws.rules_median is not None
        sig = ws.signals
        assert sig.chat_rate is not None
        assert sig.chat_z is not None
        assert sig.loudness is not None
        assert sig.loudness_z is not None
        assert sig.chat_std is not None
        assert sig.loudness_std is not None
        assert sig.chat_mean is not None
        assert sig.loudness_mean is not None
        n = len(ws.scores)
        for i in range(n):
            chat_z, loud_z = sig.chat_z[i], sig.loudness_z[i]
            rate, loud = sig.chat_rate[i], sig.loudness[i]
            if chat_z is not None and sig.chat_std >= 1e-9:
                assert rate is not None
                assert (rate - sig.chat_mean) / sig.chat_std == pytest.approx(chat_z, abs=1e-9)
            if loud_z is not None:
                assert loud is not None
                assert (loud - sig.loudness_mean) / sig.loudness_std == pytest.approx(
                    loud_z, abs=1e-9
                )
            assert (chat_z or 0.0) + (loud_z or 0.0) == pytest.approx(ws.base_scores[i], abs=1e-9)
        adjusted = {a.window_index: a for a in ws.rule_adjustments or ()}
        clipped = ws.clip_points or (0.0,) * n
        for i in range(n):
            base = ws.base_scores[i]
            if i in adjusted:
                a = adjusted[i]
                assert a.flags
                assert 0 <= a.factor < 1
                expected = ws.rules_median + a.factor * (base - ws.rules_median)
            else:
                expected = base
            assert ws.scores[i] == pytest.approx(expected + clipped[i], abs=1e-9)
        if range_start_s is None:
            assert any("stream_start" in a.flags for a in adjusted.values())
            assert any(clipped)
        # The saved result round-trips through the contract's model.
        again = type(result).model_validate_json(result.model_dump_json())
        assert again.window_scores == ws


def test_analyze_omits_window_scores_for_no_signals_viewer_clip_fallback(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    """When neither chat nor audio arrives, viewer clips rank alone and window_scores is omitted."""
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(None, RuntimeError("no audio")),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
    )
    assert result.scorer.name == "no_signals"
    assert result.n_windows is None
    assert result.window_scores is None
    assert result.candidates


def _silence_wav_start(path: Path, seconds: float) -> None:
    """Overwrite the first `seconds` of a 16-bit PCM WAV with digital silence."""
    import wave

    with wave.open(str(path), "rb") as source:
        params = source.getparams()
        frames = source.readframes(params.nframes)
    n_bytes = min(
        len(frames), int(seconds * params.framerate) * params.sampwidth * params.nchannels
    )
    with wave.open(str(path), "wb") as target:
        target.setparams(params)
        target.writeframes(bytes(n_bytes) + frames[n_bytes:])


def test_the_default_ranking_down_weights_a_silent_stream_start_and_says_so(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    """#192: with the first two minutes of audio silent, the default ranking lowers that stretch,
    warns `audio_partly_silent` and states the rule in each lowered candidate's reason; a named
    baseline ranks with the plain sum, and disabled rules change nothing."""
    from autoclipper.ingest.media import normalized_audio_path
    from autoclipper.models.ranking_rules import RankingRules

    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    _adapt_clip_snapshot(root, video_id)
    # No viewer clips, so the rules are the only thing that can change a score.
    _set_clips(root, video_id, _clips_of(root, video_id).clear())
    _silence_wav_start(normalized_audio_path(root, video_id), 120.0)

    def run(name: str, **kwargs: object) -> AnalysisResult:
        return analyze_vod(
            video_id,
            data_dir=root,
            artifacts_dir=tmp_path / name,
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: NOW,
            **kwargs,  # type: ignore[arg-type]
        )

    ruled = run("default")
    plain = run("off", ranking_rules=RankingRules(enabled=False))
    named = run("named", baseline="chat_spike")

    warnings = {w.code: w.message for w in ruled.warnings}
    assert "audio_partly_silent" in warnings
    assert "ranked lower" in warnings["audio_partly_silent"]
    assert "ranked lower" not in {w.code: w.message for w in plain.warnings}["audio_partly_silent"]
    lowered = [c for c in ruled.candidates if c.reason and "ranked lower" in c.reason]
    assert lowered, "something in the silent stream start should have ranked lower"
    # The synthetic VOD (a few minutes) is shorter than intro_s + outro_s: only silence applies.
    assert ruled.vod.duration_s <= RankingRules().intro_s + RankingRules().outro_s
    assert all(c.reason and c.reason.endswith("the VOD's audio is silent here") for c in lowered)
    assert all(c.start_s < 120.0 for c in lowered)
    assert all(any(d.kind == "ranking_rule" for d in c.signal_details) for c in lowered), (
        "the why-breakdown must carry the rule too"
    )
    for result in (plain, named):
        assert not any(c.reason and "ranked lower" in c.reason for c in result.candidates)
    # Candidates clear of the silent stretch keep their scores.
    audible = {(c.start_s, c.end_s): c.score for c in plain.candidates if c.start_s >= 130.0}
    kept = {
        (c.start_s, c.end_s): c.score for c in ruled.candidates if (c.start_s, c.end_s) in audible
    }
    assert kept
    assert all(kept[key] == audible[key] for key in kept)


def _adapt_clip_snapshot(root: Path, video_id: str) -> None:
    """Write this VOD's clip snapshot the way ingest would have (a Parquet plus its
    manifest), from the single synthetic clips table, so the ingest step finds it done."""
    synth = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    clips = pl.read_parquet(
        root / "processed" / "clips" / f"{synth['clips_snapshot']['snapshot_id']}.parquet"
    ).filter(pl.col("video_id") == video_id)
    snapshot_id = f"{video_id}-20261010T120000Z"
    parquet = root / "processed" / "clips" / f"{snapshot_id}.parquet"
    clips.write_parquet(parquet)
    captured = "2026-10-10T12:00:00Z"
    manifest = {
        "snapshot_id": snapshot_id,
        "video_id": video_id,
        "broadcaster_id": str(clips["broadcaster_id"][0]) if clips.height else BROADCASTER_ID,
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
    parquet.with_suffix(".json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )


# --- The CLI --------------------------------------------------------------------------------------


runner = CliRunner()


def test_the_cli_rejects_a_bad_link_and_a_missing_video() -> None:
    bad = runner.invoke(app, ["analyze", "twitch.tv/someone"])
    missing = runner.invoke(app, ["analyze", VIDEO_ID, "--video", "nope.mp4"])

    assert bad.exit_code == ExitCode.USER_ERROR
    assert "invalid_vod_link" in bad.output
    assert missing.exit_code == ExitCode.USER_ERROR
    assert "invalid_video_path" in missing.output


@pytest.mark.ffmpeg
def test_the_cli_analyzes_and_reports_the_result(
    tmp_path: Path,
    chat_binary: Path,
    audio_source: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    data = tmp_path / "data"
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(data))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "test-salt")

    # Everything is ingested first, so the CLI's run skips the fetches and only analyzes.
    analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=artifacts,
        tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    def ingest_tools(**kwargs: object) -> IngestTools:
        del kwargs  # every step is already done; no client is needed
        return IngestTools(clock=lambda: NOW)

    monkeypatch.setattr("autoclipper.ingest.vod.IngestTools", ingest_tools)

    result = runner.invoke(app, ["analyze", VIDEO_ID, "--lexicon", str(LEXICON_PATH)])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert "Analyzed" in result.output
    assert "candidates" in result.output
    assert "chat_loudness" in result.output
    assert f"Wrote {artifacts / 'analysis' / f'{VIDEO_ID}.json'}" in result.output
    assert "audio_partly_muted" in result.output  # warnings reach stderr


def test_the_cli_exits_1_for_a_vod_that_is_not_a_past_broadcast(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "test-salt")

    def ingest_tools(**kwargs: object) -> IngestTools:
        del kwargs  # the CLI has no credentials; the fake provides its own clients
        return tools(
            chat_binary,
            twitch=FakeTwitch(video=video_record(type_="highlight")),
            downloader=FakeDownloader(None, RuntimeError("x")),
        )

    monkeypatch.setattr("autoclipper.ingest.vod.IngestTools", ingest_tools)

    result = runner.invoke(app, ["analyze", VIDEO_ID, "--lexicon", str(LEXICON_PATH)])

    assert result.exit_code == ExitCode.USER_ERROR
    assert "vod_unsupported" in result.output


def test_details_that_could_not_be_saved_are_not_called_unfetched(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    def in_use(data_dir: Path, vod: object) -> None:
        raise PermissionError(13, "in use")

    monkeypatch.setattr("autoclipper.ingest.vod._write_vod", in_use)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary, downloader=FakeDownloader(None, AssertionError("must not download"))
            ),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert excinfo.value.message.startswith("the video's details couldn't be saved")


def test_the_cli_exits_2_when_the_metadata_keeps_failing(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "test-salt")

    def ingest_tools(**kwargs: object) -> IngestTools:
        del kwargs
        return tools(
            chat_binary,
            twitch=FakeTwitch(videos_status=500),
            downloader=FakeDownloader(None, RuntimeError("x")),
        )

    monkeypatch.setattr("autoclipper.ingest.vod.IngestTools", ingest_tools)

    result = runner.invoke(app, ["analyze", VIDEO_ID, "--lexicon", str(LEXICON_PATH)])

    assert result.exit_code == ExitCode.EXTERNAL_FAILURE
    assert "upstream_unavailable" in result.output


def test_the_cli_reports_unexpected_failures_as_internal_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A bug in the pipeline exits 3 with a generic message (§ 4.6); details go to the log."""
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "test-salt")

    def broken(*args: object, **kwargs: object) -> object:
        raise RuntimeError("a bug")

    monkeypatch.setattr("autoclipper.analyze.analyze_vod", broken)

    result = runner.invoke(app, ["analyze", VIDEO_ID, "--lexicon", str(LEXICON_PATH)])

    assert result.exit_code == ExitCode.INTERNAL_ERROR
    # The message the user reads is generic; the traceback only lives in the log lines.
    error_lines = [line for line in result.output.splitlines() if "internal_error" in line]
    assert error_lines
    assert all("a bug" not in line for line in error_lines)


# --- Live -----------------------------------------------------------------------------------------


@pytest.mark.live
def test_analyze_a_real_vod(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Analyze a real VOD into a temporary data dir.

    Needs Twitch credentials, the chat hash salt, TwitchDownloaderCLI, yt-dlp, FFmpeg and
    network. Set AUTOCLIPPER_TEST_VOD to a public VOD ID in the environment (not in .env,
    which accepts only settings): ``AUTOCLIPPER_TEST_VOD=<id> uv run pytest -m live
    tests/analyze/test_analyze.py``.
    """
    video_id = os.environ.get("AUTOCLIPPER_TEST_VOD")
    if not video_id:
        pytest.skip("set AUTOCLIPPER_TEST_VOD to a public Twitch VOD ID")
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(tmp_path / "artifacts"))

    result = runner.invoke(app, ["analyze", video_id, "--lexicon", str(LEXICON_PATH)])

    assert result.exit_code == ExitCode.SUCCESS, result.output
    written = AnalysisResult.model_validate_json(
        result_path(tmp_path / "artifacts", video_id).read_text(encoding="utf-8")
    )
    assert written.vod.video_id == video_id
    assert written.candidates


@pytest.mark.ffmpeg
def test_the_optional_title_polisher_sends_only_aggregates_and_keeps_the_ranking(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """With the polisher configured, one request goes to the OpenAI-compatible endpoint. It
    holds no chat text, usernames, VOD title, channel or path, and only titles change (#65)."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from autoclipper.models.title_polish import TitlePolisherConfig

    bodies: list[bytes] = []
    reply = {
        "choices": [
            {
                "message": {
                    "content": json.dumps({"titles": [{"id": "1", "title": "Chat wakes up"}]})
                }
            }
        ]
    }

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            bodies.append(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            data = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: object) -> None:
            del format, args

    def run(root: Path, polisher: TitlePolisherConfig | None) -> AnalysisResult:
        return analyze_vod(
            VIDEO_ID,
            data_dir=root / "data",
            artifacts_dir=root / "artifacts",
            tools=tools(chat_binary, downloader=FakeDownloader(audio_source)),
            lexicon=lexicon,
            clock=lambda: NOW,
            title_polisher=polisher,
        )

    plain = run(tmp_path / "plain", None)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/v1"
        polished = run(tmp_path / "polished", TitlePolisherConfig(url, "local", None, 30.0))
    finally:
        server.shutdown()
        server.server_close()

    (body,) = bodies
    comments = json.loads((FIXTURES / "chat_replay.json").read_text(encoding="utf-8"))["comments"]
    private = {"Synthetic test stream", "Streamer_000", "streamer_000", str(tmp_path)}
    for comment in comments:  # the fixture also holds malformed entries for the parser tests
        commenter = comment.get("commenter") if isinstance(comment, dict) else None
        message = comment.get("message") if isinstance(comment, dict) else None
        if isinstance(commenter, dict):
            private |= {v for k, v in commenter.items() if k in ("display_name", "name") and v}
        chat_body = message.get("body") if isinstance(message, dict) else None
        if isinstance(chat_body, str) and len(chat_body) >= 6:
            private.add(chat_body)
    assert len(private) > 10  # the fixture's names and messages were found
    text = body.decode("utf-8")
    assert not [value for value in private if value in text]
    assert json.loads(body)["model"] == "local"

    keep = {"title", "title_source"}
    assert [c.model_dump(exclude=keep) for c in polished.candidates] == [
        c.model_dump(exclude=keep) for c in plain.candidates
    ]
    assert polished.candidates[0].title == "Chat wakes up"
    assert polished.candidates[0].title_source == "llm"
    assert all(c.title_source is None for c in polished.candidates[1:])
    assert [c.title for c in polished.candidates[1:]] == [c.title for c in plain.candidates[1:]]


def test_a_gappy_chat_replay_warns_chat_partly_missing(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#240, through the real coverage check: a replay with a hole inside busy chat still ranks,
    and the result says chat is missing there.

    The synthetic VOD is 256 s long, so the check runs at a smaller scale (20 s stretches, 60 s
    gaps, 5 messages at each edge). No salt is configured, so ingest can't download the chat
    again and keeps the saved replay.
    """
    from autoclipper.ingest import chat_coverage as coverage_module

    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    video_id = str(pl.read_parquet(root / "processed" / "vods.parquet")["video_id"][0])
    _adapt_clip_snapshot(root, video_id)
    monkeypatch.setattr(coverage_module, "STRETCH_S", 20.0)
    monkeypatch.setattr(coverage_module, "MIN_GAP_S", 60.0)
    monkeypatch.setattr(coverage_module, "MIN_EDGE_MESSAGES", 5)

    def run(name: str, range_end_s: float | None = None) -> AnalysisResult:
        return analyze_vod(
            video_id,
            data_dir=root,
            artifacts_dir=tmp_path / name,
            tools=IngestTools(),
            lexicon=lexicon,
            clock=lambda: NOW,
            range_end_s=range_end_s,
        )

    assert "chat_partly_missing" not in {w.code for w in run("whole").warnings}

    chat_file = chat_path(root, video_id)
    messages = pl.read_parquet(chat_file)
    gappy = messages.filter(~pl.col("offset_s").is_between(80.0, 200.0, closed="left"))
    assert gappy.height < messages.height
    gappy.write_parquet(chat_file)
    result = run("gappy")

    warnings = {w.code: w.message for w in result.warnings}
    assert warnings["chat_partly_missing"] == (  # 80-200 s
        "Twitch's chat replay is missing about 2 minutes of this stream (1-3 min), so moments "
        "there could only rank on their audio and viewer clips."
    )
    assert result.candidates  # chat signals degrade, the job still ranks
    # Chat the download lost isn't graded as a quiet chat (#302): a moment inside the hole has
    # no Chat grade, and one outside it has one.
    inside = [c for c in result.candidates if c.start_s >= 80.0 and c.end_s <= 200.0]
    outside = [c for c in result.candidates if c.end_s <= 80.0 or c.start_s >= 200.0]
    assert inside
    assert outside
    assert all(c.grades is not None and c.grades.chat.grade is None for c in inside)
    assert all(c.grades is not None and c.grades.chat.grade is not None for c in outside)
    assert pl.read_parquet(chat_file).height == gappy.height  # kept, not deleted
    # A range that ends before the hole doesn't hear about it (#265 review).
    before = run("before", range_end_s=70.0)
    assert before.analysis_range is not None
    assert "chat_partly_missing" not in {w.code for w in before.warnings}
    into = {w.code: w.message for w in run("into", range_end_s=120.0).warnings}
    # Only the part of the hole inside the range is named: 80-120 s, not the whole 80-200 s.
    assert (
        "about 1 minute of the selected part of this stream (1-2 min)"
        in (into["chat_partly_missing"])
    )

    # A stretch where chat only posted clip links counts as lost too, as the features drop
    # those messages: the warning, the timeline and a saved result's check agree (#304).
    links = messages.filter(pl.col("offset_s").is_between(120.0, 140.0, closed="left")).head(10)
    assert links.height
    gappy.vstack(
        links.with_columns(text=pl.lit("https://clips.twitch.tv/SomeClipSlug-abc123"))
    ).sort("offset_s").write_parquet(chat_file)
    linked = run("links")
    (warning,) = [w for w in linked.warnings if w.code == "chat_partly_missing"]
    assert "(1-3 min)" in warning.message
    assert linked.activity is not None
    assert mark_missing_chat(linked) is linked  # nothing more to mark


def test_a_vod_without_a_length_gets_no_coverage_warning(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The coverage check runs once, and is skipped for a non-positive VOD length."""
    import autoclipper.analyze as analyze_module

    # Helix reports 0s for some VODs: no warning and no gaps rather than an error.
    windows = pl.DataFrame({"window_id": ["w0"], "start_s": [0.0], "end_s": [10.0]})
    features = pl.DataFrame({"window_id": ["w0"], "chat_msg_rate": [0.2]})
    gaps = analyze_module._chat_gaps  # pyright: ignore[reportPrivateUsage]
    assert gaps(windows, features, 0.0, None) == (None, ())
    assert gaps(windows, features, math.nan, None) == (None, ())

    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    video_id = str(pl.read_parquet(root / "processed" / "vods.parquet")["video_id"][0])
    _adapt_clip_snapshot(root, video_id)
    durations: list[float] = []
    real = analyze_module.binned_chat_coverage

    def spy(starts_s: Sequence[float], counts: Sequence[float], duration_s: float) -> ChatCoverage:
        durations.append(duration_s)
        return real(starts_s, counts, duration_s)

    monkeypatch.setattr(analyze_module, "binned_chat_coverage", spy)
    result = analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=tmp_path / "out",
        tools=IngestTools(),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    # Once for both the warning and the Chat grade's gaps.
    assert durations == [result.vod.duration_s]
    assert "chat_partly_missing" not in {w.code for w in result.warnings}


class ReportingDownloader(FakeDownloader):
    """A `FakeDownloader` that reports its progress like `YtDlpDownloader`."""

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        assert request.on_progress is not None
        for fraction in (0.25, 0.5, 1.0):
            request.on_progress(fraction)
        return super().__call__(request)


@pytest.mark.ffmpeg
def test_the_audio_downloads_fraction_is_the_audio_stages_measured_share(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """#287: the download is most of the stage; the WAV conversion after it is the rest."""
    events: list[tuple[str, float | None]] = []

    analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, downloader=ReportingDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage=lambda stage: events.append((stage, None)),
        on_stage_fraction=lambda stage, fraction: events.append((stage, fraction)),
    )

    # What the download reports while the chat still downloads is held back, so the stage can
    # begin at any of its fractions.
    reported = [event for event in events if event[1] is not None]
    assert reported
    assert (
        reported
        == [
            ("downloading_audio", round(fraction * AUDIO_DOWNLOAD_SHARE, 4))
            for fraction in (0.25, 0.5, 1.0)
        ][-len(reported) :]
    )
    # Reported inside the audio stage: after it begins and before the features.
    begins = [stage for stage, fraction in events if fraction is None]
    first = events.index(reported[0])
    assert events[first - 1] == ("downloading_audio", None)
    assert begins.index("computing_features") > begins.index("downloading_audio")
    assert events.index(("computing_features", None)) > events.index(reported[-1])


class ReportingChatTool(FakeChatTool):
    """A `FakeChatTool` that reports the tool's percentage like `run_command` does (#333)."""

    def __init__(self, fractions: Sequence[float]) -> None:
        super().__init__()
        self.fractions = fractions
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
            for fraction in self.fractions:
                on_progress(fraction)
        return super().__call__(args, timeout_s=timeout_s)


@pytest.mark.ffmpeg
def test_the_chat_downloads_fraction_is_the_chat_stages_measured_share(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """#333: the comment download is most of the stage, and its share never goes back, even
    when a try starts again from 0."""
    events: list[tuple[str, float | None]] = []
    chat = ReportingChatTool((0.2, 0.6, 0.1, 1.0))

    analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(chat_binary, chat=chat, downloader=FakeDownloader(audio_source)),
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage=lambda stage: events.append((stage, None)),
        on_stage_fraction=lambda stage, fraction: events.append((stage, fraction)),
    )

    reported = [event for event in events if event[1] is not None]
    assert reported == [
        ("downloading_chat", round(fraction * CHAT_DOWNLOAD_SHARE, 4))
        for fraction in (0.2, 0.6, 1.0)
    ]
    # Reported inside the chat stage: after it begins and before the audio's.
    assert events[events.index(reported[0]) - 1] == ("downloading_chat", None)
    assert events.index(("downloading_audio", None)) > events.index(reported[-1])


@pytest.mark.ffmpeg
def test_with_chat_progress_off_the_tool_runs_without_it(
    tmp_path: Path, chat_binary: Path, audio_source: Path, lexicon: Lexicon
) -> None:
    """The kill switch (``AUTOCLIPPER_CHAT_PROGRESS=0``): the tool gets no callback, so
    `run_command` runs it as before #333, and the chat stage reports no fraction."""
    events: list[tuple[str, float]] = []
    chat = ReportingChatTool((0.5,))
    off = replace(
        tools(chat_binary, chat=chat, downloader=FakeDownloader(audio_source)),
        chat_progress=False,
    )

    analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=off,
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage_fraction=lambda stage, fraction: events.append((stage, fraction)),
    )

    assert chat.on_progress == [None]
    assert [stage for stage, _ in events if stage == "downloading_chat"] == []


def test_the_muted_audio_warning_is_a_plain_sentence() -> None:
    """Minutes, not "1234s+360s"; with a range, only the muted parts inside it."""
    import autoclipper.analyze as analyze_module

    message = analyze_module._muted_message  # pyright: ignore[reportPrivateUsage]

    assert message([(720.0, 1080.0), (1800.0, 1830.0)], None) == (
        "Twitch muted about 6 minutes of this stream's audio (12-18 and 30-31 min), so loudness "
        "couldn't help rank moments there."
    )
    assert message([(720.0, 1080.0)], (900.0, 3600.0)) == (
        "Twitch muted about 3 minutes of the selected part of this stream's audio (15-18 min), "
        "so loudness couldn't help rank moments there."
    )
    assert "less than a minute" in message([(0.0, 20.0)], None)


# --- Warnings saved before the messages were plain (#299) ----------------------------------------

_OLD_CHAT_FAILED = (
    "chat failed: ChatDownloadError: TwitchDownloaderCLI chatdownload failed for "
    "video_id=9000000001 with exit code 3762504530. Its output is not shown because it can "
    "contain chat content; run the command by hand to see it.; trying again later may help"
)


@pytest.mark.parametrize(
    ("code", "old", "message", "reason"),
    [
        pytest.param(
            "chat_missing",
            _OLD_CHAT_FAILED,
            "The chat couldn't be downloaded from Twitch, so moments were ranked without it. "
            "Re-analyze to try again.",
            "download_failed",
            id="chat-failed",
        ),
        pytest.param(
            "chat_missing",
            "chat couldn't be obtained for this VOD; trying again later won't help",
            "Twitch has no chat replay for this VOD, so moments were ranked without it.",
            "no_replay",
            id="chat-unavailable",
        ),
        pytest.param(
            "audio_missing",
            "audio failed: DownloadNetworkError: network failure while downloading VOD "
            "9000000001; run again to resume: timed out; trying again later may help",
            "The audio couldn't be downloaded from Twitch, so moments were ranked without it. "
            "Re-analyze to try again.",
            "download_failed",
            id="audio-failed",
        ),
        pytest.param(
            "viewer_clips_missing",
            "the viewer clip list failed: TwitchUnavailableError: 503 Service Unavailable; "
            "trying again later may help; no candidate is built from viewer clips",
            "Twitch's viewer clips couldn't be fetched, so no moment comes from them. Re-analyze "
            "to try again.",
            "download_failed",
            id="clips-failed",
        ),
        pytest.param(
            "viewer_clips_missing",
            "the viewer clip list couldn't be obtained for this VOD; trying again later won't "
            "help; no candidate is built from viewer clips",
            "Twitch's viewer clips couldn't be obtained for this VOD, so no moment comes from "
            "them.",
            None,
            id="clips-unavailable",
        ),
        pytest.param(
            "viewer_clips_missing",
            "the clip snapshot on disk couldn't be read; remove the 9000000001-* files from "
            "processed/clips in the data directory and analyze again to re-take it",
            "This VOD's saved viewer clips couldn't be read, so no moment comes from them. "
            "Re-analyze to fetch them again.",
            None,
            id="snapshot-unreadable",
        ),
        pytest.param(
            "viewer_clips_incomplete",
            "the clip list hit a query limit, so some viewer clips may be missing",
            "Twitch returned only part of this VOD's viewer clips (its clip search has a "
            "limit), so some clipped moments may be missing.",
            None,
            id="clips-incomplete",
        ),
        pytest.param(
            "audio_partly_muted",
            "Twitch muted part of the VOD's audio (720s+360s, 1800s+30s); audio signals are "
            "unreliable there",
            "Twitch muted about 6 minutes of this stream's audio (12-18 and 30-31 min), so "
            "loudness couldn't help rank moments there.",
            None,
            id="muted",
        ),
        pytest.param(
            "chat_partly_missing",
            "The chat replay has no messages for minutes 5-30, 45-65 of the VOD although chat is "
            "busy right before and after, so the download most likely lost them (chat in 10 of "
            "27 five-minute stretches); chat signals are missing there. Ingest already "
            "downloaded it a second time; to try once more, delete the VOD's file in "
            "interim/chat of the data directory and analyze again",
            "Twitch's chat replay is missing about 45 minutes of this stream (5-30 and 45-65 "
            "min), so moments there could only rank on their audio and viewer clips.",
            None,
            id="lost-chat",
        ),
        pytest.param(
            "chat_partly_missing",
            "The chat replay has no messages for minutes 5-30 of the VOD although chat is busy "
            "right before and after, so the download most likely lost them (chat in 4 of 12 "
            "five-minute stretches); chat signals are missing there. Re-analyze the VOD to "
            "rebuild its chat activity from the latest chat download",
            "Twitch's chat replay is missing about 25 minutes of this stream (5-30 min), so "
            "moments there could only rank on their audio and viewer clips. This result is older "
            "than the check for lost chat. Re-analyze to update it.",
            None,
            id="lost-chat-saved-result",
        ),
    ],
)
def test_warnings_saved_before_299_are_read_in_plain_words(
    code: str, old: str, message: str, reason: str | None
) -> None:
    from autoclipper.analysis import AnalysisWarning
    from autoclipper.analyze import plain_warnings

    (plain,) = plain_warnings([AnalysisWarning(code=code, message=old)])

    assert (plain.code, plain.message, plain.reason) == (code, message, reason)


def test_plain_warnings_leave_todays_and_unknown_ones_alone() -> None:
    from autoclipper.analysis import AnalysisWarning
    from autoclipper.analyze import plain_warnings

    today = AnalysisWarning(code="chat_missing", message="Anything.", reason="no_replay")
    other = AnalysisWarning(code="speech_unavailable", message="speech features skipped: x")
    # The right words under another code aren't this format.
    mismatched = AnalysisWarning(code="audio_missing", message=_OLD_CHAT_FAILED)

    assert plain_warnings([today, other, mismatched]) == (today, other, mismatched)


# --- The app's model on the default ranking (#47) ---------------------------------------------


class _QuietChatModel(Scorer):
    """A stand-in trained model: it likes loud audio under a quiet chat, unlike chat_loudness."""

    name = "test_quiet_chat"
    kind = "trained_model"

    def __init__(self, columns: tuple[str, ...] = ("chat_msg_rate_z", "audio_rms_max_z")) -> None:
        self.required_features = columns

    def score(self, features: pl.DataFrame) -> pl.DataFrame:
        self._require(features)
        score = features.select(
            (pl.col("audio_rms_max_z").fill_null(0.0) - pl.col("chat_msg_rate_z").fill_null(0.0))
            .cast(pl.Float64)
            .alias("score")
        )["score"]
        return pl.DataFrame({"window_id": features["window_id"], "score": score})


def _app_model(**changes: object) -> AppModel:
    model = AppModel(
        scorer=_QuietChatModel(),
        name="test_model",
        model_id="test-v1",
        ranking_rules=False,
        display_low_quantile=0.9,
    )
    return replace(model, **changes)  # pyright: ignore[reportArgumentType]


def _synthetic_vod(tmp_path: Path) -> tuple[Path, str]:
    root = tmp_path / "synthetic"
    generate_dataset(root, seed=1)
    video_id = str(pl.read_parquet(root / "processed" / "vods.parquet")["video_id"][0])
    _adapt_clip_snapshot(root, video_id)
    return root, video_id


def _analyze_synthetic(
    root: Path, video_id: str, out: Path, lexicon: Lexicon, **kwargs: object
) -> AnalysisResult:
    return analyze_vod(
        video_id,
        data_dir=root,
        artifacts_dir=out,
        tools=IngestTools(),
        lexicon=lexicon,
        clock=lambda: NOW,
        **kwargs,  # pyright: ignore[reportArgumentType]
    )


def test_the_default_ranking_uses_the_app_model_and_its_rating(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    ruled: list[object] = []
    real_rules = analyze_module.apply_ranking_rules
    monkeypatch.setattr(
        analyze_module,
        "apply_ranking_rules",
        lambda *a, **k: ruled.append(1) or real_rules(*a, **k),  # pyright: ignore[reportArgumentType]
    )
    before = _analyze_synthetic(root, video_id, tmp_path / "before", lexicon)
    ruled.clear()

    result = _analyze_synthetic(
        root, video_id, tmp_path / "model", lexicon, app_model=lambda: _app_model()
    )

    assert result.scorer == ScorerInfo(kind="trained_model", name="test_model", run_id="test-v1")
    assert not ruled  # this bundle ranks without the ranking rules
    assert result.candidates
    assert [c.candidate_id for c in result.candidates] != [
        c.candidate_id for c in before.candidates
    ]
    shown = [c.display_score for c in result.candidates]
    numbers = [s for s in shown if s is not None]
    assert len(numbers) == len(shown)
    assert all(0 <= s <= 100 for s in numbers)
    assert numbers == sorted(numbers, reverse=True)  # the number follows the rank
    assert all(c.grades is not None and c.reason for c in result.candidates)
    assert result.display_score_is_model_rating is True  # the result says what the number is
    assert before.display_score_is_model_rating is None
    assert "display_score_is_model_rating" not in result_path(
        tmp_path / "before", video_id
    ).read_text(encoding="utf-8")
    saved = AnalysisResult.model_validate_json(
        result_path(tmp_path / "model", video_id).read_text(encoding="utf-8")
    )
    assert saved == result


def _clips_of(root: Path, video_id: str) -> pl.DataFrame:
    path = next((root / "processed" / "clips").glob(f"{video_id}-*.parquet"))
    return pl.read_parquet(path)


def _set_clips(root: Path, video_id: str, clips: pl.DataFrame) -> None:
    """Replace the VOD's clip snapshot rows, keeping its manifest."""
    path = next((root / "processed" / "clips").glob(f"{video_id}-*.parquet"))
    clips.write_parquet(path)


def _crowd(clips: pl.DataFrame, end_s: float, people: int = 40) -> pl.DataFrame:
    """`people` clips by different viewers of the 20 s that end at `end_s`, watched a lot."""
    row = clips.filter(pl.col("vod_offset_s").is_not_null()).head(1)
    return pl.concat(
        row.with_columns(
            clip_id=pl.lit(f"crowd-{i}"),
            creator_hash=pl.lit(f"person-{i}"),
            vod_offset_s=pl.lit(end_s).cast(row.schema["vod_offset_s"]),
            duration_s=pl.lit(20.0).cast(row.schema["duration_s"]),
            view_count=pl.lit(500).cast(row.schema["view_count"]),
        )
        for i in range(people)
    )


@pytest.mark.parametrize("with_model", [False, True])
def test_the_default_ranking_raises_what_viewers_clipped_and_shows_by_how_much(
    tmp_path: Path, lexicon: Lexicon, with_model: bool
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    clips = _clips_of(root, video_id)
    scorer = {"app_model": lambda: _app_model()} if with_model else {}

    _set_clips(root, video_id, clips.clear())
    plain = _analyze_synthetic(root, video_id, tmp_path / "plain", lexicon, **scorer)
    assert plain.n_viewer_clips_total == 0
    assert plain.window_scores is not None
    assert plain.window_scores.clip_points is None
    assert "clip_points" not in result_path(tmp_path / "plain", video_id).read_text("utf-8")

    # An ordinary stretch: 20 s around the median score of the stream without clips.
    scores = plain.window_scores.scores
    inner = sorted(range(1, len(scores) - 2), key=lambda i: scores[i])
    quiet = inner[len(inner) // 2]
    _set_clips(root, video_id, _crowd(clips, 10.0 * (quiet + 2)))
    result = _analyze_synthetic(root, video_id, tmp_path / "clipped", lexicon, **scorer)

    ws = result.window_scores
    assert ws is not None
    assert ws.clip_points is not None
    assert ws.base_scores is not None
    assert [i for i, p in enumerate(ws.clip_points) if p > 0] == [quiet, quiet + 1]
    for i, points in enumerate(ws.clip_points):
        assert ws.scores[i] == pytest.approx(scores[i] + points, abs=1e-9)
    moment = next(
        c for c in result.candidates if c.start_s < 10.0 * (quiet + 2) and c.end_s > 10.0 * quiet
    )
    assert moment.n_viewer_clips == 40
    assert moment.grades is not None
    assert moment.grades.viewer_clips is not None
    assert "clipped it" in (moment.reason or "")
    # A moment nobody clipped still ranks.
    assert any(c.n_viewer_clips == 0 for c in result.candidates)


def test_scorers_chosen_by_name_ignore_viewer_clips(tmp_path: Path, lexicon: Lexicon) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon, baseline="chat_loudness")
    assert result.n_viewer_clips_total
    assert result.window_scores is not None
    assert result.window_scores.clip_points is None


def test_an_app_model_whose_bundle_wants_the_rules_gets_them(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    ruled: list[object] = []
    real_rules = analyze_module.apply_ranking_rules
    monkeypatch.setattr(
        analyze_module,
        "apply_ranking_rules",
        lambda *a, **k: ruled.append(1) or real_rules(*a, **k),  # pyright: ignore[reportArgumentType]
    )

    result = _analyze_synthetic(
        root,
        video_id,
        tmp_path / "out",
        lexicon,
        app_model=lambda: _app_model(ranking_rules=True, display_low_quantile=None),
    )

    assert result.scorer.name == "test_model"
    assert ruled == [1]
    # This bundle keeps the grade-based number, and the result says so by leaving the flag out.
    assert result.display_score_is_model_rating is None


def test_a_run_whose_features_differ_from_the_models_falls_back(
    tmp_path: Path, lexicon: Lexicon, caplog: pytest.LogCaptureFixture
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    trained_on = {"chat": lexicon.feature_version, "audio": AUDIO_FEATURE_VERSION}
    matching = _analyze_synthetic(
        root,
        video_id,
        tmp_path / "same",
        lexicon,
        app_model=lambda: _app_model(feature_versions=trained_on),
    )
    assert matching.scorer.name == "test_model"  # the same lexicon: the model ranks

    other = replace(lexicon, version=lexicon.version + 1)  # a different chat lexicon
    with caplog.at_level(logging.INFO, logger="autoclipper.analyze"):
        result = _analyze_synthetic(
            root,
            video_id,
            tmp_path / "other",
            other,
            app_model=lambda: _app_model(feature_versions=trained_on),
        )

    assert result.scorer == ScorerInfo(kind="heuristic", name="chat_loudness")
    assert result.display_score_is_model_rating is None
    fallback = [r.getMessage() for r in caplog.records if "scorer fallback" in r.getMessage()]
    assert len(fallback) == 1
    assert "reason=feature_mismatch" in fallback[0]
    assert f"chat features {lexicon.feature_version}" in fallback[0]
    assert other.feature_version in fallback[0]


class _Boom(RuntimeError):
    pass


def _raise(error: Exception) -> Callable[[], AppModel]:
    def resolve() -> AppModel:
        raise error

    return resolve


@pytest.mark.parametrize(
    ("app_model", "reason"),
    [
        (_raise(AppModelError("not_downloaded", "no bundle")), "not_downloaded"),
        (
            lambda: _app_model(scorer=_QuietChatModel(("chat_msg_rate_z", "no_such_column"))),
            "score_failed",
        ),
        (_raise(_Boom("a bug")), "unexpected_error"),
    ],
)
def test_the_default_ranking_falls_back_to_chat_loudness_with_one_warning(
    tmp_path: Path,
    lexicon: Lexicon,
    caplog: pytest.LogCaptureFixture,
    app_model: Callable[[], AppModel],
    reason: str,
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    plain = _analyze_synthetic(root, video_id, tmp_path / "plain", lexicon)
    caplog.clear()

    with caplog.at_level(logging.INFO, logger="autoclipper.analyze"):
        result = _analyze_synthetic(
            root, video_id, tmp_path / "fallback", lexicon, app_model=app_model
        )

    assert result.scorer == plain.scorer == ScorerInfo(kind="heuristic", name="chat_loudness")
    assert [(c.candidate_id, c.score, c.display_score) for c in result.candidates] == [
        (c.candidate_id, c.score, c.display_score) for c in plain.candidates
    ]
    lines = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    fallback = [line for line in lines if "scorer fallback" in line]
    assert len(fallback) == 1
    assert f"reason={reason}" in fallback[0]
    assert "using=chat_loudness" in fallback[0]


class _LaughModel(Scorer):
    """A stand-in trained model that reads who laughs in chat."""

    name = "test_laugh"
    kind = "trained_model"
    required_features = ("react_laugh_pct", "audio_rms_max_z")

    def score(self, features: pl.DataFrame) -> pl.DataFrame:
        self._require(features)
        return features.select(
            "window_id",
            score=pl.sum_horizontal(pl.col(self.required_features).fill_null(0.0)).cast(pl.Float64),
        )


def test_a_model_that_reads_chat_reactions_gets_them(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    computed: list[int] = []
    real = analyze_module.compute_reaction_features
    monkeypatch.setattr(
        analyze_module,
        "compute_reaction_features",
        lambda *a, **k: computed.append(1) or real(*a, **k),  # pyright: ignore[reportArgumentType]
    )

    _analyze_synthetic(root, video_id, tmp_path / "plain", lexicon, app_model=lambda: _app_model())
    assert not computed  # a model without them doesn't pay for them

    versions = {
        "chat": lexicon.feature_version,
        "audio": "audio-v1",
        "reactions": reaction_feature_version(lexicon),
    }
    result = _analyze_synthetic(
        root,
        video_id,
        tmp_path / "react",
        lexicon,
        app_model=lambda: _app_model(scorer=_LaughModel(), feature_versions=versions),
    )
    assert computed == [1]
    assert result.scorer.name == "test_model"
    assert result.candidates

    # The same model chosen by folder gets them too.
    monkeypatch.setattr(analyze_module, "load_scorer", lambda _directory: _LaughModel())
    named = _analyze_synthetic(
        root, video_id, tmp_path / "named", lexicon, model_dir=tmp_path / "run"
    )
    assert computed == [1, 1]
    assert named.scorer.name == "test_laugh"
    assert named.candidates


def test_reactions_computed_another_way_than_the_models_fall_back(
    tmp_path: Path, lexicon: Lexicon, caplog: pytest.LogCaptureFixture
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    versions = {"chat": lexicon.feature_version, "audio": "audio-v1", "reactions": "reactions-v0"}
    with caplog.at_level(logging.WARNING, logger="autoclipper.analyze"):
        result = _analyze_synthetic(
            root,
            video_id,
            tmp_path / "out",
            lexicon,
            app_model=lambda: _app_model(scorer=_LaughModel(), feature_versions=versions),
        )
    assert result.scorer.name == "chat_loudness"
    assert any("reason=feature_mismatch" in r.getMessage() for r in caplog.records)


def test_a_model_that_reads_reactions_needs_the_chat() -> None:
    from autoclipper.analyze import _needed_steps  # pyright: ignore[reportPrivateUsage]

    assert _needed_steps(_LaughModel()) == ("audio", "chat")


def test_named_scorers_never_consult_the_app_model(tmp_path: Path, lexicon: Lexicon) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    asked: list[object] = []

    def resolve() -> AppModel:
        asked.append(1)
        return _app_model()

    result = _analyze_synthetic(
        root, video_id, tmp_path / "out", lexicon, baseline="chat_spike", app_model=resolve
    )

    assert result.scorer.name == "chat_spike"
    assert not asked


def test_the_app_model_needs_both_signals_and_is_not_asked_without_them() -> None:
    windows = pl.DataFrame({"window_id": ["v:w0"], "start_s": [0.0], "end_s": [10.0]})
    audio = pl.DataFrame({"window_id": ["v:w0"], "audio_rms_max_z": [1.0]})

    def never() -> AppModel:
        raise AssertionError("the model mustn't be loaded without chat")

    try_model = analyze_module._try_app_model  # pyright: ignore[reportPrivateUsage]
    assert try_model(never, windows, None, audio)[2] == (
        "chat_missing",
        "the model needs both chat and audio",
    )
    assert try_model(never, windows, audio, None)[2][0] == "audio_missing"  # pyright: ignore[reportOptionalSubscript]


# --- Coverage additions --------------------------------------------------------------------------


def test_a_local_video_whose_timeline_cannot_be_measured_is_invalid_video_path(
    tmp_path: Path,
    chat_binary: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An unreadable analysis timeline rejects the file before anything is downloaded."""
    from autoclipper.ffmpeg import FFmpegError, MediaInfo, VideoStream

    fake_video = tmp_path / "fake.mp4"
    fake_video.write_bytes(b"not really a video")
    info = MediaInfo(
        path=fake_video,
        format_name="mp4",
        duration_s=60.0,
        streams=(VideoStream(index=0, codec_name="h264", width=320, height=180),),
    )
    monkeypatch.setattr(analyze_module, "probe", lambda path, *, runner=None: info)

    def unreadable(*_args: object, **_kwargs: object) -> float:
        raise FFmpegError("timeline unreadable")

    monkeypatch.setattr(analyze_module, "corrected_duration_s", unreadable)
    stages: list[str] = []
    caplog.set_level(logging.WARNING)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(
                chat_binary,
                twitch=FakeTwitch(video=video_record(duration="0h2m0s")),
                downloader=FakeDownloader(None, AssertionError("must not download")),
            ),
            lexicon=lexicon,
            video_file=fake_video,
            clock=lambda: NOW,
            on_stage=stages.append,
        )

    assert excinfo.value.code == "invalid_video_path"
    assert excinfo.value.message == "the video file is not a readable video file"
    assert str(fake_video) in excinfo.value.detail
    assert stages == ["resolving_vod"]
    assert "local video unreadable" in caplog.text


def test_metadata_recorded_ok_without_a_usable_vod_is_upstream_unavailable(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cached ok metadata row whose VOD cannot be resolved fails before downloads."""
    from autoclipper.ingest import vod as ingest_vod_module
    from autoclipper.ingest.catalog import CatalogEntry, record
    from autoclipper.ingest.twitch_api import Vod

    data = tmp_path / "data"
    record(data, CatalogEntry("vod_meta", VIDEO_ID, "ok", "helix", "1", NOW))
    vod = Vod(
        video_id=VIDEO_ID,
        broadcaster_id=BROADCASTER_ID,
        stream_id=None,
        title="Synthetic test stream",
        created_at=VOD_CREATED,
        duration_s=3600.0,
        type="archive",
        language="en",
        view_count=1,
        muted_segments=(),
        game_ids=None,
        fetched_at=NOW,
    )
    answers = iter([vod, None])
    monkeypatch.setattr(ingest_vod_module, "read_vod", lambda _data_dir, _video_id: next(answers))

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=data,
            artifacts_dir=tmp_path / "artifacts",
            tools=IngestTools(clock=lambda: NOW),
            lexicon=lexicon,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "upstream_unavailable"
    assert excinfo.value.message == (
        "the VOD's metadata couldn't be read from the local data directory"
    )


def test_input_warnings_are_published_during_ingest_without_duplicates(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    seen: list[tuple[str, ...]] = []
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            chat=FakeChatTool(returncode=1),
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage=lambda _stage: None,
        on_warnings=lambda warnings: seen.append(tuple(w.code for w in warnings)),
    )

    assert seen == [
        ("chat_missing",),
        ("chat_missing", "audio_missing"),
        ("chat_missing", "audio_missing", "audio_partly_muted"),
    ]
    assert warning_codes(result) == ["chat_missing", "audio_missing", "audio_partly_muted"]
    assert result.scorer.name == "no_signals"


def test_a_metadata_row_missing_after_ingest_is_upstream_unavailable(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    monkeypatch.setattr(analyze_module, "read_vod", lambda _data_dir, _video_id: None)

    with pytest.raises(AnalyzeError) as excinfo:
        _analyze_synthetic(root, video_id, tmp_path / "out", lexicon)

    assert excinfo.value.code == "upstream_unavailable"
    assert "cached metadata row is missing" in excinfo.value.message
    assert str(root / "processed") in excinfo.value.detail


def test_a_clip_snapshot_marked_incomplete_warns_viewer_clips_incomplete(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    manifest = root / "processed" / "clips" / f"{video_id}-20261010T120000Z.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["complete"] = False
    manifest.write_text(json.dumps(data), encoding="utf-8")

    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon)

    warning = next(w for w in result.warnings if w.code == "viewer_clips_incomplete")
    assert warning.message == (
        "Twitch returned only part of this VOD's viewer clips (its clip search has a limit), so "
        "some clipped moments may be missing."
    )
    assert result.candidates


def test_a_scored_analysis_without_a_window_trace_omits_window_scores(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)

    def no_trace(*_args: object, **_kwargs: object) -> tuple[list[object], None]:
        return [], None

    monkeypatch.setattr(analyze_module, "generate_candidates_with_trace", no_trace)

    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon)

    assert result.candidates == ()
    assert result.window_scores is None
    assert result.n_windows == 26
    assert result.activity is not None


def test_speech_features_skip_with_a_warning_when_audio_is_missing(
    tmp_path: Path, chat_binary: Path, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            chat_binary,
            downloader=FakeDownloader(None, RuntimeError("offline")),
        ),
        lexicon=lexicon,
        include_speech_features=True,
        clock=lambda: NOW,
    )

    warning = next(w for w in result.warnings if w.code == "speech_unavailable")
    assert warning.message == "speech features skipped because normalized VOD audio is unavailable"
    assert result.candidates
    assert all(candidate.speech_features is None for candidate in result.candidates)


def test_ai_helper_text_gathering_failure_keeps_the_analysis(
    tmp_path: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from autoclipper.models.ai_helper import PROVIDERS, AiHelperConfig

    root, video_id = _synthetic_vod(tmp_path)
    config = AiHelperConfig(
        provider=PROVIDERS["deepseek"],
        api_key=SecretStr("sk-test-0123456789abcdef"),
        max_requests=0,
    )

    def no_text(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("chat text broken")

    monkeypatch.setattr(analyze_module, "_moment_texts", no_text)
    caplog.set_level(logging.WARNING, logger="autoclipper.analyze")

    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon, ai_helper=config)

    assert result.candidates
    assert "AI helper: no chat text for it (RuntimeError)" in caplog.text
    assert result.ai_helper is not None
    assert result.ai_helper.n_requests == 0
    assert all(c.ai_summary is None and c.ai_nudge is None for c in result.candidates)


def test_the_ai_helper_is_asked_about_the_clips_the_result_shows(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.models.ai_helper import PROVIDERS, AiHelperConfig

    root, video_id = _synthetic_vod(tmp_path)
    config = AiHelperConfig(
        provider=PROVIDERS["deepseek"],
        api_key=SecretStr("sk-test-0123456789abcdef"),
        max_requests=0,
    )
    shown: list[int] = []
    asked: list[int] = []
    run = analyze_module.run_ai_helper

    def two_of_them(n_shown: int) -> int:
        shown.append(n_shown)
        return 2

    def record(candidates: Any, texts: Any, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        asked.append(len(texts))
        return run(candidates, texts, *args, **kwargs)

    monkeypatch.setattr(analyze_module, "helped_count", two_of_them)
    monkeypatch.setattr(analyze_module, "run_ai_helper", record)

    result = _analyze_synthetic(
        root, video_id, tmp_path / "out", lexicon, ai_helper=config, clip_count=20
    )

    assert len(result.candidates) > 2
    assert (shown, asked) == ([20], [2])


def test_moment_texts_without_audio_has_no_transcript(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from autoclipper.analysis import Candidate
    from autoclipper.features.transcript_cache import TranscriptCache
    from autoclipper.models.ai_helper import MomentText

    moment_texts = analyze_module._moment_texts  # pyright: ignore[reportPrivateUsage]
    candidate = Candidate(
        candidate_id="c001",
        rank=1,
        score=1.0,
        start_s=10.0,
        end_s=20.0,
        source="discovered",
        n_viewer_clips=0,
    )
    texts = moment_texts(
        [candidate],
        None,
        data_dir=tmp_path,
        video_id=VIDEO_ID,
        audio_wav=None,
        speech_model="base",
    )
    assert texts == [MomentText(chat=(), transcript=None)]

    def broken_cache(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("cache unavailable")

    monkeypatch.setattr(TranscriptCache, "for_vod", broken_cache)
    caplog.set_level(logging.DEBUG, logger="autoclipper.analyze")
    audio = tmp_path / "audio.wav"
    audio.write_bytes(b"")
    texts = moment_texts(
        [candidate],
        None,
        data_dir=tmp_path,
        video_id=VIDEO_ID,
        audio_wav=audio,
        speech_model="base",
    )
    assert texts == [MomentText(chat=(), transcript=None)]
    assert "AI helper: no transcript cache (RuntimeError)" in caplog.text


def test_moment_texts_uses_cached_words_and_survives_lookup_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from types import SimpleNamespace

    from autoclipper.analysis import Candidate
    from autoclipper.features.transcript_cache import TranscriptCache
    from autoclipper.models.ai_helper import MomentText

    moment_texts = analyze_module._moment_texts  # pyright: ignore[reportPrivateUsage]

    def candidate(rank: int) -> Candidate:
        return Candidate(
            candidate_id=f"c{rank:03d}",
            rank=rank,
            score=4.0 - rank,
            start_s=10.0 * rank,
            end_s=10.0 * rank + 5.0,
            source="discovered",
            n_viewer_clips=0,
        )

    class FakeCache:
        def get_words(self, start_s: float, end_s: float) -> object:
            del end_s
            if start_s == 10.0:
                return [SimpleNamespace(text="wow"), SimpleNamespace(text="no way")]
            if start_s == 20.0:
                raise RuntimeError("bad cache file")
            return []

    def fake_for_vod(*_args: object, **_kwargs: object) -> FakeCache:
        return FakeCache()

    monkeypatch.setattr(TranscriptCache, "for_vod", fake_for_vod)
    audio = tmp_path / "audio.wav"
    audio.write_bytes(b"")
    caplog.set_level(logging.DEBUG, logger="autoclipper.analyze")

    texts = moment_texts(
        [candidate(1), candidate(2), candidate(3)],
        None,
        data_dir=tmp_path,
        video_id=VIDEO_ID,
        audio_wav=audio,
        speech_model="base",
    )

    assert texts == [
        MomentText(chat=(), transcript="wow no way"),
        MomentText(chat=(), transcript=None),
        MomentText(chat=(), transcript=None),
    ]
    assert "AI helper: transcript lookup failed (RuntimeError)" in caplog.text


def test_channel_names_include_the_broadcaster_when_known() -> None:
    from autoclipper.ingest.twitch_api import Broadcaster

    channel_names = analyze_module._channel_names  # pyright: ignore[reportPrivateUsage]
    assert channel_names("Display", None) == ("Display",)
    broadcaster = Broadcaster(
        broadcaster_id=BROADCASTER_ID,
        login="streamer_000",
        display_name="Display",
        broadcaster_type="partner",
        fetched_at=NOW,
    )
    assert channel_names("Display", broadcaster) == ("Display", "streamer_000")


def test_a_missing_local_video_is_invalid_video_path_before_ingest(
    tmp_path: Path, lexicon: Lexicon, caplog: pytest.LogCaptureFixture
) -> None:
    missing = tmp_path / "missing.mp4"
    stages: list[str] = []
    caplog.set_level(logging.WARNING)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=IngestTools(clock=lambda: NOW),
            lexicon=lexicon,
            video_file=missing,
            clock=lambda: NOW,
            on_stage=stages.append,
        )

    assert excinfo.value.code == "invalid_video_path"
    assert excinfo.value.message == "the video file was not found"
    assert str(missing) in excinfo.value.detail
    assert stages == []
    assert not (tmp_path / "data").exists()
    assert "local video not found" in caplog.text


def test_a_local_video_without_a_video_stream_is_invalid_video_path(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.ffmpeg import AudioStream, MediaInfo

    fake_video = tmp_path / "audio-only.mp4"
    fake_video.write_bytes(b"x")
    info = MediaInfo(
        path=fake_video,
        format_name="mov,mp4,m4a,3gp,3g2,mj2",
        duration_s=10.0,
        streams=(AudioStream(index=0, codec_name="aac", sample_rate_hz=48_000, channels=2),),
    )
    monkeypatch.setattr(analyze_module, "probe", lambda path, *, runner=None: info)

    with pytest.raises(AnalyzeError) as excinfo:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=IngestTools(clock=lambda: NOW),
            lexicon=lexicon,
            video_file=fake_video,
            clock=lambda: NOW,
        )

    assert excinfo.value.code == "invalid_video_path"
    assert excinfo.value.message == "the video file has no video stream or no known duration"
    assert str(fake_video) in excinfo.value.detail


def test_a_youtube_video_refused_at_download_is_vod_unavailable(tmp_path: Path) -> None:
    from autoclipper.ingest.catalog import CatalogEntry

    video_id = "yt-AbCdEfGhIjK"
    catalog = {
        ("video", video_id): CatalogEntry(
            "video", video_id, "unavailable", "yt-dlp", "1", NOW, "YouTube refused the video"
        )
    }
    require_youtube_video = analyze_module._require_youtube_video  # pyright: ignore[reportPrivateUsage]

    with pytest.raises(AnalyzeError) as excinfo:
        require_youtube_video(catalog, tmp_path / "data", video_id)

    assert excinfo.value.code == "vod_unavailable"
    assert "YouTube won't let this video be downloaded" in excinfo.value.message
    assert "--video" in excinfo.value.message
    assert excinfo.value.detail == "YouTube refused the video"


def test_youtube_playable_length_keeps_reported_length_without_streams_or_on_probe_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from autoclipper.ffmpeg import FFmpegError, MediaInfo
    from autoclipper.ingest.twitch_api import Vod

    playable_length = analyze_module._youtube_playable_length  # pyright: ignore[reportPrivateUsage]
    video_id = "yt-AbCdEfGhIjK"
    vod = Vod(
        video_id=video_id,
        broadcaster_id="UCabcdefghijklmnopqrstuv",
        stream_id=None,
        title="A YouTube replay",
        created_at=NOW,
        duration_s=120.0,
        type="archive",
        language="en",
        view_count=1,
        muted_segments=(),
        game_ids=None,
        fetched_at=NOW,
    )
    path = tmp_path / "video.mp4"
    path.write_bytes(b"x")

    def no_streams_probe(*_args: object, **_kwargs: object) -> tuple[MediaInfo, object]:
        return MediaInfo(path=path, format_name="mp4", duration_s=120.0, streams=()), object()

    monkeypatch.setattr(analyze_module, "probe_media_and_times", no_streams_probe)
    assert playable_length(vod, path, None) is vod

    def failing_probe(*_args: object, **_kwargs: object) -> object:
        raise FFmpegError("ffprobe failed")

    monkeypatch.setattr(analyze_module, "probe_media_and_times", failing_probe)
    caplog.set_level(logging.WARNING)
    assert playable_length(vod, path, None) is vod
    assert "youtube video unreadable" in caplog.text
    assert "ffprobe failed" in caplog.text


def test_window_walkthrough_is_left_unchanged_without_matching_windows_or_signals() -> None:
    from autoclipper.analysis import WindowScores

    walkthrough = analyze_module._with_walkthrough  # pyright: ignore[reportPrivateUsage]
    trace = WindowScores(
        start_s=0.0,
        window_s=10.0,
        stride_s=10.0,
        scores=(1.0, 2.0),
        smoothed=(1.5, 1.5),
        smooth_windows=3,
        min_gap_s=60.0,
    )
    ranked = pl.DataFrame({"window_id": ["w0", "w1"], "start_s": [20.0, 10.0]})

    assert walkthrough(trace, ranked.head(1), ranked, ranked, None, None, None) is trace
    scored = ranked.with_columns(score=pl.lit(1.0))
    assert walkthrough(trace, scored, scored, scored, None, None, None) is trace


def test_an_app_model_skips_families_it_does_not_declare(tmp_path: Path, lexicon: Lexicon) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    result = _analyze_synthetic(
        root,
        video_id,
        tmp_path / "out",
        lexicon,
        app_model=lambda: _app_model(feature_versions={"chat": lexicon.feature_version}),
    )

    assert result.scorer == ScorerInfo(kind="trained_model", name="test_model", run_id="test-v1")
    assert result.candidates


def test_a_saved_model_directory_scores_with_the_loaded_model(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    model_dir = tmp_path / "saved_model"
    model_dir.mkdir()
    loaded: list[Path] = []
    scorer = _QuietChatModel()

    def load(path: Path) -> Scorer:
        loaded.append(path)
        return scorer

    monkeypatch.setattr(analyze_module, "load_scorer", load)

    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon, model_dir=model_dir)

    assert result.scorer == ScorerInfo(
        kind="trained_model", name="test_quiet_chat", run_id="saved_model"
    )
    assert result.candidates
    assert result.window_scores is not None
    assert result.window_scores.rules_applied is False
    assert loaded == [model_dir, model_dir]


def test_a_saved_model_that_cannot_score_is_no_usable_signals(
    tmp_path: Path, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, video_id = _synthetic_vod(tmp_path)
    model_dir = tmp_path / "broken_model"
    model_dir.mkdir()
    scorer = _QuietChatModel(("chat_msg_rate_z", "no_such_column"))

    def load(_path: Path) -> Scorer:
        return scorer

    monkeypatch.setattr(analyze_module, "load_scorer", load)

    with pytest.raises(AnalyzeError) as excinfo:
        _analyze_synthetic(root, video_id, tmp_path / "out", lexicon, model_dir=model_dir)

    assert excinfo.value.code == "no_usable_signals"
    assert "the test_quiet_chat model can't score this VOD" in excinfo.value.message


def test_a_damaged_broadcaster_cache_falls_back_to_the_id(
    tmp_path: Path,
    lexicon: Lexicon,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    root, video_id = _synthetic_vod(tmp_path)

    def unreadable(_data_dir: Path, _broadcaster_id: str) -> object:
        raise OSError("damaged broadcasters table")

    monkeypatch.setattr(analyze_module, "read_broadcaster", unreadable)
    caplog.set_level(logging.WARNING)

    result = _analyze_synthetic(root, video_id, tmp_path / "out", lexicon)

    assert result.vod.broadcaster_display_name == result.vod.broadcaster_id
    assert "broadcaster cache read failed" in caplog.text
    assert "damaged broadcasters table" in caplog.text


def test_a_failed_result_write_removes_its_part_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "analysis" / f"{VIDEO_ID}.json"
    result = AnalysisResult(
        generated_at=NOW,
        vod=VodSummary(
            video_id=VIDEO_ID,
            title="Synthetic test stream",
            broadcaster_id=BROADCASTER_ID,
            broadcaster_display_name="Streamer_000",
            duration_s=60.0,
            created_at=VOD_CREATED,
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        candidates=(),
    )

    def disk_full(_temp: Path, _path: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(analyze_module, "replace_with_retry", disk_full)
    write_result = analyze_module._write_result  # pyright: ignore[reportPrivateUsage]

    with pytest.raises(OSError, match="disk full"):
        write_result(path, result)

    assert not path.exists()
    assert list(path.parent.iterdir()) == []


def test_old_warnings_without_parseable_spans_are_kept_unchanged() -> None:
    from autoclipper.analysis import AnalysisWarning
    from autoclipper.analyze import plain_warnings

    muted = AnalysisWarning(
        code="audio_partly_muted",
        message=("Twitch muted part of the VOD's audio (, ); audio signals are unreliable there"),
    )
    lost = AnalysisWarning(
        code="chat_partly_missing",
        message="The chat replay has no messages for minutes , of the VOD (busy chat)",
    )

    assert plain_warnings([muted, lost]) == (muted, lost)


def test_read_snapshot_skips_unreadable_snapshots_and_returns_the_newest_readable(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    from autoclipper.ingest.vod import clips_dir

    read_snapshot = analyze_module._read_snapshot  # pyright: ignore[reportPrivateUsage]
    valid = pl.DataFrame({"clip_id": ["c1"]})

    data = tmp_path / "missing-parquet"
    folder = clips_dir(data)
    folder.mkdir(parents=True)
    (folder / f"{VIDEO_ID}-20261010T120000Z.json").write_text("{}", encoding="utf-8")
    assert read_snapshot(data, VIDEO_ID) is None

    data = tmp_path / "damaged"
    folder = clips_dir(data)
    folder.mkdir(parents=True)
    parquet = folder / f"{VIDEO_ID}-20261010T120000Z.parquet"
    valid.write_parquet(parquet)
    manifest = parquet.with_suffix(".json")
    manifest.write_text("{not json", encoding="utf-8")
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="autoclipper.analyze"):
        assert read_snapshot(data, VIDEO_ID) is None
    assert "clip snapshot manifest unreadable" in caplog.text

    manifest.write_text("[]", encoding="utf-8")
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="autoclipper.analyze"):
        assert read_snapshot(data, VIDEO_ID) is None
    assert "clip snapshot manifest malformed" in caplog.text

    older_manifest = folder / f"{VIDEO_ID}-20261009T120000Z.json"
    older_parquet = older_manifest.with_suffix(".parquet")
    valid.write_parquet(older_parquet)
    older_manifest.write_text('{"complete": true}', encoding="utf-8")
    parquet.write_bytes(b"not a parquet file")
    manifest.write_text('{"complete": false}', encoding="utf-8")
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="autoclipper.analyze"):
        snapshot = read_snapshot(data, VIDEO_ID)
    assert snapshot is not None
    assert snapshot.manifest == {"complete": True}
    assert snapshot.clips.equals(valid)
    assert "clip snapshot parquet unreadable" in caplog.text


def test_viewer_moments_skip_clipless_and_empty_spans_and_clamp_to_the_vod() -> None:
    from autoclipper.models.candidates import MomentInput

    viewer_moments_of = analyze_module._viewer_moments_of  # pyright: ignore[reportPrivateUsage]
    moments = [
        MomentInput(moment_id="m0", start_s=10.0, end_s=20.0, clip_ids=()),
        MomentInput(moment_id="m1", start_s=40.0, end_s=30.0, clip_ids=("c1",)),
        MomentInput(moment_id="m2", start_s=-5.0, end_s=12.0, clip_ids=("c2", "c3")),
        MomentInput(moment_id="m3", start_s=100.0, end_s=130.0, clip_ids=("c4",)),
    ]

    assert [(m.start_s, m.end_s, m.n_clips) for m in viewer_moments_of(moments, 120.0)] == [
        (0.0, 12.0, 2),
        (100.0, 120.0, 1),
    ]
