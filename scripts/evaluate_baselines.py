"""Evaluate the four baselines on one saved validation fold of a frozen dataset."""

import argparse
import hashlib
import json
import logging
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

import polars as pl
import yaml
from pydantic import BaseModel, ConfigDict, Field

from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES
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
from autoclipper.models.base import Scorer, make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS, random_scorers
from autoclipper.models.candidates import CandidateParams, candidates_frame, generate_candidates

log = logging.getLogger(__name__)


class BaselineConfig(BaseModel):
    """Settings for a validation-only comparison of the four named baselines."""

    model_config = ConfigDict(extra="forbid")

    dataset_version: str
    fold: int = Field(ge=0, le=4)
    split: Literal["val"]
    seed: int = Field(ge=0)
    scorers: tuple[str, ...]
    random_seed_range: tuple[int, int]
    candidate_params: CandidateParams


def _candidates(
    scorer: Scorer,
    windows: pl.DataFrame,
    vods: pl.DataFrame,
    params: CandidateParams,
) -> pl.DataFrame:
    scored = windows.select("video_id", "window_id", "start_s", "end_s").join(
        scorer.score(
            windows.select("window_id", "chat_msg_rate_z", "audio_rms_max_z", "audio_is_muted")
        ),
        on="window_id",
        validate="1:1",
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


def _metric_summary(
    result: EvalResult, metrics: Sequence[str] = LEGACY_METRICS
) -> dict[str, object]:
    """Each of `metrics`' mean and interval over VODs, and why VODs were left out."""
    return {
        "metrics": {
            metric: {
                "mean": round(interval.mean, 12),
                "ci_low": round(interval.low, 12),
                "ci_high": round(interval.high, 12),
                "n_vods": result.per_vod[metric].len() - result.per_vod[metric].null_count(),
            }
            if interval is not None
            else None
            for metric, interval in result.summary.items()
            if metric in metrics
        },
        "excluded_vods": dict(Counter(result.excluded.values())),
    }


def _signal_coverage(windows: pl.DataFrame) -> dict[str, object]:
    chat = pl.col("chat_msg_rate_z").fill_nan(None).is_null()
    audio = pl.col("audio_rms_max_z").fill_nan(None).is_null()
    muted = (pl.col("audio_is_muted") == 1.0).fill_null(False)
    counts = (
        windows.group_by("video_id")
        .agg(
            chat.sum().alias("chat"),
            (audio | muted).sum().alias("audio"),
            muted.sum().alias("muted"),
        )
        .sort("video_id")
    )
    for video_id, n_chat, n_audio, n_muted in counts.iter_rows():
        if n_chat or n_audio:
            log.info(
                "video_id=%s missing_chat=%d missing_or_muted_audio=%d muted_audio=%d",
                video_id,
                n_chat,
                n_audio,
                n_muted,
            )
    return {
        family: {
            "windows": counts[family].sum(),
            "vods": counts.filter(pl.col(family) > 0).height,
        }
        for family in ("chat", "audio", "muted")
    }


def run_baselines(config: BaselineConfig, data_dir: Path) -> dict[str, object]:
    """Score the saved validation VODs and return aggregate, deterministic metrics."""
    validate_version(config.dataset_version)
    if config.scorers != BASELINES or config.random_seed_range != (
        RANDOM_SEEDS.start,
        RANDOM_SEEDS[-1],
    ):
        raise ValueError(
            "use all four named baselines and the documented random seeds 0 through 99"
        )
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
        .join(
            scan("features_chat").select("window_id", "chat_msg_rate_z"),
            on="window_id",
            how="left",
            validate="1:1",
        )
        .join(
            scan("features_audio").select("window_id", "audio_rms_max_z", "audio_is_muted"),
            on="window_id",
            how="left",
            validate="1:1",
        )
        .collect()
    )
    missing_signals = _signal_coverage(windows)
    log.info(
        "scoring validation fold=%d vods=%d windows=%d", config.fold, len(video_ids), windows.height
    )
    random_runs = [
        _candidates(scorer, windows, vods, config.candidate_params) for scorer in random_scorers()
    ]
    deterministic_runs = {
        name: _candidates(make_scorer(name), windows, vods, config.candidate_params)
        for name in config.scorers[1:]
    }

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
    results = {
        "random": evaluate_mean(
            random_runs,
            moments,
            clips,
            seed=config.seed,
            video_ids=video_ids,
            flagged_video_ids=flagged,
        ),
        **{
            name: evaluate(
                candidates,
                moments,
                clips,
                seed=config.seed,
                video_ids=video_ids,
                flagged_video_ids=flagged,
            )
            for name, candidates in deterministic_runs.items()
        },
    }
    for video_id, reason in sorted(results["random"].excluded.items()):
        log.info("video_id=%s excluded: %s", video_id, reason)
    return {
        "schema_version": 1,
        "config": config.model_dump(mode="json"),
        "split_file": split_path.as_posix(),
        "dataset_manifest_sha256": hashlib.sha256(split_bytes).hexdigest(),
        "label_rules_version": manifest["label_rules_version"],
        "clip_position": manifest["clip_position"],
        "feature_versions": manifest["feature_versions"],
        "bootstrap": {"resamples": N_RESAMPLES, "confidence": CONFIDENCE, "unit": "vod"},
        "k": TOP_K,
        "top_viewed_clips": TOP_CLIPS,
        "tolerance_s": TOL_S,
        "population": {
            "streamers": vods["broadcaster_id"].n_unique(),
            "vods": len(video_ids),
            "windows": windows.height,
            "moments": moments.height,
        },
        "missing_signals": missing_signals,
        "scorers": {name: _metric_summary(result) for name, result in results.items()},
    }


def main(argv: Sequence[str] | None = None) -> None:
    """Run a baseline config and write its aggregate metrics JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = BaselineConfig.model_validate(
            yaml.safe_load(args.config.read_text(encoding="utf-8"))
        )
        report = run_baselines(config, args.data_dir)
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
