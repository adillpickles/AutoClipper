"""The `autoclipper export` and `autoclipper highlights` caption option flags (#313).

`--caption-text-color`, `--caption-stroke-color`, `--caption-highlight-color` and
`--caption-placement` reach the renderers as `CaptionOptions`, so the caption renderer can be
exercised without the server. Renders are faked; nothing is encoded.
"""

import re
from datetime import UTC, datetime
from pathlib import Path

import pytest
from typer.testing import CliRunner

import autoclipper.export.clip as export_clip_mod
import autoclipper.export.highlights as export_highlights_mod
import autoclipper.ffmpeg as ffmpeg_mod
from autoclipper.analysis import AnalysisResult, Candidate, ScorerInfo, VodSummary
from autoclipper.cli import ExitCode, app
from autoclipper.export.captions import CaptionOptions
from autoclipper.export.clip import ClipSpec
from autoclipper.export.cut import ContextPadding, CutPlan, Interval
from autoclipper.export.encode import ExportResult
from autoclipper.export.highlights import HighlightsRequest, HighlightsResult
from autoclipper.export.reframe import CenterCrop, PixelRect, ReframePlan
from autoclipper.ffmpeg import MediaInfo, VideoStream

runner = CliRunner()
STYLED_FLAGS = [
    "--caption-text-color",
    "#00ff00",
    "--caption-stroke-color",
    "#FFFFFF",
    "--caption-highlight-color",
    "#ffff00",
    "--caption-placement",
    "top",
]
STYLED = CaptionOptions(
    text_color="#00FF00", stroke_color="#FFFFFF", highlight_color="#FFFF00", placement="top"
)


def _plain(output: str) -> str:
    return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", output)


def _export(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flags: list[str]
) -> tuple[int, str, list[ClipSpec]]:
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seen: list[ClipSpec] = []

    def fake_render(spec: ClipSpec, **_: object) -> ExportResult:
        seen.append(spec)
        interval = Interval(1.0, 5.0)
        return ExportResult(
            output=spec.output,
            cut=CutPlan(interval, ContextPadding(), interval, False, False),
            layout=CenterCrop(),
            reframe=ReframePlan(PixelRect(0, 0, 540, 960), scaled_width=1080, scaled_height=1920),
            duration_s=4.0,
            width=1080,
            height=1920,
            video_codec="h264",
            audio_codec="aac",
            silent_audio=False,
        )

    monkeypatch.setattr(export_clip_mod, "render_clip", fake_render)
    result = runner.invoke(
        app,
        [
            "export",
            str(video),
            "--start",
            "1",
            "--end",
            "5",
            "--output",
            str(tmp_path / "c.mp4"),
            *flags,
        ],
    )
    return result.exit_code, _plain(result.output), seen


@pytest.mark.parametrize(
    ("flags", "captions", "options"),
    [
        pytest.param([], False, None, id="none"),
        pytest.param(STYLED_FLAGS, True, STYLED, id="all-imply-captions"),
        pytest.param(
            ["--caption-placement", "center"],
            True,
            CaptionOptions(placement="center"),
            id="placement-only",
        ),
    ],
)
def test_export_passes_the_caption_options(
    flags: list[str],
    captions: bool,
    options: CaptionOptions | None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    code, output, seen = _export(tmp_path, monkeypatch, flags)

    assert code == ExitCode.SUCCESS, output
    assert [(spec.captions, spec.caption_options) for spec in seen] == [(captions, options)]


@pytest.mark.parametrize(
    ("flag", "value"),
    [
        ("--caption-text-color", "green"),
        ("--caption-stroke-color", "#FFF"),
        ("--caption-highlight-color", "#GG0000"),
    ],
)
def test_export_rejects_a_colour_that_is_not_rrggbb(
    flag: str, value: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    code, output, seen = _export(tmp_path, monkeypatch, [flag, value])

    assert code == ExitCode.USER_ERROR
    assert f"invalid {flag}" in output
    assert seen == []


def test_export_rejects_an_unknown_placement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    code, output, seen = _export(tmp_path, monkeypatch, ["--caption-placement", "middle"])

    assert code == ExitCode.USER_ERROR
    assert "middle" in output
    assert seen == []


@pytest.mark.parametrize(
    ("flags", "options"),
    [
        # Still a caption option, so it still turns captions on.
        pytest.param([], CaptionOptions(), id="alone"),
        pytest.param(
            ["--caption-text-color", "#00ff00"],
            CaptionOptions(text_color="#00FF00"),
            id="with-a-colour",
        ),
    ],
)
def test_export_takes_the_deprecated_bottom_placement_as_the_style_s_own(
    flags: list[str], options: CaptionOptions, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # `bottom` was dropped in #353: four of the five styles already sit there.
    code, output, seen = _export(tmp_path, monkeypatch, [*flags, "--caption-placement", "bottom"])

    assert code == ExitCode.SUCCESS, output
    assert [(spec.captions, spec.caption_options) for spec in seen] == [(True, options)]
    notices = [line for line in output.splitlines() if "deprecated" in line]
    assert notices == [
        "Note: --caption-placement bottom is deprecated and uses the style's own placement; "
        "leave it out (or pass top or center)."
    ]


def test_highlights_passes_the_caption_options(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis = AnalysisResult(
        generated_at=datetime(2026, 11, 28, 12, 0, tzinfo=UTC),
        vod=VodSummary(
            video_id="9000000100",
            title="Synthetic test stream",
            broadcaster_id="9000000000",
            broadcaster_display_name="Streamer_000",
            duration_s=20.0,
            created_at=datetime(2026, 10, 1, 18, 0, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        candidates=(
            Candidate(
                candidate_id="c001",
                rank=1,
                score=1.0,
                start_s=1.0,
                end_s=4.0,
                source="discovered",
                n_viewer_clips=0,
                top_signals=(),
            ),
        ),
    )
    result_file = tmp_path / "result.json"
    result_file.write_text(analysis.model_dump_json(), encoding="utf-8")
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"stub")
    seen: list[HighlightsRequest] = []

    def fake_render(request: HighlightsRequest) -> HighlightsResult:
        seen.append(request)
        return HighlightsResult(
            output=request.output,
            segments=tuple(request.segments),
            order=request.order,
            captions=request.captions,
            duration_s=3.0,
            width=1920,
            height=1080,
            video_codec="h264",
            audio_codec="aac",
        )

    monkeypatch.setattr(
        ffmpeg_mod,
        "probe",
        lambda path: MediaInfo(
            path=path,
            format_name="mp4",
            duration_s=20.0,
            streams=(VideoStream(index=0, codec_name="h264", width=1920, height=1080),),
        ),
    )
    monkeypatch.setattr(export_highlights_mod, "render_highlights", fake_render)

    result = runner.invoke(
        app,
        [
            "highlights",
            str(result_file),
            "--video",
            str(video),
            "--out",
            str(tmp_path / "h.mp4"),
            *STYLED_FLAGS,
        ],
    )

    assert result.exit_code == ExitCode.SUCCESS, result.output
    assert [(r.captions, r.caption_options) for r in seen] == [(True, STYLED)]
