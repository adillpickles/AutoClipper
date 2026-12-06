"""Evaluate every scorer on all non-test streamers of a frozen dataset (#346).

The saved fold's test streamer is held out. Validation rotates over the other streamers: rotation
*r* validates on the validation streamer of saved fold ``fold + r`` and trains on the remaining
non-test streamers, so rotation 0 is the saved fold itself (and reproduces exp-005/exp-006). In
each rotation the same candidate generator and evaluation as exp-004 score:

- the four baselines (random as the mean of seeds 0-99);
- ``chat_loudness_rules``: chat + loudness with the #192 ranking rules on top, what the app ships
  (`autoclipper.analyze` with its default scorer, in zero-clip mode: no viewer clips during
  discovery and no pause snapping, like every other row);
- each configured model, trained per rotation with every training seed and averaged per VOD over
  the seeds.

The report gives, per rotation and pooled over every validation VOD: hit rate@10, top-clip
recall@10 and NDCG@10 with 95% VOD-bootstrap intervals; paired per-VOD differences of every
scorer against plain chat + loudness and against the app's ranking, with how many streamers each
is better or worse on; window average precision per rotation; and the decision rule of
docs/ml/evaluation.md § 3a applied to each model.

The test streamer is never read past the checksum: no window, label, moment or clip of its VODs
is scored, trained on or evaluated. The output holds no streamer or VOD IDs, timestamps or paths,
so a rerun on the same inputs writes the same bytes.
"""

import argparse
import hashlib
import json
import logging
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Final, Literal, Self

import numpy as np
import polars as pl
import yaml
from evaluate_baselines import _metric_summary, _signal_coverage  # pyright: ignore[reportPrivateUsage]
from evaluate_models import _average_precision  # pyright: ignore[reportPrivateUsage]
from pydantic import BaseModel, ConfigDict, Field, model_validator

from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES, bootstrap_mean
from autoclipper.eval.harness import (
    CLIP_COLUMNS,
    METRICS,
    MOMENT_COLUMNS,
    EvalResult,
    evaluate,
    evaluate_mean,
)
from autoclipper.eval.metrics import TOL_S, TOP_CLIPS, TOP_K
from autoclipper.labels.splits import validate_version
from autoclipper.models.base import load_scorer, make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS, random_scorers
from autoclipper.models.candidates import CandidateParams, candidates_frame, generate_candidates
from autoclipper.models.ranking_rules import RankingRules, apply_ranking_rules
from autoclipper.models.train import TrainConfig, train

log = logging.getLogger(__name__)

APP_SCORER: Final = "chat_loudness_rules"
"""The app's default ranking: ``chat_loudness`` with the ranking rules."""
REFERENCES: Final = ("chat_loudness", APP_SCORER)
"""What every scorer is compared with, paired per VOD."""
MIN_STREAMERS: Final = 3
"""Streamers a model must be better (or worse) on for a verdict (evaluation.md § 3a)."""


class ModelSpec(BaseModel):
    """A trained model and its fixed settings."""

    model_config = ConfigDict(extra="forbid")

    model: Literal["logreg", "lightgbm"]
    params: dict[str, object] = Field(default_factory=dict)


class RotationConfig(BaseModel):
    """Every scorer on every non-test streamer, validation rotating (exp-007)."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: str
    fold: int = Field(ge=0, le=4, description="The saved fold whose test streamer is held out.")
    seed: int = Field(ge=0, description="Bootstrap seed.")
    training_seeds: tuple[int, ...] = Field(min_length=3)
    feature_families: list[Literal["chat", "audio"]] = Field(
        default_factory=lambda: ["chat", "audio"], min_length=1
    )
    exclude_features: list[str] = Field(default_factory=list)
    random_seed_range: tuple[int, int]
    headline_metric: Literal["top_clip_recall_at_10"]
    app_scorer: Literal["chat_loudness_rules"]
    candidate_params: CandidateParams
    ranking_rules: RankingRules
    models: dict[str, ModelSpec] = Field(min_length=1)

    @model_validator(mode="after")
    def _check_model_names(self) -> Self:
        taken = {*BASELINES, APP_SCORER}
        for name in self.models:
            if name in taken or re.search(r"_seed\d+$", name):
                raise ValueError(f"model name {name!r} is taken by a scorer in the report")
        return self


def _candidates(
    scores: pl.DataFrame, windows: pl.DataFrame, vods: pl.DataFrame, params: CandidateParams
) -> pl.DataFrame:
    """Each VOD's candidates from window scores, without viewer clips (exp-004's generator)."""
    scored = windows.select("video_id", "window_id", "start_s", "end_s").join(
        scores.select("window_id", "score"), on="window_id", validate="1:1"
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
            for video_id, duration_s in vods.select("video_id", "duration_s").iter_rows()
        ]
    )


def _with_ranking_rules(
    scores: pl.DataFrame, windows: pl.DataFrame, vods: pl.DataFrame, rules: RankingRules
) -> pl.DataFrame:
    """The scores after the app's ranking rules, applied one VOD at a time as the app does."""
    scored = windows.select("video_id", "window_id", "start_s", "end_s").join(
        scores.select("window_id", "score"), on="window_id", validate="1:1"
    )
    by_vod = scored.partition_by("video_id", as_dict=True)
    features = windows.partition_by("video_id", as_dict=True)
    parts = [
        apply_ranking_rules(
            by_vod[(video_id,)].drop("video_id"),
            features[(video_id,)],
            duration_s=duration_s,
            rules=rules,
        ).scores.select("window_id", "score")
        for video_id, duration_s in vods.select("video_id", "duration_s").iter_rows()
        if (video_id,) in by_vod
    ]
    return pl.concat(parts)


def paired_difference(
    scorer: pl.DataFrame, reference: pl.DataFrame, metric: str, *, seed: int
) -> tuple[list[float], dict[str, object] | None]:
    """`scorer` minus `reference` per VOD, bootstrapped over the VODs where both have `metric`.

    Both frames are `EvalResult.per_vod`-shaped. Returns the per-VOD differences (sorted by
    ``video_id``) and their summary, None when no VOD has both.
    """
    joined = (
        scorer.select("video_id", pl.col(metric).alias("scorer"))
        .join(reference.select("video_id", pl.col(metric).alias("reference")), on="video_id")
        .drop_nulls()
        .sort("video_id")
    )
    diffs = (joined["scorer"] - joined["reference"]).to_list()
    interval = bootstrap_mean(diffs, seed=seed) if diffs else None
    if interval is None:
        return diffs, None
    return diffs, {
        "mean": round(interval.mean, 12),
        "ci_low": round(interval.low, 12),
        "ci_high": round(interval.high, 12),
        "n_vods": len(diffs),
        "vods_better": sum(d > 0 for d in diffs),
        "vods_worse": sum(d < 0 for d in diffs),
    }


def verdict(
    pooled: Mapping[str, object] | None, streamers_better: int, streamers_worse: int
) -> str:
    """evaluation.md § 3a's rule: ``beats``, ``worse`` or ``no clear difference``."""
    if pooled is None:
        return "no clear difference"
    low, high = pooled["ci_low"], pooled["ci_high"]
    assert isinstance(low, float | int)
    assert isinstance(high, float | int)
    if low > 0 and streamers_better >= MIN_STREAMERS:
        return "beats"
    if high < 0 and streamers_worse >= MIN_STREAMERS:
        return "worse"
    return "no clear difference"


def _pool(results: Sequence[EvalResult], seed: int) -> EvalResult:
    """Every rotation's VODs as one population, bootstrapped over VODs."""
    per_vod = pl.concat([r.per_vod for r in results]).sort("video_id")
    summary = {m: bootstrap_mean(per_vod[m].drop_nulls().to_list(), seed=seed) for m in METRICS}
    excluded = {k: v for r in results for k, v in r.excluded.items()}
    return EvalResult(per_vod, summary, per_vod.height, excluded, results[0].clip_position)


def _rotations(manifest: dict, fold_index: int) -> tuple[list[str], list[tuple[int, str]]]:
    """The held-out test streamer(s) and ``(saved fold, validation streamer)`` per rotation."""
    folds: list[dict[str, list[str]]] = manifest["folds"]
    fold = folds[fold_index]
    test = list(fold["test"])
    pool = set(fold["train"]) | set(fold["val"])
    if len(fold["val"]) != 1 or pool & set(test) or len(pool) < 2:
        raise ValueError("the saved fold must have one validation and a separate test streamer")
    rotations: list[tuple[int, str]] = []
    for step in range(len(folds)):
        index = (fold_index + step) % len(folds)
        validation = folds[index]["val"]
        seen = {v for _, v in rotations}
        if len(validation) == 1 and validation[0] in pool and validation[0] not in seen:
            rotations.append((index, validation[0]))
    if {v for _, v in rotations} != pool:
        raise ValueError("the saved folds don't validate on every non-test streamer once")
    return test, rotations


def run_experiment(
    config: RotationConfig, data_dir: Path, artifacts_dir: Path
) -> dict[str, object]:
    """Train and score every rotation and return deterministic, aggregate metrics."""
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
    test, rotations = _rotations(manifest, config.fold)
    streamers = sorted(v for _, v in rotations)
    pinned = {entry["path"]: entry["sha256"] for entry in manifest["outputs"]}

    def scan(name: str) -> pl.LazyFrame:
        path = directory / f"{name}.parquet"
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if pinned.get(path.relative_to(data_dir).as_posix()) != digest:
            raise ValueError(f"output checksum differs: {path.name}")
        return pl.scan_parquet(path)

    # Train first. Each run reads only its rotation's training and validation streamers.
    runs: dict[int, dict[str, dict[int, Path]]] = {}
    for rotation, (_, validation) in enumerate(rotations):
        runs[rotation] = {}
        for name, spec in config.models.items():
            runs[rotation][name] = {}
            for training_seed in config.training_seeds:
                run_id = f"{config.experiment_id}-r{rotation}-{name}-seed{training_seed}"
                runs[rotation][name][training_seed] = train(
                    TrainConfig(
                        dataset_version=config.dataset_version,
                        model=spec.model,
                        params=dict(spec.params),
                        fold=config.fold,
                        seed=training_seed,
                        feature_families=config.feature_families,
                        exclude_features=config.exclude_features,
                    ),
                    data_dir=data_dir,
                    artifacts_dir=artifacts_dir,
                    run_id=run_id,
                    force=True,
                    validation_streamer=validation,
                )
                log.info("trained run_id=%s", run_id)

    # Only the non-test streamers' VODs are read from here on.
    vods_all = (
        scan("vods")
        .filter(pl.col("broadcaster_id").is_in(streamers))
        .select("video_id", "broadcaster_id", "duration_s")
        .sort("video_id")
        .collect()
    )
    if set(vods_all["broadcaster_id"]) & set(test):
        raise AssertionError("a test streamer's VOD was selected")
    windows_all = (
        scan("windows")
        .filter(pl.col("video_id").is_in(vods_all["video_id"].to_list()))
        .select("video_id", "window_id", "start_s", "end_s")
        .join(scan("features_chat").drop("feature_version"), on="window_id", validate="1:1")
        .join(scan("features_audio").drop("feature_version"), on="window_id", validate="1:1")
        .sort("window_id")
        .collect()
    )
    labels_all = (
        scan("window_labels")
        .filter(pl.col("train_eligible"))
        .select("window_id", "label_pos")
        .join(windows_all.lazy().select("window_id"), on="window_id", how="semi")
        .collect()
    )
    coverage = {row["video_id"]: row for row in manifest["coverage"]}
    moments_all = (
        scan("moments")
        .filter(pl.col("video_id").is_in(vods_all["video_id"].to_list()))
        .select(MOMENT_COLUMNS)
        .collect()
    )
    params = config.candidate_params

    rotation_reports: list[dict[str, object]] = []
    results: dict[str, list[EvalResult]] = {}
    seed_results: dict[str, list[EvalResult]] = {}
    for rotation, (saved_fold, validation) in enumerate(rotations):
        vods = vods_all.filter(pl.col("broadcaster_id") == validation)
        video_ids = vods["video_id"].to_list()
        if not video_ids:
            raise ValueError(f"rotation {rotation}'s validation streamer has no VODs")
        windows = windows_all.filter(pl.col("video_id").is_in(video_ids))
        labels = labels_all.join(windows.select("window_id"), on="window_id", how="semi")
        log.info("scoring rotation=%d vods=%d windows=%d", rotation, len(video_ids), windows.height)

        window_scores: dict[str, list[pl.DataFrame]] = {}
        found: dict[str, list[pl.DataFrame]] = {
            "random": [
                _candidates(s.score(windows), windows, vods, params) for s in random_scorers()
            ]
        }
        for name in BASELINES[1:]:
            window_scores[name] = [make_scorer(name).score(windows)]
        window_scores[APP_SCORER] = [
            _with_ranking_rules(
                window_scores["chat_loudness"][0], windows, vods, config.ranking_rules
            )
        ]
        for name in config.models:
            window_scores[name] = [
                load_scorer(runs[rotation][name][training_seed]).score(windows)
                for training_seed in config.training_seeds
            ]
        for name, by_seed in window_scores.items():
            found[name] = [_candidates(scores, windows, vods, params) for scores in by_seed]

        # Clip information is used only after every scorer's candidates have been selected.
        if not set(video_ids) <= set(coverage):
            raise ValueError("the manifest must pin clip snapshot coverage for every VOD")
        snapshots = pl.DataFrame(
            [(video_id, coverage[video_id]["snapshot_id"]) for video_id in video_ids],
            schema={"video_id": pl.String, "snapshot_id": pl.String},
            orient="row",
        )
        moments = moments_all.filter(pl.col("video_id").is_in(video_ids))
        clips = (
            scan("clips")
            .join(snapshots.lazy(), on=["video_id", "snapshot_id"], how="semi")
            .select(CLIP_COLUMNS)
            .collect()
        )
        flagged = [v for v in video_ids if not (coverage[v]["complete"] and coverage[v]["mature"])]
        common = {"seed": config.seed, "video_ids": video_ids, "flagged_video_ids": flagged}
        # One run is evaluated as it is, several (random's seeds, a model's) averaged per VOD.
        rotation_results = {
            name: evaluate(runs_found[0], moments, clips, **common)
            if len(runs_found) == 1
            else evaluate_mean(runs_found, moments, clips, **common)
            for name, runs_found in found.items()
        }
        for name in config.models:
            for training_seed, seed_found in zip(config.training_seeds, found[name], strict=True):
                key = f"{name}_seed{training_seed}"
                seed_results.setdefault(key, []).append(
                    evaluate(seed_found, moments, clips, **common)
                )
        for name, result in rotation_results.items():
            results.setdefault(name, []).append(result)

        rotation_reports.append(
            {
                "rotation": rotation,
                "validation": f"saved fold {saved_fold}'s validation streamer",
                "population": _population(vods, windows, moments, labels),
                "training": _training(runs[rotation], config),
                "scorers": {
                    name: _metric_summary(result, METRICS)
                    for name, result in rotation_results.items()
                },
                "paired": {
                    reference: {
                        name: {
                            metric: paired_difference(
                                result.per_vod,
                                rotation_results[reference].per_vod,
                                metric,
                                seed=config.seed,
                            )[1]
                            for metric in METRICS
                        }
                        for name, result in rotation_results.items()
                        if name != reference
                    }
                    for reference in REFERENCES
                },
                "window_average_precision": {
                    **{
                        name: _mean_average_precision(scores, labels)
                        for name, scores in window_scores.items()
                    },
                    "chance": _positive_rate(labels),
                },
            }
        )

    pooled = {name: _pool(by_rotation, config.seed) for name, by_rotation in results.items()}
    pooled_seeds = {
        name: _pool(by_rotation, config.seed) for name, by_rotation in seed_results.items()
    }
    pooled_paired: dict[str, dict[str, dict[str, object]]] = {}
    for reference in REFERENCES:
        pooled_paired[reference] = {}
        for name, result in pooled.items():
            if name == reference:
                continue
            by_metric: dict[str, object] = {}
            for metric in METRICS:
                _, summary = paired_difference(
                    result.per_vod, pooled[reference].per_vod, metric, seed=config.seed
                )
                means = [
                    float(np.mean(diffs))
                    for diffs, _ in (
                        paired_difference(mine.per_vod, theirs.per_vod, metric, seed=config.seed)
                        for mine, theirs in zip(results[name], results[reference], strict=True)
                    )
                    if diffs
                ]
                by_metric[metric] = (
                    None
                    if summary is None
                    else {
                        **summary,
                        "n_streamers": len(means),
                        "streamers_better": sum(m > 0 for m in means),
                        "streamers_worse": sum(m < 0 for m in means),
                    }
                )
            pooled_paired[reference][name] = by_metric

    decision: dict[str, str] = {}
    for name in config.models:
        headline = pooled_paired[APP_SCORER][name][config.headline_metric]
        if not isinstance(headline, dict):
            decision[name] = verdict(None, 0, 0)
            continue
        better, worse = headline["streamers_better"], headline["streamers_worse"]
        assert isinstance(better, int)
        assert isinstance(worse, int)
        decision[name] = verdict(headline, better, worse)

    columns = json.loads(
        (runs[0][next(iter(config.models))][config.training_seeds[0]] / "features.json").read_text(
            "utf-8"
        )
    )
    return {
        "schema_version": 1,
        "config": config.model_dump(mode="json"),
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
        "missing_signals": _signal_coverage(windows_all),
        "rotations": rotation_reports,
        "pooled": {
            "population": _population(vods_all, windows_all, moments_all, labels_all),
            "scorers": {
                **{name: _metric_summary(r, METRICS) for name, r in pooled.items()},
                **{name: _metric_summary(r, METRICS) for name, r in pooled_seeds.items()},
            },
            "paired": pooled_paired,
        },
        "decision": {
            "metric": config.headline_metric,
            "reference": APP_SCORER,
            "min_streamers": MIN_STREAMERS,
            "models": decision,
        },
    }


def _positive_rate(labels: pl.DataFrame) -> float | None:
    if labels.height == 0:
        return None
    return round(float(np.mean(labels["label_pos"].cast(pl.Int64).to_numpy())), 12)


def _population(
    vods: pl.DataFrame, windows: pl.DataFrame, moments: pl.DataFrame, labels: pl.DataFrame
) -> dict[str, object]:
    return {
        "streamers": vods["broadcaster_id"].n_unique(),
        "vods": vods.height,
        "windows": windows.height,
        "moments": moments.height,
        "confident_windows": labels.height,
        "confident_positive_rate": _positive_rate(labels),
    }


def _mean_average_precision(scores: Sequence[pl.DataFrame], labels: pl.DataFrame) -> float | None:
    """Window average precision, averaged over a model's seeds (one entry for the rules)."""
    values = [_average_precision(s.select("window_id", "score"), labels) for s in scores]
    if any(v is None for v in values):
        return None
    return round(float(np.mean([v for v in values if v is not None])), 12)


def _training(runs: Mapping[str, Mapping[int, Path]], config: RotationConfig) -> dict[str, object]:
    """Window counts (the same for every model and seed) and each run's training precision."""
    first = json.loads(
        (runs[next(iter(config.models))][config.training_seeds[0]] / "run.json").read_text("utf-8")
    )
    average_precision: dict[str, object] = {}
    for name, by_seed in runs.items():
        for training_seed, path in by_seed.items():
            run = json.loads((path / "run.json").read_text(encoding="utf-8"))
            value = run["metrics"]["train"]["average_precision"]
            average_precision[f"{name}_seed{training_seed}"] = (
                None if value is None else round(value, 12)
            )
    return {"windows": first["windows"], "train_average_precision": average_precision}


def main(argv: Sequence[str] | None = None) -> None:
    """Run a rotation config and write its aggregate metrics JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument(
        "--artifacts-dir",
        type=Path,
        default=Path("artifacts"),
        help="Where the trained runs go (models/<experiment_id>-r<N>-<model>-seed<N>/).",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = RotationConfig.model_validate(
            yaml.safe_load(args.config.read_text(encoding="utf-8"))
        )
        report = run_experiment(config, args.data_dir, args.artifacts_dir)
        payload = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=args.out.parent, delete=False) as tmp:
            path = Path(tmp.name)
        try:
            path.write_bytes(payload.encode("utf-8"))
            path.replace(args.out)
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
