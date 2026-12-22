"""Run an external tool, and stop everything it started when it has to be stopped.

`subprocess.run` ends only the program it started. TwitchDownloaderCLI's ``videodownload`` starts
FFmpeg, and a package manager may put a small launcher on ``PATH`` that starts the real tool, so
after a timeout the rest would keep running, keep its half-written file open, and on Windows keep
the caller waiting, because it still holds the output pipes. `ProcessTree` ends all of them:

- **Windows**: the program is put in a job object as soon as it has started. Windows adds every
  process it starts to the same job, and ending the job ends them all.
- **Elsewhere**: ``ps`` lists the processes, and the program's descendants are killed with it. (A
  process group of its own would do too, but then Ctrl+C in a terminal would no longer reach the
  tool.)

A tool that ends by itself is left alone: whatever it started may go on.
"""

import contextlib
import logging
import subprocess
import sys
from collections.abc import Sequence
from typing import Final

log = logging.getLogger(__name__)

DRAIN_TIMEOUT_S: Final = 5.0
"""How long to wait, after stopping a tool, for the end of its output."""


if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _PROCESS_TERMINATE: Final = 0x0001
    _PROCESS_SET_QUOTA: Final = 0x0100

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel32.TerminateJobObject.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    _kernel32.CloseHandle.restype = wintypes.BOOL

    class ProcessTree:
        """A started process and everything it starts. Call `close` when done with it."""

        def __init__(self, process: subprocess.Popen[bytes]) -> None:
            self._process = process
            self._job: int | None = _kernel32.CreateJobObjectW(None, None)
            handle = _kernel32.OpenProcess(
                _PROCESS_SET_QUOTA | _PROCESS_TERMINATE, False, process.pid
            )
            # Refused when the process has already ended: then there is nothing to stop.
            _kernel32.AssignProcessToJobObject(self._job, handle)
            if handle:
                _kernel32.CloseHandle(handle)

        def kill(self) -> None:
            """End the process and everything it started that still runs."""
            if self._job is not None and not _kernel32.TerminateJobObject(self._job, 1):
                log.warning("could not stop a tool's processes error=%d", ctypes.get_last_error())
            self._process.kill()  # does nothing to a process that has ended

        def close(self) -> None:
            """Let go of the job object; processes still in it are left as they are."""
            if self._job is not None:
                _kernel32.CloseHandle(self._job)
                self._job = None

else:
    import os
    import signal

    _PS_TIMEOUT_S: Final = 5.0

    class ProcessTree:
        """A started process and everything it starts. Call `close` when done with it."""

        def __init__(self, process: subprocess.Popen[bytes]) -> None:
            self._process = process

        def kill(self) -> None:
            """End the process and everything it started that still runs."""
            started = _descendants(self._process.pid)
            self._process.kill()
            for pid in started:
                with contextlib.suppress(OSError):  # it ended in the meantime
                    os.kill(pid, signal.SIGKILL)

        def close(self) -> None:
            """Nothing to let go of here."""

    def _descendants(pid: int) -> list[int]:
        """The processes `pid` started, and the ones those started, from ``ps``."""
        try:
            listed = subprocess.run(
                ["ps", "-A", "-o", "pid=", "-o", "ppid="],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=_PS_TIMEOUT_S,
                check=False,
            ).stdout
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("could not list a tool's processes: %s", exc)
            return []
        children: dict[int, list[int]] = {}
        for line in listed.splitlines():
            child, parent = line.split()
            children.setdefault(int(parent), []).append(int(child))
        found: list[int] = []
        pending = [pid]
        while pending:
            started = children.pop(pending.pop(), [])
            found += started
            pending += started
        return found


def run_captured(
    args: Sequence[str], *, timeout_s: float | None
) -> subprocess.CompletedProcess[bytes]:
    """Run `args` without a shell and with no stdin, and capture its output.

    A run longer than `timeout_s` is ended with everything it started, and so is one stopped by
    an exception such as Ctrl+C.

    Raises:
        OSError: The program could not be started.
        subprocess.TimeoutExpired: It ran longer than `timeout_s`; ``stdout`` and ``stderr`` hold
            what it had written.
    """
    process = subprocess.Popen(
        list(args), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    tree = ProcessTree(process)
    try:
        stdout, stderr = process.communicate(timeout=timeout_s)
    except BaseException as exc:
        tree.kill()
        # Bounded: a process that got away could hold the pipes open for as long as it runs.
        with contextlib.suppress(subprocess.TimeoutExpired):
            stdout, stderr = process.communicate(timeout=DRAIN_TIMEOUT_S)
            if isinstance(exc, subprocess.TimeoutExpired):
                exc.stdout, exc.stderr = stdout, stderr
        raise
    finally:
        tree.close()
    return subprocess.CompletedProcess(list(args), process.returncode, stdout, stderr)
