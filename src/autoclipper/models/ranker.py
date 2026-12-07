"""A ranking model trained on how viewed each moment was (docs/ml/modeling-plan.md § 2a, #371).

`ViewRankScorer` is LightGBM LambdaRank on graded windows (`autoclipper.labels.view_grades`):
one VOD is one query, and the model learns to put a VOD's most-viewed moments above its other
windows rather than to tell clipped from un-clipped. It plugs into the shared `Scorer`
interface, so candidate generation, the evaluation and ``autoclipper analyze --model`` treat it
like any other scorer.

- **One query per VOD.** The VOD is read from ``window_id`` (``{video_id}:{index}``), so `fit`
  and `score` need no extra argument.
- **Several seeds, one model.** `n_seeds` boosters are trained with seeds ``seed``,
  ``seed + 1``, … A window's score is the mean of its within-VOD percentile rank under each
  booster: in (0, 1), higher = more clip-worthy. Averaging ranks rather than raw scores keeps
  one booster's scale from dominating, and removes the seed-to-seed lottery of a single model.
- **Scores are relative to the windows given.** Score all of a VOD's windows together, as
  ``autoclipper analyze`` does (it cuts a range afterwards); a single window always scores 0.5.
- Training is deterministic for a seed: one thread, deterministic histograms.
"""

import json
from pathlib import Path
from typing import TYPE_CHECKING, ClassVar, Final, Self

import numpy as np
import polars as pl

from autoclipper.models.base import Scorer, ScorerError, ScorerKind, register_scorer
from autoclipper.models.trained import (
    FEATURES_FILE,
    TrainedScorer,
    _number,  # pyright: ignore[reportPrivateUsage]
    _whole,  # pyright: ignore[reportPrivateUsage]
)

if TYPE_CHECKING:
    import lightgbm as lgb

MODEL_FILE: Final = "model-{index}.txt"

_VOD = pl.col("window_id").str.replace(r":\d+$", "")
_INDEX = pl.col("window_id").str.extract(r":(\d+)$").cast(pl.Int64)


@register_scorer
class ViewRankScorer(Scorer):
    """LambdaRank over a VOD's windows, averaged over several seeds.

    Attributes:
        n_estimators: Boosting rounds per booster.
        learning_rate: Shrinkage per round.
        num_leaves: Leaves per tree.
        min_child_samples: Minimum windows in a leaf.
        subsample: Fraction of windows each tree sees (bagged every round).
        colsample_bytree: Fraction of features each tree sees.
        reg_lambda: L2 regularization.
        truncation_level: How deep into a VOD's ranking LambdaRank looks for pairs to fix.
        label_gain: The gain of each grade, from grade 0 up; its length sets the grades allowed.
        n_seeds: Boosters trained and averaged.
        seed: The first booster's seed.
    """

    name: ClassVar[str] = "view_ranker"
    kind: ClassVar[ScorerKind] = "trained_model"

    def __init__(
        self,
        n_estimators: int = 300,
        learning_rate: float = 0.03,
        num_leaves: int = 7,
        min_child_samples: int = 100,
        subsample: float = 0.8,
        colsample_bytree: float = 0.5,
        reg_lambda: float = 1.0,
        truncation_level: int = 30,
        label_gain: tuple[float, ...] | list[float] = (0, 1, 3, 7, 15),
        n_seeds: int = 5,
        seed: int = 0,
    ) -> None:
        self.n_estimators = _whole(n_estimators, "n_estimators", low=1)
        self.learning_rate = _number(learning_rate, "learning_rate", low=1e-9)
        self.num_leaves = _whole(num_leaves, "num_leaves", low=2)
        self.min_child_samples = _whole(min_child_samples, "min_child_samples", low=1)
        self.subsample = _number(subsample, "subsample", low=1e-9, high=1.0)
        self.colsample_bytree = _number(colsample_bytree, "colsample_bytree", low=1e-9, high=1.0)
        self.reg_lambda = _number(reg_lambda, "reg_lambda", low=0.0)
        self.truncation_level = _whole(truncation_level, "truncation_level", low=1)
        if not isinstance(label_gain, list | tuple) or len(label_gain) < 2:
            raise ValueError("label_gain must list a gain for at least two grades")
        self.label_gain = tuple(_number(g, "label_gain", low=0.0) for g in label_gain)
        self.n_seeds = _whole(n_seeds, "n_seeds", low=1)
        self.seed = _whole(seed, "seed", low=0)
        self._boosters: list[object] = []

    def params(self) -> dict[str, object]:
        """The constructor arguments."""
        return {
            "n_estimators": self.n_estimators,
            "learning_rate": self.learning_rate,
            "num_leaves": self.num_leaves,
            "min_child_samples": self.min_child_samples,
            "subsample": self.subsample,
            "colsample_bytree": self.colsample_bytree,
            "reg_lambda": self.reg_lambda,
            "truncation_level": self.truncation_level,
            "label_gain": list(self.label_gain),
            "n_seeds": self.n_seeds,
            "seed": self.seed,
        }

    def fit(
        self,
        features: pl.DataFrame,
        labels: pl.Series,
        *,
        weights: pl.Series | None = None,
    ) -> Self:
        """Train on `features`' numeric columns (``window_id`` aside), one query per VOD.

        Args:
            features: One row per training window, with ``window_id``.
            labels: Integer grades from 0 to ``len(label_gain) - 1``, row-aligned with
                `features` (`autoclipper.labels.view_grades`).
            weights: Not supported: every window counts the same within its VOD.

        Raises:
            ScorerError: Mismatched lengths, no numeric features, an infinite value, a null or
                out-of-range grade, or no window with a grade above 0.
        """
        import lightgbm as lgb

        if weights is not None:
            raise ScorerError(f"{self.name} doesn't take training weights")
        if "window_id" not in features.columns:
            raise ScorerError(f"{self.name} needs window_id to group windows by VOD")
        if labels.len() != features.height or labels.null_count():
            raise ScorerError("labels must be non-null and row-aligned with features")
        columns = tuple(
            name
            for name, dtype in features.schema.items()
            if name != "window_id" and dtype.is_numeric()
        )
        if not columns:
            raise ScorerError(f"{self.name} needs at least one numeric feature column")
        frame = (
            features.select("window_id", *columns)
            .with_columns(grade=labels.cast(pl.Int64), vod=_VOD, index=_INDEX)
            .sort(["vod", "index", "window_id"])
        )
        grades = frame["grade"].to_numpy()
        if grades.min(initial=0) < 0 or grades.max(initial=0) >= len(self.label_gain):
            raise ScorerError(f"grades must be between 0 and {len(self.label_gain) - 1}")
        if not (grades > 0).any():
            raise ScorerError("training needs at least one window with a grade above 0")
        groups = frame.group_by("vod", maintain_order=True).len()["len"].to_list()
        x = TrainedScorer._matrix(frame, columns)  # pyright: ignore[reportPrivateUsage]
        self._boosters = []
        for offset in range(self.n_seeds):
            model = lgb.LGBMRanker(
                objective="lambdarank",
                n_estimators=self.n_estimators,
                learning_rate=self.learning_rate,
                num_leaves=self.num_leaves,
                min_child_samples=self.min_child_samples,
                subsample=self.subsample,
                subsample_freq=1,
                colsample_bytree=self.colsample_bytree,
                reg_lambda=self.reg_lambda,
                lambdarank_truncation_level=self.truncation_level,
                label_gain=list(self.label_gain),
                random_state=self.seed + offset,
                deterministic=True,
                force_row_wise=True,
                n_jobs=1,
                verbose=-1,
            )
            model.fit(x, grades, group=groups)
            self._boosters.append(model.booster_)
        self.required_features = columns
        return self

    def score(self, features: pl.DataFrame) -> pl.DataFrame:
        """The mean within-VOD percentile rank over the boosters, in row order."""
        if not self.required_features or not self._boosters:
            raise ScorerError(f"{self.name} isn't trained yet")
        self._require(features)
        x = TrainedScorer._matrix(features, self.required_features)  # pyright: ignore[reportPrivateUsage]
        raw = features.select(vod=_VOD).with_columns(
            pl.Series(f"b{i}", np.asarray(booster.predict(x), dtype=np.float64))
            for i, booster in enumerate(self._model())
        )
        names = [c for c in raw.columns if c != "vod"]
        ranks = raw.select(
            ((pl.col(c).rank("average").over("vod") - 0.5) / pl.len().over("vod")).alias(c)
            for c in names
        )
        score = ranks.mean_horizontal()
        if not score.is_finite().all():
            raise ScorerError(f"{self.name}: a score isn't finite")
        return pl.DataFrame(
            {"window_id": features["window_id"], "score": score},
            schema={"window_id": pl.String, "score": pl.Float64},
        )

    def importances(self) -> dict[str, float]:
        """Each feature's share of the total split gain, averaged over the boosters."""
        shares = np.zeros(len(self.required_features))
        for booster in self._model():
            gains = np.asarray(booster.feature_importance(importance_type="gain"), dtype=float)
            total = float(gains.sum())
            shares += gains / total if total > 0 else gains
        shares /= max(len(self._boosters), 1)
        return dict(zip(self.required_features, (float(s) for s in shares), strict=True))

    def save(self, directory: Path) -> Path:
        """Write ``scorer.json``, the feature list and one model file per booster."""
        path = super().save(directory)
        (directory / FEATURES_FILE).write_text(
            json.dumps(list(self.required_features), indent=2) + "\n", encoding="utf-8"
        )
        for index, booster in enumerate(self._model()):
            booster.save_model(str(directory / MODEL_FILE.format(index=index)))
        return path

    @classmethod
    def load(cls, directory: Path, params: dict[str, object]) -> Self:
        """Rebuild a saved model, ready to score."""
        import lightgbm as lgb

        scorer = cls(**params)  # pyright: ignore[reportArgumentType]
        columns: object = json.loads((directory / FEATURES_FILE).read_text(encoding="utf-8"))
        if not isinstance(columns, list) or not all(isinstance(c, str) for c in columns):
            raise ValueError(f"{FEATURES_FILE} must list feature names")
        boosters: list[object] = []
        for index in range(scorer.n_seeds):
            booster = lgb.Booster(model_file=str(directory / MODEL_FILE.format(index=index)))
            if booster.num_feature() != len(columns):
                raise ValueError(f"{MODEL_FILE.format(index=index)} doesn't match the feature list")
            boosters.append(booster)
        scorer._boosters = boosters
        scorer.required_features = tuple(columns)
        return scorer

    def _model(self) -> "list[lgb.Booster]":
        if not self._boosters:
            raise ScorerError(f"{self.name} isn't trained yet")
        return self._boosters  # pyright: ignore[reportReturnType]
