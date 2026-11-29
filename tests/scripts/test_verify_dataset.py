import hashlib
import json
from pathlib import Path

import polars as pl
import pytest
from verify_dataset import verify_dataset

from autoclipper.labels.dataset import build_dataset
from autoclipper.synthetic import generate_dataset

LEXICON = Path(__file__).resolve().parents[2] / "configs/lexicon.yaml"


def dataset(root: Path) -> Path:
    generate_dataset(root, seed=1, pilot=True)
    build_dataset(root, version="v1", seed=42, lexicon_path=LEXICON)
    return root


def test_verifier_checks_real_tables_and_an_independent_rebuild(tmp_path: Path) -> None:
    first, second = (dataset(tmp_path / name) for name in ("first", "second"))
    result = verify_dataset(first, version="v1", compare_data_dir=second)
    assert result["rebuild_compared"] is True
    assert result["tables_verified"] == 7
    assert result["counts"]["vods"] == 6
    # Review findings are deliberately separate from the immutable build manifest.
    (first / "processed/datasets/v1/README.md").write_text("Visual review completed.")
    assert verify_dataset(first, version="v1")["counts"] == result["counts"]


def test_verifier_rejects_changed_table_bytes(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/windows.parquet"
    table.write_bytes(table.read_bytes() + b"changed")
    with pytest.raises(ValueError, match=r"output checksum differs: windows\.parquet"):
        verify_dataset(root, version="v1")


def test_verifier_rejects_changed_manifest_copy(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    (root / "processed/datasets/v1/manifest.json").write_text("{}")
    with pytest.raises(ValueError, match="manifest and saved split differ"):
        verify_dataset(root, version="v1")


def test_verifier_rejects_a_rebuild_with_different_folds(tmp_path: Path) -> None:
    first, second = (dataset(tmp_path / name) for name in ("first", "second"))
    split = second / "splits/v1.json"
    manifest = json.loads(split.read_text())
    manifest["folds"] = list(reversed(manifest["folds"]))
    text = json.dumps(manifest)
    split.write_text(text)
    (second / "processed/datasets/v1/manifest.json").write_text(text)
    with pytest.raises(ValueError, match="rebuild differs: folds"):
        verify_dataset(first, version="v1", compare_data_dir=second)


def save_manifest(root: Path, manifest: dict) -> None:
    text = json.dumps(manifest)
    (root / "splits/v1.json").write_text(text)
    (root / "processed/datasets/v1/manifest.json").write_text(text)


@pytest.mark.parametrize(
    ("damage", "error"),
    [
        ("alignment", "one row per window"),
        ("nan", "non-finite"),
        ("null", "missing"),
    ],
)
def test_verifier_checks_feature_contract_even_when_hashes_match(
    tmp_path: Path, damage: str, error: str
) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/features_chat.parquet"
    frame = pl.read_parquet(table)
    change = (
        pl.col("window_id").replace(frame["window_id"][0], "wrong-vod:0").alias("window_id")
        if damage == "alignment"
        else pl.lit(None if damage == "null" else float("nan")).alias("chat_msg_rate")
    )
    frame.with_columns(change).write_parquet(table)
    manifest = json.loads((root / "splits/v1.json").read_text())
    for entry in manifest["outputs"]:
        if Path(entry["path"]).name == table.name:
            entry["sha256"] = hashlib.sha256(table.read_bytes()).hexdigest()
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match=error):
        verify_dataset(root, version="v1")


def test_verifier_recomputes_frozen_counts(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    manifest = json.loads((root / "splits/v1.json").read_text())
    manifest["quality"]["counts"]["positive_windows"] += 1
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match="table counts differ"):
        verify_dataset(root, version="v1")


def test_verifier_rejects_output_paths_outside_the_dataset(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    manifest = json.loads((root / "splits/v1.json").read_text())
    manifest["outputs"][0]["path"] = "catalog.parquet"
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match="output path escapes"):
        verify_dataset(root, version="v1")


def test_verifier_compares_pinned_inputs_as_well_as_outputs(tmp_path: Path) -> None:
    first, second = (dataset(tmp_path / name) for name in ("first", "second"))
    manifest = json.loads((second / "splits/v1.json").read_text())
    manifest["inputs"][0]["sha256"] = "0" * 64
    save_manifest(second, manifest)
    with pytest.raises(ValueError, match="rebuild differs: input hashes"):
        verify_dataset(first, version="v1", compare_data_dir=second)
