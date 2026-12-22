"""Edge cases of `autoclipper.api.mock`."""

from pathlib import Path

import pytest

from autoclipper.api import mock
from autoclipper.ffmpeg import CommandResult, FFmpegCommand, FFmpegError


def test_mock_timeline_series_without_activity_is_empty() -> None:
    scenario = mock.scenario_for("9000000006")
    assert scenario.result is not None
    assert scenario.result.activity is None

    assert mock.mock_timeline_series(scenario.result, 0.0, 10.0, 4) == (None, None)


def test_mock_timeline_series_skips_a_family_the_activity_lacks() -> None:
    scenario = mock.scenario_for("9000000001")
    assert scenario.result is not None
    audio_only = scenario.result.model_copy(
        update={"activity": mock.mock_activity(60.0, loud_peaks=((20.0, 0.8),), chat=False)}
    )
    chat_only = scenario.result.model_copy(
        update={"activity": mock.mock_activity(60.0, chat_peaks=((20.0, 0.8),), loudness=False)}
    )

    waveform, chat = mock.mock_timeline_series(audio_only, 0.0, 10.0, 3)
    assert waveform is not None
    assert len(waveform) == 3
    assert all(0.0 <= peak <= 1.0 for peak in waveform)
    assert chat is None

    waveform, chat = mock.mock_timeline_series(chat_only, 0.0, 10.0, 3)
    assert waveform is None
    assert chat is not None
    assert len(chat) == 3
    assert all(rate is not None and rate >= 0.0 for rate in chat)


def test_build_filmstrip_runs_one_ffmpeg_pass_and_writes_the_sprite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "sprites" / "clip.jpg"
    commands: list[tuple[FFmpegCommand, float]] = []

    def fake_run(command: FFmpegCommand, *, timeout_s: float) -> CommandResult:
        commands.append((command, timeout_s))
        partial = Path(command.args[-1])
        assert partial.name == "clip.part.jpg"
        partial.write_bytes(b"\xff\xd8jpeg-sprite")
        return CommandResult(0)

    monkeypatch.setattr(mock, "run_command", fake_run)

    mock.build_filmstrip(
        source,
        (2.0, 4.0, 6.0),
        output,
        tile_width=160,
        tile_height=90,
        origin_s=1.0,
    )

    assert output.read_bytes() == b"\xff\xd8jpeg-sprite"
    assert not output.with_name("clip.part.jpg").exists()
    assert len(commands) == 1
    command, timeout_s = commands[0]
    args = list(command.args)
    assert timeout_s == 60.0
    assert args[args.index("-ss") + 1] == "1.000"
    assert args[args.index("-t") + 1] == "6.000"
    assert Path(args[args.index("-i") + 1]) == source.absolute()
    assert args[args.index("-vf") + 1] == (
        "fps=1/2.000000,scale=160:90:force_original_aspect_ratio=decrease,"
        "pad=160:90:(ow-iw)/2:(oh-ih)/2,tile=3x1"
    )
    assert args[args.index("-frames:v") + 1] == "1"
    assert args[args.index("-q:v") + 1] == "5"
    assert args[args.index("-f") + 1] == "image2"
    assert Path(args[-1]) == output.with_name("clip.part.jpg").absolute()


def test_build_filmstrip_uses_one_second_gap_for_a_single_frame(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "strip.jpg"
    seen: list[FFmpegCommand] = []

    def fake_run(command: FFmpegCommand, *, timeout_s: float) -> CommandResult:
        seen.append(command)
        Path(command.args[-1]).write_bytes(b"\xff\xd8one-frame")
        return CommandResult(0)

    monkeypatch.setattr(mock, "run_command", fake_run)

    mock.build_filmstrip(source, (0.0,), output, tile_width=32, tile_height=18)

    assert output.read_bytes() == b"\xff\xd8one-frame"
    args = list(seen[0].args)
    assert args[args.index("-ss") + 1] == "0.000"
    assert args[args.index("-t") + 1] == "1.000"
    assert args[args.index("-vf") + 1] == (
        "fps=1/1.000000,scale=32:18:force_original_aspect_ratio=decrease,"
        "pad=32:18:(ow-iw)/2:(oh-ih)/2,tile=1x1"
    )


def test_build_filmstrip_cleans_up_and_reraises_a_ffmpeg_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "vod.mp4"
    source.write_bytes(b"video")
    output = tmp_path / "strip.jpg"

    def fail_run(command: FFmpegCommand, *, timeout_s: float) -> CommandResult:
        Path(command.args[-1]).write_bytes(b"partial")
        raise FFmpegError("ffmpeg failed")

    monkeypatch.setattr(mock, "run_command", fail_run)

    with pytest.raises(FFmpegError, match="ffmpeg failed"):
        mock.build_filmstrip(source, (0.0, 1.0), output, tile_width=10, tile_height=10)

    assert not output.exists()
    assert not output.with_name("strip.part.jpg").exists()
