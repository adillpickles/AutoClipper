"""Tests for `autoclipper.models.ensemble`: the mean of saved trained runs."""

import json
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.models.base import ScorerError, load_scorer, make_scorer
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.trained import LightGBMScorer, LogisticRegressionScorer


def _training(n: int = 400, seed: int = 0) -> tuple[pl.DataFrame, pl.Series]:
    rng = np.random.default_rng(seed)
    x = rng.normal(size=(n, 3))
    labels = pl.Series((x[:, 0] + 0.5 * x[:, 1] + rng.normal(scale=0.5, size=n)) > 0)
    features = pl.DataFrame(
        {
            "window_id": [f"v:w{i:04d}" for i in range(n)],
            "chat_a": x[:, 0],
            "audio_b": x[:, 1],
            "chat_c": x[:, 2],
        }
    )
    return features, labels


def _save_members(root: Path, seeds: list[int]) -> list[LightGBMScorer]:
    features, labels = _training()
    members = []
    for seed in seeds:
        scorer = LightGBMScorer(n_estimators=20, seed=seed).fit(features, labels)
        scorer.save(root / "members" / f"seed{seed}")
        members.append(scorer)
    return members


def test_the_ensemble_scores_the_mean_of_its_members_log_odds(tmp_path: Path) -> None:
    members = _save_members(tmp_path, [0, 1, 2])
    names = [f"members/seed{s}" for s in (0, 1, 2)]
    EnsembleScorer(names).save(tmp_path)
    features, _ = _training(50, seed=9)

    loaded = load_scorer(tmp_path)

    assert isinstance(loaded, EnsembleScorer)
    assert loaded.kind == "trained_model"
    assert loaded.required_features == members[0].required_features
    expected = np.mean([m.score(features)["score"].to_numpy() for m in members], axis=0)
    scores = loaded.score(features)
    assert scores["window_id"].to_list() == features["window_id"].to_list()
    assert scores["score"].to_numpy() == pytest.approx(expected)
    saved = json.loads((tmp_path / "scorer.json").read_text("utf-8"))
    assert saved == {"kind": "trained_model", "name": "ensemble", "params": {"members": names}}


def test_an_ensemble_of_loaded_scorers_matches_the_saved_one(tmp_path: Path) -> None:
    members = _save_members(tmp_path, [3, 4])
    names = ["members/seed3", "members/seed4"]
    EnsembleScorer(names).save(tmp_path)
    features, _ = _training(30, seed=2)

    direct = EnsembleScorer.of(list(members), names).score(features)

    assert direct.equals(load_scorer(tmp_path).score(features))


def test_member_folders_must_stay_inside_the_ensemble() -> None:
    for members in ([], ["../elsewhere"], ["/abs"], ["a", "a"]):
        with pytest.raises(ScorerError):
            make_scorer("ensemble", members=members)


def test_members_must_be_trained_and_read_the_same_columns(tmp_path: Path) -> None:
    features, labels = _training()
    one = LightGBMScorer(n_estimators=5).fit(features, labels)
    other = LogisticRegressionScorer().fit(features.drop("chat_c"), labels)
    with pytest.raises(ScorerError, match="same feature columns"):
        EnsembleScorer.of([one, other], ["a", "b"])
    with pytest.raises(ScorerError, match="isn't a trained model"):
        EnsembleScorer.of([make_scorer("chat_loudness")], ["a"])
    with pytest.raises(ScorerError, match="needs feature columns"):
        EnsembleScorer.of([one], ["a"]).score(features.drop("audio_b"))


def test_a_missing_member_fails_to_load(tmp_path: Path) -> None:
    _save_members(tmp_path, [0])
    EnsembleScorer(["members/seed0", "members/seed1"]).save(tmp_path)
    with pytest.raises(ScorerError):
        load_scorer(tmp_path)
