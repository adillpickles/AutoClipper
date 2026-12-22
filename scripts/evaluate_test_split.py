"""Evaluate the released app model and fixed baselines on dataset v1's held-out test streamer."""

import argparse
import hashlib
import json
import logging
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Final, Literal

import polars as pl
import yaml
from evaluate_baselines import _metric_summary, _signal_coverage  # pyright: ignore[reportPrivateUsage]
from evaluate_rotation import (
    APP_SCORER,
    _candidates,  # pyright: ignore[reportPrivateUsage]
    _with_ranking_rules,  # pyright: ignore[reportPrivateUsage]
    paired_difference,
)
from pydantic import BaseModel, ConfigDict, Field

from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES
from autoclipper.eval.harness import (
    CLIP_COLUMNS,
    METRICS,
    MOMENT_COLUMNS,
    current_git_sha,
    evaluate,
    evaluate_mean,
)
from autoclipper.eval.metrics import TOL_S, TOP_CLIPS, TOP_K
from autoclipper.fsutil import replace_with_retry
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.models.app_model import (
    AppModelError,
    _unpack,  # pyright: ignore[reportPrivateUsage]
    load_app_model,
)
from autoclipper.models.base import Scorer, make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS, random_scorers
from autoclipper.models.candidates import CandidateParams
from autoclipper.models.ranking_rules import RankingRules

log = logging.getLogger(__name__)

MODEL_NAME: Final = "lightgbm_5seed"
MODEL_ID: Final = "lightgbm-v1"
"""The app's model when exp-009 ran. The app has another one now, so its pins live here."""
MODEL_SHA256: Final = "22be777cdfd4b1f6b24526db03f2fce1259e2cc322157cb888dde945882810e4"
MODEL_FEATURE_VERSIONS: Final = {"chat": "chat-v2+lexicon-v2", "audio": "audio-v1"}
TABLES: Final = ("vods", "windows", "features_chat", "features_audio", "moments", "clips")


class TestSplitConfig(BaseModel):
    """Prespecified settings for the final comparison on the release model's held-out fold."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: Literal["v1"]
    dataset_manifest_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    fold: Literal[0]
    split: Literal["test"]
    seed: int = Field(ge=0)
    headline_metric: Literal["top_clip_recall_at_10"]
    candidate_params: CandidateParams
    ranking_rules: RankingRules


def _released_scorer(
    archive: Path, config: TestSplitConfig, n_training_streamers: int
) -> tuple[Scorer, dict[str, object]]:
    if file_sha256(archive) != MODEL_SHA256:
        raise ValueError("archive checksum differs from the released app model")
    with TemporaryDirectory(prefix="autoclipper-test-model-") as scratch:
        directory = _unpack(archive, Path(scratch), MODEL_ID)
        build = json.loads((directory / "build.json").read_bytes())
        dataset = build["dataset"]
        if (
            dataset["version"] != config.dataset_version
            or dataset["manifest_sha256"] != config.dataset_manifest_sha256
            or dataset["training_streamers"] != n_training_streamers
            or dataset["test_streamer_read"] is not False
        ):
            raise ValueError("released model training provenance differs from this split")
        model = load_app_model(directory)
    if (model.name, model.model_id, model.ranking_rules) != (MODEL_NAME, MODEL_ID, False):
        raise ValueError("released model identity or ranking policy differs")
    return model.scorer, {
        "id": model.model_id,
        "archive_sha256": MODEL_SHA256,
        "build_git_commit": build["git_commit"],
        "validation_experiment": build["experiment"]["id"],
        "training_streamers": n_training_streamers,
        "test_streamer_read_during_training": False,
        "training_seeds": build["seeds"],
        "ranking_rules": model.ranking_rules,
    }


def run_experiment(
    config: TestSplitConfig, data_dir: Path, model_archive: Path
) -> dict[str, object]:
    """Score only the frozen test streamer's VODs and return aggregate metrics."""
    split_file = Path("splits") / f"{config.dataset_version}.json"
    directory = data_dir / "processed" / "datasets" / config.dataset_version
    split_bytes = (data_dir / split_file).read_bytes()
    if split_bytes != (directory / "manifest.json").read_bytes():
        raise ValueError("dataset manifest and saved split differ")
    if hashlib.sha256(split_bytes).hexdigest() != config.dataset_manifest_sha256:
        raise ValueError("saved split checksum differs from the frozen manifest")
    manifest = json.loads(split_bytes)
    if manifest["dataset_version"] != config.dataset_version:
        raise ValueError("manifest dataset version differs from config")
    fold = manifest["folds"][config.fold]
    test = set(fold[config.split])
    non_test = set(fold["train"]) | set(fold["val"])
    if len(test) != 1 or len(non_test) != 4 or test & non_test:
        raise ValueError("the saved split must hold out one streamer from the other four")
    expected_versions = {
        f"features_{family}": [version] for family, version in MODEL_FEATURE_VERSIONS.items()
    }
    if manifest["feature_versions"] != expected_versions:
        raise ValueError("frozen feature versions differ from the released model")
    model, model_metadata = _released_scorer(model_archive, config, len(non_test))

    # Hash the frozen inputs as opaque bytes before selection. Read each table with the
    # VOD filter already applied, so only the held-out VODs' rows reach scoring.
    pinned = {entry["path"]: entry["sha256"] for entry in manifest["outputs"]}
    for table in TABLES:
        path = directory / f"{table}.parquet"
        if pinned.get(path.relative_to(data_dir).as_posix()) != file_sha256(path):
            raise ValueError(f"output checksum differs: {path.name}")
    video_ids = allowed_video_ids(directory, test)
    if not video_ids:
        raise ValueError("the saved test streamer has no VODs")

    def read(table: str) -> pl.DataFrame:
        return read_allowed(directory / f"{table}.parquet", video_ids)

    vods = read("vods").select("video_id", "broadcaster_id", "duration_s").sort("video_id")
    windows = read("windows").select("video_id", "window_id", "start_s", "end_s")
    features = (
        windows.join(read("features_chat").drop("feature_version"), on="window_id", validate="1:1")
        .join(read("features_audio").drop("feature_version"), on="window_id", validate="1:1")
        .sort("window_id")
    )
    if features.height != windows.height or set(features["video_id"]) != set(video_ids):
        raise ValueError("the test VODs must have chat and audio features for every window")
    log.info(
        "scoring held-out fold=%d vods=%d windows=%d", config.fold, vods.height, features.height
    )

    scores = {name: make_scorer(name).score(features) for name in BASELINES[1:]}
    scores[APP_SCORER] = _with_ranking_rules(
        scores["chat_loudness"], features, vods, config.ranking_rules
    )
    scores[MODEL_NAME] = model.score(features)
    params = config.candidate_params
    candidates = {
        name: _candidates(score, features, vods, params) for name, score in scores.items()
    }
    random_candidates = [
        _candidates(scorer.score(features), features, vods, params) for scorer in random_scorers()
    ]

    # Only the evaluator gets the clips and moments, after all candidate lists are fixed.
    coverage = {
        row["video_id"]: row for row in manifest["coverage"] if row["video_id"] in video_ids
    }
    if coverage.keys() != set(video_ids):
        raise ValueError("the manifest must pin clip snapshot coverage for every test VOD")
    snapshots = pl.DataFrame(
        {
            "video_id": video_ids,
            "snapshot_id": [coverage[video_id]["snapshot_id"] for video_id in video_ids],
        },
        schema={"video_id": pl.String, "snapshot_id": pl.String},
    )
    moments = read("moments").select(MOMENT_COLUMNS)
    clips = read("clips").join(snapshots, on=["video_id", "snapshot_id"], how="semi")
    flagged = [v for v, row in coverage.items() if not (row["complete"] and row["mature"])]
    common = {"seed": config.seed, "video_ids": video_ids, "flagged_video_ids": flagged}
    evaluation_clips = clips.select(CLIP_COLUMNS)
    results = {
        "random": evaluate_mean(random_candidates, moments, evaluation_clips, **common),
        **{
            name: evaluate(found, moments, evaluation_clips, **common)
            for name, found in candidates.items()
        },
    }

    return {
        "schema_version": 1,
        "run_id": config.experiment_id,
        "config": config.model_dump(mode="json"),
        "split_file": split_file.as_posix(),
        "model": model_metadata,
        "label_rules_version": manifest["label_rules_version"],
        "clip_position": manifest["clip_position"],
        "feature_versions": manifest["feature_versions"],
        "bootstrap": {"resamples": N_RESAMPLES, "confidence": CONFIDENCE, "unit": "vod"},
        "random_seeds": [RANDOM_SEEDS.start, RANDOM_SEEDS[-1]],
        "k": TOP_K,
        "top_viewed_clips": TOP_CLIPS,
        "tolerance_s": TOL_S,
        "population": {
            "streamers": vods["broadcaster_id"].n_unique(),
            "vods": vods.height,
            "windows": windows.height,
            "moments": moments.height,
        },
        "clip_coverage": {
            "clips": clips.height,
            "clips_without_offset": clips["vod_offset_s"].null_count(),
            "flagged_vods": len(flagged),
        },
        "missing_signals": _signal_coverage(features),
        "scorers": {name: _metric_summary(result, METRICS) for name, result in results.items()},
        "model_minus_fallback": {
            metric: paired_difference(
                results[MODEL_NAME].per_vod, results[APP_SCORER].per_vod, metric, seed=config.seed
            )[1]
            for metric in METRICS
        },
    }


def main(argv: Sequence[str] | None = None) -> None:
    """Run the frozen comparison and atomically write its aggregate JSON report."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--model-archive", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = TestSplitConfig.model_validate(yaml.safe_load(args.config.read_bytes()))
        report = run_experiment(config, args.data_dir, args.model_archive)
        report["git_commit"] = current_git_sha(Path(__file__).resolve().parent)
        payload = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=args.out.parent, delete=False) as tmp:
            staged = Path(tmp.name)
        try:
            staged.write_bytes(payload.encode("utf-8"))
            replace_with_retry(staged, args.out)
        finally:
            staged.unlink(missing_ok=True)
    except (
        AppModelError,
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
