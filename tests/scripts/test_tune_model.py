import json
from pathlib import Path

import numpy as np
import pytest
import tune_model
import yaml
from pydantic import ValidationError

from autoclipper.labels.dataset import build_dataset
from autoclipper.models.train import TrainConfig, train
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
EXPERIMENT = ROOT / "experiments/exp-006-lightgbm"
CONFIG = EXPERIMENT / "tuning.yaml"


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """The synthetic pilot; split seed 1 puts the streamer with negatives in fold 0's train."""
    root = tmp_path_factory.mktemp("tune") / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    return root


def config(**changes: object) -> tune_model.TuneConfig:
    raw = yaml.safe_load(CONFIG.read_bytes())
    raw.update(changes)
    return tune_model.TuneConfig.model_validate(raw)


def small(**changes: object) -> tune_model.TuneConfig:
    """Three quick trials over a small tree count."""
    space = yaml.safe_load(CONFIG.read_bytes())["search_space"]
    space["n_estimators"] = {"type": "int", "low": 5, "high": 30, "log": True}
    return config(n_trials=3, base_params={"n_estimators": 10}, search_space=space, **changes)


def test_search_is_reproducible_and_picks_the_best_trial(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No synthetic streamer has both classes, so validation average precision is undefined
    # there. Train for real, then record a known score: fewer trees score higher.
    def scored_train(
        config: TrainConfig, *, data_dir: Path, artifacts_dir: Path, run_id: str
    ) -> Path:
        assert config.seed == 0
        run_dir = train(config, data_dir=data_dir, artifacts_dir=artifacts_dir, run_id=run_id)
        run = json.loads((run_dir / "run.json").read_text("utf-8"))
        run["metrics"]["validation"]["average_precision"] = 1 / config.params["n_estimators"]  # pyright: ignore[reportOperatorIssue]
        (run_dir / "run.json").write_text(json.dumps(run), "utf-8")
        return run_dir

    monkeypatch.setattr(tune_model, "train", scored_train)
    first, second = (tmp_path / name / "tuning.json" for name in ("first", "second"))
    path = tmp_path / "small.yaml"
    path.write_text(yaml.safe_dump(small().model_dump(mode="json")), encoding="utf-8")
    for output in (first, second):
        tune_model.main(["--config", str(path), "--data-dir", str(dataset), "--out", str(output)])
    assert first.read_bytes() == second.read_bytes()
    report = json.loads(first.read_bytes())
    trials = report["trials"]
    assert [t["trial"] for t in trials] == [0, 1, 2]
    assert trials[0]["params"] == {"n_estimators": 10}
    fewest = min(t["params"]["n_estimators"] for t in trials)
    best = report["best"]
    assert best["params"]["n_estimators"] == fewest
    assert best["params"] == trials[best["trial"]]["params"]
    assert len({t["params"]["n_estimators"] for t in trials}) == 3
    assert not list(tmp_path.glob("**/model.txt"))  # trial models aren't kept


def test_a_validation_streamer_with_one_class_cannot_be_tuned(dataset: Path) -> None:
    with pytest.raises(ValueError, match="only one class"):
        tune_model.run_search(small(), dataset)


def test_draws_stay_in_range_and_follow_the_seed() -> None:
    tuning = config()
    trials = tune_model.trial_params(tuning)
    assert len(trials) == 30
    assert trials[0] == tuning.base_params
    assert trials == tune_model.trial_params(tuning)
    assert trials != tune_model.trial_params(config(search_seed=1))
    for params in trials[1:]:
        assert set(params) == set(tuning.search_space)
        for name, dim in tuning.search_space.items():
            value = params[name]
            assert dim.low <= value <= dim.high  # pyright: ignore[reportOperatorIssue]
            assert isinstance(value, int) == (dim.type == "int")


def test_log_scale_draws_spread_over_magnitudes() -> None:
    dim = tune_model.SearchDimension(type="float", low=0.001, high=10.0, log=True)
    rng = np.random.default_rng(0)
    draws = [dim.sample(rng) for _ in range(200)]
    assert sum(d < 0.01 for d in draws) > 20  # a uniform draw would almost never go this low


def test_config_keeps_the_budget_and_the_validation_split() -> None:
    with pytest.raises(ValidationError, match="less than or equal to 30"):
        config(n_trials=31)
    with pytest.raises(ValidationError, match="Input should be 'val'"):
        config(split="test")
    with pytest.raises(ValidationError, match="training_seed"):
        config(base_params={"seed": 3})
    with pytest.raises(ValidationError, match="low must be below high"):
        tune_model.SearchDimension(type="float", low=1.0, high=1.0)
    with pytest.raises(ValidationError, match="positive"):
        tune_model.SearchDimension(type="float", low=0.0, high=1.0, log=True)


def test_evaluated_params_are_the_recorded_best_trial() -> None:
    tuning = json.loads((EXPERIMENT / "tuning.json").read_bytes())
    evaluated = yaml.safe_load((EXPERIMENT / "config.yaml").read_bytes())
    assert evaluated["params"] == tuning["best"]["params"]
    assert evaluated["references"]["lightgbm_defaults"]["params"] == tuning["trials"][0]["params"]
