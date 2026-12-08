"""The analyze pipeline on a YouTube video (#376): yt-dlp details, "Most replayed" ranking.

yt-dlp is faked twice: its info dict (`IngestTools.youtube_info`) and its downloads (a fake
`Downloader` copying generated media). FFmpeg runs for real: it checks the audio, converts it
and joins the video with it.
"""

import shutil
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path

import pytest

from autoclipper.analyze import (
    MOST_REPLAYED_MISSING,
    MOST_REPLAYED_NOT_IN_RANGE,
    MOST_REPLAYED_SCORER,
    YOUTUBE_VIDEO_MISSING,
    AnalyzeError,
    analyze_vod,
)
from autoclipper.export.clip import ClipSpec, render_clip
from autoclipper.export.cut import Interval
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ingest import youtube as youtube_mod
from autoclipper.ingest.catalog import read_catalog
from autoclipper.ingest.media import DownloadedMedia, DownloadRequest
from autoclipper.ingest.vod import IngestTools, StepResult, ingest_vod, read_broadcaster
from autoclipper.ingest.youtube import (
    CURVE_RECHECK_AFTER,
    NO_SPACE_PREFIX,
    VIDEO_FORMAT_SELECTOR,
    youtube_meta_path,
    youtube_video_path,
)

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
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


def tools(fake: FakeYtDlp | None, fetch: Callable[[str], Mapping[str, object]]) -> IngestTools:
    return IngestTools(downloader=fake, clock=lambda: NOW, youtube_info=fetch)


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
    assert top.display_score is not None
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
    # The Twitch-only steps leave no catalog rows; the channel is cached for the result.
    catalog = read_catalog(data)
    assert {step for step, key in catalog if key == VIDEO_ID} == {"vod_meta", "audio", "video"}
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
def test_the_ingest_reports_the_twitch_only_steps_as_skipped(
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
        "chat": "skipped",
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
    monkeypatch.setattr(youtube_mod, "free_bytes", lambda _directory: 10 * 1024 * 1024)
    with pytest.raises(AnalyzeError) as caught:
        analyze_vod(
            VIDEO_ID,
            data_dir=tmp_path / "data",
            artifacts_dir=tmp_path / "artifacts",
            tools=tools(media, lambda _: info()),
            lexicon=lexicon,
            clock=lambda: NOW,
        )
    assert caught.value.code == "upstream_unavailable"
    assert "free disk space" in caught.value.message
    assert "GB" in caught.value.message
    assert VIDEO_FORMAT_SELECTOR not in media.formats


@pytest.mark.ffmpeg
def test_a_full_drive_stops_before_the_join(
    tmp_path: Path, media: FakeYtDlp, monkeypatch: pytest.MonkeyPatch
) -> None:
    answers = iter([10**12, 1])  # room for the download, then none left for the join
    monkeypatch.setattr(youtube_mod, "free_bytes", lambda _directory: next(answers))
    data = tmp_path / "data"
    report = ingest_vod(VIDEO_ID, data_dir=data, tools=tools(media, lambda _: info()))

    video = next(step for step in report.steps if step.step == "video")
    assert video.outcome == "failed"
    assert video.detail.startswith(NO_SPACE_PREFIX)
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

        ingest = IngestTools(downloader=media, clock=lambda: at, youtube_info=fetch)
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
