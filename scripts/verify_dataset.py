"""Verify frozen dataset tables and optionally compare a rebuild without evaluating models.

Run ``uv run python scripts/verify_dataset.py --data-dir <root> --dataset-version v1``.
Add ``--compare-data-dir <other-root>`` to compare counts, folds, quality and table hashes.
The source collection and the review README are never changed.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import polars as pl

from autoclipper.labels.splits import validate_version


def _verified_manifest(root: Path, version: str) -> dict:
    path = root / "splits" / f"{version}.json"
    text = path.read_bytes()
    directory = root / "processed" / "datasets" / version
    if (directory / "manifest.json").read_bytes() != text:
        raise ValueError("dataset manifest and saved split differ")
    manifest = json.loads(text)
    if manifest["dataset_version"] != version:
        raise ValueError("manifest dataset version differs from the requested version")
    for entry in manifest["outputs"]:
        table = (root / entry["path"]).resolve()
        if not table.is_relative_to(directory.resolve()):
            raise ValueError("output path escapes the dataset directory")
        with table.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        if digest != entry["sha256"]:
            raise ValueError(f"output checksum differs: {table.name}")
    vods = pl.read_parquet(directory / "vods.parquet")
    windows = pl.read_parquet(directory / "windows.parquet")
    labels = pl.read_parquet(directory / "window_labels.parquet")
    moments = pl.read_parquet(directory / "moments.parquet")
    counts = {
        "vods": vods.height,
        "streamers": vods["broadcaster_id"].n_unique(),
        "windows": windows.height,
        "labeled_windows": labels.height,
        "positive_windows": labels.filter(pl.col("label_pos")).height,
        "confident_negative_windows": labels.filter(
            ~pl.col("label_pos") & pl.col("train_eligible")
        ).height,
        "moments": moments.height,
    }
    if counts != manifest["quality"]["counts"]:
        raise ValueError("table counts differ from frozen quality counts")
    expected = set(windows["window_id"])
    for family in ("chat", "audio"):
        frame = pl.read_parquet(directory / f"features_{family}.parquet")
        if frame.height != len(expected) or set(frame["window_id"]) != expected:
            raise ValueError(f"{family} features do not have one row per window")
        numeric = frame.drop("window_id", "feature_version")
        if any(numeric.null_count().row(0)) or not all(
            numeric.select(pl.all().is_finite().all()).row(0)
        ):
            raise ValueError(f"{family} features contain missing or non-finite values")
    return manifest


def verify_dataset(data_dir: Path, *, version: str, compare_data_dir: Path | None = None) -> dict:
    """Check hashes, manifest copies, counts and feature alignment; compare a saved rebuild.

    Reads derived outputs only. Source hashes remain pinned by the builder, which checks
    them before publication. A review README may be updated without rewriting that manifest.
    """
    validate_version(version)
    manifest = _verified_manifest(data_dir.resolve(), version)
    if compare_data_dir is not None:
        other = _verified_manifest(compare_data_dir.resolve(), version)
        if sorted(i["sha256"] for i in manifest["inputs"]) != sorted(
            i["sha256"] for i in other["inputs"]
        ):
            raise ValueError("rebuild differs: input hashes")
        for name in (
            "video_ids",
            "excluded_video_ids",
            "seed",
            "primary_fold",
            "folds",
            "label_rules_version",
            "clip_position",
            "weight_version",
            "parameters",
            "feature_versions",
            "coverage",
            "quality",
            "outputs",
        ):
            if manifest[name] != other[name]:
                raise ValueError(f"rebuild differs: {name}")
    return {
        "dataset_version": version,
        "counts": manifest["quality"]["counts"],
        "clips": manifest["quality"]["clips"],
        "tables_verified": len(manifest["outputs"]),
        "rebuild_compared": compare_data_dir is not None,
    }


def main() -> None:
    """Print verified counts or exit nonzero for a changed/inconsistent dataset."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--dataset-version", default="v1")
    parser.add_argument("--compare-data-dir", type=Path)
    args = parser.parse_args()
    try:
        summary = verify_dataset(
            args.data_dir, version=args.dataset_version, compare_data_dir=args.compare_data_dir
        )
    except (OSError, ValueError, KeyError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
    print(json.dumps(summary, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
