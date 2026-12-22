"""Direct unit tests for seeded leave-one-streamer-out folds (docs/data/labeling.md § 8)."""

from typing import cast

import pytest

from autoclipper.labels.splits import Fold, make_folds, split_for, validate_version


@pytest.mark.parametrize(
    "version",
    ["a", "v1", "V1.2", "dataset-2026.01", "a" * 100, "com", "com10", "lpt"],
)
def test_portable_versions_are_accepted(version: str) -> None:
    assert validate_version(version) is None


@pytest.mark.parametrize(
    "version",
    ["a" * 101, ".hidden", "-dash", "_under", "v1 ", "v\u00e9", "com9", "LPT0.log", "prn.x"],
)
def test_non_portable_versions_are_rejected(version: str) -> None:
    with pytest.raises(ValueError, match="portable"):
        validate_version(version)


def test_make_folds_rotation_adjacency_and_sizes_with_seed_zero() -> None:
    ids = ["b0", "b1", "b2", "b3", "b4"]
    # Sorted IDs shuffled by random.Random(0) give ["b2", "b1", "b0", "b4", "b3"].
    # Fold i tests order[i] and validates on order[(i + 1) % 5]; train is the remaining
    # three IDs, sorted.
    order = ["b2", "b1", "b0", "b4", "b3"]
    folds = make_folds(ids, seed=0)

    assert len(folds) == 5
    for i, fold in enumerate(folds):
        assert fold["test"] == [order[i]]
        assert fold["val"] == [order[(i + 1) % 5]]
        assert fold["train"] == sorted(set(ids) - {order[i], order[(i + 1) % 5]})
        assert (len(fold["train"]), len(fold["val"]), len(fold["test"])) == (3, 1, 1)
        assert fold["val"] == folds[(i + 1) % 5]["test"]


def test_make_folds_does_not_mutate_the_input_list() -> None:
    ids = ["b4", "b0", "b3", "b1", "b2"]
    before = list(ids)

    make_folds(ids, seed=42)

    assert ids == before


def test_make_folds_rejects_non_string_ids() -> None:
    ids = cast(list[str], ["b0", "b1", "b2", "b3", 7])

    with pytest.raises(ValueError, match="non-empty strings"):
        make_folds(ids, seed=0)


def test_split_for_finds_train_validation_and_test_roles() -> None:
    fold: Fold = {"test": ["t"], "val": ["v"], "train": ["a", "b"]}

    assert split_for("t", fold) == "test"
    assert split_for("v", fold) == "val"
    assert split_for("a", fold) == "train"
    assert split_for("b", fold) == "train"


def test_split_for_empty_fold_raises() -> None:
    with pytest.raises(ValueError, match="no split for broadcaster x"):
        split_for("x", {})
