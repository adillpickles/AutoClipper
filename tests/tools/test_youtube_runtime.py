"""Tests for `autoclipper.tools.discovery.youtube_runtime` (#376): Deno 2.3+ or Node.js 22+.

The runtimes are fake files; `subprocess.run` is replaced, so nothing real runs.
"""

import os
import shutil
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest

from autoclipper.config import Settings
from autoclipper.tools import discovery
from autoclipper.tools.discovery import executable_name, managed_binary_path, youtube_runtime


def _fake_binary(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"#!/bin/sh\nexit 0\n")
    path.chmod(0o755)
    return path


@pytest.fixture
def versions(monkeypatch: pytest.MonkeyPatch) -> Iterator[dict[str, object]]:
    """What ``<runtime> --version`` prints, by the executable's file name.

    A value that is an exception is raised instead (a slow first start timing out).
    """
    said: dict[str, object] = {}
    calls: list[str] = []

    def run(args: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        name = Path(args[0]).name
        calls.append(name)
        out = said.get(name, "")
        if isinstance(out, BaseException):
            raise out
        assert isinstance(out, str)
        return subprocess.CompletedProcess(args, 0, stdout=out, stderr="")

    monkeypatch.setattr(discovery.subprocess, "run", run)
    said["_calls"] = calls
    discovery.clear_runtime_cache()
    yield said
    discovery.clear_runtime_cache()


@pytest.fixture
def no_node(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: None)


def _settings(tools_dir: Path) -> Settings:
    return Settings.model_construct(tools_dir=tools_dir)


@pytest.mark.parametrize(
    ("printed", "found"),
    [
        ("deno 2.3.0 (stable, release, x86_64-pc-windows-msvc)\nv8 13.5\ntypescript 5.8", True),
        ("deno 2.5.6 (stable, release, aarch64-apple-darwin)", True),
        ("deno 3.0.0 (stable)", True),
        ("deno 2.2.12 (stable, release, x86_64-unknown-linux-gnu)", False),
        ("deno 1.46.3 (stable)", False),
        ("not deno at all", False),
        ("", False),
    ],
)
def test_managed_deno_counts_only_from_2_3(
    tmp_path: Path,
    versions: dict[str, object],
    no_node: None,
    printed: str,
    found: bool,
) -> None:
    deno = _fake_binary(managed_binary_path("deno", tmp_path))
    versions[deno.name] = printed

    runtime = youtube_runtime(_settings(tmp_path))

    if found:
        assert runtime is not None
        assert (runtime.name, runtime.path, runtime.source) == ("deno", deno, "managed")
    else:
        assert runtime is None


@pytest.mark.parametrize(
    ("printed", "found"),
    [("v22.0.0", True), ("v24.11.1", True), ("v21.7.3", False), ("v18.20.4", False), ("", False)],
)
def test_node_on_path_counts_from_22(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    versions: dict[str, object],
    printed: str,
    found: bool,
) -> None:
    node = _fake_binary(tmp_path / "path" / executable_name("deno").replace("deno", "node"))
    monkeypatch.setattr(shutil, "which", lambda name: str(node) if name == "node" else None)
    versions[node.name] = printed

    runtime = youtube_runtime(_settings(tmp_path / "empty-tools"))

    if found:
        assert runtime is not None
        assert (runtime.name, runtime.path, runtime.source) == ("node", node, "path")
    else:
        assert runtime is None


def test_an_old_deno_falls_back_to_node(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, versions: dict[str, object]
) -> None:
    deno = _fake_binary(managed_binary_path("deno", tmp_path / "tools"))
    node = _fake_binary(tmp_path / "path" / f"node{deno.suffix}")
    monkeypatch.setattr(shutil, "which", lambda name: str(node) if name == "node" else None)
    versions[deno.name] = "deno 2.0.0 (stable)"
    versions[node.name] = "v22.11.0"

    runtime = youtube_runtime(_settings(tmp_path / "tools"))

    assert runtime is not None
    assert runtime.name == "node"


def test_a_broken_configured_deno_path_counts_as_missing(
    tmp_path: Path, versions: dict[str, object], no_node: None
) -> None:
    settings = Settings.model_construct(
        tools_dir=tmp_path / "tools", deno_path=tmp_path / "nope" / "deno"
    )

    assert youtube_runtime(settings) is None


def test_a_version_check_that_failed_once_is_tried_again(
    tmp_path: Path, versions: dict[str, object], no_node: None
) -> None:
    # Deno's first start can be slow (a virus scan of a fresh download): one timed-out
    # `deno --version` mustn't leave YouTube without a runtime until the app restarts.
    deno = _fake_binary(managed_binary_path("deno", tmp_path))
    versions[deno.name] = subprocess.TimeoutExpired([str(deno), "--version"], 10)
    assert youtube_runtime(_settings(tmp_path)) is None

    versions[deno.name] = "deno 2.5.6 (stable)"
    runtime = youtube_runtime(_settings(tmp_path))

    assert runtime is not None
    assert runtime.name == "deno"


def test_a_deno_replaced_in_place_is_checked_again(
    tmp_path: Path, versions: dict[str, object], no_node: None
) -> None:
    # `setup-tools` writes the new Deno over the old one at the same path.
    deno = _fake_binary(managed_binary_path("deno", tmp_path))
    versions[deno.name] = "deno 2.1.0 (stable)"
    assert youtube_runtime(_settings(tmp_path)) is None

    deno.write_bytes(b"#!/bin/sh\nexit 0\n# a newer build\n")
    stat = deno.stat()
    os.utime(deno, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))
    versions[deno.name] = "deno 2.5.6 (stable)"
    runtime = youtube_runtime(_settings(tmp_path))

    assert runtime is not None
    assert runtime.name == "deno"


def test_an_unchanged_runtime_is_asked_its_version_once(
    tmp_path: Path, versions: dict[str, object], no_node: None
) -> None:
    deno = _fake_binary(managed_binary_path("deno", tmp_path))
    versions[deno.name] = "deno 2.5.6 (stable)"

    for _ in range(3):
        assert youtube_runtime(_settings(tmp_path)) is not None

    calls = versions["_calls"]
    assert isinstance(calls, list)
    assert calls.count(deno.name) == 1
