"""Evaluate every scorer on all non-test streamers of a frozen dataset (#346).

The saved fold's test streamer is held out. Validation rotates over the other streamers: rotation
*r* validates on the validation streamer of saved fold ``fold + r`` and trains on the remaining
non-test streamers, so rotation 0 is the saved fold itself (and reproduces exp-005/exp-006). In
each rotation the same candidate generator and evaluation as exp-004 score:

- the four baselines (random as the mean of seeds 0-99);
- ``chat_loudness_rules``: the shipped scoring rules in the independent-discovery benchmark.
  That is chat + loudness with the #192 ranking rules on top, the default scorer of
  `autoclipper.analyze`, run here like every other row: without viewer clips and without audio
  pause snapping. Live analysis adds both (viewer-clip moments join the candidates, and edges
  snap to pauses), so this row measures the shipped scoring and ranking, not the full app;
- each configured model, trained per rotation with every training seed and averaged per VOD over
  the seeds (``average: metrics``, exp-007), or scored as one model whose window score is the
  seeds' mean log-odds (``average: scores``, the app's `EnsembleScorer`, exp-008). With
  ``ranking_rules: true`` the #192 rules are applied on top of the model's scores, one VOD at a
  time as analysis does (after the seed average). Models with the same settings share their
  trained runs.

With ``rules_check`` the report also decides whether the ranking rules stay on the model
(``decision.ranking_rules``): kept unless the row with them has a lower pooled headline mean
than the row without. With ``record_checks`` it adds ``checks`` (the leakage checks: every
feature is a chat or audio column and none is a label, moment or clip column; each rotation's
training and validation streamers are disjoint and exclude the test streamer) and ``display``
(per validation VOD, without IDs: each averaged model's top-10 candidate scores in rank order
with whether each matched a moment and a top-clip moment, and quantiles of its window scores),
which describe the score scale; they decide nothing.

The report gives, per rotation and pooled over every validation VOD: hit rate@10, top-clip
recall@10 and NDCG@10 with 95% VOD-bootstrap intervals; paired per-VOD differences of every
scorer against plain chat + loudness and against the shipped rules, with how many streamers each
is better or worse on; window average precision per rotation; the decision rule of
docs/ml/evaluation.md § 3a applied to each model; and, beside the rule, sensitivity checks that
treat the streamer as the unit (see `sensitivity`).

The test streamer's rows are never loaded. The shared manifest is read whole and each table's
SHA-256 is checked over its bytes, the VOD table's two ID columns map VODs to streamers, and
every table is then read with only the non-test streamers' VODs, collected before any other
filter (`autoclipper.labels.allowed` states the exact byte boundary: the reader decodes the
other VODs' key column to filter them, never their other columns). Training does the same with
its rotation's streamers. No window, label, feature, moment or clip of a test
VOD is materialized, scored, trained on or evaluated. The output holds no streamer or VOD IDs,
timestamps or paths, so a rerun on the same inputs writes the same bytes.
"""

import argparse
import hashlib
import itertools
import json
import logging
import math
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
from autoclipper.eval.metrics import (
    TOL_S,
    TOP_CLIPS,
    TOP_K,
    Moment,
    match_candidates,
    rank_candidates,
    top_clip_moments,
)
from autoclipper.eval.metrics import Candidate as EvalCandidate
from autoclipper.fsutil import replace_with_retry
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.labels.splits import validate_version
from autoclipper.models.base import Scorer, load_scorer, make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS, random_scorers
from autoclipper.models.candidates import CandidateParams, candidates_frame, generate_candidates
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.ranking_rules import RankingRules, apply_ranking_rules
from autoclipper.models.train import TrainConfig, train

log = logging.getLogger(__name__)

APP_SCORER: Final = "chat_loudness_rules"
"""The shipped scoring rules: ``chat_loudness`` with the ranking rules, no viewer clips."""
REFERENCES: Final = ("chat_loudness", APP_SCORER)
"""What every scorer is compared with, paired per VOD."""
TABLES: Final = (
    "vods",
    "windows",
    "window_labels",
    "features_chat",
    "features_audio",
    "moments",
    "clips",
)
"""The dataset tables the runner reads, each checked against the build's SHA-256."""
MIN_STREAMERS: Final = 3
"""Streamers a model must be better (or worse) on for a verdict (evaluation.md § 3a)."""
WINDOW_QUANTILES: Final = (0.0, 0.25, 0.5, 0.75, 0.9, 0.99, 1.0)
"""The window-score quantiles ``display`` records per VOD."""


class ModelSpec(BaseModel):
    """A trained model and its fixed settings.

    Attributes:
        average: ``metrics``: each seed's model is evaluated and the metrics are averaged per
            VOD (exp-007). ``scores``: one model whose window score is the seeds' mean log-odds
            (`EnsembleScorer`, the app's scorer).
        ranking_rules: Apply the config's #192 ranking rules on top of the model's scores.
    """

    model_config = ConfigDict(extra="forbid")

    model: Literal["logreg", "lightgbm"]
    params: dict[str, object] = Field(default_factory=dict)
    average: Literal["metrics", "scores"] = "metrics"
    ranking_rules: bool = False

    def training_key(self) -> str:
        """Models with the same key share their trained runs."""
        return json.dumps({"model": self.model, "params": self.params}, sort_keys=True)


class RulesCheck(BaseModel):
    """Two model rows that differ only in the ranking rules, for ``decision.ranking_rules``."""

    model_config = ConfigDict(extra="forbid")

    with_rules: str
    without_rules: str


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
    rules_check: RulesCheck | None = None
    record_checks: bool = False

    @model_validator(mode="after")
    def _check_model_names(self) -> Self:
        taken = {*BASELINES, APP_SCORER}
        for name in self.models:
            if name in taken or re.search(r"_seed\d+$", name):
                raise ValueError(f"model name {name!r} is taken by a scorer in the report")
        return self

    @model_validator(mode="after")
    def _check_rules_check(self) -> Self:
        check = self.rules_check
        if check is None:
            return self
        mine = self.models.get(check.with_rules)
        theirs = self.models.get(check.without_rules)
        if mine is None or theirs is None:
            raise ValueError("rules_check must name two configured models")
        if not mine.ranking_rules or theirs.ranking_rules:
            raise ValueError("rules_check's with_rules row must use the rules, the other not")
        if mine.model_copy(update={"ranking_rules": False}) != theirs:
            raise ValueError("rules_check's rows must differ only in ranking_rules")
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
    """The scores after the shipped ranking rules, applied one VOD at a time as analysis does."""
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


T_975: Final = {
    1: 12.706204736,
    2: 4.302652730,
    3: 3.182446305,
    4: 2.776445105,
    5: 2.570581836,
    6: 2.446911851,
    7: 2.364624252,
    8: 2.306004135,
    9: 2.262157163,
}
"""The t distribution's 97.5th percentile by degrees of freedom, for a 95% interval."""


def sensitivity(
    diffs_by_streamer: Sequence[Sequence[float]],
    pooled_diffs: Sequence[float],
    *,
    seed: int,
    comparisons: int,
) -> dict[str, object] | None:
    """How the pooled paired difference holds up under other assumptions (exp-007's R4).

    Not part of the decision rule; it sits beside it.

    - ``streamer_bootstrap``: 2.5th and 97.5th percentiles of the pooled mean over every way of
      drawing the streamers with replacement (k^k resamples for k streamers).
    - ``t_interval``: a 95% t interval over the streamers' mean differences (k - 1 degrees of
      freedom), treating each streamer as one observation.
    - ``bonferroni``: the VOD bootstrap at 1 - 0.05 / `comparisons` confidence, same seed.
    - ``without_top_streamer``: the pooled mean without the streamer with the largest gain.
    - ``streamer_means``: each streamer's mean difference, in rotation order.

    Args:
        diffs_by_streamer: Per-VOD differences of each streamer, in rotation order.
        pooled_diffs: The same differences in the pooled order (by ``video_id``).
        seed: The bootstrap seed.
        comparisons: How many models the decision rule compares.

    Returns:
        None when fewer than two streamers have differences.
    """
    groups = [list(g) for g in diffs_by_streamer if len(g)]
    k = len(groups)
    if k < 2 or k - 1 not in T_975:
        return None
    means = [float(np.mean(g)) for g in groups]
    resampled = [
        float(np.mean([d for i in picks for d in groups[i]]))
        for picks in itertools.product(range(k), repeat=k)
    ]
    low, high = np.percentile(resampled, [2.5, 97.5])
    centre = float(np.mean(means))
    half = T_975[k - 1] * float(np.std(means, ddof=1)) / math.sqrt(k)
    bonferroni = bootstrap_mean(pooled_diffs, seed=seed, confidence=1 - 0.05 / comparisons)
    top = int(np.argmax(means))
    rest = [d for i, g in enumerate(groups) if i != top for d in g]
    return {
        "streamer_means": [round(m, 12) for m in means],
        "streamer_bootstrap": {"ci_low": round(float(low), 12), "ci_high": round(float(high), 12)},
        "t_interval": {"ci_low": round(centre - half, 12), "ci_high": round(centre + half, 12)},
        "bonferroni": None
        if bonferroni is None
        else {
            "comparisons": comparisons,
            "ci_low": round(bonferroni.low, 12),
            "ci_high": round(bonferroni.high, 12),
        },
        "without_top_streamer": round(float(np.mean(rest)), 12),
    }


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
    for name in TABLES:
        path = directory / f"{name}.parquet"
        if pinned.get(path.relative_to(data_dir).as_posix()) != file_sha256(path):
            raise ValueError(f"output checksum differs: {path.name}")
    # The non-test streamers' VODs, chosen before any other row is read; every table below is
    # read with only their rows (`autoclipper.labels.allowed`). Each read is collected at once,
    # so no later filter (on `train_eligible`, say) is pushed into the Parquet reader.
    allowed = allowed_video_ids(directory, streamers)

    def scan(name: str) -> pl.LazyFrame:
        return read_allowed(directory / f"{name}.parquet", allowed).lazy()

    # Train first. Each run reads only its rotation's training and validation streamers. Models
    # with the same settings share runs, named after the first of them.
    runs: dict[int, dict[str, dict[int, Path]]] = {}
    for rotation, (_, validation) in enumerate(rotations):
        runs[rotation] = {}
        trained: dict[str, dict[int, Path]] = {}
        for name, spec in config.models.items():
            if spec.training_key() in trained:
                runs[rotation][name] = trained[spec.training_key()]
                continue
            runs[rotation][name] = trained[spec.training_key()] = {}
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

    vods_all = (
        scan("vods").select("video_id", "broadcaster_id", "duration_s").sort("video_id").collect()
    )
    if set(vods_all["broadcaster_id"]) & set(test):
        raise AssertionError("a test streamer's VOD was selected")
    windows_all = (
        scan("windows")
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
    moments_all = scan("moments").select(MOMENT_COLUMNS).collect()
    params = config.candidate_params

    rotation_reports: list[dict[str, object]] = []
    results: dict[str, list[EvalResult]] = {}
    seed_results: dict[str, list[EvalResult]] = {}
    display: dict[str, list[dict[str, object]]] = {}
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
        # Each model's per-seed scores (`single`, rules applied when the row uses them) and the
        # scores its row is evaluated on: the same list, or one seed-averaged score.
        single: dict[str, list[pl.DataFrame]] = {}
        for name, spec in config.models.items():
            loaded: list[Scorer] = [
                load_scorer(runs[rotation][name][s]) for s in config.training_seeds
            ]
            per_seed = [scorer.score(windows) for scorer in loaded]
            if spec.average == "scores":
                members = [f"seed{s}" for s in config.training_seeds]
                averaged = [EnsembleScorer.of(loaded, members).score(windows)]
            else:
                averaged = per_seed
            if spec.ranking_rules:
                rules = config.ranking_rules
                per_seed = [_with_ranking_rules(s, windows, vods, rules) for s in per_seed]
                averaged = [_with_ranking_rules(s, windows, vods, rules) for s in averaged]
            single[name] = per_seed
            window_scores[name] = averaged
        for name, by_seed in window_scores.items():
            found[name] = [_candidates(scores, windows, vods, params) for scores in by_seed]
        single_found = {
            name: (
                found[name]
                if config.models[name].average == "metrics"
                else [_candidates(scores, windows, vods, params) for scores in by_seed]
            )
            for name, by_seed in single.items()
        }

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
        if config.record_checks:
            for name, spec in config.models.items():
                if spec.average == "scores":
                    display.setdefault(name, []).extend(
                        _display_rows(
                            found[name][0],
                            window_scores[name][0],
                            windows,
                            moments,
                            clips,
                            video_ids,
                            flagged=set(flagged),
                        )
                    )
        for name in config.models:
            for training_seed, seed_found in zip(
                config.training_seeds, single_found[name], strict=True
            ):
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
    robustness: dict[str, dict[str, object]] = {reference: {} for reference in REFERENCES}
    for reference in REFERENCES:
        pooled_paired[reference] = {}
        for name, result in pooled.items():
            if name == reference:
                continue
            by_metric: dict[str, object] = {}
            for metric in METRICS:
                pooled_diffs, summary = paired_difference(
                    result.per_vod, pooled[reference].per_vod, metric, seed=config.seed
                )
                by_streamer = [
                    diffs
                    for diffs, _ in (
                        paired_difference(mine.per_vod, theirs.per_vod, metric, seed=config.seed)
                        for mine, theirs in zip(results[name], results[reference], strict=True)
                    )
                ]
                means = [float(np.mean(diffs)) for diffs in by_streamer if diffs]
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
                if metric == config.headline_metric and summary is not None:
                    robustness[reference][name] = sensitivity(
                        by_streamer,
                        pooled_diffs,
                        seed=config.seed,
                        comparisons=len(config.models),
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
    decision_report: dict[str, object] = {
        "metric": config.headline_metric,
        "reference": APP_SCORER,
        "min_streamers": MIN_STREAMERS,
        "models": decision,
    }
    if config.rules_check is not None:
        decision_report["ranking_rules"] = _rules_decision(
            config.rules_check, pooled, results, config
        )
    extra: dict[str, object] = {}
    if config.record_checks:
        extra["checks"] = _leakage_checks(columns, directory, runs, test)
        extra["display"] = {
            "note": "describes the score scale; decides nothing",
            "window_quantiles": list(WINDOW_QUANTILES),
            "models": display,
        }
    return {
        **extra,
        "schema_version": 1,
        "config": _config_echo(config),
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
        "sensitivity": {
            "metric": config.headline_metric,
            "note": "beside the decision rule, not part of it",
            "vs": robustness,
            "seed_means": {
                name: [
                    _headline_mean(pooled_seeds[f"{name}_seed{s}"], config.headline_metric)
                    for s in config.training_seeds
                ]
                for name in config.models
            },
        },
        "decision": decision_report,
    }


def _config_echo(config: RotationConfig) -> dict[str, object]:
    """The config as the report records it; options left at their defaults are omitted.

    Leaving out the exp-008 options a config doesn't use keeps an earlier experiment's report
    (exp-007) byte-identical when it is run again.
    """
    echo = config.model_dump(mode="json")
    if config.rules_check is None:
        echo.pop("rules_check")
    if not config.record_checks:
        echo.pop("record_checks")
    models = echo["models"]
    assert isinstance(models, dict)
    for name, spec in config.models.items():
        if spec.average == "metrics":
            models[name].pop("average")
        if not spec.ranking_rules:
            models[name].pop("ranking_rules")
    return echo


def _rules_decision(
    check: RulesCheck,
    pooled: Mapping[str, EvalResult],
    results: Mapping[str, Sequence[EvalResult]],
    config: RotationConfig,
) -> dict[str, object]:
    """Keep the ranking rules on the model unless they lower the pooled headline mean."""
    metric = config.headline_metric
    with_mean = _headline_mean(pooled[check.with_rules], metric)
    without_mean = _headline_mean(pooled[check.without_rules], metric)
    _, paired = paired_difference(
        pooled[check.with_rules].per_vod,
        pooled[check.without_rules].per_vod,
        metric,
        seed=config.seed,
    )
    means = [
        float(np.mean(diffs))
        for diffs, _ in (
            paired_difference(mine.per_vod, theirs.per_vod, metric, seed=config.seed)
            for mine, theirs in zip(
                results[check.with_rules], results[check.without_rules], strict=True
            )
        )
        if diffs
    ]
    keep = with_mean is not None and without_mean is not None and with_mean >= without_mean
    return {
        "rule": "keep the rules unless the pooled mean with them is lower than without",
        "with_rules": check.with_rules,
        "without_rules": check.without_rules,
        "with_rules_mean": with_mean,
        "without_rules_mean": without_mean,
        "paired": None
        if paired is None
        else {
            **paired,
            "streamers_better": sum(m > 0 for m in means),
            "streamers_worse": sum(m < 0 for m in means),
        },
        "keep": keep,
    }


FORBIDDEN_TABLES: Final = ("window_labels", "moments", "clips")
"""Tables whose columns (other than the keys) a feature must never be: labels and clips."""


def _leakage_checks(
    columns: Sequence[str],
    directory: Path,
    runs: Mapping[int, Mapping[str, Mapping[int, Path]]],
    test: Sequence[str],
) -> dict[str, object]:
    """What the models saw: only chat/audio features, and streamer-disjoint rotations.

    The forbidden columns come from the tables' Parquet schemas (file metadata, no rows).
    """
    keys = {"window_id", "video_id"}
    forbidden = {
        column
        for table in FORBIDDEN_TABLES
        for column in pl.read_parquet_schema(directory / f"{table}.parquet")
        if column not in keys
    }
    rotations: list[dict[str, object]] = []
    for rotation in sorted(runs):
        paths = {path for by_seed in runs[rotation].values() for path in by_seed.values()}
        splits = [
            json.loads((path / "run.json").read_text("utf-8"))["streamers"]
            for path in sorted(paths)
        ]
        train_sets = {frozenset(s["train"]) for s in splits}
        val_sets = {frozenset(s["val"]) for s in splits}
        trained, validated = set().union(*train_sets), set().union(*val_sets)
        rotations.append(
            {
                "runs": len(splits),
                "same_split_for_every_run": len(train_sets) == 1 and len(val_sets) == 1,
                "training_streamers": len(trained),
                "validation_streamers": len(validated),
                "training_and_validation_overlap": len(trained & validated),
                "test_streamer_used": bool(set(test) & (trained | validated)),
            }
        )
    return {
        "features": len(columns),
        "features_not_chat_or_audio": sorted(
            c for c in columns if not c.startswith(("chat_", "audio_"))
        ),
        "features_from_labels_moments_or_clips": sorted(set(columns) & forbidden),
        "rotations": rotations,
    }


def _display_rows(
    candidates: pl.DataFrame,
    scores: pl.DataFrame,
    windows: pl.DataFrame,
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    video_ids: Sequence[str],
    *,
    flagged: set[str],
) -> list[dict[str, object]]:
    """Per VOD, in `video_ids` order and without IDs: the top-10 scores and their outcomes.

    ``top10`` is ``[score, matched a moment, matched a top-clip moment]`` per candidate in rank
    order (the last is None for a VOD whose snapshot is flagged or has no clip views), matched
    one to one as evaluation.md § 3 does.
    """
    scored = scores.join(windows.select("window_id", "video_id"), on="window_id", validate="1:1")
    views: dict[str, dict[str, int]] = {}
    for video_id, clip_id, count in (
        clips.filter(pl.col("video_id").is_not_null())
        .group_by("video_id", "clip_id")
        .agg(pl.col("view_count").max())
        .iter_rows()
    ):
        views.setdefault(video_id, {})[clip_id] = count
    rows: list[dict[str, object]] = []
    for video_id in video_ids:
        vod_moments = moments.filter(pl.col("video_id") == video_id)
        moment_list = [
            Moment(r["moment_id"], r["start_s"], r["end_s"])
            for r in vod_moments.iter_rows(named=True)
        ]
        top = rank_candidates(
            [
                EvalCandidate(r["candidate_id"], r["start_s"], r["end_s"], r["score"])
                for r in candidates.filter(pl.col("video_id") == video_id).iter_rows(named=True)
            ]
        )[:TOP_K]
        matched = match_candidates(top, moment_list, tol_s=TOL_S)
        top_moments: set[str] | None = None
        if video_id not in flagged and views.get(video_id):
            clip_ids = {r["moment_id"]: r["clip_ids"] for r in vod_moments.iter_rows(named=True)}
            top_moments = top_clip_moments(clip_ids, views[video_id], n_clips=TOP_CLIPS)
        values = scored.filter(pl.col("video_id") == video_id)["score"].to_numpy()
        rows.append(
            {
                "top10": [
                    [
                        round(c.score, 12),
                        c.candidate_id in matched,
                        None if top_moments is None else matched.get(c.candidate_id) in top_moments,
                    ]
                    for c in top
                ],
                "window_quantiles": [
                    round(float(v), 12) for v in np.quantile(values, WINDOW_QUANTILES)
                ],
            }
        )
    return rows


def _headline_mean(result: EvalResult, metric: str) -> float | None:
    interval = result.summary[metric]
    return None if interval is None else round(interval.mean, 12)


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
