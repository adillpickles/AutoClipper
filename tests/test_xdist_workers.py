"""The `-n auto` worker count chosen in tests/conftest.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType
from typing import Any, cast

import pytest


def _load_conftest() -> ModuleType:
    # The suite uses --import-mode=importlib, so conftest isn't importable by name.
    spec = importlib.util.spec_from_file_location(
        "_conftest_under_test", Path(__file__).with_name("conftest.py")
    )
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


conftest = _load_conftest()


@pytest.mark.parametrize(("cpus", "workers"), [(16, 8), (8, 4), (4, 4), (2, 2), (1, 1)])
def test_auto_uses_half_the_cpus_but_at_least_4_and_never_more_than_the_cpus(
    monkeypatch: pytest.MonkeyPatch, cpus: int, workers: int
) -> None:
    monkeypatch.delenv("PYTEST_XDIST_AUTO_NUM_WORKERS", raising=False)
    monkeypatch.setattr(conftest, "_available_cpus", lambda: cpus)
    assert conftest.pytest_xdist_auto_num_workers(cast(Any, None)) == workers


def test_the_xdist_environment_variable_wins(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYTEST_XDIST_AUTO_NUM_WORKERS", "3")
    assert conftest.pytest_xdist_auto_num_workers(cast(Any, None)) is None
