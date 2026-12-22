"""Edge cases of autoclipper.ffmpeg: configured-path failures and timeout stderr."""

import subprocess
from pathlib import Path

import pytest

from autoclipper import ffmpeg as ffmpeg_module
from autoclipper.config import get_settings
from autoclipper.ffmpeg import (
    FFMPEG,
    FFmpegCommand,
    FFmpegNotFoundError,
    FFmpegTimeoutError,
    find_program,
    run_command,
)


def test_find_program_reports_an_invalid_configured_ffmpeg_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing = tmp_path / "private-bin" / "ffmpeg.exe"
    monkeypatch.setenv("AUTOCLIPPER_FFMPEG_PATH", str(missing))
    get_settings.cache_clear()

    with pytest.raises(FFmpegNotFoundError) as excinfo:
        find_program(FFMPEG)

    error = excinfo.value
    assert error.program == FFMPEG
    assert "AUTOCLIPPER_FFMPEG_PATH" in str(error)
    assert "does not exist" in str(error)


def test_timeout_keeps_the_stderr_written_before_the_kill(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_find_program(program: str) -> Path:
        del program
        return Path("ffmpeg")

    def fake_run(*args: object, **kwargs: object) -> object:
        del args, kwargs
        raise subprocess.TimeoutExpired(
            cmd=["ffmpeg"], timeout=2.5, stderr=b"partial encode output\n"
        )

    monkeypatch.setattr(ffmpeg_module, "find_program", fake_find_program)
    monkeypatch.setattr(ffmpeg_module, "run_captured", fake_run)
    command = FFmpegCommand(("ffmpeg", "-i", "in.mp4", "out.mp4"))

    with pytest.raises(FFmpegTimeoutError) as excinfo:
        run_command(command, timeout_s=2.5)

    error = excinfo.value
    assert error.timeout_s == 2.5
    assert error.stderr_tail == "partial encode output"
    assert "partial encode output" in str(error)
    assert "(no output on stderr)" not in str(error)


def test_timeout_without_stderr_says_so(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_find_program(program: str) -> Path:
        del program
        return Path("ffmpeg")

    def fake_run(*args: object, **kwargs: object) -> object:
        del args, kwargs
        raise subprocess.TimeoutExpired(cmd=["ffmpeg"], timeout=1.0)

    monkeypatch.setattr(ffmpeg_module, "find_program", fake_find_program)
    monkeypatch.setattr(ffmpeg_module, "run_captured", fake_run)

    with pytest.raises(FFmpegTimeoutError, match=r"\(no output on stderr\)"):
        run_command(FFmpegCommand(("ffmpeg", "-version")), timeout_s=1.0)


def test_stderr_tail_truncates_a_long_line_without_a_newline() -> None:
    stderr = b"x" * (ffmpeg_module.STDERR_TAIL_BYTES + 200)

    tail = ffmpeg_module._stderr_tail(stderr)  # pyright: ignore[reportPrivateUsage]

    assert tail.startswith("[earlier output truncated]\n")
    assert tail.endswith("x" * 100)
    assert len(tail) == len("[earlier output truncated]\n") + ffmpeg_module.STDERR_TAIL_BYTES
