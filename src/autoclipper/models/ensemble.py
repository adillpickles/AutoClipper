"""An ensemble of saved trained runs that scores with the mean of their log-odds (#47).

The app's first model, ``lightgbm-v1``, was untuned LightGBM trained with five seeds (exp-007,
exp-008): one seed's top clips swing with the seed, and averaging the five models' window scores
steadies them. The ensemble is a `Scorer` like any other, so analysis, evaluation and
``autoclipper analyze --model`` treat it as one model.

A saved ensemble is a folder holding ``scorer.json`` (``params.members``: the member folders,
relative to it) and one saved run per member, each loadable with `load_scorer`:

```text
lightgbm-v1/
  scorer.json          {"kind": "trained_model", "name": "ensemble", "params": {"members": [...]}}
  members/seed0/       scorer.json, features.json, model.txt, ...
  members/seed1/
  ...
```

Every member must read the same feature columns in the same order, so the ensemble requires
exactly what one member does. Scores are the plain mean of the members' raw margins (log-odds),
on the same unbounded scale as a single model.
"""

from pathlib import Path, PurePosixPath
from typing import ClassVar, Self

import numpy as np
import polars as pl

from autoclipper.models.base import Scorer, ScorerError, ScorerKind, load_scorer, register_scorer


@register_scorer
class EnsembleScorer(Scorer):
    """The mean of several saved trained scorers' window scores.

    Args:
        members: The member folders, relative to the ensemble's folder (POSIX separators).
    """

    name: ClassVar[str] = "ensemble"
    kind: ClassVar[ScorerKind] = "trained_model"

    def __init__(self, members: list[str]) -> None:
        if not members:
            raise ValueError("an ensemble needs at least one member")
        for member in members:
            path = PurePosixPath(member)
            if path.is_absolute() or ".." in path.parts or not path.parts:
                raise ValueError(f"member {member!r} must be a folder inside the ensemble")
        if len(set(members)) != len(members):
            raise ValueError("ensemble members must be distinct")
        self.members = list(members)
        self._scorers: list[Scorer] = []

    @classmethod
    def of(cls, scorers: list[Scorer], members: list[str]) -> Self:
        """An ensemble of already loaded scorers (`members` names their folders for saving)."""
        ensemble = cls(members)
        ensemble._attach(scorers)
        return ensemble

    def params(self) -> dict[str, object]:
        """The member folders."""
        return {"members": list(self.members)}

    @classmethod
    def load(cls, directory: Path, params: dict[str, object]) -> Self:
        """Load every member from its folder under `directory`.

        Raises:
            ScorerError: A member can't be loaded, isn't a trained model, or reads other
                feature columns than the first member.
        """
        ensemble = cls(**params)  # pyright: ignore[reportArgumentType]
        ensemble._attach([load_scorer(directory / member) for member in ensemble.members])
        return ensemble

    def _attach(self, scorers: list[Scorer]) -> None:
        if len(scorers) != len(self.members):
            raise ScorerError("an ensemble needs one scorer per member")
        for scorer in scorers:
            if scorer.kind != "trained_model" or isinstance(scorer, EnsembleScorer):
                raise ScorerError(f"ensemble member {scorer.name!r} isn't a trained model")
            if scorer.required_features != scorers[0].required_features:
                raise ScorerError("ensemble members must read the same feature columns")
        self._scorers = list(scorers)
        self.required_features = scorers[0].required_features

    def score(self, features: pl.DataFrame) -> pl.DataFrame:
        """The members' mean log-odds for every row, in row order."""
        if not self._scorers:
            raise ScorerError("the ensemble has no loaded members")
        self._require(features)
        margins = np.mean(
            [scorer.score(features)["score"].to_numpy() for scorer in self._scorers], axis=0
        )
        if not np.isfinite(margins).all():
            raise ScorerError(f"{self.name}: a score isn't finite")
        return pl.DataFrame(
            {"window_id": features["window_id"], "score": margins},
            schema={"window_id": pl.String, "score": pl.Float64},
        )
