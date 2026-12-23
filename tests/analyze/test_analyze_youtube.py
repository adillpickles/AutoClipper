"""The analyze pipeline on a YouTube video (#376): yt-dlp details, "Most replayed" ranking.

yt-dlp is faked twice: its info dict (`IngestTools.youtube_info`) and its downloads (a fake
`Downloader` copying generated media). FFmpeg runs for real: it checks the audio, converts it
and joins the video with it.
"""

import errno
import io
import shutil
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import polars as pl
import pytest
from pydantic import SecretStr
from yt_dlp.networking.common import Response
from yt_dlp.networking.exceptions import HTTPError

from autoclipper import tables
from autoclipper.analyze import (
    MOST_REPLAYED_MISSING,
    MOST_REPLAYED_MISSING_CHAT,
    MOST_REPLAYED_NOT_IN_RANGE,
    MOST_REPLAYED_NOT_IN_RANGE_CHAT,
    MOST_REPLAYED_SCORER,
    YOUTUBE_VIDEO_MISSING,
    AnalyzeError,
    analyze_vod,
)
from autoclipper.disk_space import MARGIN_BYTES, InsufficientDiskSpaceError
from autoclipper.export.clip import ClipSpec, render_clip
from autoclipper.export.cut import Interval
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ffmpeg import (
    CommandResult,
    FFmpegCommand,
    ffmpeg_command,
    run_command,
    run_subprocess,
)
from autoclipper.ingest import vod as vod_mod
from autoclipper.ingest import youtube as youtube_mod
from autoclipper.ingest.catalog import CatalogEntry, read_catalog
from autoclipper.ingest.media import DownloadedMedia, DownloadRequest
from autoclipper.ingest.vod import (
    IngestTools,
    StepResult,
    chat_path,
    ingest_vod,
    read_broadcaster,
)
from autoclipper.ingest.youtube import (
    CURVE_RECHECK_AFTER,
    VIDEO_BYTES_PER_S_ESTIMATE,
    VIDEO_FORMAT_SELECTOR,
    youtube_meta_path,
    youtube_video_path,
)
from autoclipper.ingest.youtube_chat import youtube_live_chat_raw_path
from autoclipper.models.app_model import AppModel

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
LIVE_CHAT_FIXTURE = Path(__file__).parents[1] / "ingest" / "fixtures" / "youtube_live_chat.jsonl"
CHAT_SALT = SecretStr("fake-salt-5b1e")
YT = "AbCdEfGhIjK"
VIDEO_ID = f"yt-{YT}"
CHANNEL_ID = "UCabcdefghijklmnopqrstuv"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
DURATION_S = 120.0
PEAK = (60.0, 66.0)


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


def curve() -> list[dict[str, float]]:
    """20 points of 6 s: a busy opening (capped), a peak at 60-66 s, 0.2 elsewhere."""
    points = []
    for i in range(20):
        start = i * 6.0
        value = 1.0 if start == PEAK[0] else 0.9 if i == 0 else 0.2
        points.append({"start_time": start, "end_time": start + 6.0, "value": value})
    return points


def info(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "id": YT,
        "title": "A YouTube replay",
        "channel": "Some Channel",
        "channel_id": CHANNEL_ID,
        "uploader_id": "@SomeChannel",
        "duration": DURATION_S,
        "live_status": "was_live",
        "timestamp": 1764000000,
        "heatmap": curve(),
    }
    base.update(overrides)
    return base


class FakeYtDlp:
    """Plays yt-dlp's two downloads: the audio-only stream, then the video-only one."""

    def __init__(self, audio: Path, video: Path) -> None:
        self.audio = audio
        self.video = video
        self.formats: list[str | None] = []

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        self.formats.append(request.format)
        assert request.url == f"https://www.youtube.com/watch?v={YT}"
        source = self.video if request.format == VIDEO_FORMAT_SELECTOR else self.audio
        path = request.output_dir / f"{request.stem}{source.suffix}"
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, path)
        return DownloadedMedia(path, DURATION_S)


@pytest.fixture
def media(make_test_media: Callable[..., Path]) -> FakeYtDlp:
    audio = make_test_media("source.m4a", duration_s=DURATION_S, video_size=None, tone_hz=None)
    video = make_test_media(
        "video-only.mp4", duration_s=DURATION_S, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    # A video-only stream, as YouTube serves it.
    from autoclipper.ffmpeg import ffmpeg_command, run_command

    silent = video.with_name("video-noaudio.mp4")
    run_command(ffmpeg_command("-y", "-i", video, "-an", "-c", "copy", silent), timeout_s=60)
    return FakeYtDlp(audio, silent)


def no_live_chat(_video_id: str, _raw_path: Path) -> bool:
    """A fake live chat fetcher: the video has no chat replay."""
    return False


def writes_live_chat(_video_id: str, raw_path: Path) -> bool:
    """A fake live chat fetcher: writes the hand-written fixture as the raw replay."""
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    raw_path.write_bytes(LIVE_CHAT_FIXTURE.read_bytes())
    return True


def tools(
    fake: FakeYtDlp | None,
    fetch: Callable[[str], Mapping[str, object]],
    *,
    live_chat: Callable[[str, Path], bool] | None = None,
    salt: SecretStr | None = None,
) -> IngestTools:
    return IngestTools(
        downloader=fake,
        clock=lambda: NOW,
        youtube_info=fetch,
        youtube_live_chat=no_live_chat if live_chat is None else live_chat,
        salt=salt,
    )


@pytest.mark.ffmpeg
def test_a_youtube_video_is_ranked_by_most_replayed(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"
    stages: list[str] = []
    result = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info()),
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage=stages.append,
    )

    assert result.scorer.name == MOST_REPLAYED_SCORER
    assert result.scorer.kind == "heuristic"
    # No chat or viewer clips on YouTube: nothing to warn about, and no clip total to miss.
    codes = [w.code for w in result.warnings]
    assert not {"chat_missing", "viewer_clips_missing", "most_replayed_missing"} & set(codes)
    assert result.n_viewer_clips_total == 0
    assert result.vod.title == "A YouTube replay"
    assert result.vod.broadcaster_display_name == "Some Channel"
    assert result.vod.duration_s == DURATION_S
    # The six stages are announced in order, the skipped ones too.
    assert stages == [
        "resolving_vod",
        "fetching_clips",
        "downloading_chat",
        "downloading_audio",
        "computing_features",
        "ranking",
    ]
    # The top moment covers the curve's peak, not the busy opening (capped).
    top = result.candidates[0]
    assert top.start_s <= PEAK[0]
    assert top.end_s >= PEAK[1]
    assert top.source == "discovered"
    assert top.reason is not None
    assert top.reason.startswith("One of the most replayed parts of the video")
    assert top.title is not None
    assert top.title.startswith("Most replayed")
    assert top.grades is not None
    assert top.grades.most_replayed is not None
    assert top.grades.most_replayed.grade == "A"
    assert top.grades.chat.grade is None
    assert "YouTube videos have no chat replay" in top.grades.chat.note
    assert "YouTube videos have no viewer clips" in top.grades.viewer_clips.note
    # The number is how replayed the moment was, so it never rises down the ranking.
    shown = [c.display_score for c in result.candidates]
    assert shown == [round(100 * c.score) for c in result.candidates]
    assert result.display_score_is_model_rating is None
    assert any(d.kind == "most_replayed" for d in top.signal_details)
    # A YouTube video is a "video", never a "stream", in what the results say.
    for candidate in result.candidates:
        assert candidate.grades is not None
        said = [candidate.title or "", candidate.reason or ""]
        said += [d.detail for d in candidate.signal_details]
        said += [candidate.grades.audio.note]
        assert not [text for text in said if "stream" in text.lower()]

    # The whole video is downloaded, joined with its audio, for previews and exports.
    joined = youtube_video_path(data, VIDEO_ID)
    assert joined.is_file()
    assert not list(joined.parent.glob("video.download.*"))
    assert media.formats[-1] == VIDEO_FORMAT_SELECTOR
    assert youtube_meta_path(data, VIDEO_ID).is_file()
    # The Twitch-only clip step leaves no catalog row; chat (no replay) and the channel do.
    catalog = read_catalog(data)
    assert {step for step, key in catalog if key == VIDEO_ID} == {
        "vod_meta",
        "chat",
        "audio",
        "video",
    }
    assert catalog[("chat", VIDEO_ID)].status == "unavailable"
    channel = read_broadcaster(data, CHANNEL_ID)
    assert channel is not None
    assert channel.login == "somechannel"


@pytest.mark.ffmpeg
def test_without_most_replayed_it_falls_back_to_loudness_and_says_why(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(heatmap=None)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.scorer.name == "loudness"
    warning = next(w for w in result.warnings if w.code == "most_replayed_missing")
    assert warning.message == MOST_REPLAYED_MISSING
    assert "chat_missing" not in [w.code for w in result.warnings]
    for candidate in result.candidates:
        assert candidate.grades is not None
        assert candidate.grades.most_replayed is None


@pytest.mark.ffmpeg
def test_the_ingest_skips_viewer_clips_and_records_no_chat_replay(
    tmp_path: Path, media: FakeYtDlp
) -> None:
    steps: list[StepResult] = []
    report = ingest_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        tools=tools(media, lambda _: info()),
        on_step=steps.append,
    )

    outcomes = {step.step: step.outcome for step in report.steps}
    assert outcomes == {
        "vod_meta": "ok",
        "clips": "skipped",
        "chat": "unavailable",
        "audio": "ok",
        "video": "ok",
    }
    assert not report.failed
    assert [s.step for s in steps] == ["vod_meta", "clips", "chat", "audio", "video"]
    # A second run downloads nothing again.
    calls = len(media.formats)
    again = ingest_vod(VIDEO_ID, data_dir=tmp_path / "data", tools=tools(media, lambda _: info()))
    assert {s.outcome for s in again.steps} == {"skipped"}
    assert len(media.formats) == calls


def test_a_private_video_is_unavailable_before_any_download(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    def private(_: str) -> Mapping[str, object]:
        raise RuntimeError(f"ERROR: [youtube] {YT}: Private video. Sign in if you've been granted")

    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(None, private),
            lexicon=lexicon,
        )
    assert caught.value.code == "vod_unavailable"
    assert "YouTube" in caught.value.message
    assert not (tmp_path / "data" / "raw").exists()


def test_a_live_stream_is_unsupported_and_tried_again_later(
    tmp_path: Path, lexicon: Lexicon
) -> None:
    for _ in range(2):  # recorded as failed, not unavailable: a later run asks YouTube again
        asked: list[str] = []

        def live(url: str, asked: list[str] = asked) -> Mapping[str, object]:
            asked.append(url)
            return info(live_status="is_live")

        with pytest.raises(AnalyzeError) as caught:
            analyze_vod(
                VIDEO_ID,
                data_dir=tmp_path / "data",
                artifacts_dir=tmp_path / "artifacts",
                tools=tools(None, live),
                lexicon=lexicon,
            )
        assert caught.value.code == "vod_unsupported"
        assert "still live" in caught.value.message
        assert asked


def test_a_bot_check_is_upstream_unavailable(tmp_path: Path, lexicon: Lexicon) -> None:
    def bot(_: str) -> Mapping[str, object]:
        raise RuntimeError("ERROR: [youtube] x: Sign in to confirm you're not a bot")

    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(None, bot),
            lexicon=lexicon,
        )
    assert caught.value.code == "upstream_unavailable"
    assert "bot" in caught.value.message


@pytest.mark.ffmpeg
def test_moments_stay_inside_the_downloaded_video(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    # YouTube rounds its length; the joined file ends earlier. A moment past the file's end
    # couldn't be exported, so the analysis uses the length the file plays.
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(duration=DURATION_S + 1.0)),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.vod.duration_s <= DURATION_S + 0.05
    assert result.vod.duration_s > DURATION_S - 1.0
    assert max(c.end_s for c in result.candidates) <= result.vod.duration_s


# --- Review fixes (#377) -------------------------------------------------------------------------


class FlakyVideo(FakeYtDlp):
    """`FakeYtDlp` whose first picture download times out, as a dropped connection would."""

    def __init__(self, base: FakeYtDlp, failures: int = 1) -> None:
        super().__init__(base.audio, base.video)
        self.failures = failures

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        if request.format == VIDEO_FORMAT_SELECTOR and self.failures:
            self.failures -= 1
            self.formats.append(request.format)
            raise RuntimeError("ERROR: [youtube] AbCdEfGhIjK: Read timed out.")
        return super().__call__(request)


@pytest.mark.ffmpeg
def test_a_failed_picture_download_fails_the_analysis_and_a_retry_resumes(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    # R1: without the video no clip can be cut, so the analysis must not finish.
    flaky = FlakyVideo(media)
    run = {
        "data_dir": tmp_path / "data",
        "artifacts_dir": tmp_path / "artifacts",
        "tools": tools(flaky, lambda _: info()),
        "lexicon": lexicon,
        "clock": lambda: NOW,
    }
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]
    assert caught.value.code == "upstream_unavailable"  # trying again may help
    assert caught.value.message == YOUTUBE_VIDEO_MISSING
    assert not (tmp_path / "artifacts" / "analysis").exists() or not list(
        (tmp_path / "artifacts" / "analysis").iterdir()
    )

    result = analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]

    assert result.scorer.name == MOST_REPLAYED_SCORER
    assert youtube_video_path(tmp_path / "data", VIDEO_ID).is_file()
    # The audio was downloaded once; only the picture was tried again.
    assert flaky.formats.count(VIDEO_FORMAT_SELECTOR) == 2
    assert len(flaky.formats) == 3


@pytest.mark.ffmpeg
def test_a_full_drive_stops_before_the_picture_download(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    # R8: the free space is checked before the download (and again before the join).
    set_free_space(monkeypatch, 10 * 1024 * 1024)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(media, lambda _: info()),
            lexicon=lexicon,
            clock=lambda: NOW,
        )
    assert caught.value.code == "insufficient_disk_space"
    assert "Not enough disk space" in caught.value.message
    assert "GB" in caught.value.message
    assert VIDEO_FORMAT_SELECTOR not in media.formats


@pytest.mark.ffmpeg
def test_a_full_drive_stops_before_the_video_download(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Room for the audio preflight, download and conversion, then not enough for the picture.
    answers = iter([10**12, 10**12, 10**12, 10 * 1024 * 1024])

    def disk_usage(_path: object) -> SimpleNamespace:
        free = next(answers)
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(media, lambda _: info()),
            lexicon=lexicon,
            clock=lambda: NOW,
        )
    assert caught.value.code == "insufficient_disk_space"
    assert caught.value.message.startswith("Not enough disk space to download this video.")
    assert "GB" in caught.value.message
    assert len(media.formats) == 1  # the audio downloaded; the picture never started
    assert VIDEO_FORMAT_SELECTOR not in media.formats


@pytest.mark.ffmpeg
def test_a_full_drive_stops_before_the_join(
    tmp_path: Path, media: FakeYtDlp, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"

    def disk_usage(path: str | Path) -> SimpleNamespace:
        # Plenty while the audio and picture download; none once the video folder exists.
        free = 10**12 if Path(path) == data else 1
        return SimpleNamespace(total=free, used=0, free=free)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    with pytest.raises(InsufficientDiskSpaceError) as caught:
        ingest_vod(VIDEO_ID, data_dir=data, tools=tools(media, lambda _: info()))

    assert caught.value.message.startswith("Not enough disk space to download this video.")
    assert "GB" in caught.value.message
    assert not youtube_video_path(data, VIDEO_ID).exists()
    assert not list(youtube_video_path(data, VIDEO_ID).parent.glob("full.part.*"))


@pytest.mark.ffmpeg
def test_a_supplied_file_shorter_than_youtube_says_keeps_moments_exportable(
    tmp_path: Path, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    # R3: a file a second shorter than YouTube's length passes the mismatch check; the last
    # moment must still end inside it, or its export fails.
    mine = make_test_media(
        "mine.mp4", duration_s=DURATION_S - 1.0, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    end_peak = [
        {"start_time": i * 6.0, "end_time": i * 6.0 + 6.0, "value": 1.0 if i == 19 else 0.2}
        for i in range(20)
    ]
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(None, lambda _: info(heatmap=end_peak)),
        lexicon=lexicon,
        video_file=mine,
        clock=lambda: NOW,
    )

    assert result.vod.duration_s <= DURATION_S - 0.95
    last = max(result.candidates, key=lambda c: c.end_s)
    assert last.end_s <= result.vod.duration_s
    exported = render_clip(
        ClipSpec(mine, Interval(last.start_s, last.end_s), tmp_path / "last.mp4", captions=False)
    )
    assert exported.output.is_file()


@pytest.mark.ffmpeg
def test_a_range_the_curve_doesnt_reach_is_ranked_by_loudness(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    # R4: a curve that ends at 20 s says nothing about 60-120 s.
    short = [{"start_time": 0.0, "end_time": 20.0, "value": 1.0}]
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(heatmap=short)),
        lexicon=lexicon,
        clock=lambda: NOW,
        range_start_s=60.0,
        range_end_s=DURATION_S,
    )

    assert result.scorer.name == "loudness"
    warning = next(w for w in result.warnings if w.code == "most_replayed_missing")
    assert warning.message == MOST_REPLAYED_NOT_IN_RANGE
    assert all(c.start_s >= 60.0 - 1e-6 for c in result.candidates)


@pytest.mark.ffmpeg
def test_a_missing_curve_is_asked_for_again_later(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    # R5: YouTube adds Most replayed once a video has views; "none" isn't kept forever.
    asked: list[str] = []

    def run(at: datetime, curve_now: bool) -> str:
        def fetch(url: str) -> Mapping[str, object]:
            asked.append(url)
            return info() if curve_now else info(heatmap=None)

        ingest = IngestTools(
            downloader=media,
            clock=lambda: at,
            youtube_info=fetch,
            youtube_live_chat=no_live_chat,
        )
        result = analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=ingest,
            lexicon=lexicon,
            clock=lambda: at,
        )
        return result.scorer.name

    assert run(NOW, curve_now=False) == "loudness"
    downloads = len(media.formats)
    # Soon after, the saved answer stands: YouTube isn't asked again.
    assert run(NOW + CURVE_RECHECK_AFTER / 2, curve_now=True) == "loudness"
    assert len(asked) == 1
    # Later it is, and the curve now ranks; nothing is downloaded again.
    assert run(NOW + CURVE_RECHECK_AFTER * 2, curve_now=True) == MOST_REPLAYED_SCORER
    assert len(asked) == 2
    assert len(media.formats) == downloads


@pytest.mark.parametrize(
    "error",
    [
        "ERROR: [youtube] AbCdEfGhIjK: This live event will begin in 3 hours.",
        "ERROR: [youtube] AbCdEfGhIjK: Premieres in 2 days",
    ],
)
def test_an_upcoming_video_is_unsupported_and_asked_about_again(
    tmp_path: Path, lexicon: Lexicon, error: str
) -> None:
    # R6: a premiere or scheduled stream will have a replay; it isn't "unavailable".
    asked: list[str] = []

    def upcoming(url: str) -> Mapping[str, object]:
        asked.append(url)
        raise RuntimeError(error)

    for attempt in (1, 2):
        with pytest.raises(AnalyzeError) as caught:
            analyze_vod(
                VIDEO_ID,
                data_dir=tmp_path / "data",
                artifacts_dir=tmp_path / "artifacts",
                tools=tools(None, upcoming),
                lexicon=lexicon,
            )
        assert caught.value.code == "vod_unsupported"
        assert "hasn't premiered or started" in caught.value.message
        assert len(asked) == attempt


# --- Second review (#377) ------------------------------------------------------------------------


def video_only(make_test_media: Callable[..., Path], name: str, duration_s: float) -> Path:
    """A picture with no audio, `duration_s` long, as YouTube serves the video stream."""
    with_audio = make_test_media(
        name, duration_s=duration_s, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    silent = with_audio.with_name(f"silent-{name}")
    run_command(ffmpeg_command("-y", "-i", with_audio, "-an", "-c", "copy", silent), timeout_s=60)
    return silent


class PictureQueue(FakeYtDlp):
    """`FakeYtDlp` serving `pictures` in turn for the picture downloads, then its own."""

    def __init__(self, base: FakeYtDlp, pictures: list[Path]) -> None:
        super().__init__(base.audio, base.video)
        self.pictures = list(pictures)

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        if request.format == VIDEO_FORMAT_SELECTOR and self.pictures:
            self.video = self.pictures.pop(0)
        return super().__call__(request)


class KeepsFinishedFiles(FakeYtDlp):
    """`FakeYtDlp` that, like yt-dlp, treats a finished file of the same name as downloaded."""

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        for existing in request.output_dir.glob(f"{request.stem}.*"):
            if existing.suffix != ".part":
                self.formats.append(request.format)
                return DownloadedMedia(existing, DURATION_S)
        return super().__call__(request)


class PictureFails(FakeYtDlp):
    """`FakeYtDlp` whose first picture download raises `error`."""

    def __init__(self, base: FakeYtDlp, error: Callable[[], BaseException]) -> None:
        super().__init__(base.audio, base.video)
        self.error: Callable[[], BaseException] | None = error

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        if request.format == VIDEO_FORMAT_SELECTOR and self.error is not None:
            error, self.error = self.error, None
            self.formats.append(request.format)
            raise error()
        return super().__call__(request)


def media_host_404() -> BaseException:
    """yt-dlp's error when YouTube's media server answers 404 for the picture."""
    response = Response(io.BytesIO(b""), "https://rr1.googlevideo.com/videoplayback", {}, 404)
    try:
        raise HTTPError(response)
    except HTTPError as http:
        try:
            raise RuntimeError("ERROR: unable to download video data: HTTP Error 404") from http
        except RuntimeError as exc:
            return exc


def disk_full() -> BaseException:
    """yt-dlp's error when the drive fills up while the picture downloads."""
    try:
        raise OSError(errno.ENOSPC, "No space left on device")
    except OSError as full:
        try:
            raise RuntimeError("ERROR: unable to write data: [Errno 28] No space") from full
        except RuntimeError as exc:
            return exc


def set_free_space(monkeypatch: pytest.MonkeyPatch, free: int | Callable[[Path], int]) -> None:
    """Replace `shutil.disk_usage` with a fake reporting `free` bytes."""

    def disk_usage(path: str | Path) -> SimpleNamespace:
        value = free(Path(path)) if callable(free) else free
        return SimpleNamespace(total=value, used=0, free=value)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)


def run_args(data: Path, artifacts: Path, fake: FakeYtDlp, lexicon: Lexicon) -> dict[str, object]:
    return {
        "data_dir": data,
        "artifacts_dir": artifacts,
        "tools": tools(fake, lambda _: info()),
        "lexicon": lexicon,
        "clock": lambda: NOW,
    }


@pytest.mark.ffmpeg
def test_a_short_picture_fails_the_analysis_and_is_downloaded_again(
    tmp_path: Path, media: FakeYtDlp, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    # R1a: 40 s of picture with 120 s of audio joins into a file whose container lasts 120 s.
    # Each stream is measured, so the short picture fails the job and is thrown away.
    short = video_only(make_test_media, "short.mp4", 40.0)
    fake = PictureQueue(media, [short, media.video])
    data = tmp_path / "data"
    run = run_args(data, tmp_path / "artifacts", fake, lexicon)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]
    assert caught.value.code == "upstream_unavailable"
    assert caught.value.message == YOUTUBE_VIDEO_MISSING
    joined = youtube_video_path(data, VIDEO_ID)
    assert not joined.exists()
    assert not list(joined.parent.glob("video.download.*"))

    result = analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]

    # The audio once, the picture twice; the peak at 60 s, past the short picture, is found.
    assert fake.formats.count(VIDEO_FORMAT_SELECTOR) == 2
    assert len(fake.formats) == 3
    assert result.candidates[0].start_s <= PEAK[0] < result.candidates[0].end_s


@pytest.mark.ffmpeg
def test_a_kept_joined_file_with_a_short_picture_is_made_again(
    tmp_path: Path, media: FakeYtDlp, make_test_media: Callable[..., Path]
) -> None:
    # R1a: a short `full.mp4` left by an earlier version isn't reused.
    short = video_only(make_test_media, "short.mp4", 40.0)
    data = tmp_path / "data"
    final = youtube_video_path(data, VIDEO_ID)
    final.parent.mkdir(parents=True)
    join = ("-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-f", "mp4", final)
    run_command(ffmpeg_command("-y", "-i", short, "-i", media.audio, *join), timeout_s=60)
    assert youtube_mod._joined_problem(final, DURATION_S, None) is not None

    joined = youtube_mod.download_youtube_video(
        VIDEO_ID, data_dir=data, audio_file=media.audio, duration_s=DURATION_S, downloader=media
    )

    assert joined == final
    assert media.formats == [VIDEO_FORMAT_SELECTOR]
    assert youtube_mod._joined_problem(final, DURATION_S, None) is None


@pytest.mark.ffmpeg
def test_a_corrupt_finished_picture_is_downloaded_again_and_the_audio_kept(
    tmp_path: Path, media: FakeYtDlp
) -> None:
    # R1b: yt-dlp takes a finished `video.download.mp4` as downloaded. A corrupt one is checked
    # and deleted first, so the retry downloads it; the audio isn't downloaded again.
    data = tmp_path / "data"
    first = PictureFails(media, lambda: RuntimeError("ERROR: Read timed out."))
    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(first, lambda _: info()))
    assert next(s for s in report.steps if s.step == "video").outcome == "failed"
    folder = youtube_video_path(data, VIDEO_ID).parent
    (folder / "video.download.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 4096)
    again = KeepsFinishedFiles(media.audio, media.video)

    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(again, lambda _: info()))

    assert next(s for s in report.steps if s.step == "video").outcome == "ok"
    assert again.formats == [VIDEO_FORMAT_SELECTOR]  # only the picture, the audio kept
    assert youtube_mod._joined_problem(youtube_video_path(data, VIDEO_ID), DURATION_S, None) is None
    assert not list(folder.glob("video.download.*"))


@pytest.mark.ffmpeg
def test_a_media_host_404_is_tried_again(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    # R1d: YouTube says a removed video is unavailable on its watch page; a 404 from the media
    # server is a failed transfer, and the next run downloads the picture.
    fake = PictureFails(media, media_host_404)
    run = run_args(tmp_path / "data", tmp_path / "artifacts", fake, lexicon)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]
    assert caught.value.code == "upstream_unavailable"
    assert read_catalog(tmp_path / "data")[("video", VIDEO_ID)].status == "failed"

    result = analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]

    assert result.scorer.name == MOST_REPLAYED_SCORER
    assert fake.formats.count(VIDEO_FORMAT_SELECTOR) == 2


@pytest.mark.ffmpeg
def test_a_drive_filling_up_with_unreadable_free_space_keeps_the_disk_space_error(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    def disk_usage(_path: object) -> SimpleNamespace:
        raise OSError("network drive gone")

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    fake = PictureFails(media, disk_full)
    run = run_args(tmp_path / "data", tmp_path / "artifacts", fake, lexicon)

    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]

    assert caught.value.code == "insufficient_disk_space"
    assert caught.value.message.startswith("Not enough disk space to download this video.")
    assert "GB" in caught.value.message


@pytest.mark.ffmpeg
def test_a_drive_filling_up_during_the_download_says_so_even_without_the_catalog(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    # R1e: the free-space message, not the generic one, and not an internal error when the full
    # drive also stops the catalog write.
    real_record = vod_mod.record

    def record(data_dir: Path, entry: CatalogEntry) -> None:
        if entry.object_type == "video":
            raise OSError(errno.ENOSPC, "No space left on device")
        real_record(data_dir, entry)

    monkeypatch.setattr(vod_mod, "record", record)
    fake = PictureFails(media, disk_full)
    run = run_args(tmp_path / "data", tmp_path / "artifacts", fake, lexicon)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]
    assert caught.value.code == "insufficient_disk_space"
    assert caught.value.message.startswith("Not enough disk space to download this video.")
    assert "GB" in caught.value.message

    # The next run downloads it; its own catalog write failing doesn't fail the analysis.
    result = analyze_vod(VIDEO_ID, **run)  # pyright: ignore[reportArgumentType]
    assert result.scorer.name == MOST_REPLAYED_SCORER


@pytest.mark.ffmpeg
@pytest.mark.parametrize(
    ("stderr", "kept"),
    [
        (b"[out#0/mp4] Error writing trailer: No space left on device", True),
        (b"[mov,mp4] moov atom not found", False),
    ],
)
def test_a_failed_join_keeps_the_picture_only_when_the_drive_was_full(
    tmp_path: Path, media: FakeYtDlp, stderr: bytes, kept: bool
) -> None:
    # R1e: a full drive during the join gives the free-space message and keeps the picture to
    # resume; a picture FFmpeg can't join is deleted, so the next run downloads it again.
    def runner(command: FFmpegCommand, /, *, timeout_s: float) -> CommandResult:
        if command.args and command.args[-1].endswith("full.part.mp4"):
            Path(command.args[-1]).write_bytes(b"half written")
            return CommandResult(1, b"", stderr)
        return run_subprocess(command, timeout_s=timeout_s)

    data = tmp_path / "data"
    fake = FakeYtDlp(media.audio, media.video)
    ingest = IngestTools(
        downloader=fake,
        runner=runner,
        clock=lambda: NOW,
        youtube_info=lambda _: info(),
        youtube_live_chat=no_live_chat,
    )
    if kept:
        with pytest.raises(InsufficientDiskSpaceError) as caught:
            ingest_vod(VIDEO_ID, data_dir=data, tools=ingest)
        assert caught.value.message.startswith("Not enough disk space to download this video.")
        assert "GB" in caught.value.message
    else:
        report = ingest_vod(VIDEO_ID, data_dir=data, tools=ingest)
        video = next(s for s in report.steps if s.step == "video")
        assert video.outcome == "failed"
    folder = youtube_video_path(data, VIDEO_ID).parent
    assert not (folder / "full.part.mp4").exists()
    assert bool(list(folder.glob("video.download.*"))) is kept


@pytest.mark.ffmpeg
def test_a_finished_picture_needs_room_only_for_the_join(
    tmp_path: Path, media: FakeYtDlp, monkeypatch: pytest.MonkeyPatch
) -> None:
    # R1f: with the whole picture here, the real sizes decide, not the bitrate estimate.
    data = tmp_path / "data"
    folder = youtube_video_path(data, VIDEO_ID).parent
    folder.mkdir(parents=True)
    staged = folder / "video.download.mp4"
    shutil.copyfile(media.video, staged)
    room = MARGIN_BYTES + staged.stat().st_size + media.audio.stat().st_size + 2**20
    estimate = 2 * int(DURATION_S * VIDEO_BYTES_PER_S_ESTIMATE) + MARGIN_BYTES
    assert room < estimate
    set_free_space(monkeypatch, room)

    joined = youtube_mod.download_youtube_video(
        VIDEO_ID, data_dir=data, audio_file=media.audio, duration_s=DURATION_S, downloader=media
    )

    assert media.formats == []  # the staged picture was used
    assert youtube_mod._joined_problem(joined, DURATION_S, None) is None


class ReportingYtDlp(FakeYtDlp):
    """`FakeYtDlp` that reports the picture download's fractions like yt-dlp."""

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        if request.format == VIDEO_FORMAT_SELECTOR and request.on_progress is not None:
            request.on_progress(0.5)
            request.on_progress(1.0)
        return super().__call__(request)


@pytest.mark.ffmpeg
def test_a_named_baseline_skips_the_heatmap_and_reports_picture_progress(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon, monkeypatch: pytest.MonkeyPatch
) -> None:
    from autoclipper.analyze import YOUTUBE_DOWNLOAD_SHARE
    from autoclipper.ingest.youtube import AUDIO_SHARE

    def not_read(_data_dir: Path, _video_id: str) -> object:
        raise AssertionError("a named baseline must not read the heatmap")

    monkeypatch.setattr("autoclipper.analyze.read_youtube_heatmap", not_read)
    downloader = ReportingYtDlp(media.audio, media.video)
    fractions: list[tuple[str, float]] = []

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(downloader, lambda _: info()),
        lexicon=lexicon,
        baseline="loudness",
        clock=lambda: NOW,
        on_stage_fraction=lambda stage, fraction: fractions.append((stage, fraction)),
    )

    assert result.scorer.name == "loudness"
    assert "most_replayed_missing" not in {w.code for w in result.warnings}
    assert fractions == [
        (
            "downloading_audio",
            round(
                (AUDIO_SHARE + fraction * (1.0 - AUDIO_SHARE)) * YOUTUBE_DOWNLOAD_SHARE,
                4,
            ),
        )
        for fraction in (0.5, 1.0)
    ]


# --- YouTube live chat replay ------------------------------------------------------------------


@pytest.mark.ffmpeg
def test_a_youtube_video_with_chat_keeps_most_replayed_and_grades_chat(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    data = tmp_path / "data"
    result = analyze_vod(
        VIDEO_ID,
        data_dir=data,
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(), live_chat=writes_live_chat, salt=CHAT_SALT),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    # The curve stays the default ranking; chat feeds the grades, explanations and timeline.
    assert result.scorer.name == MOST_REPLAYED_SCORER
    assert result.n_chat_messages == 5
    codes = {w.code for w in result.warnings}
    assert "chat_missing" not in codes
    assert "most_replayed_missing" not in codes
    assert result.activity is not None
    assert result.activity.chat is not None
    top = result.candidates[0]
    assert top.grades is not None
    assert top.grades.most_replayed is not None
    assert top.grades.chat.grade in {"A", "B", "C", "D"}
    assert "no chat replay" not in top.grades.chat.note
    assert top.grades.viewer_clips.grade is None
    assert top.signal_strength is not None
    assert top.signal_strength.chat_z is not None
    assert any(d.kind == "chat_rate" for d in top.signal_details)

    chat = pl.read_parquet(chat_path(data, VIDEO_ID))
    assert chat.height == 5
    assert chat.columns == tables.CHAT_MESSAGES.names
    assert read_catalog(data)[("chat", VIDEO_ID)].status == "ok"
    assert not youtube_live_chat_raw_path(data, VIDEO_ID).exists()


@pytest.mark.ffmpeg
def test_a_youtube_video_with_chat_and_no_curve_ranks_by_chat_and_loudness(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    def app_model() -> AppModel:
        raise AssertionError("the app model must not be used for a YouTube video")

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            media,
            lambda _: info(heatmap=None),
            live_chat=writes_live_chat,
            salt=CHAT_SALT,
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
        app_model=app_model,
    )

    assert result.scorer.name == "chat_loudness"
    assert result.scorer.kind == "heuristic"
    warning = next(w for w in result.warnings if w.code == "most_replayed_missing")
    assert warning.message == MOST_REPLAYED_MISSING_CHAT
    assert result.n_chat_messages == 5
    assert result.window_scores is not None
    assert result.window_scores.rules_median is not None
    top = result.candidates[0]
    assert top.grades is not None
    assert top.grades.most_replayed is None
    assert top.grades.chat.grade is not None


@pytest.mark.ffmpeg
def test_an_explicit_chat_loudness_scorer_wins_over_the_curve(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(), live_chat=writes_live_chat, salt=CHAT_SALT),
        lexicon=lexicon,
        clock=lambda: NOW,
        baseline="chat_loudness",
    )

    assert result.scorer.name == "chat_loudness"
    assert result.n_chat_messages == 5
    top = result.candidates[0]
    assert top.grades is not None
    assert top.grades.chat.grade is not None
    assert top.grades.most_replayed is None


@pytest.mark.ffmpeg
def test_a_youtube_video_with_chat_and_an_explicit_scorer_uses_chat(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(), live_chat=writes_live_chat, salt=CHAT_SALT),
        lexicon=lexicon,
        clock=lambda: NOW,
        baseline="chat_spike",
    )

    assert result.scorer.name == "chat_spike"
    assert result.n_chat_messages == 5
    top = result.candidates[0]
    assert top.grades is not None
    assert top.grades.chat.grade is not None
    assert top.grades.most_replayed is None


@pytest.mark.ffmpeg
def test_a_youtube_video_with_chat_and_a_curve_out_of_range_ranks_by_chat(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    short = [{"start_time": 0.0, "end_time": 20.0, "value": 1.0}]
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(
            media, lambda _: info(heatmap=short), live_chat=writes_live_chat, salt=CHAT_SALT
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
        range_start_s=60.0,
        range_end_s=DURATION_S,
    )

    assert result.scorer.name == "chat_loudness"
    warning = next(w for w in result.warnings if w.code == "most_replayed_missing")
    assert warning.message == MOST_REPLAYED_NOT_IN_RANGE_CHAT
    assert result.window_scores is not None
    assert result.window_scores.rules_median is not None


@pytest.mark.ffmpeg
def test_a_failed_youtube_chat_fetch_warns_and_still_ranks_by_most_replayed(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    def failing_live_chat(_video_id: str, _raw_path: Path) -> bool:
        raise RuntimeError("network failed")

    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(), live_chat=failing_live_chat, salt=CHAT_SALT),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    assert result.scorer.name == MOST_REPLAYED_SCORER
    warning = next(w for w in result.warnings if w.code == "chat_missing")
    assert warning.reason == "download_failed"
    assert warning.message.startswith("The chat couldn't be downloaded from YouTube")
    assert result.n_chat_messages is None
    top = result.candidates[0]
    assert top.grades is not None
    assert top.grades.chat.grade is None
    assert "couldn't be downloaded" in top.grades.chat.note
    assert top.grades.most_replayed is not None
    assert not youtube_live_chat_raw_path(tmp_path / "data", VIDEO_ID).exists()


@pytest.mark.ffmpeg
def test_ingest_reads_and_saves_a_youtube_live_chat(tmp_path: Path, media: FakeYtDlp) -> None:
    data = tmp_path / "data"
    report = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(media, lambda _: info(), live_chat=writes_live_chat, salt=CHAT_SALT),
    )

    chat_step = next(s for s in report.steps if s.step == "chat")
    assert chat_step.outcome == "ok"
    assert "5 messages" in chat_step.detail
    chat = pl.read_parquet(chat_path(data, VIDEO_ID))
    assert chat.height == 5
    assert chat.columns == tables.CHAT_MESSAGES.names
    entry = read_catalog(data)[("chat", VIDEO_ID)]
    assert entry.status == "ok"
    assert entry.tool is not None
    assert entry.tool.startswith("yt-dlp@")
    assert not youtube_live_chat_raw_path(data, VIDEO_ID).exists()

    calls: list[str] = []

    def counting_live_chat(video_id: str, raw_path: Path) -> bool:
        calls.append(video_id)
        return writes_live_chat(video_id, raw_path)

    again = ingest_vod(
        VIDEO_ID,
        data_dir=data,
        tools=tools(media, lambda _: info(), live_chat=counting_live_chat, salt=CHAT_SALT),
    )
    assert next(s for s in again.steps if s.step == "chat").outcome == "skipped"
    assert calls == []


@pytest.mark.ffmpeg
def test_without_a_salt_a_youtube_live_chat_fails_with_chat_missing(
    tmp_path: Path, media: FakeYtDlp, lexicon: Lexicon
) -> None:
    result = analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=tools(media, lambda _: info(), live_chat=writes_live_chat, salt=None),
        lexicon=lexicon,
        clock=lambda: NOW,
    )

    warning = next(w for w in result.warnings if w.code == "chat_missing")
    assert warning.reason == "download_failed"
    assert result.n_chat_messages is None
    assert not youtube_live_chat_raw_path(tmp_path / "data", VIDEO_ID).exists()
    # The video's curve still ranked it; the raw chat was never parsed or kept.
    assert result.scorer.name == MOST_REPLAYED_SCORER
