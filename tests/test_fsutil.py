"""Tests for autoclipper.fsutil: retrying steps Windows refuses while a file is briefly open."""

import os
import sys
import threading
from pathlib import Path

import pytest

from autoclipper import fsutil
from autoclipper.fsutil import LOCK_RETRY_DELAYS_S, replace_with_retry, retry_windows_lock


class Flaky:
    """An action that raises `error` `failures` times, then returns "done"."""

    def __init__(self, failures: int, error: OSError | None = None) -> None:
        self.failures = failures
        self.error = error or PermissionError(13, "Access is denied")
        self.calls = 0

    def __call__(self) -> str:
        self.calls += 1
        if self.calls <= self.failures:
            raise self.error
        return "done"


@pytest.fixture
def on_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", True)


@pytest.mark.usefixtures("on_windows")
def test_a_permission_error_is_retried_until_the_step_succeeds() -> None:
    action = Flaky(failures=2)
    slept: list[float] = []

    assert retry_windows_lock(action, sleep=slept.append) == "done"
    assert action.calls == 3
    assert slept == list(LOCK_RETRY_DELAYS_S[:2])


@pytest.mark.usefixtures("on_windows")
def test_the_original_error_is_raised_once_the_retries_run_out() -> None:
    error = PermissionError(13, "Access is denied")
    action = Flaky(failures=99, error=error)
    slept: list[float] = []

    with pytest.raises(PermissionError) as raised:
        retry_windows_lock(action, sleep=slept.append)
    assert raised.value is error
    assert action.calls == len(LOCK_RETRY_DELAYS_S) + 1
    assert slept == list(LOCK_RETRY_DELAYS_S)
    assert sum(LOCK_RETRY_DELAYS_S) <= 1.0  # a lock that outlasts a second is a real problem


@pytest.mark.usefixtures("on_windows")
def test_other_errors_are_not_retried() -> None:
    action = Flaky(failures=1, error=FileNotFoundError(2, "No such file"))
    slept: list[float] = []

    with pytest.raises(FileNotFoundError):
        retry_windows_lock(action, sleep=slept.append)
    assert action.calls == 1
    assert slept == []


def test_elsewhere_a_permission_error_is_raised_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", False)
    action = Flaky(failures=1)
    slept: list[float] = []

    with pytest.raises(PermissionError):
        retry_windows_lock(action, sleep=slept.append)
    assert action.calls == 1
    assert slept == []


def test_retries_follow_the_platform() -> None:
    assert fsutil._RETRIES_LOCKS is (sys.platform == "win32")  # pyright: ignore[reportPrivateUsage]


@pytest.mark.usefixtures("on_windows")
def test_replace_with_retry_retries_a_refused_replace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, dst = tmp_path / "new.txt", tmp_path / "old.txt"
    src.write_text("new", encoding="utf-8")
    dst.write_text("old", encoding="utf-8")
    real_replace = os.replace
    refusals = [PermissionError(13, "Access is denied")] * 2

    def replace(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> None:
        if refusals:
            raise refusals.pop()
        real_replace(a, b)

    monkeypatch.setattr(os, "replace", replace)
    replace_with_retry(src, dst)

    assert not refusals
    assert dst.read_text(encoding="utf-8") == "new"
    assert not src.exists()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows file locking")
def test_replace_with_retry_waits_for_a_handle_another_thread_holds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The real lock: while any handle has the target open, Windows refuses the replace.

    The holder lets go as soon as the replace has been refused, so the retry succeeds without
    depending on timing.
    """
    src, dst = tmp_path / "new.txt", tmp_path / "old.txt"
    src.write_text("new", encoding="utf-8")
    dst.write_text("old", encoding="utf-8")
    opened, release = threading.Event(), threading.Event()

    def hold() -> None:
        with dst.open("rb"):
            opened.set()
            release.wait(timeout=5.0)

    holder = threading.Thread(target=hold)
    holder.start()
    assert opened.wait(timeout=5.0)
    real_replace = os.replace
    refusals: list[PermissionError] = []

    def replace_then_let_go(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> None:
        try:
            real_replace(a, b)
        except PermissionError as exc:  # refused while the file is open: let go, then retry
            refusals.append(exc)
            release.set()
            holder.join(timeout=5.0)
            raise

    monkeypatch.setattr(os, "replace", replace_then_let_go)
    try:
        replace_with_retry(src, dst)
    finally:
        release.set()
        holder.join(timeout=5.0)

    assert refusals  # the premise: a replace fails while the file is open
    assert dst.read_text(encoding="utf-8") == "new"
    assert not src.exists()
