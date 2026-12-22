"""Edge cases of `autoclipper.models.ensemble`: invalid members and score errors."""

from pathlib import Path

import numpy as np
import polars as pl
import pytest

from autoclipper.models.base import Scorer, ScorerError
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.trained import LogisticRegressionScorer


def _training() -> tuple[pl.DataFrame, pl.Series]:
    rng = np.random.default_rng(0)
    x = rng.normal(size=(80, 2))
    labels = pl.Series(x[:, 0] + 0.5 * x[:, 1] > 0)
    features = pl.DataFrame(
        {
            "window_id": [f"w{i:03d}" for i in range(80)],
            "chat_a": x[:, 0],
            "audio_b": x[:, 1],
        }
    )
    return features, labels


def test_attach_requires_one_scorer_per_member(tmp_path: Path) -> None:
    features, labels = _training()
    one = LogisticRegressionScorer().fit(features, labels)

    with pytest.raises(ScorerError, match="one scorer per member"):
        EnsembleScorer.of([one], ["a", "b"])


def test_an_ensemble_without_loaded_members_cannot_score() -> None:
    ensemble = EnsembleScorer(["members/seed0"])
    features = pl.DataFrame({"window_id": ["w0"], "chat_a": [1.0]})

    with pytest.raises(ScorerError, match="no loaded members"):
        ensemble.score(features)


def test_nested_ensembles_are_not_members() -> None:
    features, labels = _training()
    member = LogisticRegressionScorer().fit(features, labels)
    inner = EnsembleScorer.of([member], ["inner"])

    with pytest.raises(ScorerError, match="isn't a trained model"):
        EnsembleScorer.of([inner], ["outer"])


class _NanScorer(Scorer):
    name = "nan_scorer"
    kind = "trained_model"
    required_features = ("chat_a",)

    def score(self, features: pl.DataFrame) -> pl.DataFrame:
        return pl.DataFrame(
            {
                "window_id": features["window_id"],
                "score": pl.Series([float("nan")] * features.height, dtype=pl.Float64),
            },
            schema={"window_id": pl.String, "score": pl.Float64},
        )


def test_a_non_finite_member_score_is_a_scorer_error() -> None:
    features = pl.DataFrame({"window_id": ["w0", "w1"], "chat_a": [1.0, 2.0]})
    ensemble = EnsembleScorer.of([_NanScorer()], ["members/nan"])

    with pytest.raises(ScorerError, match="isn't finite"):
        ensemble.score(features)
