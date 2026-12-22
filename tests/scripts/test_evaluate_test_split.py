import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from zipfile import ZipFile

import evaluate_rotation
import evaluate_test_split as final_eval
import polars as pl
import pytest
import yaml

from autoclipper.analysis import Candidate
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.labels.dataset import build_dataset
from autoclipper.models.app_model import AppModel
from autoclipper.models.base import make_scorer
from autoclipper.models.baselines import BASELINES, RANDOM_SEEDS
from autoclipper.models.candidates import CandidateParams, generate_candidates
from autoclipper.models.ranking_rules import load_ranking_rules
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-009-held-out-test/config.yaml"
TABLES = Path("processed/datasets/v1")
SPLIT = Path("splits/v1.json")


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    data = tmp_path_factory.mktemp("final-eval") / "dataset"
    generate_dataset(data, seed=1, pilot=True, video=None)
    build_dataset(data, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    return data


def _report(path: Path) -> dict[str, Any]:
    return json.loads(path.read_bytes())


def _write_archive(path: Path, manifest_sha256: str, *, used_test: bool = False) -> None:
    build = {
        "dataset": {
            "version": "v1",
            "manifest_sha256": manifest_sha256,
            "training_streamers": 4,
            "test_streamer_read": used_test,
        },
        "git_commit": "build-commit",
        "experiment": {"id": "exp-008"},
        "seeds": [0, 1, 2, 3, 4],
    }
    with ZipFile(path, "w") as bundle:
        bundle.writestr(f"{final_eval.MODEL_ID}/build.json", json.dumps(build))


def test_config_matches_validation_and_the_apps_fallback() -> None:
    config = final_eval.TestSplitConfig.model_validate(yaml.safe_load(CONFIG.read_bytes()))
    exp008 = ROOT / "experiments/exp-008-lightgbm-5-seed/config.yaml"
    validation = evaluate_rotation.RotationConfig.model_validate(
        yaml.safe_load(exp008.read_bytes())
    )
    assert config.candidate_params == validation.candidate_params
    assert config.ranking_rules == validation.ranking_rules
    assert config.ranking_rules == load_ranking_rules(ROOT / "configs/ranking.yaml")


def test_final_report_scores_only_test_vods_with_ground_truth_hidden(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = _report(dataset / SPLIT)
    test_vods = set(allowed_video_ids(dataset / TABLES, manifest["folds"][0]["test"]))
    config_input = yaml.safe_load(CONFIG.read_bytes())
    config_input["dataset_manifest_sha256"] = file_sha256(dataset / SPLIT)
    config = tmp_path / "test.yaml"
    config.write_text(yaml.safe_dump(config_input), encoding="utf-8")
    archive = tmp_path / "lightgbm-v1.zip"
    _write_archive(archive, config_input["dataset_manifest_sha256"])
    monkeypatch.setattr(final_eval, "MODEL_SHA256", file_sha256(archive))
    monkeypatch.setattr(final_eval, "current_git_sha", lambda _cwd: "test-commit")

    completed: list[str] = []
    reads: list[str] = []
    expected_generations = len(test_vods) * (len(RANDOM_SEEDS) + 5)

    def fake_load(directory: Path) -> AppModel:
        assert directory.name == final_eval.MODEL_ID
        assert (directory / "build.json").is_file()
        return AppModel(
            make_scorer("chat_spike"), final_eval.MODEL_NAME, final_eval.MODEL_ID, False, None
        )

    def spy_read(path: Path, video_ids: Sequence[str]) -> pl.DataFrame:
        assert set(video_ids) == test_vods
        reads.append(path.stem)
        if path.stem in {"moments", "clips"}:
            assert len(completed) == expected_generations
        return read_allowed(path, video_ids)

    def spy_generate(
        scores: pl.DataFrame, *, duration_s: float, params: CandidateParams
    ) -> list[Candidate]:
        # The narrow signature asserts that neither moments nor pause audio were passed.
        assert set(scores.columns) == {"video_id", "window_id", "start_s", "end_s", "score"}
        video_id = scores["video_id"].item(0)
        assert video_id in test_vods
        completed.append(video_id)
        return generate_candidates(scores, duration_s=duration_s, params=params)

    monkeypatch.setattr(final_eval, "load_app_model", fake_load)
    monkeypatch.setattr(final_eval, "read_allowed", spy_read)
    monkeypatch.setattr(evaluate_rotation, "generate_candidates", spy_generate)
    outputs = [tmp_path / name for name in ("first.json", "second.json")]
    for output in outputs:
        completed.clear()
        reads.clear()
        final_eval.main(
            [
                "--config",
                str(config),
                "--data-dir",
                str(dataset),
                "--model-archive",
                str(archive),
                "--out",
                str(output),
            ]
        )
        assert sorted(reads) == sorted(final_eval.TABLES)
        assert set(completed) == test_vods
    assert outputs[0].read_bytes() == outputs[1].read_bytes()

    report = _report(outputs[0])
    assert report["git_commit"] == "test-commit"
    assert report["population"]["streamers"] == 1
    assert report["population"]["vods"] == len(test_vods)
    assert report["model"]["test_streamer_read_during_training"] is False
    assert report["random_seeds"] == [0, 99]
    assert set(report["scorers"]) == {*BASELINES, final_eval.MODEL_NAME, final_eval.APP_SCORER}
    assert report["scorers"][final_eval.MODEL_NAME] == report["scorers"]["chat_spike"]
    assert set(report["model_minus_fallback"]) == set(final_eval.METRICS)
    assert all(video_id not in outputs[0].read_text("utf-8") for video_id in test_vods)


def test_rejects_a_changed_split_and_a_different_model(dataset: Path, tmp_path: Path) -> None:
    config = final_eval.TestSplitConfig.model_validate(yaml.safe_load(CONFIG.read_bytes()))
    archive = tmp_path / "model.zip"
    _write_archive(archive, config.dataset_manifest_sha256)
    with pytest.raises(ValueError, match="saved split checksum"):
        final_eval.run_experiment(config, dataset, archive)

    config = config.model_copy(update={"dataset_manifest_sha256": file_sha256(dataset / SPLIT)})
    with pytest.raises(ValueError, match="archive checksum"):
        final_eval.run_experiment(config, dataset, archive)


def test_rejects_model_provenance_that_mentions_test_training(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_input = yaml.safe_load(CONFIG.read_bytes())
    config_input["dataset_manifest_sha256"] = file_sha256(dataset / SPLIT)
    config = final_eval.TestSplitConfig.model_validate(config_input)
    archive = tmp_path / "model.zip"
    _write_archive(archive, config.dataset_manifest_sha256, used_test=True)
    monkeypatch.setattr(final_eval, "MODEL_SHA256", file_sha256(archive))
    with pytest.raises(ValueError, match="training provenance"):
        final_eval.run_experiment(config, dataset, archive)
