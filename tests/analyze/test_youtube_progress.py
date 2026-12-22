"""A YouTube job's download progress (#376): the audio, then the picture, in one rising stage.

yt-dlp is faked (its info dict and its downloads, which report their progress); FFmpeg runs for
real, as in test_analyze_youtube.py.
"""

import shutil
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import pytest

from autoclipper.analyze import YOUTUBE_DOWNLOAD_SHARE, analyze_vod
from autoclipper.features.chat import Lexicon, load_lexicon
from autoclipper.ffmpeg import ffmpeg_command, run_command
from autoclipper.ingest.media import DownloadedMedia, DownloadRequest
from autoclipper.ingest.vod import IngestTools
from autoclipper.ingest.youtube import VIDEO_FORMAT_SELECTOR

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"
YT = "AbCdEfGhIjK"
VIDEO_ID = f"yt-{YT}"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
DURATION_S = 90.0


def _info(_url: str) -> dict[str, object]:
    return {
        "id": YT,
        "title": "A YouTube replay",
        "channel": "Some Channel",
        "channel_id": "UCabcdefghijklmnopqrstuv",
        "duration": DURATION_S,
        "live_status": "not_live",
        "timestamp": 1764000000,
        "heatmap": [
            {"start_time": i * 9.0, "end_time": (i + 1) * 9.0, "value": 0.5 if i != 5 else 1.0}
            for i in range(10)
        ],
    }


class ReportingYtDlp:
    """Copies generated media like yt-dlp would, reporting 0, a quarter, half and all of it."""

    def __init__(self, audio: Path, video: Path) -> None:
        self.audio = audio
        self.video = video

    def __call__(self, request: DownloadRequest, /) -> DownloadedMedia:
        source = self.video if request.format == VIDEO_FORMAT_SELECTOR else self.audio
        for fraction in (0.0, 0.25, 0.5, 1.0):
            if request.on_progress is not None:
                request.on_progress(fraction)
        path = request.output_dir / f"{request.stem}{source.suffix}"
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, path)
        return DownloadedMedia(path, DURATION_S)


@pytest.fixture(scope="module")
def lexicon() -> Lexicon:
    return load_lexicon(LEXICON_PATH)


@pytest.mark.ffmpeg
def test_the_download_stage_rises_and_ends_where_the_estimate_expects(
    tmp_path: Path, make_test_media: Callable[..., Path], lexicon: Lexicon
) -> None:
    audio = make_test_media("source.m4a", duration_s=DURATION_S, video_size=None, tone_hz=None)
    video = make_test_media(
        "video.mp4", duration_s=DURATION_S, video_size=(64, 36), frame_rate=5, tone_hz=None
    )
    picture = video.with_name("video-noaudio.mp4")
    run_command(ffmpeg_command("-y", "-i", video, "-an", "-c", "copy", picture), timeout_s=60)
    reported: list[tuple[str, float]] = []

    analyze_vod(
        VIDEO_ID,
        data_dir=tmp_path / "data",
        artifacts_dir=tmp_path / "artifacts",
        tools=IngestTools(
            downloader=ReportingYtDlp(audio, picture),
            clock=lambda: NOW,
            youtube_info=_info,
            youtube_live_chat=lambda *_: False,
        ),
        lexicon=lexicon,
        clock=lambda: NOW,
        on_stage_fraction=lambda stage, fraction: reported.append((stage, fraction)),
    )

    download = [fraction for stage, fraction in reported if stage == "downloading_audio"]
    assert download, "the download stage reported no progress"
    # One rising measure across both downloads (the estimate restarts on a drop) ...
    assert download == sorted(download)
    # ... that ends with the downloads where the estimate's measured share ends: past it, the
    # estimate would count the last of the picture as already downloaded.
    assert download[-1] == pytest.approx(YOUTUBE_DOWNLOAD_SHARE, abs=1e-3)
