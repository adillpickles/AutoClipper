"""Evaluate the view ranker against the shipped rules and untuned LightGBM (#371, exp-008).

Same population, rotation and candidate generator as `evaluate_rotation.py` (exp-007): the saved
fold's test streamer is held out and never read, validation rotates over the other streamers,
and each rotation trains on the rest. In each rotation these rows are scored:

- ``chat_loudness_rules``: the shipped scoring rules (reference 1);
- ``lightgbm_defaults``: the configured LightGBM, averaged per VOD over ``lightgbm.seeds``, as
  exp-007 reports it (reference 2); ``lightgbm_best_seed``, the best of those seeds on the
  pooled headline metric; ``lightgbm_5seed``, ``lightgbm.average_seeds`` as one ranking (the
  mean of each window's within-VOD percentile rank under each seed's model);
- ``view_ranker``: the new model (`autoclipper.models.ranker`), trained on view grades with the
  ``reactions`` and ``sound_events`` features (`scripts/build_extra_features.py` builds them);
- ``view_ranker_rules`` (with the ranking rules on top), ``view_ranker_lightgbm`` (averaged
  50/50 with ``lightgbm_5seed`` as percentile ranks) and ``view_ranker_chat`` (trained without
  any audio feature).

The report gives, pooled over every validation VOD and per streamer: top-clip recall@10, strict
top-clip recall@10, NDCG@10 and hit rate@10 with 95% VOD-bootstrap intervals; every row's paired
per-VOD difference against each reference, with how many streamers it is better on and a 95% t
interval over the streamers' mean differences; and the verdict of docs/ml/evaluation.md § 3c
for ``view_ranker`` against each reference.

The output holds no streamer or VOD IDs, timestamps or paths, so a rerun on the same inputs
writes the same bytes.
"""

import argparse
import hashlib
import json
import logging
import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Final, Literal

import numpy as np
import polars as pl
import yaml
from evaluate_rotation import (
    APP_SCORER,
    TABLES,
    _candidates,  # pyright: ignore[reportPrivateUsage]
    _rotations,  # pyright: ignore[reportPrivateUsage]
    _with_ranking_rules,  # pyright: ignore[reportPrivateUsage]
    paired_difference,
    sensitivity,
    verdict,
)
from pydantic import BaseModel, ConfigDict, Field

from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES, bootstrap_mean
from autoclipper.eval.harness import CLIP_COLUMNS, METRICS, MOMENT_COLUMNS, evaluate
from autoclipper.eval.metrics import (
    TOL_S,
    TOP_CLIPS,
    TOP_K,
    Candidate,
    strict_top_clip_recall_at_k,
    top_clip_targets,
)
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.labels.annotations import LABEL_RULES
from autoclipper.labels.moments import clip_interval, valid_clip_interval
from autoclipper.labels.splits import validate_version
from autoclipper.labels.view_grades import VIEW_GRADE_VERSION
from autoclipper.models.base import load_scorer, make_scorer
from autoclipper.models.candidates import CandidateParams
from autoclipper.models.ranking_rules import RankingRules
from autoclipper.models.train import (
    EXTRA_TABLES,
    FAMILIES,
    Family,
    TrainConfig,
    extra_features_dir,
    train,
)

log = logging.getLogger(__name__)

STRICT: Final = "strict_top_clip_recall_at_10"
ALL_METRICS: Final = ("top_clip_recall_at_10", STRICT, "ndcg_at_10", "hit_rate_at_10")
LIGHTGBM: Final = "lightgbm_defaults"
BEST_SEED: Final = "lightgbm_best_seed"
AVERAGED: Final = "lightgbm_5seed"
RANKER: Final = "view_ranker"
REFERENCES: Final = (APP_SCORER, LIGHTGBM, BEST_SEED, AVERAGED)
"""What every row is compared with; the first two carry the bars, the others are sensitivity."""
type BarName = Literal["chat_loudness_rules", "lightgbm_defaults"]
BAR_OF: Final[dict[str, BarName]] = {
    APP_SCORER: "chat_loudness_rules",
    LIGHTGBM: "lightgbm_defaults",
    BEST_SEED: "lightgbm_defaults",
    AVERAGED: "lightgbm_defaults",
}
ALL_STREAMERS_UP_TO: Final = 4
"""Up to this many streamers a big win needs every one better; above it, `MOST_STREAMERS`."""
MOST_STREAMERS: Final = 0.8
REPRODUCTION_TOLERANCE: Final = 1e-9


class LightGBMSpec(BaseModel):
    """The reference LightGBM: its settings, exp-007's seeds and the seeds averaged into one."""

    model_config = ConfigDict(extra="forbid")

    params: dict[str, object]
    feature_families: list[Family]
    seeds: tuple[int, ...] = Field(min_length=1)
    average_seeds: tuple[int, ...] = Field(min_length=2)


class ViewRankerSpec(BaseModel):
    """The view ranker's one fixed setting."""

    model_config = ConfigDict(extra="forbid")

    params: dict[str, object]
    seed: int = Field(ge=0)
    feature_families: list[Family]
    chat_only_families: list[Family]
    exclude_features: list[str] = Field(default_factory=list)


class Bar(BaseModel):
    """The gains (as fractions) a big win needs over one reference."""

    model_config = ConfigDict(extra="forbid")

    headline_gain: float = Field(gt=0)
    strict_gain: float = Field(gt=0)


class ViewRankerConfig(BaseModel):
    """exp-008: the view ranker against the shipped rules and LightGBM."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: str
    fold: int = Field(ge=0, le=4)
    seed: int = Field(ge=0, description="Bootstrap seed.")
    headline_metric: Literal["top_clip_recall_at_10"]
    guard_metrics: tuple[Literal["strict_top_clip_recall_at_10", "ndcg_at_10"], ...]
    candidate_params: CandidateParams
    ranking_rules: RankingRules
    lightgbm: LightGBMSpec
    view_ranker: ViewRankerSpec
    bars: dict[BarName, Bar]


def vod_percentiles(scores: pl.DataFrame, windows: pl.DataFrame) -> pl.DataFrame:
    """`scores` as each window's percentile rank within its VOD, in (0, 1)."""
    return (
        windows.select("window_id", "video_id")
        .join(scores.select("window_id", "score"), on="window_id", validate="1:1")
        .with_columns(
            score=(pl.col("score").rank("average").over("video_id") - 0.5)
            / pl.len().over("video_id")
        )
        .select("window_id", "score")
    )


def average_ranks(runs: Sequence[pl.DataFrame], windows: pl.DataFrame) -> pl.DataFrame:
    """One score per window: the mean of its within-VOD percentile rank in each of `runs`."""
    ranked = [vod_percentiles(run, windows) for run in runs]
    total = ranked[0]
    for other in ranked[1:]:
        total = (
            total.join(other.rename({"score": "other"}), on="window_id", validate="1:1")
            .with_columns(score=pl.col("score") + pl.col("other"))
            .drop("other")
        )
    return total.with_columns(score=pl.col("score") / len(ranked))


def strict_recall(
    candidates: pl.DataFrame,
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    video_ids: Sequence[str],
    flagged: Sequence[str] = (),
) -> pl.DataFrame:
    """Strict top-clip recall@10 per VOD (evaluation.md § 3b); null where it doesn't apply.

    Args:
        candidates: Every VOD's candidates (``video_id``, ``candidate_id``, ``start_s``,
            ``end_s``, ``score``).
        moments: The VODs' moments, with ``clip_ids`` and ``clip_position``.
        clips: The pinned snapshot's rows: ``clip_id``, ``video_id``, ``view_count``,
            ``vod_offset_s`` and ``duration_s``.
        video_ids: The VODs to score.
        flagged: VODs whose clip snapshot is flagged; left out, as for top-clip recall.
    """
    positions = moments["clip_position"].unique().to_list()
    rule = next((r for r in LABEL_RULES.values() if [r.name] == positions), None)
    if moments.height and rule is None:
        raise ValueError("moments must use one known clip_position rule")
    placed = (
        clips.filter(pl.col("video_id").is_not_null())
        .sort(["clip_id", "view_count"], descending=[False, True])
        .unique(subset="clip_id", keep="first", maintain_order=True)
    )
    if rule is not None:
        placed = clip_interval(placed, rule).with_columns(usable=valid_clip_interval())
    rows: list[dict[str, object]] = []
    for video_id in video_ids:
        vod_moments = moments.filter(pl.col("video_id") == video_id)
        value: float | None = None
        if vod_moments.height and video_id not in flagged:
            vod_clips = placed.filter(pl.col("video_id") == video_id)
            targets = top_clip_targets(
                dict(zip(vod_moments["moment_id"], vod_moments["clip_ids"], strict=True)),
                dict(zip(vod_clips["clip_id"], vod_clips["view_count"], strict=True)),
                {
                    clip_id: (start_s, end_s)
                    for clip_id, start_s, end_s in vod_clips.filter(pl.col("usable"))
                    .select("clip_id", "start_s", "end_s")
                    .iter_rows()
                },
                n_clips=TOP_CLIPS,
            )
            found = [
                Candidate(*row)
                for row in candidates.filter(pl.col("video_id") == video_id)
                .select("candidate_id", "start_s", "end_s", "score")
                .iter_rows()
            ]
            value = strict_top_clip_recall_at_k(found, targets, k=TOP_K, tol_s=TOL_S)
        rows.append({"video_id": video_id, STRICT: value})
    return pl.DataFrame(rows, schema={"video_id": pl.String, STRICT: pl.Float64})


def big_win_verdict(
    paired: Mapping[str, Mapping[str, object] | None], bar: Bar
) -> dict[str, object]:
    """evaluation.md § 3c for one reference: the verdict and each big-win check.

    Args:
        paired: Per metric, the paired summary `_paired` builds (None when no VOD has it).
        bar: The gains a big win needs.
    """
    headline = paired["top_clip_recall_at_10"]
    strict = paired[STRICT]
    ndcg = paired["ndcg_at_10"]

    def rule(summary: Mapping[str, object] | None) -> str:
        if summary is None:
            return verdict(None, 0, 0)
        better, worse = summary["streamers_better"], summary["streamers_worse"]
        assert isinstance(better, int)
        assert isinstance(worse, int)
        return verdict(summary, better, worse)

    def number(summary: Mapping[str, object] | None, key: str) -> float:
        value = summary[key] if summary is not None else None
        return float(value) if isinstance(value, int | float) else -math.inf

    checks: dict[str, bool] = {}
    if headline is not None:
        n = int(number(headline, "n_streamers"))
        need = n if n <= ALL_STREAMERS_UP_TO else math.ceil(MOST_STREAMERS * n)
        interval = headline["t_interval"]
        low = interval["ci_low"] if isinstance(interval, dict) else None
        checks = {
            "headline_gain": number(headline, "mean") >= bar.headline_gain,
            "streamers_better": number(headline, "streamers_better") >= need,
            "t_interval_excludes_zero": isinstance(low, float) and low > 0,
            "strict_gain": number(strict, "mean") >= bar.strict_gain,
            "ndcg_gain": number(ndcg, "mean") > 0,
        }
    if checks and all(checks.values()):
        result = "big win"
    elif rule(headline) == "beats":
        result = "clear win"
    elif "beats" in (rule(strict), rule(ndcg)):
        result = "edge on the guard metrics only"
    elif rule(headline) == "worse":
        result = "worse"
    else:
        result = "no clear difference"
    return {
        "verdict": result,
        "bar": bar.model_dump(),
        "big_win_checks": checks,
        "section_3a_rule": {
            "top_clip_recall_at_10": rule(headline),
            STRICT: rule(strict),
            "ndcg_at_10": rule(ndcg),
        },
    }


def run_experiment(
    config: ViewRankerConfig,
    data_dir: Path,
    artifacts_dir: Path,
    *,
    reference_metrics: Path | None = None,
) -> dict[str, object]:
    """Train and score every rotation and return deterministic, aggregate metrics.

    Args:
        config: The experiment.
        data_dir: The data root: the frozen dataset and its extra feature tables.
        artifacts_dir: Where the trained runs go.
        reference_metrics: exp-007's ``metrics.json``. When given, the run fails unless
            ``chat_loudness_rules`` and ``lightgbm_defaults`` reproduce its pooled means.

    Raises:
        ValueError: The dataset is missing or changed, or the reference rows don't reproduce.
    """
    validate_version(config.dataset_version)
    data_dir = data_dir.resolve()
    split_path = Path("splits") / f"{config.dataset_version}.json"
    directory = data_dir / "processed" / "datasets" / config.dataset_version
    split_bytes = (data_dir / split_path).read_bytes()
    if split_bytes != (directory / "manifest.json").read_bytes():
        raise ValueError("dataset manifest and saved split differ")
    manifest = json.loads(split_bytes)
    test, rotations = _rotations(manifest, config.fold)
    streamers = sorted(v for _, v in rotations)
    pinned = {entry["path"]: entry["sha256"] for entry in manifest["outputs"]}
    for name in TABLES:
        path = directory / f"{name}.parquet"
        if pinned.get(path.relative_to(data_dir).as_posix()) != file_sha256(path):
            raise ValueError(f"output checksum differs: {path.name}")
    # The non-test streamers' VODs, chosen before any other row is read; every table below is
    # read with only their rows, collected at once (`autoclipper.labels.allowed`).
    allowed = allowed_video_ids(directory, streamers)

    def scan(name: str) -> pl.LazyFrame:
        return read_allowed(directory / f"{name}.parquet", allowed).lazy()

    lightgbm_seeds = sorted({*config.lightgbm.seeds, *config.lightgbm.average_seeds})
    spec = config.view_ranker
    families = list(dict.fromkeys([*spec.feature_families, *spec.chat_only_families]))

    def train_run(name: str, rotation: int, validation: str, **settings: object) -> Path:
        run_id = f"{config.experiment_id}-r{rotation}-{name}"
        path = train(
            TrainConfig(dataset_version=config.dataset_version, fold=config.fold, **settings),  # pyright: ignore[reportArgumentType]
            data_dir=data_dir,
            artifacts_dir=artifacts_dir,
            run_id=run_id,
            force=True,
            validation_streamer=validation,
        )
        log.info("trained run_id=%s", run_id)
        return path

    # Train first. Each run reads only its rotation's training and validation streamers.
    runs: dict[int, dict[str, Path]] = {}
    for rotation, (_, validation) in enumerate(rotations):
        runs[rotation] = {
            f"lightgbm_seed{s}": train_run(
                f"lightgbm-seed{s}",
                rotation,
                validation,
                model="lightgbm",
                params=dict(config.lightgbm.params),
                seed=s,
                feature_families=config.lightgbm.feature_families,
            )
            for s in lightgbm_seeds
        }
        for name, chosen in (
            (RANKER, spec.feature_families),
            ("view_ranker_chat", spec.chat_only_families),
        ):
            prefixes = tuple(FAMILIES[f] for f in chosen)
            runs[rotation][name] = train_run(
                name,
                rotation,
                validation,
                model="view_ranker",
                params=dict(spec.params),
                seed=spec.seed,
                feature_families=chosen,
                exclude_features=[c for c in spec.exclude_features if c.startswith(prefixes)],
            )

    vods_all = (
        scan("vods").select("video_id", "broadcaster_id", "duration_s").sort("video_id").collect()
    )
    if set(vods_all["broadcaster_id"]) & set(test):
        raise AssertionError("a test streamer's VOD was selected")
    features = (
        scan("windows")
        .select("video_id", "window_id", "start_s", "end_s")
        .join(scan("features_chat").drop("feature_version"), on="window_id", validate="1:1")
        .join(scan("features_audio").drop("feature_version"), on="window_id", validate="1:1")
    )
    extra_versions: dict[str, str] = {}
    for family in families:
        if family not in EXTRA_TABLES:
            continue
        table = EXTRA_TABLES[family]
        path = extra_features_dir(data_dir, config.dataset_version) / f"{table}.parquet"
        extra = read_allowed(path, allowed)
        extra_versions[table] = extra["feature_version"][0]
        features = features.join(
            extra.drop("feature_version").lazy(), on="window_id", validate="1:1"
        )
    windows_all = features.sort("window_id").collect()
    coverage = {row["video_id"]: row for row in manifest["coverage"]}
    moments_all = scan("moments").select(MOMENT_COLUMNS).collect()
    params = config.candidate_params

    per_vod: dict[str, list[pl.DataFrame]] = {}
    for rotation, (_, validation) in enumerate(rotations):
        vods = vods_all.filter(pl.col("broadcaster_id") == validation)
        video_ids = vods["video_id"].to_list()
        if not video_ids:
            raise ValueError(f"rotation {rotation}'s validation streamer has no VODs")
        windows = windows_all.filter(pl.col("video_id").is_in(video_ids))
        log.info("scoring rotation=%d vods=%d windows=%d", rotation, len(video_ids), windows.height)

        def model_scores(
            name: str, rotation: int = rotation, windows: pl.DataFrame = windows
        ) -> pl.DataFrame:
            return load_scorer(runs[rotation][name]).score(windows)

        by_seed = {s: model_scores(f"lightgbm_seed{s}") for s in lightgbm_seeds}
        averaged = average_ranks([by_seed[s] for s in config.lightgbm.average_seeds], windows)
        ranker = model_scores(RANKER)
        scores: dict[str, pl.DataFrame] = {
            APP_SCORER: _with_ranking_rules(
                make_scorer("chat_loudness").score(windows), windows, vods, config.ranking_rules
            ),
            **{f"lightgbm_seed{s}": by_seed[s] for s in config.lightgbm.seeds},
            AVERAGED: averaged,
            RANKER: ranker,
            "view_ranker_rules": _with_ranking_rules(ranker, windows, vods, config.ranking_rules),
            "view_ranker_lightgbm": average_ranks([ranker, averaged], windows),
            "view_ranker_chat": model_scores("view_ranker_chat"),
        }
        found = {name: _candidates(s, windows, vods, params) for name, s in scores.items()}

        # Clip information is used only after every row's candidates have been selected.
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
            .select(*CLIP_COLUMNS, "vod_offset_s", "duration_s")
            .collect()
        )
        flagged = [v for v in video_ids if not (coverage[v]["complete"] and coverage[v]["mature"])]
        for name, candidates in found.items():
            result = evaluate(
                candidates,
                moments,
                clips.select(CLIP_COLUMNS),
                seed=config.seed,
                video_ids=video_ids,
                flagged_video_ids=flagged,
            )
            per_vod.setdefault(name, []).append(
                result.per_vod.select("video_id", *METRICS).join(
                    strict_recall(candidates, moments, clips, video_ids, flagged), on="video_id"
                )
            )

    # exp-007's LightGBM row: each VOD's metrics averaged over the seeds. Its best seed is the
    # one with the highest pooled headline mean (ties to the lower seed).
    seed_rows = [per_vod.pop(f"lightgbm_seed{s}") for s in config.lightgbm.seeds]
    per_vod[LIGHTGBM] = [
        pl.concat(parts).group_by("video_id").agg(pl.col(ALL_METRICS).mean()).sort("video_id")
        for parts in zip(*seed_rows, strict=True)
    ]
    seed_means = [_mean(pl.concat(rows), config.headline_metric) for rows in seed_rows]
    best = max(range(len(seed_rows)), key=lambda i: (seed_means[i] or -math.inf, -i))
    per_vod[BEST_SEED] = seed_rows[best]

    pooled = {name: pl.concat(parts).sort("video_id") for name, parts in per_vod.items()}
    scorers = {
        name: {
            metric: {
                **_interval(frame[metric].drop_nulls().to_list(), config.seed),
                "streamer_means": [_mean(part, metric) for part in per_vod[name]],
            }
            for metric in ALL_METRICS
        }
        for name, frame in pooled.items()
    }
    paired = {
        reference: {
            name: {
                metric: _paired(per_vod[name], per_vod[reference], metric, config.seed)
                for metric in ALL_METRICS
            }
            for name in pooled
            if name != reference
        }
        for reference in REFERENCES
    }
    if reference_metrics is not None:
        _check_reproduction(scorers, json.loads(reference_metrics.read_text(encoding="utf-8")))

    importance = _family_importance([runs[r][RANKER] for r in runs])
    columns = json.loads((runs[0][RANKER] / "features.json").read_text(encoding="utf-8"))
    return {
        "schema_version": 1,
        "config": config.model_dump(mode="json"),
        "split_file": split_path.as_posix(),
        "dataset_manifest_sha256": hashlib.sha256(split_bytes).hexdigest(),
        "label_rules_version": manifest["label_rules_version"],
        "view_grade_version": VIEW_GRADE_VERSION,
        "clip_position": manifest["clip_position"],
        "feature_versions": {**manifest["feature_versions"], **extra_versions},
        "features": columns,
        "bootstrap": {"resamples": N_RESAMPLES, "confidence": CONFIDENCE, "unit": "vod"},
        "k": TOP_K,
        "top_viewed_clips": TOP_CLIPS,
        "tolerance_s": TOL_S,
        "population": {
            "streamers": len(rotations),
            "vods": vods_all.height,
            "windows": windows_all.height,
            "moments": moments_all.height,
        },
        "reproduces_reference_metrics": reference_metrics is not None,
        "lightgbm_seed_means": {
            str(s): mean for s, mean in zip(config.lightgbm.seeds, seed_means, strict=True)
        },
        "lightgbm_best_seed": config.lightgbm.seeds[best],
        "view_ranker_gain_share_by_family": importance,
        "pooled": {"scorers": scorers, "paired": paired},
        "verdicts": {
            reference: big_win_verdict(paired[reference][RANKER], config.bars[BAR_OF[reference]])
            for reference in REFERENCES
        },
    }


def _mean(frame: pl.DataFrame, metric: str) -> float | None:
    value = frame[metric].mean()
    return None if value is None else round(float(value), 12)  # pyright: ignore[reportArgumentType]


def _interval(values: Sequence[float], seed: int) -> dict[str, object]:
    interval = bootstrap_mean(values, seed=seed) if values else None
    if interval is None:
        return {"mean": None, "ci_low": None, "ci_high": None, "n_vods": 0}
    return {
        "mean": round(interval.mean, 12),
        "ci_low": round(interval.low, 12),
        "ci_high": round(interval.high, 12),
        "n_vods": len(values),
    }


def _paired(
    scorer: Sequence[pl.DataFrame], reference: Sequence[pl.DataFrame], metric: str, seed: int
) -> dict[str, object] | None:
    """`scorer` minus `reference` per VOD: pooled, per streamer and as a t interval."""
    pooled_diffs, summary = paired_difference(
        pl.concat(list(scorer)), pl.concat(list(reference)), metric, seed=seed
    )
    if summary is None:
        return None
    by_streamer = [
        paired_difference(mine, theirs, metric, seed=seed)[0]
        for mine, theirs in zip(scorer, reference, strict=True)
    ]
    means = [float(np.mean(diffs)) for diffs in by_streamer if diffs]
    robust = sensitivity(by_streamer, pooled_diffs, seed=seed, comparisons=1)
    return {
        **summary,
        "n_streamers": len(means),
        "streamers_better": sum(m > 0 for m in means),
        "streamers_worse": sum(m < 0 for m in means),
        "streamer_means": [round(m, 12) for m in means],
        "t_interval": None if robust is None else robust["t_interval"],
    }


def _check_reproduction(
    scorers: Mapping[str, Mapping[str, Mapping[str, object]]], reference: dict
) -> None:
    """Fail unless the two reference rows have exp-007's pooled means on its metrics."""
    theirs = reference["pooled"]["scorers"]
    for name in (APP_SCORER, LIGHTGBM):
        for metric in METRICS:
            mine, expected = scorers[name][metric]["mean"], theirs[name]["metrics"][metric]["mean"]
            assert isinstance(mine, float)
            if abs(mine - expected) > REPRODUCTION_TOLERANCE:
                raise ValueError(
                    f"{name} doesn't reproduce the reference run on {metric}: "
                    f"{mine} against {expected}"
                )


def _family_importance(runs: Sequence[Path]) -> dict[str, float]:
    """Each feature family's share of the view ranker's split gain, averaged over rotations."""
    totals = dict.fromkeys(FAMILIES, 0.0)
    for path in runs:
        gains = json.loads((path / "run.json").read_text(encoding="utf-8"))["feature_importance"]
        for column, share in gains.items():
            family = next(f for f, prefix in FAMILIES.items() if column.startswith(prefix))
            totals[family] += share / len(runs)
    return {family: round(share, 6) for family, share in totals.items()}


def main(argv: Sequence[str] | None = None) -> None:
    """Run the config and write its aggregate metrics JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--artifacts-dir", type=Path, default=Path("artifacts"))
    parser.add_argument(
        "--reference-metrics",
        type=Path,
        help="exp-007's metrics.json: fail unless the two reference rows reproduce it.",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = ViewRankerConfig.model_validate(
            yaml.safe_load(args.config.read_text(encoding="utf-8"))
        )
        report = run_experiment(
            config, args.data_dir, args.artifacts_dir, reference_metrics=args.reference_metrics
        )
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
