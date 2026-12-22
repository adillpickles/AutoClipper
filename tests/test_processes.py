"""Tests for `autoclipper.processes`: a stopped tool takes everything it started with it.

The tools are small Python programs that start a program of their own, as TwitchDownloaderCLI
starts FFmpeg.
"""

import contextlib
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path

import pytest

from autoclipper.ffmpeg import FFmpegCommand, FFmpegTimeoutError, run_subprocess
from autoclipper.ingest.chat import run_command
from autoclipper.processes import run_captured

# In a virtual environment on Windows, `sys.executable` is itself a launcher for this one.
PYTHON: str = getattr(sys, "_base_executable", sys.executable)

HELPER_LIFE_S = 60
"""How long the tool's own program runs when nobody stops it."""

# Starts a helper that shares the tool's output pipes, writes down its process ID, and waits.
TOOL = f"""
import pathlib, subprocess, sys, time
helper = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep({HELPER_LIFE_S})"], stdin=subprocess.DEVNULL
)
print("tool started", file=sys.stderr, flush=True)
note = pathlib.Path(sys.argv[1])
note.with_suffix(".part").write_text(str(helper.pid))
note.with_suffix(".part").replace(note)
time.sleep({HELPER_LIFE_S})
"""

type Run = Callable[[list[str], float], object]


def is_running(pid: int) -> bool:
    """Whether a process with this ID exists, without touching it."""
    if sys.platform == "win32":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and (
                code.value == 259  # STILL_ACTIVE
            )
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def ends_soon(pid: int) -> bool:
    """Whether the process is gone within a few seconds (a kill takes a moment to land)."""
    deadline = time.monotonic() + 10.0
    while is_running(pid):
        if time.monotonic() > deadline:
            return False
        time.sleep(0.05)
    return True


def run_ffmpeg(args: list[str], timeout_s: float) -> object:
    return run_subprocess(FFmpegCommand(tuple(args)), timeout_s=timeout_s)


def run_chat(args: list[str], timeout_s: float) -> object:
    return run_command(args, timeout_s=timeout_s)


def run_chat_with_progress(args: list[str], timeout_s: float) -> object:
    return run_command(args, timeout_s=timeout_s, on_progress=lambda _fraction: None)


@pytest.mark.parametrize("run", [run_ffmpeg, run_chat, run_chat_with_progress])
def test_a_timeout_stops_what_the_tool_started(tmp_path: Path, run: Run) -> None:
    note = tmp_path / "helper.pid"
    began = time.monotonic()
    # On a busy PC the tool may need longer to get going: then it gets more time.
    for timeout_s in (3.0, 15.0):
        began = time.monotonic()
        with pytest.raises((FFmpegTimeoutError, subprocess.TimeoutExpired)):
            run([PYTHON, "-c", TOOL, str(note)], timeout_s)
        if note.exists():
            break
    took_s = time.monotonic() - began
    helper = int(note.read_text())
    try:
        assert ends_soon(helper)
        # The helper had the output pipes open: waiting for it would have taken its whole life.
        assert took_s < HELPER_LIFE_S - 10
    finally:
        if is_running(helper):
            with contextlib.suppress(OSError):
                os.kill(helper, signal.SIGTERM)


def test_a_timeout_keeps_what_the_tool_had_written(tmp_path: Path) -> None:
    note = tmp_path / "helper.pid"
    stderr: bytes | None = None
    for timeout_s in (3.0, 15.0):
        with pytest.raises(subprocess.TimeoutExpired) as caught:
            run_captured([PYTHON, "-c", TOOL, str(note)], timeout_s=timeout_s)
        stderr = caught.value.stderr
        if note.exists():
            break
    assert stderr is not None
    assert stderr.strip() == b"tool started"


def test_a_tool_that_ends_by_itself_keeps_its_exit_code_output_and_helpers(tmp_path: Path) -> None:
    note = tmp_path / "helper.pid"
    script = (
        "import pathlib, subprocess, sys\n"
        "quiet = subprocess.DEVNULL\n"
        "helper = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],"
        " stdin=quiet, stdout=quiet, stderr=quiet)\n"
        "pathlib.Path(sys.argv[1]).write_text(str(helper.pid))\n"
        "print('out')\n"
        "print('err', file=sys.stderr)\n"
        "sys.exit(3)\n"
    )
    result = run_captured([PYTHON, "-c", script, str(note)], timeout_s=60.0)
    helper = int(note.read_text())
    try:
        assert (result.returncode, result.stdout.strip(), result.stderr.strip()) == (
            3,
            b"out",
            b"err",
        )
        assert is_running(helper)
    finally:
        with contextlib.suppress(OSError):
            os.kill(helper, signal.SIGTERM)
