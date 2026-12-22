"""Train a model on one saved fold of a frozen dataset and evaluate it next to the baselines.

For each training seed in the config, the model is trained with `autoclipper.models.train.train`
(the ``autoclipper train`` command's library function) on the fold's training streamers, then
scored on every window of the validation streamer's VODs. Candidates, metrics and bootstrap are
the same as exp-004's (`evaluate_baselines.py`): the standard candidate generator with no viewer
moments, ground truth joined only after candidates are chosen, hit rate@10 and top-clip
recall@10 with 95% VOD-bootstrap intervals.

The report adds what a model comparison needs:

- the model's metrics per seed and averaged over seeds (per VOD, then bootstrapped over VODs);
- the four baselines on the same population (they reproduce exp-004);
- paired differences per VOD, model minus each baseline, bootstrapped over VODs;
- average precision over the validation streamer's confident (``train_eligible``) windows, a
  window-level check next to each baseline's;
- the model's feature weights per seed (rounded, so the report is the same across platforms):
  standardized coefficients for logistic regression, each feature's share of the total split gain
  for LightGBM;
- optionally, reference models (``references``, e.g. logistic regression next to LightGBM),
  trained with the same seeds and features and compared with the model like the baselines.

The test split is never read. The output holds no timestamps or paths, so a rerun on the same
inputs writes the same bytes.
"""

import argparse
import hashlib
import json
import logging
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal, Self

import numpy as np
import polars as pl
import yaml
from evaluate_baselines import _metric_summary, _signal_coverage  # pyright: ignore[reportPrivateUsage]
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sklearn.metrics import average_precision_score

from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES, bootstrap_mean
from autoclipper.eval.harness import (
    CLIP_COLUMNS,
    LEGACY_METRICS,
    MOMENT_COLUMNS,
    EvalResult,
    evaluate,
    evaluate_mean,
)
from autoclipper.eval.metrics import TOL_S, TOP_CLIPS, TOP_K
from autoclipper.fsutil import replace_with_retry
from autoclipper.labels.splits import validate_version
from autoclipper.models.base import Scorer, load_scorer, make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS, random_scorers
from autoclipper.models.candidates import CandidateParams, candidates_frame, generate_candidates
from autoclipper.models.train import TrainConfig, train

log = logging.getLogger(__name__)

# Feature weights are reported to this many decimals: enough to compare features, few enough
# that last-digit differences between platforms' linear algebra don't change the report.
WEIGHT_DECIMALS = 6


class ReferenceModel(BaseModel):
    """Another trained model to compare the experiment's model with, on the same seeds."""

    model_config = ConfigDict(extra="forbid")

    model: Literal["logreg", "lightgbm"]
    params: dict[str, object] = Field(default_factory=dict)


class ModelExperimentConfig(BaseModel):
    """One model, trained on a saved fold and compared with the baselines on its validation VODs."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: str
    fold: int = Field(ge=0, le=4)
    split: Literal["val"]
    seed: int = Field(ge=0, description="Bootstrap seed.")
    model: Literal["logreg", "lightgbm"]
    params: dict[str, object] = Field(default_factory=dict)
    training_seeds: tuple[int, ...] = Field(min_length=3)
    feature_families: list[Literal["chat", "audio"]] = Field(
        default_factory=lambda: ["chat", "audio"], min_length=1
    )
    exclude_features: list[str] = Field(default_factory=list)
    random_seed_range: tuple[int, int]
    candidate_params: CandidateParams
    references: dict[str, ReferenceModel] = Field(
        default_factory=dict,
        description="Trained models compared with the model like the baselines, keyed by name.",
    )

    @model_validator(mode="after")
    def _check_reference_names(self) -> Self:
        taken = {self.model, *BASELINES}
        for name in self.references:
            if name in taken or name.startswith(f"{self.model}_seed"):
                raise ValueError(f"reference name {name!r} is taken by a scorer in the report")
        return self


def _candidates(
    scores: pl.DataFrame, windows: pl.DataFrame, vods: pl.DataFrame, params: CandidateParams
) -> pl.DataFrame:
    """Each validation VOD's candidates from window scores, as exp-004 makes them."""
    scored = windows.select("video_id", "window_id", "start_s", "end_s").join(
        scores, on="window_id", validate="1:1"
    )
    by_vod = scored.partition_by("video_id", as_dict=True)
    return pl.concat(
        [
            candidates_frame(
                video_id,
                generate_candidates(by_vod[(video_id,)], duration_s=duration_s, params=params)
                if (video_id,) in by_vod
                else [],
            )
            for video_id, _, duration_s in vods.iter_rows()
        ]
    )


def _paired(model: EvalResult, baseline: EvalResult, seed: int) -> dict[str, object]:
    """Model minus baseline per VOD, bootstrapped over the VODs where both have the metric."""
    out: dict[str, object] = {}
    for metric in LEGACY_METRICS:
        joined = (
            model.per_vod.select("video_id", pl.col(metric).alias("model"))
            .join(baseline.per_vod.select("video_id", pl.col(metric).alias("base")), on="video_id")
            .drop_nulls()
            .sort("video_id")
        )
        diffs = (joined["model"] - joined["base"]).to_list()
        interval = bootstrap_mean(diffs, seed=seed) if diffs else None
        out[metric] = (
            None
            if interval is None
            else {
                "mean": round(interval.mean, 12),
                "ci_low": round(interval.low, 12),
                "ci_high": round(interval.high, 12),
                "n_vods": len(diffs),
                "vods_better": sum(d > 0 for d in diffs),
                "vods_worse": sum(d < 0 for d in diffs),
            }
        )
    return out


def _average_precision(scores: pl.DataFrame, labels: pl.DataFrame) -> float | None:
    joined = labels.join(scores, on="window_id", validate="1:1")
    y = joined["label_pos"].cast(pl.Int64).to_numpy()
    if y.min() == y.max():
        return None
    return round(float(average_precision_score(y, joined["score"].to_numpy())), 12)


def run_experiment(
    config: ModelExperimentConfig, data_dir: Path, artifacts_dir: Path
) -> dict[str, object]:
    """Train one run per seed, score the validation VODs and return deterministic metrics."""
    validate_version(config.dataset_version)
    if config.random_seed_range != (RANDOM_SEEDS.start, RANDOM_SEEDS[-1]):
        raise ValueError("use the documented random seeds 0 through 99")
    data_dir = data_dir.resolve()
    split_path = Path("splits") / f"{config.dataset_version}.json"
    directory = data_dir / "processed" / "datasets" / config.dataset_version
    split_bytes = (data_dir / split_path).read_bytes()
    if split_bytes != (directory / "manifest.json").read_bytes():
        raise ValueError("dataset manifest and saved split differ")
    manifest = json.loads(split_bytes)
    if manifest["dataset_version"] != config.dataset_version:
        raise ValueError("manifest dataset version differs from config")
    fold = manifest["folds"][config.fold]
    validation_ids = set(fold[config.split])
    if len(validation_ids) != 1 or validation_ids.intersection(fold["train"] + fold["test"]):
        raise ValueError("the saved fold must have one separate validation streamer")

    pinned = {entry["path"]: entry["sha256"] for entry in manifest["outputs"]}

    def scan(name: str) -> pl.LazyFrame:
        path = directory / f"{name}.parquet"
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if pinned.get(path.relative_to(data_dir).as_posix()) != digest:
            raise ValueError(f"output checksum differs: {path.name}")
        return pl.scan_parquet(path)

    # Train first: training reads only the fold's training and validation streamers.
    def train_seeds(prefix: str, model: str, params: dict[str, object]) -> dict[int, Path]:
        runs: dict[int, Path] = {}
        for training_seed in config.training_seeds:
            run_id = f"{prefix}-seed{training_seed}"
            runs[training_seed] = train(
                TrainConfig(
                    dataset_version=config.dataset_version,
                    model=model,  # pyright: ignore[reportArgumentType]
                    params=dict(params),
                    fold=config.fold,
                    seed=training_seed,
                    feature_families=config.feature_families,
                    exclude_features=config.exclude_features,
                ),
                data_dir=data_dir,
                artifacts_dir=artifacts_dir,
                run_id=run_id,
                force=True,
            )
            log.info("trained run_id=%s", run_id)
        return runs

    runs = train_seeds(config.experiment_id, config.model, config.params)
    reference_runs = {
        name: train_seeds(f"{config.experiment_id}-{name}", reference.model, reference.params)
        for name, reference in sorted(config.references.items())
    }

    vods = (
        scan("vods")
        .filter(pl.col("broadcaster_id").is_in(sorted(validation_ids)))
        .select("video_id", "broadcaster_id", "duration_s")
        .sort("video_id")
        .collect()
    )
    video_ids = vods["video_id"].to_list()
    if not video_ids:
        raise ValueError("the validation streamer has no VODs")
    windows = (
        scan("windows")
        .filter(pl.col("video_id").is_in(video_ids))
        .select("video_id", "window_id", "start_s", "end_s")
        .join(scan("features_chat").drop("feature_version"), on="window_id", validate="1:1")
        .join(scan("features_audio").drop("feature_version"), on="window_id", validate="1:1")
        .collect()
    )
    labels = (
        scan("window_labels")
        .filter(pl.col("train_eligible"))
        .select("window_id", "label_pos")
        .join(windows.lazy().select("window_id"), on="window_id", how="semi")
        .collect()
    )
    missing_signals = _signal_coverage(windows)
    log.info(
        "scoring validation fold=%d vods=%d windows=%d", config.fold, len(video_ids), windows.height
    )
    params = config.candidate_params

    def candidates(scorer: Scorer) -> tuple[pl.DataFrame, pl.DataFrame]:
        scores = scorer.score(windows)
        return scores, _candidates(scores, windows, vods, params)

    models = {seed: load_scorer(path) for seed, path in runs.items()}
    model_scores = {seed: candidates(scorer) for seed, scorer in models.items()}
    reference_scores = {
        name: {seed: candidates(load_scorer(path)) for seed, path in seeds.items()}
        for name, seeds in reference_runs.items()
    }
    baseline_scores = {name: candidates(make_scorer(name)) for name in BASELINES[1:]}
    random_runs = [candidates(scorer)[1] for scorer in random_scorers()]

    # Use clip information only after every scorer's candidates have been selected.
    coverage = {
        row["video_id"]: row for row in manifest["coverage"] if row["video_id"] in video_ids
    }
    if set(coverage) != set(video_ids):
        raise ValueError("the manifest must pin clip snapshot coverage for every validation VOD")
    snapshots = pl.DataFrame(
        [(video_id, coverage[video_id]["snapshot_id"]) for video_id in video_ids],
        schema={"video_id": pl.String, "snapshot_id": pl.String},
        orient="row",
    )
    moments = (
        scan("moments").filter(pl.col("video_id").is_in(video_ids)).select(MOMENT_COLUMNS).collect()
    )
    clips = (
        scan("clips")
        .join(snapshots.lazy(), on=["video_id", "snapshot_id"], how="semi")
        .select(CLIP_COLUMNS)
        .collect()
    )
    flagged = [
        video_id for video_id, row in coverage.items() if not (row["complete"] and row["mature"])
    ]
    common = {"seed": config.seed, "video_ids": video_ids, "flagged_video_ids": flagged}
    per_seed = {
        seed: evaluate(found, moments, clips, **common) for seed, (_, found) in model_scores.items()
    }
    model_result = evaluate_mean(
        [found for _, found in model_scores.values()], moments, clips, **common
    )
    baselines = {
        "random": evaluate_mean(random_runs, moments, clips, **common),
        **{
            name: evaluate(found, moments, clips, **common)
            for name, (_, found) in baseline_scores.items()
        },
        **{
            name: evaluate_mean([found for _, found in by_seed.values()], moments, clips, **common)
            for name, by_seed in reference_scores.items()
        },
    }

    training: dict[str, object] = {}
    weights: dict[str, dict[str, float]] = {}
    for seed, path in runs.items():
        run = json.loads((path / "run.json").read_text(encoding="utf-8"))
        training[f"seed{seed}"] = {
            "windows": run["windows"],
            "train_average_precision": round(run["metrics"]["train"]["average_precision"], 12),
        }
        importance: dict[str, float] = run["feature_importance"]
        if config.model == "lightgbm":
            # Split gain's scale depends on the data and the tree count; its share doesn't.
            total = sum(importance.values()) or 1.0
            importance = {name: value / total for name, value in importance.items()}
        weights[f"seed{seed}"] = {
            name: round(value, WEIGHT_DECIMALS) for name, value in sorted(importance.items())
        }
    columns = json.loads((runs[config.training_seeds[0]] / "features.json").read_text("utf-8"))

    # A config without references reports exactly as before they existed (exp-005 reproduces).
    dumped = config.model_dump(mode="json", exclude=set() if config.references else {"references"})
    return {
        "schema_version": 1,
        "config": dumped,
        "split_file": split_path.as_posix(),
        "dataset_manifest_sha256": hashlib.sha256(split_bytes).hexdigest(),
        "label_rules_version": manifest["label_rules_version"],
        "clip_position": manifest["clip_position"],
        "feature_versions": manifest["feature_versions"],
        "features": columns,
        "bootstrap": {"resamples": N_RESAMPLES, "confidence": CONFIDENCE, "unit": "vod"},
        "k": TOP_K,
        "top_viewed_clips": TOP_CLIPS,
        "tolerance_s": TOL_S,
        "population": {
            "streamers": vods["broadcaster_id"].n_unique(),
            "vods": len(video_ids),
            "windows": windows.height,
            "moments": moments.height,
            "confident_windows": labels.height,
            "confident_positive_rate": round(
                float(np.mean(labels["label_pos"].cast(pl.Int64).to_numpy())), 12
            ),
        },
        "missing_signals": missing_signals,
        "training": training,
        "scorers": {
            config.model: _metric_summary(model_result),
            **{f"{config.model}_seed{seed}": _metric_summary(r) for seed, r in per_seed.items()},
            **{name: _metric_summary(result) for name, result in baselines.items()},
        },
        "paired_vs_baselines": {
            name: _paired(model_result, result, config.seed) for name, result in baselines.items()
        },
        "window_average_precision": {
            **{
                f"{config.model}_seed{seed}": _average_precision(scores, labels)
                for seed, (scores, _) in model_scores.items()
            },
            **{
                name: _average_precision(scores, labels)
                for name, (scores, _) in baseline_scores.items()
            },
            **{
                f"{name}_seed{seed}": _average_precision(scores, labels)
                for name, by_seed in reference_scores.items()
                for seed, (scores, _) in by_seed.items()
            },
            "chance": round(float(np.mean(labels["label_pos"].cast(pl.Int64).to_numpy())), 12),
        },
        "feature_weights": weights,
    }


def main(argv: Sequence[str] | None = None) -> None:
    """Run a model experiment config and write its aggregate metrics JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument(
        "--artifacts-dir",
        type=Path,
        default=Path("artifacts"),
        help="Where the trained runs go (models/<experiment_id>-seed<N>/). Default: ./artifacts.",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = ModelExperimentConfig.model_validate(
            yaml.safe_load(args.config.read_text(encoding="utf-8"))
        )
        report = run_experiment(config, args.data_dir, args.artifacts_dir)
        payload = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=args.out.parent, delete=False) as tmp:
            path = Path(tmp.name)
        try:
            path.write_bytes(payload.encode("utf-8"))
            replace_with_retry(path, args.out)
        finally:
            path.unlink(missing_ok=True)
    except (
        OSError,
        ValueError,
        KeyError,
        IndexError,
        yaml.YAMLError,
        pl.exceptions.PolarsError,
    ) as exc:
        parser.exit(1, f"{exc}\n")
    print(args.out)


if __name__ == "__main__":
    main()
