"""Edge cases of `autoclipper.models.train`: validation-streamer rotation."""

import json
from pathlib import Path

import polars as pl
import pytest

from autoclipper.models import train as train_module
from autoclipper.models.train import TrainConfig, rotate_validation, train


def test_rotate_validation_moves_the_chosen_streamer_and_rejects_bad_ones() -> None:
    fold = {"train": ["a", "b", "c"], "val": ["d"], "test": ["e"]}

    assert rotate_validation(fold, "b") == {
        "train": ["a", "c", "d"],
        "val": ["b"],
        "test": ["e"],
    }
    with pytest.raises(ValueError, match="non-test"):
        rotate_validation(fold, "e")
    with pytest.raises(ValueError, match="non-test"):
        rotate_validation(fold, "unknown")
    overlap = {"train": ["a"], "val": ["b"], "test": ["a"]}
    with pytest.raises(ValueError, match="non-test"):
        rotate_validation(overlap, "a")


def test_train_passes_a_rotated_validation_streamer_to_the_loader(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    splits = tmp_path / "splits"
    splits.mkdir()
    manifest = {"folds": [{"train": ["a", "b", "c"], "val": ["d"], "test": ["e"]}]}
    (splits / "smoke-v1.json").write_text(json.dumps(manifest), encoding="utf-8")
    seen: list[list[str]] = []

    class _Stop(Exception):
        pass

    def fake_load_tables(
        root: Path, version: str, manifest_arg: dict, streamers: list[str]
    ) -> dict[str, pl.DataFrame]:
        del root, version, manifest_arg
        seen.append(list(streamers))
        raise _Stop

    monkeypatch.setattr(train_module, "_load_tables", fake_load_tables)
    with pytest.raises(_Stop):
        train(
            TrainConfig(dataset_version="smoke-v1", model="logreg"),
            data_dir=tmp_path,
            artifacts_dir=tmp_path / "artifacts",
            run_id="r1",
            validation_streamer="b",
        )

    assert seen == [["a", "c", "d", "b"]]
