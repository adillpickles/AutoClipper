"""Random-search a trained scorer's hyperparameters on one saved fold's validation streamer.

Each trial trains the model with `autoclipper.models.train.train` (the ``autoclipper train``
command's library function) on the fold's training streamers and reads its validation average
precision over the validation streamer's confident (``train_eligible``) windows from the run's
``run.json``. Trial 0 is the base parameters (the scorer's defaults when written out), and the
other trials draw from the recorded search space with a seeded generator. The best trial is the
one with the highest validation average precision; ties go to the earlier trial.

The budget is at most 30 trials, and only the validation split is used: the test streamer's
windows are never read. Trial models are trained in a temporary folder and deleted; the report
keeps every trial's parameters and scores. It holds no timestamps or paths, so a rerun on the
same inputs writes the same bytes. Evaluate the chosen parameters with `evaluate_models.py`.
"""

import argparse
import hashlib
import json
import logging
import math
import shutil
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Literal, Self

import numpy as np
import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from autoclipper.labels.splits import validate_version
from autoclipper.models.train import TrainConfig, train

log = logging.getLogger(__name__)

MAX_TRIALS = 30
# Sampled floats keep this many significant digits, so the configs that copy them stay readable.
SIGNIFICANT_DIGITS = 4
SCORE_DECIMALS = 12


class SearchDimension(BaseModel):
    """One hyperparameter's range: integers or floats, sampled uniformly or on a log scale."""

    model_config = ConfigDict(extra="forbid")

    type: Literal["int", "float"]
    low: float
    high: float
    log: bool = False

    @model_validator(mode="after")
    def _check_range(self) -> Self:
        if not self.low < self.high:
            raise ValueError("low must be below high")
        if self.log and self.low <= 0:
            raise ValueError("a log-scale range must be positive")
        if self.type == "int" and not (self.low.is_integer() and self.high.is_integer()):
            raise ValueError("an integer range needs whole-number bounds")
        return self

    def sample(self, rng: np.random.Generator) -> int | float:
        """One draw from the range."""
        if self.log:
            value = math.exp(rng.uniform(math.log(self.low), math.log(self.high)))
        else:
            value = rng.uniform(self.low, self.high)
        if self.type == "int":
            return min(max(round(value), int(self.low)), int(self.high))
        return min(max(float(f"{value:.{SIGNIFICANT_DIGITS}g}"), self.low), self.high)


class TuneConfig(BaseModel):
    """A budgeted random search for one model on a saved fold's validation streamer."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: str
    fold: int = Field(ge=0, le=4)
    split: Literal["val"]
    model: Literal["logreg", "lightgbm"]
    base_params: dict[str, object] = Field(
        default_factory=dict, description="Trial 0, and the values a trial doesn't search."
    )
    search_space: dict[str, SearchDimension] = Field(min_length=1)
    n_trials: int = Field(ge=1, le=MAX_TRIALS, description="Including trial 0.")
    search_seed: int = Field(ge=0)
    training_seed: int = Field(ge=0, description="The seed every trial trains with.")
    objective: Literal["validation_average_precision"]
    feature_families: list[Literal["chat", "audio"]] = Field(
        default_factory=lambda: ["chat", "audio"], min_length=1
    )
    exclude_features: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_seed(self) -> Self:
        if "seed" in self.base_params or "seed" in self.search_space:
            raise ValueError("set the training seed with training_seed, not as a parameter")
        return self


def trial_params(config: TuneConfig) -> list[dict[str, object]]:
    """Every trial's parameters: trial 0 is the base parameters, then seeded draws."""
    rng = np.random.default_rng(config.search_seed)
    trials = [dict(config.base_params)]
    for _ in range(config.n_trials - 1):
        drawn = {name: dim.sample(rng) for name, dim in sorted(config.search_space.items())}
        trials.append({**config.base_params, **drawn})
    return trials


def _round(value: float | None) -> float | None:
    return None if value is None else round(value, SCORE_DECIMALS)


def run_search(config: TuneConfig, data_dir: Path) -> dict[str, object]:
    """Train every trial on the fold and return the deterministic search report."""
    validate_version(config.dataset_version)
    data_dir = data_dir.resolve()
    split_path = Path("splits") / f"{config.dataset_version}.json"
    split_bytes = (data_dir / split_path).read_bytes()
    manifest = json.loads(split_bytes)
    fold = manifest["folds"][config.fold]
    validation_ids = set(fold[config.split])
    if len(validation_ids) != 1 or validation_ids.intersection(fold["train"] + fold["test"]):
        raise ValueError("the saved fold must have one separate validation streamer")

    trials: list[dict[str, object]] = []
    windows: object = None  # the fold's window counts, the same for every trial
    with TemporaryDirectory(prefix="tune-") as tmp:
        for index, params in enumerate(trial_params(config)):
            run_id = f"trial{index:02d}"
            run_dir = train(
                TrainConfig(
                    dataset_version=config.dataset_version,
                    model=config.model,
                    params=params,
                    fold=config.fold,
                    seed=config.training_seed,
                    feature_families=config.feature_families,
                    exclude_features=config.exclude_features,
                ),
                data_dir=data_dir,
                artifacts_dir=Path(tmp),
                run_id=run_id,
            )
            run = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
            windows = run["windows"]
            score = _round(run["metrics"]["validation"]["average_precision"])
            trials.append(
                {
                    "trial": index,
                    "params": params,
                    "validation_average_precision": score,
                    "train_average_precision": _round(run["metrics"]["train"]["average_precision"]),
                }
            )
            log.info("trial=%d validation_ap=%s params=%s", index, score, params)
            shutil.rmtree(run_dir)  # only the scores are kept; disk space is precious

    scored = [
        (score, -index)
        for index, trial in enumerate(trials)
        if isinstance(score := trial["validation_average_precision"], float)
    ]
    if not scored:
        raise ValueError("the validation streamer has only one class; nothing to tune on")
    best = trials[-max(scored)[1]]
    return {
        "schema_version": 1,
        "config": config.model_dump(mode="json"),
        "split_file": split_path.as_posix(),
        "dataset_manifest_sha256": hashlib.sha256(split_bytes).hexdigest(),
        "windows": windows,
        "trials": trials,
        "best": {"trial": best["trial"], "params": best["params"]},
    }


def main(argv: Sequence[str] | None = None) -> None:
    """Run a tuning config and write the search report JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        config = TuneConfig.model_validate(yaml.safe_load(args.config.read_text(encoding="utf-8")))
        report = run_search(config, args.data_dir)
        payload = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=args.out.parent, delete=False) as tmp:
            path = Path(tmp.name)
        try:
            path.write_bytes(payload.encode("utf-8"))
            path.replace(args.out)
        finally:
            path.unlink(missing_ok=True)
    except (OSError, ValueError, KeyError, IndexError, yaml.YAMLError) as exc:
        parser.exit(1, f"{exc}\n")
    print(args.out)


if __name__ == "__main__":
    main()
