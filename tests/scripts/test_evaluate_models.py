import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import evaluate_baselines
import evaluate_models
import polars as pl
import pytest
import yaml
from pydantic import ValidationError

from autoclipper.analysis import Candidate
from autoclipper.labels.dataset import build_dataset
from autoclipper.models.candidates import CandidateParams, MomentInput, generate_candidates
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-005-logreg/config.yaml"
BASELINE_CONFIG = ROOT / "experiments/exp-004-baselines/config.yaml"
TABLES = Path("processed/datasets/v1")


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """The synthetic pilot; split seed 1 puts the streamer with negatives in fold 0's train."""
    root = tmp_path_factory.mktemp("models") / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    return root


def config(**changes: object) -> evaluate_models.ModelExperimentConfig:
    raw = yaml.safe_load(CONFIG.read_bytes())
    raw.update(changes)
    return evaluate_models.ModelExperimentConfig.model_validate(raw)


def as_json(report: dict[str, object]) -> dict[str, Any]:
    """The report as the JSON it is written as, so tests can index into it."""
    return json.loads(json.dumps(report))


def test_report_is_reproducible_and_scores_only_validation_vods(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    validation = json.loads((dataset / "splits/v1.json").read_bytes())["folds"][0]["val"]
    vods = pl.read_parquet(dataset / TABLES / "vods.parquet")
    video_ids = set(vods.filter(pl.col("broadcaster_id").is_in(validation))["video_id"])
    seen: set[str] = set()

    def check_discovery(
        scores: pl.DataFrame,
        *,
        duration_s: float,
        params: CandidateParams,
        moments: Sequence[MomentInput] = (),
    ) -> list[Candidate]:
        assert not moments  # viewer clips stay hidden during discovery
        seen.update(scores["video_id"])
        return generate_candidates(scores, duration_s=duration_s, params=params)

    monkeypatch.setattr(evaluate_models, "generate_candidates", check_discovery)
    first, second = (tmp_path / name / "metrics.json" for name in ("first", "second"))
    for output in (first, second):
        evaluate_models.main(
            [
                "--config",
                str(CONFIG),
                "--data-dir",
                str(dataset),
                "--out",
                str(output),
                "--artifacts-dir",
                str(tmp_path / "artifacts"),
            ]
        )
    assert seen == video_ids
    assert first.read_bytes() == second.read_bytes()
    report = json.loads(first.read_bytes())
    assert {"logreg", "logreg_seed0", "logreg_seed1", "logreg_seed2"} <= set(report["scorers"])
    # Logistic regression is deterministic: every seed is the same model.
    assert report["scorers"]["logreg_seed0"] == report["scorers"]["logreg_seed2"]
    assert report["feature_weights"]["seed0"] == report["feature_weights"]["seed1"]
    assert set(report["feature_weights"]["seed0"]) == set(report["features"])
    assert set(report["paired_vs_baselines"]) == {
        "random",
        "chat_spike",
        "loudness",
        "chat_loudness",
    }
    for paired in report["paired_vs_baselines"].values():
        for summary in paired.values():
            assert summary["ci_low"] <= summary["mean"] <= summary["ci_high"]
            assert summary["vods_better"] + summary["vods_worse"] <= summary["n_vods"]
    assert (tmp_path / "artifacts/models/exp-005-logreg-seed1/run.json").is_file()


def test_baselines_match_the_baseline_runner(dataset: Path, tmp_path: Path) -> None:
    report = as_json(evaluate_models.run_experiment(config(), dataset, tmp_path))
    baseline_config = evaluate_baselines.BaselineConfig.model_validate(
        yaml.safe_load(BASELINE_CONFIG.read_bytes())
    )
    baselines = as_json(evaluate_baselines.run_baselines(baseline_config, dataset))
    assert baselines["scorers"] == {name: report["scorers"][name] for name in baselines["scorers"]}
    assert baselines["population"]["windows"] == report["population"]["windows"]


def test_lightgbm_seeds_are_separate_runs(dataset: Path, tmp_path: Path) -> None:
    report = as_json(
        evaluate_models.run_experiment(
            config(experiment_id="exp-lgbm", model="lightgbm", params={"n_estimators": 20}),
            dataset,
            tmp_path,
        )
    )
    assert {"lightgbm", "lightgbm_seed0", "lightgbm_seed1", "lightgbm_seed2"} <= set(
        report["scorers"]
    )
    runs = [
        json.loads((tmp_path / f"models/exp-lgbm-seed{s}/run.json").read_text("utf-8"))
        for s in (0, 1, 2)
    ]
    assert [run["seed"] for run in runs] == [0, 1, 2]


def test_reference_models_are_compared_like_baselines(dataset: Path, tmp_path: Path) -> None:
    report = as_json(
        evaluate_models.run_experiment(
            config(
                experiment_id="exp-ref",
                model="lightgbm",
                params={"n_estimators": 20},
                references={"logreg": {"model": "logreg"}},
            ),
            dataset,
            tmp_path,
        )
    )
    assert "logreg" in report["scorers"]
    assert "logreg" in report["paired_vs_baselines"]
    assert {"logreg_seed0", "lightgbm_seed0"} <= set(report["window_average_precision"])
    assert report["config"]["references"] == {"logreg": {"model": "logreg", "params": {}}}
    assert (tmp_path / "models/exp-ref-logreg-seed2/run.json").is_file()
    # LightGBM's weights are shares of the total split gain.
    assert sum(report["feature_weights"]["seed0"].values()) == pytest.approx(1.0, abs=1e-4)


def test_report_without_references_keeps_its_format(dataset: Path, tmp_path: Path) -> None:
    report = evaluate_models.run_experiment(config(), dataset, tmp_path)
    assert "references" not in as_json(report)["config"]
    with pytest.raises(ValidationError, match="taken"):
        config(references={"loudness": {"model": "logreg"}})
    with pytest.raises(ValidationError, match="taken"):
        config(references={"logreg_seed0": {"model": "logreg"}})


def test_config_needs_three_seeds_and_the_validation_split() -> None:
    with pytest.raises(ValidationError, match="at least 3"):
        config(training_seeds=[0, 1])
    with pytest.raises(ValidationError, match="Input should be 'val'"):
        config(split="test")
    with pytest.raises(ValidationError, match="extra"):
        config(colour="blue")


def test_changed_input_table_is_rejected(tmp_path: Path) -> None:
    root = tmp_path / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    table = root / TABLES / "windows.parquet"
    with table.open("ab") as stream:
        stream.write(b"changed")
    with pytest.raises(ValueError, match=r"windows\.parquet"):
        evaluate_models.run_experiment(config(), root, tmp_path / "artifacts")
