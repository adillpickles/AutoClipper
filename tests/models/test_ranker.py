"""Tests for the view ranker (docs/ml/modeling-plan.md § 2a, #371)."""

import json
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest

from autoclipper.models.base import ScorerError, load_scorer, make_scorer
from autoclipper.models.ranker import ViewRankScorer

SMALL: dict[str, Any] = {"n_estimators": 30, "min_child_samples": 5, "n_seeds": 3}


def dataset(n_vods: int = 6, n_windows: int = 80, seed: int = 0) -> tuple[pl.DataFrame, pl.Series]:
    """Windows whose grade follows ``signal``; ``noise`` says nothing."""
    rng = np.random.default_rng(seed)
    rows: list[dict[str, object]] = []
    grades: list[int] = []
    for vod in range(n_vods):
        signal = rng.normal(size=n_windows)
        order = np.argsort(-signal)
        grade = np.zeros(n_windows, dtype=int)
        grade[order[:3]], grade[order[3:5]], grade[order[5:12]] = 4, 3, 2
        for index in range(n_windows):
            rows.append(
                {
                    "window_id": f"vod{vod}:{index}",
                    "signal": float(signal[index]),
                    "noise": float(rng.normal()),
                }
            )
            grades.append(int(grade[index]))
    return pl.DataFrame(rows), pl.Series("view_grade", grades)


@pytest.fixture(scope="module")
def trained() -> ViewRankScorer:
    features, grades = dataset()
    return ViewRankScorer(**SMALL).fit(features, grades)


def test_it_is_registered_and_starts_untrained() -> None:
    scorer = make_scorer("view_ranker", n_seeds=2, label_gain=[0, 1, 3])

    assert isinstance(scorer, ViewRankScorer)
    assert scorer.kind == "trained_model"
    assert scorer.params()["label_gain"] == [0.0, 1.0, 3.0]
    with pytest.raises(ScorerError, match="isn't trained yet"):
        scorer.score(dataset()[0])


def test_scores_are_percentile_ranks_within_each_vod(trained: ViewRankScorer) -> None:
    features, _ = dataset(n_vods=2, n_windows=50, seed=9)

    scores = trained.score(features)

    assert scores.columns == ["window_id", "score"]
    assert scores["window_id"].to_list() == features["window_id"].to_list()
    assert scores["score"].is_between(0, 1, closed="none").all()
    by_vod = scores.with_columns(vod=pl.col("window_id").str.replace(r":\d+$", ""))
    means = by_vod.group_by("vod").agg(pl.col("score").mean())["score"].to_list()
    assert means == pytest.approx([0.5, 0.5])
    assert trained.score(features.head(1))["score"].to_list() == [0.5]


def test_it_learns_to_put_the_most_viewed_windows_first(trained: ViewRankScorer) -> None:
    features, grades = dataset(n_vods=3, seed=5)

    scored = trained.score(features).with_columns(
        grade=grades, vod=pl.col("window_id").str.replace(r":\d+$", "")
    )

    for part in scored.partition_by("vod"):
        top = part.sort("score", descending=True).head(5)
        assert top["grade"].mean() >= 3  # pyright: ignore[reportOperatorIssue]
    importance = trained.importances()
    assert importance["signal"] > importance["noise"]
    assert sum(importance.values()) == pytest.approx(1.0)


def test_row_order_changes_neither_the_model_nor_the_scores() -> None:
    features, grades = dataset()
    shuffled = features.with_columns(grade=grades).sample(fraction=1.0, shuffle=True, seed=3)

    first = ViewRankScorer(**SMALL).fit(features, grades)
    second = ViewRankScorer(**SMALL).fit(shuffled.drop("grade"), shuffled["grade"])

    probe, _ = dataset(n_vods=2, seed=4)
    assert first.score(probe).equals(second.score(probe))
    reordered = probe.sample(fraction=1.0, shuffle=True, seed=1)
    assert first.score(reordered).sort("window_id").equals(first.score(probe).sort("window_id"))


def test_seeds_change_the_boosters() -> None:
    features, grades = dataset()
    probe, _ = dataset(n_vods=1, seed=4)

    one = ViewRankScorer(**{**SMALL, "n_seeds": 1}).fit(features, grades).score(probe)
    other = ViewRankScorer(**{**SMALL, "n_seeds": 1, "seed": 7}).fit(features, grades).score(probe)

    assert not one.equals(other)


def test_a_saved_model_scores_the_same_after_loading(
    trained: ViewRankScorer, tmp_path: Path
) -> None:
    trained.save(tmp_path)

    loaded = load_scorer(tmp_path)

    assert {p.name for p in tmp_path.iterdir()} == {
        "scorer.json",
        "features.json",
        "model-0.txt",
        "model-1.txt",
        "model-2.txt",
    }
    assert json.loads((tmp_path / "scorer.json").read_text("utf-8"))["name"] == "view_ranker"
    assert isinstance(loaded, ViewRankScorer)
    assert loaded.required_features == ("signal", "noise")
    probe, _ = dataset(n_vods=2, seed=4)
    assert loaded.score(probe).equals(trained.score(probe))
    with pytest.raises(ScorerError, match="needs feature columns: noise"):
        loaded.score(probe.drop("noise"))


def test_a_model_file_that_does_not_match_the_feature_list_is_refused(
    trained: ViewRankScorer, tmp_path: Path
) -> None:
    trained.save(tmp_path)
    (tmp_path / "features.json").write_text('["signal"]\n', encoding="utf-8")

    with pytest.raises(ScorerError, match="doesn't match the feature list"):
        load_scorer(tmp_path)


def test_training_rejects_what_it_cannot_rank() -> None:
    features, grades = dataset(n_vods=2)
    scorer = ViewRankScorer(**SMALL)

    with pytest.raises(ScorerError, match="doesn't take training weights"):
        scorer.fit(features, grades, weights=pl.Series([1.0] * features.height))
    with pytest.raises(ScorerError, match="between 0 and 4"):
        scorer.fit(features, grades + 1)
    with pytest.raises(ScorerError, match="grade above 0"):
        scorer.fit(features, grades * 0)
    with pytest.raises(ScorerError, match="row-aligned"):
        scorer.fit(features, grades.head(3))
    with pytest.raises(ScorerError, match="numeric feature"):
        scorer.fit(features.select("window_id"), grades)
    with pytest.raises(ScorerError, match="window_id"):
        scorer.fit(features.drop("window_id"), grades)


@pytest.mark.parametrize(
    "params",
    [{"n_seeds": 0}, {"label_gain": [1]}, {"label_gain": [0, -1]}, {"truncation_level": 0}],
)
def test_bad_parameters_are_rejected(params: dict[str, object]) -> None:
    with pytest.raises(ScorerError, match="bad parameters"):
        make_scorer("view_ranker", **params)
