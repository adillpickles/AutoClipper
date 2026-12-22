"""Tests for captioning a highlights segment from given words instead of transcribing."""

from collections.abc import Sequence
from pathlib import Path

import pytest

import autoclipper.export.highlights as highlights_mod
from autoclipper.export.captions import (
    DEFAULT_CAPTION_STYLE,
    CaptionLine,
    CaptionOptions,
    CaptionStyle,
    Word,
)
from autoclipper.export.encode import EncodeSettings
from autoclipper.export.highlights import HighlightsRequest, Segment, render_highlights
from autoclipper.ffmpeg import ffmpeg_command, run_command

pytestmark = pytest.mark.ffmpeg

TIMEOUT_S = 240.0
TOLERANCE_S = EncodeSettings().duration_tolerance_s


def black_video_with_tone(path: Path, seconds: float = 12.0) -> Path:
    """A black 16:9 video carrying a 440 Hz tone, like tests/export/test_captions.py's."""
    command = ffmpeg_command(
        "-y",
        *("-f", "lavfi", "-i", f"color=black:size=640x360:rate=25:duration={seconds}"),
        *(
            "-f",
            "lavfi",
            "-i",
            f"aevalsrc='0.5*sin(2*PI*440*t)':sample_rate=48000:duration={seconds}",
        ),
        *("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"),
        "-shortest",
        path,
    )
    run_command(command, timeout_s=TIMEOUT_S)
    return path


def bright_pixels(video: Path, at_s: float, tmp_path: Path) -> int:
    """Pixels brighter than 200 in the lower half of the frame at `at_s` (white caption text)."""
    gray = tmp_path / f"frame-{at_s:.2f}.gray"
    run_command(
        ffmpeg_command(
            "-y",
            *("-ss", f"{at_s:.3f}", "-i", video, "-frames:v", "1"),
            *("-vf", "crop=iw:ih/2:0:ih/2,format=gray", "-f", "rawvideo", gray),
        ),
        timeout_s=TIMEOUT_S,
    )
    return sum(1 for value in gray.read_bytes() if value > 200)


def capture_caption_lines(
    monkeypatch: pytest.MonkeyPatch,
) -> list[list[CaptionLine]]:
    """Record the caption lines given to `ass_subtitles` for each captioned segment."""
    seen: list[list[CaptionLine]] = []
    original = highlights_mod.ass_subtitles

    def spy(
        lines: Sequence[CaptionLine],
        *,
        play_res: tuple[int, int],
        style: CaptionStyle = DEFAULT_CAPTION_STYLE,
        center_y: int | None = None,
        options: CaptionOptions | None = None,
    ) -> str:
        seen.append(list(lines))
        return original(lines, play_res=play_res, style=style, center_y=center_y, options=options)

    monkeypatch.setattr(highlights_mod, "ass_subtitles", spy)
    return seen


def test_segments_with_given_words_render_without_calling_the_transcriber(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class NeverTranscriber:
        def __call__(self, wav: Path) -> list[Word]:
            raise AssertionError("transcriber was called though every segment had words")

    seen = capture_caption_lines(monkeypatch)
    source = black_video_with_tone(tmp_path / "vod.mp4")
    chosen = [
        Segment("c001", 1.0, 4.0, caption_words=(Word("REUSED", 0.4, 1.4),)),
        Segment("c002", 6.0, 9.0, caption_words=(Word("REUSED", 0.4, 1.4),)),
    ]

    rendered = render_highlights(
        HighlightsRequest(
            source=source, segments=chosen, output=tmp_path / "out.mp4", captions=True
        ),
        transcriber=NeverTranscriber(),  # type: ignore[arg-type]
    )

    assert rendered.duration_s == pytest.approx(6.0, abs=2 * TOLERANCE_S)
    assert [line.text for lines in seen for line in lines] == ["REUSED", "REUSED"]
    # The word at 0.4-1.4 s of each 3 s segment: 0.4-1.4 and 3.4-4.4 in the video.
    assert bright_pixels(rendered.output, 0.8, tmp_path) > 1000
    assert bright_pixels(rendered.output, 3.8, tmp_path) > 1000
    assert bright_pixels(rendered.output, 2.6, tmp_path) == 0


def test_words_past_the_segment_end_or_before_its_start_are_dropped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class NeverTranscriber:
        def __call__(self, wav: Path) -> list[Word]:
            raise AssertionError("transcriber was called though the segment had words")

    seen = capture_caption_lines(monkeypatch)
    source = black_video_with_tone(tmp_path / "vod.mp4")
    chosen = [
        Segment(
            "c001",
            1.0,
            4.0,
            caption_words=(
                Word("NEG", -0.5, 0.1),
                Word("KEPT", 0.5, 1.2),
                Word("CUTEND", 2.5, 3.5),
                Word("PAST", 3.2, 3.8),
            ),
        )
    ]

    render_highlights(
        HighlightsRequest(
            source=source, segments=chosen, output=tmp_path / "out.mp4", captions=True
        ),
        transcriber=NeverTranscriber(),  # type: ignore[arg-type]
    )

    lines = seen[0]
    assert [line.text for line in lines] == ["KEPT", "CUTEND"]
    assert lines[1].end_s == pytest.approx(3.0)


def test_one_transcribed_segment_calls_the_transcriber_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class CountingTranscriber:
        def __init__(self) -> None:
            self.calls = 0

        def __call__(self, wav: Path) -> list[Word]:
            self.calls += 1
            return [Word("SPOKEN", 0.4, 1.4)]

    transcriber = CountingTranscriber()
    seen = capture_caption_lines(monkeypatch)
    source = black_video_with_tone(tmp_path / "vod.mp4")
    chosen = [
        Segment("c001", 1.0, 4.0, caption_words=(Word("REUSED", 0.4, 1.4),)),
        Segment("c002", 6.0, 9.0),
    ]

    rendered = render_highlights(
        HighlightsRequest(
            source=source, segments=chosen, output=tmp_path / "out.mp4", captions=True
        ),
        transcriber=transcriber,  # type: ignore[arg-type]
    )

    assert transcriber.calls == 1
    assert [line.text for lines in seen for line in lines] == ["REUSED", "SPOKEN"]
    assert bright_pixels(rendered.output, 0.8, tmp_path) > 1000
    assert bright_pixels(rendered.output, 3.8, tmp_path) > 1000


def test_an_empty_tuple_renders_no_captions_and_never_transcribes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class NeverTranscriber:
        def __call__(self, wav: Path) -> list[Word]:
            raise AssertionError("a silent segment asked for words must not transcribe")

    seen = capture_caption_lines(monkeypatch)
    source = black_video_with_tone(tmp_path / "vod.mp4")
    chosen = [Segment("c001", 1.0, 4.0, caption_words=())]

    rendered = render_highlights(
        HighlightsRequest(
            source=source, segments=chosen, output=tmp_path / "out.mp4", captions=True
        ),
        transcriber=NeverTranscriber(),  # type: ignore[arg-type]
    )

    assert rendered.duration_s == pytest.approx(3.0, abs=2 * TOLERANCE_S)
    assert seen == [[]]
    assert bright_pixels(rendered.output, 1.5, tmp_path) == 0
