"""Tests for the clip timeline endpoint in pipeline mode (#269, api-contract.md § 6.8).

The lanes come from a VOD's WAV and chat table written into the data directory, and the
filmstrip from generated video: a job's own file, or a "downloaded" segment around the clip.
"""

import shutil
import threading
import time
import wave
from collections.abc import Callable, Iterator, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest
from fastapi.testclient import TestClient

from autoclipper.analysis import AnalysisResult, AnalysisWarning
from autoclipper.api import mock, timeline_media
from autoclipper.api.app import create_app
from autoclipper.api.service import MockService, SampleMedia
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ffmpeg import FFmpegCommand, run_command
from autoclipper.ingest.media import VideoSegment, VodUnavailableError
from autoclipper.ingest.vod import IngestTools
from autoclipper.schemas import filmstrip_frame_times

API = "/api/v1"
LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
VIDEO_ID = "9000000001"  # the first scenario's result: c001 is 118-148 s of a 360 s VOD
RATE = 16_000


# --- Fixtures ----------------------------------------------------------------------------------


def _fake_analyze(video_id: str, **_: object) -> AnalysisResult:
    del _
    result = mock.scenario_for(VIDEO_ID).result
    assert result is not None
    return result.model_copy(update={"vod": result.vod.model_copy(update={"video_id": video_id})})


def _analyze(
    video_id: str,
    *,
    data_dir: Path,
    artifacts_dir: Path,
    tools: IngestTools,
    lexicon: Lexicon,
    video_file: Path | None,
    baseline: str,
    clock: Callable[[], datetime],
    on_stage: Callable[[str], None],
    on_warnings: Callable[[Sequence[AnalysisWarning]], None],
    **options: object,
) -> AnalysisResult:
    del data_dir, artifacts_dir, tools, lexicon, video_file, baseline, clock, on_warnings, options
    on_stage("resolving_vod")
    return _fake_analyze(video_id)


class _Segments:
    """Plays the segment fetcher: copies a generated video per range, optionally held back."""

    def __init__(
        self,
        source: Path | None,
        output_dir: Path,
        *,
        gate: threading.Event | None = None,
        error: Exception | None = None,
    ) -> None:
        self.source = source
        self.output_dir = output_dir
        self.gate = gate
        self.error = error
        self.calls: list[tuple[float, float]] = []

    def __call__(self, video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        self.calls.append((begin_s, end_s))
        if self.gate is not None:
            self.gate.wait(timeout=10.0)
        if self.error is not None:
            raise self.error
        assert self.source is not None
        self.output_dir.mkdir(parents=True, exist_ok=True)
        path = self.output_dir / f"{video_id}-{begin_s:g}-{end_s:g}.mp4"
        shutil.copyfile(self.source, path)
        return VideoSegment(path, begin_s, end_s)


@pytest.fixture
def samples(tmp_path: Path) -> SampleMedia:
    path = tmp_path / "samples" / "preview.mp4"
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(b"preview.mp4" * 100)
    return SampleMedia(path)


@pytest.fixture
def make_with_service(
    tmp_path: Path, samples: SampleMedia
) -> Iterator[Callable[..., tuple[TestClient, MockService]]]:
    """A pipeline-mode client and its service; keyword arguments override the options."""
    clients: list[TestClient] = []

    def build(**kwargs: object) -> tuple[TestClient, MockService]:
        options: dict[str, object] = {
            "samples": samples,
            "output_dir": tmp_path / "artifacts",
            "step_s": 0.0,
            "synchronous": True,
            "probe_video": lambda path: path.suffix == ".mp4",
            "auto_export_top": 0,
            "job_runner": "pipeline",
            "data_dir": tmp_path / "data",
            "artifacts_dir": tmp_path / "artifacts",
            "lexicon": load_lexicon(LEXICON_PATH),
            "tools_for": IngestTools,
            "analyze": _analyze,
            "segment_fetcher": _Segments(None, tmp_path / "raw"),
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


@pytest.fixture
def make(
    make_with_service: Callable[..., tuple[TestClient, MockService]],
) -> Callable[..., TestClient]:
    """A pipeline-mode client; keyword arguments override the service's options."""
    return lambda **kwargs: make_with_service(**kwargs)[0]


def _write_vod_data(data_dir: Path, *, chat: bool = True, audio: bool = True) -> None:
    """A 170 s WAV with a loud tone at 120-140 s over faint noise; chat bursting at 130-135 s."""
    if audio:
        wav = data_dir / "interim" / "audio" / f"{VIDEO_ID}.wav"
        wav.parent.mkdir(parents=True, exist_ok=True)
        samples = np.random.default_rng(1).normal(0.0, 0.004, 170 * RATE)
        t = np.arange(20 * RATE) / RATE
        samples[120 * RATE : 140 * RATE] = 0.5 * np.sin(2 * np.pi * 220.0 * t)
        with wave.open(str(wav), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(RATE)
            out.writeframes(np.round(np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    if chat:
        table = data_dir / "interim" / "chat" / f"{VIDEO_ID}.parquet"
        table.parent.mkdir(parents=True, exist_ok=True)
        offsets = sorted([float(t) for t in range(0, 360, 2)] + list(np.arange(130, 135, 0.1)))
        pl.DataFrame({"video_id": [VIDEO_ID] * len(offsets), "offset_s": offsets}).write_parquet(
            table
        )


def _done_job(client: TestClient, **options: object) -> str:
    response = client.post(f"{API}/jobs", json={"vod": VIDEO_ID, **options})
    assert response.status_code in (200, 201), response.text
    job_id = response.json()["job_id"]
    deadline = time.monotonic() + 10.0
    while client.get(f"{API}/jobs/{job_id}").json()["state"] != "done":
        assert time.monotonic() < deadline, "the job didn't finish"
        time.sleep(0.01)
    return job_id


def _timeline(client: TestClient, job_id: str, **params: float) -> dict[str, Any]:
    response = client.get(f"{API}/jobs/{job_id}/candidates/c001/timeline", params=params)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def _poll_filmstrip(client: TestClient, job_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 20.0
    timeline = _timeline(client, job_id)
    while timeline["filmstrip"]["status"] == "preparing":
        assert time.monotonic() < deadline, "the filmstrip wasn't built"
        time.sleep(0.02)
        timeline = _timeline(client, job_id)
    return timeline


def _image_size(path: Path) -> tuple[int, int]:
    probe = run_command(
        FFmpegCommand(
            (
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
                str(path),
            )
        ),
        timeout_s=30.0,
    )
    width, height = (int(v) for v in probe.stdout.decode().strip().split(","))
    return width, height


def _assert_lanes(timeline: dict[str, Any]) -> None:
    """The default span's lanes (88-178 s at 0.1 s): the tone and the chat burst stand out."""
    waveform, chat = timeline["waveform"], timeline["chat"]
    assert len(waveform) == len(chat) == 900
    assert min(waveform[322:518]) > 0.95  # the tone at 120-140 s
    assert max(waveform[:300]) < 0.15  # faint noise before it
    assert set(waveform[820:]) == {0.0}  # past the end of the 170 s WAV
    assert all(rate is not None for rate in chat)
    assert min(chat[430:460]) >= 8.0  # 10 messages per second at 130-135 s
    assert max(chat[:400]) <= 1.0  # one message every 2 s


# --- Ready -------------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_local_files_timeline_has_every_lane_and_a_served_sprite(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    _write_vod_data(tmp_path / "data")
    video = make_test_media(
        "vod.mp4", duration_s=360.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    client = make()
    job_id = _done_job(client, video_path=str(video))

    timeline = _timeline(client, job_id)

    assert (timeline["status"], timeline["message"]) == ("ready", None)
    assert (timeline["start_s"], timeline["end_s"], timeline["step_s"]) == (88.0, 178.0, 0.1)
    _assert_lanes(timeline)
    filmstrip = timeline["filmstrip"]
    assert filmstrip["status"] == "ready"  # synchronous: built inside the request
    assert (filmstrip["reason"], filmstrip["message"]) == (None, None)
    assert filmstrip["frame_count"] == len(filmstrip["frame_times_s"]) == 23
    slot_s = 90.0 / 23
    for k, time_s in enumerate(filmstrip["frame_times_s"]):
        assert 88.0 + k * slot_s <= time_s < 88.0 + (k + 1) * slot_s + 1e-3
    assert (filmstrip["tile_width"], filmstrip["tile_height"]) == (160, 90)

    sprite = client.get(filmstrip["url"])
    assert sprite.status_code == 200
    assert sprite.headers["content-type"] == "image/jpeg"
    assert sprite.headers["accept-ranges"] == "bytes"
    saved = tmp_path / "sprite.jpg"
    saved.write_bytes(sprite.content)
    assert _image_size(saved) == (23 * 160, 90)
    partial = client.get(filmstrip["url"], headers={"Range": "bytes=0-9"})
    assert (partial.status_code, len(partial.content)) == (206, 10)


# --- Preparing, then ready ---------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_the_filmstrip_is_preparing_while_the_segment_downloads(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    _write_vod_data(tmp_path / "data")
    gate = threading.Event()
    segment = make_test_media(
        "segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    fetcher = _Segments(segment, tmp_path / "raw", gate=gate)
    client = make(synchronous=False, segment_fetcher=fetcher)
    job_id = _done_job(client)

    first = _timeline(client, job_id)

    # The lanes don't need the video, so they come at once.
    _assert_lanes(first)
    assert first["filmstrip"] == {
        "status": "preparing",
        "url": None,
        "frame_count": 23,
        "frame_times_s": list(filmstrip_frame_times(88.0, 178.0)),
        "tile_width": 160,
        "tile_height": 90,
        "reason": None,
        "message": None,
    }
    assert fetcher.calls == [(88.0, 178.0)]  # the request started the segment's download

    gate.set()
    ready = _poll_filmstrip(client, job_id)

    assert ready["filmstrip"]["status"] == "ready"
    assert ready["filmstrip"]["frame_count"] == 23
    assert client.get(ready["filmstrip"]["url"]).headers["content-type"] == "image/jpeg"
    assert fetcher.calls == [(88.0, 178.0)]  # one download, shared with the preview
    media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media").json()
    assert media["preview"]["status"] == "available"


@pytest.mark.ffmpeg
def test_a_sprite_build_keeps_the_segment_it_reads_in_place(
    make_with_service: Callable[..., tuple[TestClient, MockService]],
    make_test_media: Callable[..., Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    segment = make_test_media(
        "segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    client, service = make_with_service(segment_fetcher=_Segments(segment, tmp_path / "raw"))
    job_id = _done_job(client)
    downloaded = tmp_path / "raw" / f"{VIDEO_ID}-88-178.mp4"
    render = timeline_media._render_filmstrip
    present_while_built: list[bool] = []

    def invalidated_while_built(
        request: timeline_media.FilmstripRequest, sprite: Path, *, runner: object
    ) -> timeline_media.Filmstrip:
        if not present_while_built:
            # A render finds the downloaded segment short and invalidates it mid-build.
            service._invalidate_short_segment(request.video_path)
            present_while_built.append(request.video_path == downloaded and downloaded.is_file())
        return render(request, sprite, runner=None)

    monkeypatch.setattr(timeline_media, "_render_filmstrip", invalidated_while_built)
    first = _timeline(client, job_id)["filmstrip"]

    assert present_while_built == [True]  # the segment is the preview, leased for the build
    # Once the build let go of it, the deferred invalidation moved it aside for its preview.
    assert not service._active_segment_paths
    assert not downloaded.exists()
    (pinned,) = downloaded.parent.glob(f"{downloaded.stem}.pinned-*.mp4")
    # The file moved after it was built from, so the sprite is made again from its new path.
    assert first["status"] == "preparing"
    assert _timeline(client, job_id)["filmstrip"]["status"] == "ready"
    media = client.get(f"{API}/jobs/{job_id}/candidates/c001/media").json()
    assert client.get(media["preview"]["url"]).content == pinned.read_bytes()


@pytest.mark.ffmpeg
def test_a_filmstrip_whose_preview_moves_mid_request_is_still_preparing(
    make_with_service: Callable[..., tuple[TestClient, MockService]],
    make_test_media: Callable[..., Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    segment = make_test_media(
        "segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    client, service = make_with_service(segment_fetcher=_Segments(segment, tmp_path / "raw"))
    job_id = _done_job(client)
    client.get(f"{API}/jobs/{job_id}/candidates/c001/media")  # the segment is downloaded
    downloaded = tmp_path / "raw" / f"{VIDEO_ID}-88-178.mp4"
    get = service._timeline_filmstrips.get

    def moved_first(
        video_path: Path,
        start_s: float,
        end_s: float,
        frames: int,
        tile_height: int,
        *,
        origin_s: float = 0.0,
    ) -> tuple[timeline_media.FilmstripState, str | None]:
        if video_path == downloaded and downloaded.exists():
            service._invalidate_short_segment(downloaded)  # moved aside after it was read
        return get(video_path, start_s, end_s, frames, tile_height, origin_s=origin_s)

    monkeypatch.setattr(service._timeline_filmstrips, "get", moved_first)

    moved = _timeline(client, job_id)["filmstrip"]
    assert (moved["status"], moved["reason"]) == ("preparing", None)
    assert _timeline(client, job_id)["filmstrip"]["status"] == "ready"  # from its new path

    # A preview file that's just gone is unavailable, not preparing forever.
    for pinned in downloaded.parent.glob(f"{downloaded.stem}.pinned-*.mp4"):
        pinned.unlink()
    shutil.rmtree(tmp_path / "artifacts" / "media" / "filmstrips")
    gone = _timeline(client, job_id)["filmstrip"]
    assert (gone["status"], gone["reason"]) == ("unavailable", "fetch_failed")


# --- Unavailable -------------------------------------------------------------------------------


def test_a_vod_twitch_wont_serve_has_lanes_but_no_filmstrip(
    make: Callable[..., TestClient], tmp_path: Path
) -> None:
    _write_vod_data(tmp_path / "data")
    gone = VodUnavailableError(VIDEO_ID, "deleted")
    client = make(segment_fetcher=_Segments(None, tmp_path / "raw", error=gone))
    job_id = _done_job(client)

    timeline = _timeline(client, job_id)

    assert timeline["status"] == "ready"
    _assert_lanes(timeline)
    filmstrip = timeline["filmstrip"]
    assert (filmstrip["status"], filmstrip["reason"]) == ("unavailable", "source_unavailable")
    assert "Twitch doesn't offer this VOD's video" in filmstrip["message"]
    assert (filmstrip["url"], filmstrip["frame_count"], filmstrip["frame_times_s"]) == (None, 0, [])
    assert (filmstrip["tile_width"], filmstrip["tile_height"]) == (None, None)
    # Without export bounds the span is only cut to the VOD and 180 s.
    wide = _timeline(client, job_id, start_s=0, end_s=360)
    assert (wide["start_s"], wide["end_s"]) == (43.0, 223.0)


def test_a_missing_local_file_has_no_filmstrip(
    make: Callable[..., TestClient], tmp_path: Path
) -> None:
    _write_vod_data(tmp_path / "data")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not for long")
    client = make()
    job_id = _done_job(client, video_path=str(video))
    video.unlink()

    filmstrip = _timeline(client, job_id)["filmstrip"]

    assert (filmstrip["status"], filmstrip["reason"]) == ("unavailable", "local_file_missing")


def test_a_preview_that_cant_be_prepared_has_no_filmstrip(
    make: Callable[..., TestClient], tmp_path: Path
) -> None:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"not a video")
    client = make()
    job_id = _done_job(client, video_path=str(video))

    timeline = _timeline(client, job_id)

    assert (timeline["filmstrip"]["status"], timeline["filmstrip"]["reason"]) == (
        "unavailable",
        "fetch_failed",
    )


# --- Span --------------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_the_span_is_cut_to_the_export_bounds_and_180_s(
    make: Callable[..., TestClient], make_test_media: Callable[..., Path], tmp_path: Path
) -> None:
    segment = make_test_media(
        "segment.mp4", duration_s=90.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    client = make(segment_fetcher=_Segments(segment, tmp_path / "raw"))
    segment_job = _done_job(client)

    # The segment's export bounds are 88-178 s, so a wider request is cut to them.
    cut = _timeline(client, segment_job, start_s=0, end_s=360)
    assert (cut["start_s"], cut["end_s"], cut["step_s"]) == (88.0, 178.0, 0.1)
    assert cut["filmstrip"]["status"] == "ready"
    inside = _timeline(client, segment_job, start_s=100, end_s=160)
    assert (inside["start_s"], inside["end_s"]) == (100.0, 160.0)
    outside = client.get(
        f"{API}/jobs/{segment_job}/candidates/c001/timeline", params={"start_s": 0, "end_s": 80}
    )
    assert outside.status_code == 422
    error = outside.json()["error"]
    assert error["code"] == "invalid_timeline_bounds"
    assert error["details"] == {
        "duration_s": 360.0,
        "max_span_s": 600.0,
        "min_start_s": 88.0,
        "max_end_s": 178.0,
    }

    # A local file can be trimmed anywhere in the VOD: the 180 s around the clip are served.
    video = make_test_media(
        "vod.mp4", duration_s=360.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    local_job = _done_job(client, video_path=str(video))
    wide = _timeline(client, local_job, start_s=0, end_s=360)
    assert (wide["start_s"], wide["end_s"], wide["step_s"]) == (43.0, 223.0, 0.25)
    assert (wide["waveform"], wide["chat"]) == (None, None)  # no WAV or chat table written
    assert wide["filmstrip"]["frame_count"] == 30


# --- Missing chat ------------------------------------------------------------------------------


def test_missing_chat_or_audio_leaves_its_lane_out(
    make: Callable[..., TestClient], tmp_path: Path
) -> None:
    _write_vod_data(tmp_path / "data", chat=False)
    gone = VodUnavailableError(VIDEO_ID, "deleted")
    client = make(segment_fetcher=_Segments(None, tmp_path / "raw", error=gone))
    job_id = _done_job(client)

    no_chat = _timeline(client, job_id)
    assert no_chat["chat"] is None
    assert len(no_chat["waveform"]) == 900

    (tmp_path / "data" / "interim" / "audio" / f"{VIDEO_ID}.wav").write_bytes(b"not a wav")
    unreadable = _timeline(client, job_id)
    assert (unreadable["status"], unreadable["waveform"], unreadable["chat"]) == (
        "ready",
        None,
        None,
    )


# --- Cache -------------------------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_built_sprite_is_reused_within_a_session_and_after_a_restart(
    make: Callable[..., TestClient],
    make_test_media: Callable[..., Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    video = make_test_media(
        "vod.mp4", duration_s=360.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    client = make()
    job_id = _done_job(client, video_path=str(video))
    first = _timeline(client, job_id)["filmstrip"]
    cache_dir = tmp_path / "artifacts" / "media" / "filmstrips"
    sprites = list(cache_dir.glob("fs_*.jpg"))
    assert len(sprites) == 1
    built_at = sprites[0].stat().st_mtime_ns

    def no_ffmpeg(*args: object, **kwargs: object) -> None:
        raise AssertionError("the cached sprite should have been reused")

    monkeypatch.setattr(timeline_media, "_render_filmstrip", no_ffmpeg)
    assert _timeline(client, job_id)["filmstrip"] == first  # same URL within the session

    restarted = make()
    again = _timeline(restarted, job_id)["filmstrip"]
    assert again["status"] == "ready"
    assert again["frame_times_s"] == first["frame_times_s"]
    assert again["url"] != first["url"]  # media IDs are per session (§ 9.3)
    assert restarted.get(again["url"]).content == client.get(first["url"]).content
    assert [p.stat().st_mtime_ns for p in cache_dir.glob("fs_*.jpg")] == [built_at]
