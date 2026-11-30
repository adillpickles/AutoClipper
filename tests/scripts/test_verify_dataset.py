import hashlib
import json
from pathlib import Path

import polars as pl
import pytest
from verify_dataset import verify_dataset

from autoclipper.labels.dataset import build_dataset
from autoclipper.synthetic import generate_dataset

LEXICON = Path(__file__).resolve().parents[2] / "configs/lexicon.yaml"


@pytest.fixture(autouse=True)
def _preserve_working_directory(monkeypatch: pytest.MonkeyPatch) -> None:
    # Windows refuses this removal; catch the same setup bug on POSIX before it
    # leaves the test running in an unlinked directory.
    original = Path.rmdir

    def checked_rmdir(path: Path) -> None:
        assert path.resolve() != Path.cwd(), "generate datasets in a child of tmp_path"
        original(path)

    monkeypatch.setattr(Path, "rmdir", checked_rmdir)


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
    manifest["folds"][1:] = reversed(manifest["folds"][1:])
    text = json.dumps(manifest)
    split.write_text(text)
    (second / "processed/datasets/v1/manifest.json").write_text(text)
    with pytest.raises(ValueError, match="seeded folds"):
        verify_dataset(first, version="v1", compare_data_dir=second)


def save_manifest(root: Path, manifest: dict) -> None:
    text = json.dumps(manifest)
    (root / "splits/v1.json").write_text(text)
    (root / "processed/datasets/v1/manifest.json").write_text(text)


@pytest.mark.parametrize(
    ("damage", "error"),
    [
        ("selected", "selected VOD"),
        ("duplicate selected", "selected VOD"),
        ("overlap", "excluded VOD"),
        ("invalid excluded", "excluded VOD"),
        ("duplicate coverage", "coverage row"),
        ("missing coverage", "coverage row"),
        ("duplicate chat coverage", "chat coverage row"),
        ("unknown coverage", "coverage row"),
        ("overlapping roles", "seeded folds"),
        ("primary", "primary fold"),
    ],
)
def test_verifier_checks_manifest_against_vods(tmp_path: Path, damage: str, error: str) -> None:
    root = dataset(tmp_path / "data")
    manifest = json.loads((root / "splits/v1.json").read_bytes())
    if damage == "selected":
        manifest["video_ids"][0] = "111"
    elif damage == "duplicate selected":
        manifest["video_ids"].append(manifest["video_ids"][0])
    elif damage == "overlap":
        manifest["excluded_video_ids"] = manifest["video_ids"][:1]
    elif damage == "invalid excluded":
        manifest["excluded_video_ids"] = ["junk"]
    elif damage == "duplicate coverage":
        manifest["coverage"].append(manifest["coverage"][0])
    elif damage == "missing coverage":
        manifest["coverage"].pop()
    elif damage == "duplicate chat coverage":
        rows = manifest["quality"]["chat_coverage_by_vod"]
        rows[-1] = rows[0]
    elif damage == "unknown coverage":
        manifest["coverage"][0]["video_id"] = "111"
    elif damage == "overlapping roles":
        fold = manifest["folds"][3]
        fold["train"][0] = fold["val"][0]
    else:
        manifest["primary_fold"] = -1
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match=error):
        verify_dataset(root, version="v1")


def replace_table(root: Path, table: Path, frame: pl.DataFrame) -> None:
    frame.write_parquet(table)
    manifest = json.loads((root / "splits/v1.json").read_bytes())
    entry = next(e for e in manifest["outputs"] if Path(e["path"]).name == table.name)
    entry["sha256"] = hashlib.sha256(table.read_bytes()).hexdigest()
    save_manifest(root, manifest)


@pytest.mark.parametrize(
    ("damage", "error"),
    [
        ("alignment", "one row per window"),
        ("nan", "non-finite"),
        ("null", "missing"),
        ("extra", "schema"),
        ("missing column", "schema"),
        ("null version", "version"),
        ("wrong version", "version"),
    ],
)
def test_verifier_checks_feature_contract_even_when_hashes_match(
    tmp_path: Path, damage: str, error: str
) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/features_chat.parquet"
    frame = pl.read_parquet(table)
    if damage == "alignment":
        frame = frame.with_columns(pl.col("window_id").replace(frame["window_id"][0], "wrong:0"))
    elif damage == "extra":
        frame = frame.with_columns(chat_label_pos=pl.lit(1.0))
    elif damage == "missing column":
        frame = frame.drop("chat_msg_rate")
    elif damage in ("null version", "wrong version"):
        value = None if damage == "null version" else "chat-v2+lexicon-v999"
        frame = frame.with_columns(feature_version=pl.lit(value, dtype=pl.String))
    else:
        value = None if damage == "null" else float("nan")
        frame = frame.with_columns(chat_msg_rate=pl.lit(value, dtype=pl.Float64))
    replace_table(root, table, frame)
    with pytest.raises(ValueError, match=error):
        verify_dataset(root, version="v1")


def test_verifier_rejects_unsupported_declared_audio_version(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/features_audio.parquet"
    frame = pl.read_parquet(table).with_columns(feature_version=pl.lit("unknown"))
    replace_table(root, table, frame)
    manifest = json.loads((root / "splits/v1.json").read_bytes())
    manifest["feature_versions"]["features_audio"] = ["unknown"]
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match="audio feature version"):
        verify_dataset(root, version="v1")


def test_verifier_recomputes_frozen_counts(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    manifest = json.loads((root / "splits/v1.json").read_text())
    manifest["quality"]["counts"]["positive_windows"] += 1
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match="table counts differ"):
        verify_dataset(root, version="v1")


@pytest.mark.parametrize(
    ("damage", "error"),
    [
        ("duplicate", "label keys must be non-null and unique"),
        ("unknown window", "labels must cover exactly"),
        ("missing label", "labels must cover exactly"),
        ("wrong split", "label splits differ"),
        ("null split", "label splits differ"),
        ("null label_pos", "label_pos"),
        ("null train_eligible", "train_eligible"),
        ("missing weight", "sample_weight"),
        ("nan weight", "sample_weight"),
        ("zero weight", "sample_weight"),
    ],
)
def test_verifier_rejects_broken_labels_even_when_hashes_match(
    tmp_path: Path, damage: str, error: str
) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/window_labels.parquet"
    frame = pl.read_parquet(table)
    if damage == "missing label":
        frame = frame.slice(1)
    elif damage in ("wrong split", "null split"):
        frame = frame.with_columns(split=pl.lit(None if damage == "null split" else "train"))
    elif damage in ("null label_pos", "null train_eligible"):
        column = damage.split()[1]
        frame = frame.with_columns(pl.lit(None, dtype=pl.Boolean).alias(column))
    elif damage.endswith("weight"):
        value = {"missing weight": None, "nan weight": float("nan"), "zero weight": 0.0}[damage]
        frame = frame.with_columns(
            sample_weight=pl.when("train_eligible").then(value).otherwise(pl.col("sample_weight"))
        )
    else:
        keys = frame["window_id"].to_list()
        keys[0] = keys[1] if damage == "duplicate" else "unknown-vod:0"
        frame = frame.with_columns(pl.Series("window_id", keys))
    replace_table(root, table, frame)
    with pytest.raises(ValueError, match=error):
        verify_dataset(root, version="v1")


def test_verifier_rejects_moments_for_unknown_vod(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    table = root / "processed/datasets/v1/moments.parquet"
    replace_table(root, table, pl.read_parquet(table).with_columns(video_id=pl.lit("111")))
    with pytest.raises(ValueError, match="moments refer"):
        verify_dataset(root, version="v1")


def test_verifier_accepts_partial_annotation_coverage(tmp_path: Path) -> None:
    root = tmp_path / "data"
    generate_dataset(root, seed=1, pilot=True)
    source = root / "manifest.json"
    info = json.loads(source.read_bytes())["clips_snapshot"]
    source.unlink()
    video_id = pl.read_parquet(root / "processed/vods.parquet")["video_id"][0]
    (root / "processed/clips" / f"{info['snapshot_id']}.json").write_text(
        json.dumps({**info, "video_id": video_id, "complete": True})
    )
    table = root / "processed/clips" / f"{info['snapshot_id']}.parquet"
    pl.read_parquet(table).filter(pl.col("video_id") == video_id).write_parquet(table)
    build_dataset(root, version="v1", seed=42, lexicon_path=LEXICON)
    counts = verify_dataset(root, version="v1")["counts"]
    assert 0 < counts["labeled_windows"] < counts["windows"]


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


@pytest.mark.parametrize(
    "damage", ["omitted clips", "duplicate entry", "wrong count", "wrong snapshot"]
)
def test_verifier_requires_complete_output_and_clip_inventory(tmp_path: Path, damage: str) -> None:
    root = dataset(tmp_path / "data")
    manifest = json.loads((root / "splits/v1.json").read_bytes())
    clips = root / "processed/datasets/v1/clips.parquet"
    entry = next(e for e in manifest["outputs"] if e["path"].endswith("/clips.parquet"))
    if damage == "omitted clips":
        clips.unlink()
        manifest["outputs"].remove(entry)
        error = "output inventory"
    elif damage == "duplicate entry":
        manifest["outputs"].append(entry)
        error = "duplicate output"
    elif damage == "wrong count":
        manifest["quality"]["clips"] += 1
        error = "clip table count"
    else:
        pl.read_parquet(clips).with_columns(snapshot_id=pl.lit("unknown")).write_parquet(clips)
        entry["sha256"] = hashlib.sha256(clips.read_bytes()).hexdigest()
        error = "unpinned snapshot"
    save_manifest(root, manifest)
    with pytest.raises(ValueError, match=error):
        verify_dataset(root, version="v1")


def test_no_captures_omit_the_clip_table(tmp_path: Path) -> None:
    root = tmp_path / "data"
    generate_dataset(root, seed=1, pilot=True)
    (root / "manifest.json").unlink()
    build_dataset(root, version="v1", seed=42, lexicon_path=LEXICON)
    result = verify_dataset(root, version="v1")
    assert result["tables_verified"] == 6
    assert result["clips"] == 0


def test_verifier_rejects_changed_standalone_quality(tmp_path: Path) -> None:
    root = dataset(tmp_path / "data")
    (root / "processed/datasets/v1/quality.json").write_text("{}")
    with pytest.raises(ValueError, match=r"quality\.json differs"):
        verify_dataset(root, version="v1")


def test_rebuild_rejects_swapped_source_digests(tmp_path: Path) -> None:
    first, second = (dataset(tmp_path / name) for name in ("first", "second"))
    manifest = json.loads((second / "splits/v1.json").read_bytes())
    left, right = [
        e for e in manifest["inputs"] if e["path"] in ("processed/vods.parquet", "manifest.json")
    ]
    assert left["sha256"] != right["sha256"]
    left["sha256"], right["sha256"] = right["sha256"], left["sha256"]
    save_manifest(second, manifest)
    with pytest.raises(ValueError, match="input hashes"):
        verify_dataset(first, version="v1", compare_data_dir=second)


def test_rebuild_compares_relocated_configs_and_legacy_discovery(tmp_path: Path) -> None:
    first, second = (dataset(tmp_path / name) for name in ("first", "second"))
    original = json.loads((first / "splits/v1.json").read_bytes())
    rebuilt = json.loads((second / "splits/v1.json").read_bytes())
    for manifest in (original, rebuilt):
        manifest["excluded_video_ids"] = ["999"]
    config = next(e for e in rebuilt["inputs"] if e.get("role") == "lexicon")
    config["path"] = "D:/new-checkout/configs/renamed.yaml"
    save_manifest(first, original)
    save_manifest(second, rebuilt)
    assert verify_dataset(first, version="v1", compare_data_dir=second)["rebuild_compared"]

    next(e for e in original["inputs"] if e.get("role") == "lexicon").pop("role")
    original["inputs"].append({"path": "processed/clips/999-legacy.json", "sha256": "a" * 64})
    config["path"] = "D:/new-checkout/configs/lexicon.yaml"
    save_manifest(first, original)
    save_manifest(second, rebuilt)
    assert verify_dataset(first, version="v1", compare_data_dir=second)["rebuild_compared"]
