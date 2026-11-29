"""Verify frozen dataset tables and optionally compare a rebuild without evaluating models.

Run ``uv run python scripts/verify_dataset.py --data-dir <root> --dataset-version v1``.
Add ``--compare-data-dir <other-root>`` to compare counts, folds, quality and table hashes.
The source collection and the review README are never changed.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path, PurePosixPath, PureWindowsPath

import polars as pl

from autoclipper.labels.splits import validate_version


def _verify_tables(root: Path, directory: Path, manifest: dict) -> None:
    captures = {
        row["snapshot_id"] for row in manifest["coverage"] if row["snapshot_id"] is not None
    }
    names = {"vods", "windows", "window_labels", "moments", "features_chat", "features_audio"}
    if captures:
        names.add("clips")
    required = {directory / f"{name}.parquet" for name in names}
    seen = set()
    for entry in manifest["outputs"]:
        table = root / entry["path"]
        if not table.resolve().is_relative_to(directory.resolve()):
            raise ValueError("output path escapes the dataset directory")
        if (
            table not in required
            or table in seen
            or entry["path"] != table.relative_to(root).as_posix()
        ):
            raise ValueError(f"unexpected or duplicate output: {entry['path']}")
        seen.add(table)
        with table.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        if digest != entry["sha256"]:
            raise ValueError(f"output checksum differs: {table.name}")
    if seen != required or set(directory.glob("*.parquet")) != required:
        raise ValueError("output inventory differs from required dataset tables")
    clip_count = 0
    if captures:
        clips = pl.read_parquet(directory / "clips.parquet", columns=["snapshot_id", "clip_id"])
        if not set(clips["snapshot_id"]).issubset(captures):
            raise ValueError("clip observations refer to an unpinned snapshot")
        if clips.is_duplicated().any():
            raise ValueError("duplicate clip observation in a pinned snapshot")
        clip_count = clips.height
    if clip_count != manifest["quality"]["clips"]:
        raise ValueError("clip table count differs from frozen quality count")


def _verified_manifest(root: Path, version: str) -> dict:
    path = root / "splits" / f"{version}.json"
    text = path.read_bytes()
    directory = root / "processed" / "datasets" / version
    if (directory / "manifest.json").read_bytes() != text:
        raise ValueError("dataset manifest and saved split differ")
    manifest = json.loads(text)
    if manifest["dataset_version"] != version:
        raise ValueError("manifest dataset version differs from the requested version")
    _verify_tables(root, directory, manifest)
    vods = pl.read_parquet(directory / "vods.parquet")
    windows = pl.read_parquet(directory / "windows.parquet")
    labels = pl.read_parquet(directory / "window_labels.parquet")
    moments = pl.read_parquet(directory / "moments.parquet")
    _verify_labels(vods, windows, labels, manifest)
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
    if json.loads((directory / "quality.json").read_bytes()) != manifest["quality"]:
        raise ValueError("quality.json differs from frozen manifest quality")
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


def _verify_labels(
    vods: pl.DataFrame, windows: pl.DataFrame, labels: pl.DataFrame, manifest: dict
) -> None:
    """Require unique label keys, covered-window alignment and the saved primary roles."""
    for name, frame, key in (
        ("VOD", vods, "video_id"),
        ("window", windows, "window_id"),
        ("label", labels, "window_id"),
    ):
        if frame[key].null_count() or frame[key].n_unique() != frame.height:
            raise ValueError(f"{name} keys must be non-null and unique")
    if windows["video_id"].null_count() or not set(windows["video_id"]).issubset(vods["video_id"]):
        raise ValueError("windows refer to an unknown VOD")
    covered = [row["video_id"] for row in manifest["coverage"] if row["complete"]]
    expected = set(windows.filter(pl.col("video_id").is_in(covered))["window_id"])
    if set(labels["window_id"]) != expected:
        raise ValueError("labels must cover exactly the windows with complete clip coverage")
    fold = manifest["folds"][manifest["primary_fold"]]
    roles = [(b, role) for role in ("train", "val", "test") for b in fold[role]]
    if (
        [len(fold[role]) for role in ("train", "val", "test")] != [3, 1, 1]
        or len({b for b, _ in roles}) != 5
        or {b for b, _ in roles} != set(vods["broadcaster_id"])
    ):
        raise ValueError("primary fold must assign the five streamers disjoint 3/1/1 roles")
    assigned = (
        labels.select("window_id", "split")
        .join(windows.select("window_id", "video_id"), on="window_id")
        .join(vods.select("video_id", "broadcaster_id"), on="video_id")
        .join(
            pl.DataFrame(roles, schema=["broadcaster_id", "expected_split"], orient="row"),
            on="broadcaster_id",
        )
    )
    if (
        labels["split"].null_count()
        or assigned.filter(pl.col("split") != pl.col("expected_split")).height
    ):
        raise ValueError("label splits differ from the saved primary streamer fold")


def _input_hashes(manifest: dict, *, use_roles: bool) -> dict[tuple[str, str], str]:
    """Compare logical inputs across checkouts, including the original pilot manifest."""
    inputs = manifest["inputs"]
    paths = {entry["path"] for entry in inputs}
    selected = {row["snapshot_id"] for row in manifest["coverage"]}
    excluded = set(manifest["excluded_video_ids"])
    legacy = not any("role" in entry for entry in inputs)
    hashes = {}
    for entry in inputs:
        path = PurePosixPath(entry["path"])
        # The original pilot also pinned the discovery JSON for its excluded VOD.
        # Ingest names captures <video_id>-<timestamp>. Its table was never consumed.
        if (
            legacy
            and path.parent == PurePosixPath("processed/clips")
            and path.suffix == ".json"
            and path.stem.partition("-")[0] in excluded
            and path.stem not in selected
            and path.with_suffix(".parquet").as_posix() not in paths
        ):
            continue
        windows_path = PureWindowsPath(entry["path"])
        if use_roles and "role" in entry:
            key = ("config", entry["role"])
        elif path.is_absolute() or windows_path.is_absolute():
            # Legacy manifests recorded external config files as absolute checkout paths.
            key = ("external", windows_path.name)
        else:
            key = ("data", path.as_posix())
        if key in hashes:
            raise ValueError(f"ambiguous input identity: {key}")
        hashes[key] = entry["sha256"]
    return hashes


def verify_dataset(data_dir: Path, *, version: str, compare_data_dir: Path | None = None) -> dict:
    """Check hashes, counts, label/split contracts and features; compare a saved rebuild.

    Reads derived outputs only. Source hashes remain pinned by the builder, which checks
    them before publication. A review README may be updated without rewriting that manifest.
    """
    validate_version(version)
    manifest = _verified_manifest(data_dir.resolve(), version)
    if compare_data_dir is not None:
        other = _verified_manifest(compare_data_dir.resolve(), version)
        use_roles = all(any("role" in entry for entry in m["inputs"]) for m in (manifest, other))
        if _input_hashes(manifest, use_roles=use_roles) != _input_hashes(
            other, use_roles=use_roles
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
