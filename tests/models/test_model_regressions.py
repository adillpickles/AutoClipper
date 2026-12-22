"""Regression tests for scoring: broken model files, bad parameters and unusable model output."""

import json
import math
from pathlib import Path

import polars as pl
import pytest
from typer.testing import CliRunner

from autoclipper import analyze as analyze_module
from autoclipper.cli import app
from autoclipper.export.captions import Word
from autoclipper.features.audio import FEATURE_COLUMNS as AUDIO_FEATURE_COLUMNS
from autoclipper.features.chat import FEATURE_COLUMNS as CHAT_FEATURE_COLUMNS
from autoclipper.features.transcript_cache import slice_words_for_interval
from autoclipper.models.app_model import AppModel
from autoclipper.models.base import ScorerError, load_scorer
from autoclipper.models.trained import LightGBMScorer, LogisticRegressionScorer
from autoclipper.synthetic import generate_dataset

LEXICON_PATH = Path(__file__).parents[2] / "configs" / "lexicon.yaml"


@pytest.fixture(scope="module")
def synthetic_vod(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, str, float]:
    root = tmp_path_factory.mktemp("synthetic") / "data"
    generate_dataset(root, seed=1)
    vods = pl.read_parquet(root / "processed" / "vods.parquet")
    video_id = str(vods["video_id"][0])
    duration_s = float(vods.filter(pl.col("video_id") == video_id)["duration_s"][0])
    return root, video_id, duration_s


def _write_model_folder(directory: Path, name: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "scorer.json").write_text(
        json.dumps({"kind": "trained_model", "name": name, "params": {}}), encoding="utf-8"
    )
    (directory / "features.json").write_text(json.dumps(["chat_a"]), encoding="utf-8")


def test_corrupt_lightgbm_artifact_raises_scorer_error(tmp_path: Path) -> None:
    directory = tmp_path / "lightgbm-run"
    _write_model_folder(directory, "lightgbm")
    (directory / "model.txt").write_text("not a LightGBM model", encoding="utf-8")

    with pytest.raises(ScorerError):
        load_scorer(directory)


def test_malformed_logreg_artifact_raises_scorer_error(tmp_path: Path) -> None:
    directory = tmp_path / "logreg-run"
    _write_model_folder(directory, "logreg")
    (directory / "weights.json").write_text(
        json.dumps({"mean": [0.0], "scale": [1.0]}), encoding="utf-8"
    )

    with pytest.raises(ScorerError):
        load_scorer(directory)


def test_boundary_word_is_not_duplicated_in_adjacent_intervals() -> None:
    word = Word("boundary", 19.9, 20.1)  # midpoint 20.0

    left = slice_words_for_interval([word], 10.0, 20.0, clip_relative=False)
    right = slice_words_for_interval([word], 20.0, 30.0, clip_relative=False)

    assert len(left) + len(right) == 1


def test_scorer_parameters_reject_infinite_values() -> None:
    with pytest.raises(ValueError, match="must be a number"):
        LogisticRegressionScorer(c=math.inf)
    with pytest.raises(ValueError, match="must be a number"):
        LightGBMScorer(learning_rate=math.inf)


def test_try_app_model_falls_back_when_scorer_output_cannot_be_joined() -> None:
    windows = pl.DataFrame({"window_id": ["v:w0"], "start_s": [0.0], "end_s": [10.0]})
    chat = pl.DataFrame(
        {"window_id": ["v:w0"], **{column: [0.0] for column in CHAT_FEATURE_COLUMNS}}
    )
    audio = pl.DataFrame(
        {"window_id": ["v:w0"], **{column: [0.0] for column in AUDIO_FEATURE_COLUMNS}}
    )

    class _BadScorer:
        name = "bad"
        kind = "trained_model"
        required_features: tuple[str, ...] = ()

        def score(self, features: pl.DataFrame) -> pl.DataFrame:
            return pl.DataFrame({"score": [0.5]})  # missing window_id

    model = AppModel(
        scorer=_BadScorer(),  # pyright: ignore[reportArgumentType]
        name="bad",
        model_id="bad-v1",
        ranking_rules=False,
        display_low_quantile=None,
    )

    used, scores, fallback = analyze_module._try_app_model(  # pyright: ignore[reportPrivateUsage]
        lambda: model, windows, chat, audio
    )

    assert used is None
    assert scores is None
    assert fallback is not None
    assert fallback[0] == "unexpected_error"


def test_explicit_chat_loudness_scorer_does_not_apply_the_ranking_rules(
    synthetic_vod: tuple[Path, str, float],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root, video_id, _ = synthetic_vod
    artifacts = tmp_path / "artifacts"
    monkeypatch.setenv("AUTOCLIPPER_DATA_DIR", str(root))
    monkeypatch.setenv("AUTOCLIPPER_ARTIFACTS_DIR", str(artifacts))
    monkeypatch.setenv("AUTOCLIPPER_CHAT_HASH_SALT", "test-salt")
    monkeypatch.setenv("AUTOCLIPPER_MODEL_DOWNLOAD", "false")

    result = CliRunner().invoke(
        app,
        ["analyze", video_id, "--lexicon", str(LEXICON_PATH), "--scorer", "chat_loudness"],
    )

    assert result.exit_code == 0, result.output
    saved = json.loads((artifacts / "analysis" / f"{video_id}.json").read_text(encoding="utf-8"))
    assert saved["window_scores"]["rules_applied"] is False
