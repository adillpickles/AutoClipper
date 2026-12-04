import hashlib
import json
from collections import Counter
from collections.abc import Sequence
from pathlib import Path

import evaluate_baselines
import polars as pl
import pytest
import yaml
from pydantic import ValidationError

from autoclipper.analysis import Candidate
from autoclipper.labels.dataset import build_dataset
from autoclipper.models.candidates import CandidateParams, MomentInput, generate_candidates
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-004-baselines/config.yaml"
TABLES = Path("processed/datasets/v1")


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("baseline") / "dataset"
    generate_dataset(root, seed=1, pilot=True)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    return root


def test_reproducible_report_uses_every_validation_window_without_clips(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    split_path = dataset / "splits/v1.json"
    validation = json.loads(split_path.read_bytes())["folds"][0]["val"]
    vods = pl.read_parquet(dataset / TABLES / "vods.parquet")
    video_ids = vods.filter(pl.col("broadcaster_id").is_in(validation))["video_id"].to_list()
    windows = pl.read_parquet(dataset / TABLES / "windows.parquet").filter(
        pl.col("video_id").is_in(video_ids)
    )
    by_vod = {
        ids[0]: set(frame["window_id"])
        for ids, frame in windows.partition_by("video_id", as_dict=True).items()
    }
    labels = pl.read_parquet(dataset / TABLES / "window_labels.parquet")
    assert labels.join(windows, on="window_id").filter(~pl.col("train_eligible")).height > 0
    calls: Counter[str] = Counter()

    def check_discovery(
        scores: pl.DataFrame,
        *,
        duration_s: float,
        params: CandidateParams,
        moments: Sequence[MomentInput] = (),
    ) -> list[Candidate]:
        assert not moments
        video_id = scores["video_id"][0]
        assert set(scores["video_id"]) == {video_id}
        assert set(scores["window_id"]) == by_vod[video_id]
        calls[video_id] += 1
        return generate_candidates(scores, duration_s=duration_s, params=params)

    monkeypatch.setattr(evaluate_baselines, "generate_candidates", check_discovery)
    first, second = (tmp_path / name / "metrics.json" for name in ("first", "second"))
    for output in (first, second):
        evaluate_baselines.main(
            ["--config", str(CONFIG), "--data-dir", str(dataset), "--out", str(output)]
        )
    assert calls == dict.fromkeys(video_ids, 2 * (100 + 3))
    assert first.read_bytes() == second.read_bytes()
    report = json.loads(first.read_bytes())
    assert report["dataset_manifest_sha256"] == hashlib.sha256(split_path.read_bytes()).hexdigest()
    assert report["population"]["vods"] == len(video_ids)
    assert report["population"]["streamers"] == 1
    assert report["population"]["windows"] == windows.height
    assert set(report["scorers"]) == {"random", "chat_spike", "loudness", "chat_loudness"}
    for scorer in report["scorers"].values():
        for metric in ("hit_rate_at_10", "top_clip_recall_at_10"):
            summary = scorer["metrics"][metric]
            assert 0 <= summary["ci_low"] <= summary["mean"] <= summary["ci_high"] <= 1


def test_runner_rejects_changed_input_table(tmp_path: Path) -> None:
    root = tmp_path / "dataset"
    generate_dataset(root, seed=1, pilot=True)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    table = root / TABLES / "features_chat.parquet"
    with table.open("ab") as stream:
        stream.write(b"changed")
    config = evaluate_baselines.BaselineConfig.model_validate(yaml.safe_load(CONFIG.read_bytes()))
    with pytest.raises(ValueError, match=r"output checksum differs: features_chat\.parquet"):
        evaluate_baselines.run_baselines(config, root)


def test_config_cannot_select_the_test_split() -> None:
    raw = yaml.safe_load(CONFIG.read_bytes())
    raw["split"] = "test"
    with pytest.raises(ValidationError, match="Input should be 'val'"):
        evaluate_baselines.BaselineConfig.model_validate(raw)
