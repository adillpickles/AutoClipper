"""Train a window scorer from a built dataset and save it as a reproducible run.

``autoclipper train --config <file>`` reads a `TrainConfig`, trains one scorer on the training
streamers of one saved fold (labeling.md § 8) and writes ``artifacts/models/<run_id>/``:

- ``scorer.json`` and the model file(s): the scorer, loadable with
  `autoclipper.models.base.load_scorer`.
- ``config.json``: the resolved training config.
- ``features.json``: the feature columns, in model order.
- ``run.json``: dataset version and manifest hash, git commit, seed, fold, window counts,
  library versions, validation metrics and feature importances.

Only windows that are `train_eligible` are used (confident positives and negatives; buffer
windows and immature captures are left out), weighted by ``sample_weight`` and then class
balanced. The validation streamer's metrics are reported. The test streamer's rows are never
loaded: the tables' bytes are hashed, then only the training and validation streamers' rows are
read (`autoclipper.labels.allowed` gives the exact boundary), so nothing here can be tuned on test
(modeling-plan.md § 4). Results are produced and
reported through `autoclipper evaluate` (experiments.md), not here.

``view_ranker`` (`autoclipper.models.ranker`, #371) trains differently: on every window of the
training streamers' VODs, graded by `autoclipper.labels.view_grades` from those streamers' clips
in the dataset's pinned snapshots. It can also read the ``reactions`` and ``sound_events``
feature families, which live outside the frozen dataset in
``processed/features_extra/<dataset_version>/`` (`scripts/build_extra_features.py`).
"""

import json
import logging
import platform
import shutil
import tempfile
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Final, Literal

import lightgbm
import numpy as np
import polars as pl
import sklearn
import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sklearn.metrics import average_precision_score

from autoclipper import __version__
from autoclipper.eval.harness import current_git_sha
from autoclipper.fsutil import retry_windows_lock
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.labels.splits import validate_version
from autoclipper.labels.view_grades import CLIP_COLUMNS, VIEW_GRADE_VERSION, view_grades
from autoclipper.models.base import Scorer, ScorerError, make_scorer
from autoclipper.models.ranker import ViewRankScorer
from autoclipper.models.trained import TrainedScorer

log = logging.getLogger(__name__)

FAMILIES: Final = {
    "chat": "chat_",
    "audio": "audio_",
    "reactions": "react_",
    "sound_events": "sound_",
}
"""Feature families and the column prefix of each."""

EXTRA_TABLES: Final = {"reactions": "features_reactions", "sound_events": "features_sound_events"}
"""Families kept outside the dataset, and the table of each (`extra_features_dir`)."""

type Family = Literal["chat", "audio", "reactions", "sound_events"]

_NON_FEATURES: Final = ("window_id", "feature_version")


class TrainConfig(BaseModel):
    """What to train: the dataset, the fold, the model and its settings.

    Attributes:
        dataset_version: A version built by ``autoclipper build-dataset``.
        model: A trained scorer's name.
        params: The scorer's constructor arguments (the defaults when empty).
        fold: Which saved fold's train/validation streamers to use; 0 is the primary split.
        seed: Seed for the model's randomness (recorded for every model, used by LightGBM).
        feature_families: Which feature families the model sees (chat/audio ablations).
            ``reactions`` and ``sound_events`` need their tables in `extra_features_dir`.
        exclude_features: Columns to drop, e.g. the ``chat_msg_rate_lead*`` look-ahead features
            for a live-mode experiment.
        data_dir: The data root; default is the configured one.
    """

    model_config = ConfigDict(extra="forbid")

    dataset_version: str
    model: Literal["logreg", "lightgbm", "view_ranker"]
    params: dict[str, object] = Field(default_factory=dict)
    fold: int = Field(default=0, ge=0, le=4)
    seed: int = Field(default=0, ge=0)
    feature_families: Sequence[Family] = Field(
        default_factory=lambda: ["chat", "audio"], min_length=1
    )
    exclude_features: list[str] = Field(default_factory=list)
    data_dir: Path | None = None


def extra_features_dir(data_dir: Path, dataset_version: str) -> Path:
    """Where the `EXTRA_TABLES` of a dataset version are kept."""
    return data_dir / "processed" / "features_extra" / dataset_version


def load_config(path: Path) -> TrainConfig:
    """Read a YAML training config.

    Raises:
        ValueError: The file can't be read, isn't a mapping or has invalid or unknown settings.
    """
    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        return TrainConfig.model_validate(raw)
    except (OSError, UnicodeDecodeError, yaml.YAMLError, ValidationError) as exc:
        raise ValueError(f"can't use training config {path}: {exc}") from exc


class RunExistsError(FileExistsError):
    """A model run folder with that ID already exists."""


def train(
    config: TrainConfig,
    *,
    data_dir: Path,
    artifacts_dir: Path,
    run_id: str,
    force: bool = False,
    validation_streamer: str | None = None,
) -> Path:
    """Train the configured scorer and save the run; returns the run folder.

    Args:
        config: The training config.
        data_dir: The data root, used when the config doesn't name one.
        artifacts_dir: The artifacts root; the run goes in ``models/<run_id>/``.
        run_id: The run folder's name.
        force: Replace an existing run with this ID.
        validation_streamer: Validate on this one of the fold's training or validation
            streamers instead, and train on the other three (#346's rotation). The fold's test
            streamer can't be chosen and stays unused.

    Raises:
        ValueError: The dataset is missing, changed or can't be trained on (no positive
            windows, a bad parameter, an unknown feature to exclude), or
            `validation_streamer` isn't one of the fold's training or validation streamers.
        RunExistsError: The run folder exists and `force` is false.
    """
    validate_version(config.dataset_version)
    root = (config.data_dir or data_dir).resolve()
    out = artifacts_dir / "models" / run_id
    if out.exists() and not force:
        raise RunExistsError(f"{out} already exists; choose another --run-id or pass --force")
    split_path = root / "splits" / f"{config.dataset_version}.json"
    manifest = _read_json(split_path)
    folds: list[dict[str, list[str]]] = manifest["folds"]
    fold = folds[config.fold]
    if validation_streamer is not None:
        fold = rotate_validation(fold, validation_streamer)

    # Only the training and validation streamers' rows are loaded (`autoclipper.labels.allowed`).
    families = list(dict.fromkeys(config.feature_families))
    tables, extra_hashes = _load_tables(
        root, config.dataset_version, manifest, fold["train"] + fold["val"], families
    )
    columns = _feature_columns(tables["features"], config)
    every_row = (
        tables["windows"]
        .select("window_id", "video_id", "start_s", "end_s")
        .join(tables["vods"].select("video_id", "broadcaster_id"), on="video_id")
        .join(
            tables["labels"].select("window_id", "label_pos", "train_eligible", "sample_weight"),
            on="window_id",
        )
        .join(tables["features"].select("window_id", *columns), on="window_id")
        .filter(pl.col("broadcaster_id").is_in(fold["train"] + fold["val"]))
        .sort("window_id")
    )
    frame = every_row.filter(pl.col("train_eligible"))
    train_rows = frame.filter(pl.col("broadcaster_id").is_in(fold["train"]))
    val_rows = frame.filter(pl.col("broadcaster_id").is_in(fold["val"]))
    positives = int(train_rows["label_pos"].sum())
    ranker = config.model == ViewRankScorer.name
    if not ranker and (positives == 0 or positives == train_rows.height):
        kind = "positive" if positives == 0 else "negative"
        raise ValueError(
            f"fold {config.fold} has no {kind} training windows; build the dataset from VODs "
            "with mature, complete clip snapshots and enough un-clipped time"
        )

    params = dict(config.params)
    seeded = config.model in ("lightgbm", ViewRankScorer.name)
    if seeded and params.setdefault("seed", config.seed) != config.seed:
        raise ValueError("params.seed conflicts with the config's seed; set only seed")
    grade_counts: dict[str, int] | None = None
    try:
        scorer = make_scorer(config.model, **params)
        if isinstance(scorer, ViewRankScorer):
            # Every window of the training streamers' VODs, graded from their clips alone.
            graded = every_row.filter(pl.col("broadcaster_id").is_in(fold["train"]))
            clips = _pinned_clips(root, config.dataset_version, manifest, graded)
            grades = view_grades(graded, clips)["view_grade"]
            grade_counts = {str(grade): n for grade, n in sorted(grades.value_counts().iter_rows())}
            scorer.fit(graded.select("window_id", *columns), grades)
        elif isinstance(scorer, TrainedScorer):
            scorer.fit(
                train_rows.select("window_id", *columns),
                train_rows["label_pos"],
                weights=train_rows["sample_weight"],
            )
        else:
            raise ValueError(f"{config.model} isn't a trained model")
    except ScorerError as exc:
        raise ValueError(str(exc)) from exc

    metrics = {
        "train": _metrics(scorer, train_rows, columns),
        "validation": _metrics(scorer, val_rows, columns),
    }
    log.info(
        "trained run_id=%s model=%s features=%d train_windows=%d val_ap=%s",
        run_id,
        config.model,
        len(columns),
        train_rows.height,
        metrics["validation"]["average_precision"],
    )
    run = {
        "run_id": run_id,
        "created_at": datetime.now(tz=UTC).isoformat(),
        "model": config.model,
        "dataset_version": config.dataset_version,
        "dataset_manifest_sha256": file_sha256(split_path),
        "git_sha": current_git_sha(),
        "seed": config.seed,
        "fold": config.fold,
        "streamers": fold,
        "n_features": len(columns),
        "windows": {
            "train": _counts(train_rows),
            "validation": _counts(val_rows),
        },
        "metrics": metrics,
        "feature_importance": scorer.importances(),
        **(
            {}
            if grade_counts is None
            else {"view_grades": {"version": VIEW_GRADE_VERSION, "windows": grade_counts}}
        ),
        **({"extra_features_sha256": extra_hashes} if extra_hashes else {}),
        "versions": {
            "feature_versions": manifest["feature_versions"],
            "label_rules_version": manifest["label_rules_version"],
            "weight_version": manifest["weight_version"],
            "autoclipper": __version__,
            "python": platform.python_version(),
            "polars": pl.__version__,
            "scikit_learn": sklearn.__version__,
            "lightgbm": lightgbm.__version__,
        },
    }
    _publish(out, scorer, config, run, force=force)
    return out


def rotate_validation(fold: dict[str, list[str]], validation: str) -> dict[str, list[str]]:
    """`fold` with `validation` as its validation streamer and the rest of train and val training.

    The test streamer is kept as it is, so it is never trained or validated on.

    Raises:
        ValueError: `validation` isn't one of the fold's training or validation streamers.
    """
    pool = sorted(set(fold["train"]) | set(fold["val"]))
    if validation not in pool or validation in fold["test"]:
        raise ValueError("the validation streamer must be one of the fold's non-test streamers")
    return {
        "train": [s for s in pool if s != validation],
        "val": [validation],
        "test": list(fold["test"]),
    }


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"can't read {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ValueError(f"{path}: expected a JSON object")
    return value


def _load_tables(
    root: Path, version: str, manifest: dict, streamers: list[str], families: list[Family]
) -> tuple[dict[str, pl.DataFrame], dict[str, str]]:
    """Check the tables against the build's hashes, then load `streamers`' rows only.

    The hash reads each file's bytes; the rows come through `autoclipper.labels.allowed`, so no
    other streamer's VOD, window, label or feature row is materialized. The `EXTRA_TABLES` of
    `families` are joined to the features the same way; they aren't in the dataset's manifest,
    so their hashes are returned for the run record instead of checked.

    Raises:
        ValueError: A table is missing or changed, or an extra table lacks a window.
    """
    pinned = {Path(o["path"]).name: o["sha256"] for o in manifest["outputs"]}
    directory = root / "processed" / "datasets" / version
    files = {
        "windows": "windows",
        "vods": "vods",
        "labels": "window_labels",
        "chat": "features_chat",
        "audio": "features_audio",
    }
    for file in files.values():
        path = directory / f"{file}.parquet"
        if not path.is_file():
            raise ValueError(f"dataset {version} is missing {path}")
        if pinned.get(path.name) != file_sha256(path):
            raise ValueError(f"{path} changed since dataset {version} was built")
    video_ids = allowed_video_ids(directory, streamers)
    tables = {
        name: read_allowed(directory / f"{file}.parquet", video_ids) for name, file in files.items()
    }
    features = (
        tables.pop("chat")
        .drop("feature_version")
        .join(tables.pop("audio").drop("feature_version"), on="window_id")
    )
    extra_hashes: dict[str, str] = {}
    for family in families:
        if family not in EXTRA_TABLES:
            continue
        path = extra_features_dir(root, version) / f"{EXTRA_TABLES[family]}.parquet"
        if not path.is_file():
            raise ValueError(
                f"the {family} features need {path}; build it with scripts/build_extra_features.py"
            )
        extra = read_allowed(path, video_ids).drop("feature_version")
        if set(features["window_id"]) - set(extra["window_id"]):
            raise ValueError(f"{path} doesn't cover every window of the chosen streamers")
        features = features.join(extra, on="window_id")
        extra_hashes[path.name] = file_sha256(path)
    tables["features"] = features
    return tables, extra_hashes


def _pinned_clips(root: Path, version: str, manifest: dict, rows: pl.DataFrame) -> pl.DataFrame:
    """The clips of `rows`' VODs in each VOD's pinned snapshot; no other VOD's clip is read."""
    path = root / "processed" / "datasets" / version / "clips.parquet"
    pinned = {Path(o["path"]).name: o["sha256"] for o in manifest["outputs"]}
    if not path.is_file() or pinned.get(path.name) != file_sha256(path):
        raise ValueError(f"{path} is missing or changed since dataset {version} was built")
    video_ids = rows["video_id"].unique().sort().to_list()
    coverage = {row["video_id"]: row["snapshot_id"] for row in manifest["coverage"]}
    if not set(video_ids) <= set(coverage):
        raise ValueError("the manifest must pin a clip snapshot for every training VOD")
    snapshots = pl.DataFrame(
        {"video_id": video_ids, "snapshot_id": [coverage[v] for v in video_ids]},
        schema={"video_id": pl.String, "snapshot_id": pl.String},
    )
    return (
        read_allowed(path, video_ids)
        .join(snapshots, on=["video_id", "snapshot_id"], how="semi")
        .select(CLIP_COLUMNS)
    )


def _feature_columns(features: pl.DataFrame, config: TrainConfig) -> tuple[str, ...]:
    """The columns the model sees: the chosen families minus the excluded ones."""
    unknown = sorted(set(config.exclude_features) - set(features.columns))
    if unknown:
        raise ValueError(f"exclude_features names unknown columns: {', '.join(unknown)}")
    prefixes = tuple(FAMILIES[family] for family in config.feature_families)
    columns = tuple(
        c
        for c in features.columns
        if c not in _NON_FEATURES and c.startswith(prefixes) and c not in config.exclude_features
    )
    if not columns:
        raise ValueError("no feature columns left after choosing families and exclusions")
    return columns


def _counts(rows: pl.DataFrame) -> dict[str, int]:
    positives = int(rows["label_pos"].sum())
    return {"windows": rows.height, "positives": positives, "negatives": rows.height - positives}


def _metrics(
    scorer: Scorer, rows: pl.DataFrame, columns: tuple[str, ...]
) -> dict[str, float | None]:
    """Average precision (PR-AUC) over confident windows, next to the chance level.

    A model that ranks windows at random scores about the positive rate, so the gap between
    the two is what counts. None where the split lacks positive or negative windows: with one
    class, average precision says nothing.
    """
    positives = int(rows["label_pos"].sum())
    rate = positives / rows.height if rows.height else None
    if positives == 0 or positives == rows.height:
        return {"average_precision": None, "positive_rate": rate}
    scores = scorer.score(rows.select("window_id", *columns))["score"].to_numpy()
    labels = rows["label_pos"].cast(pl.Int64).to_numpy()
    return {
        "average_precision": float(average_precision_score(labels, np.asarray(scores))),
        "positive_rate": rate,
    }


def _publish(out: Path, scorer: Scorer, config: TrainConfig, run: dict, *, force: bool) -> None:
    """Write the run into a staging folder, then move it into place."""
    out.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{out.name}-", dir=out.parent))
    try:
        scorer.save(staging)
        (staging / "config.json").write_text(
            config.model_dump_json(indent=2, exclude={"data_dir"}) + "\n", encoding="utf-8"
        )
        (staging / "run.json").write_text(
            json.dumps(run, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8"
        )
        if out.exists():
            if not force:
                raise RunExistsError(f"{out} already exists")
            shutil.rmtree(out)
        # A scanner briefly holding a just-written file blocks the rename on Windows (#276).
        retry_windows_lock(lambda: staging.rename(out))
    finally:
        shutil.rmtree(staging, ignore_errors=True)
