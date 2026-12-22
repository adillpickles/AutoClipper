"""Edge cases of `autoclipper.models.ranking_rules`: validation and feature edges."""

import json
from pathlib import Path

import polars as pl
import pytest

from autoclipper.analysis import Candidate
from autoclipper.models.ranking_rules import (
    RankingRules,
    RankingRulesError,
    RuledScores,
    apply_ranking_rules,
    candidate_flags,
    load_ranking_rules,
    silent_seconds,
)


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"intro_s": float("nan")}, "finite"),
        ({"intro_s": True}, "must be a number"),
        ({"silence_factor": float("inf")}, "finite"),
        ({"answer_rate_quantile": 1.5}, "between 0 and 1"),
    ],
)
def test_ranking_rules_reject_non_finite_bools_and_out_of_range(
    kwargs: dict[str, object], message: str
) -> None:
    with pytest.raises(ValueError, match=message):
        RankingRules(**kwargs)  # pyright: ignore[reportArgumentType]


def test_load_ranking_rules_rejects_bad_yaml_and_versions(tmp_path: Path) -> None:
    path = tmp_path / "ranking.yaml"
    path.write_text("intro_s: [unclosed", encoding="utf-8")
    with pytest.raises(RankingRulesError, match="can't read"):
        load_ranking_rules(path)

    for version in (True, "1", 0, -2):
        path.write_text(json.dumps({"version": version}), encoding="utf-8")
        with pytest.raises(RankingRulesError, match="positive integer"):
            load_ranking_rules(path)


def test_chat_rate_without_greeting_or_answer_columns_adds_no_flags() -> None:
    features = pl.DataFrame(
        {
            "window_id": ["v:0", "v:1"],
            "start_s": [0.0, 10.0],
            "end_s": [10.0, 20.0],
            "chat_msg_rate": [5.0, 5.0],
        }
    )
    scores = features.select("window_id", "start_s", "end_s").with_columns(
        score=pl.Series([5.0, 5.0])
    )

    ruled = apply_ranking_rules(scores, features, duration_s=20.0, rules=RankingRules())

    assert ruled.flags == {}
    assert ruled.scores["score"].to_list() == [5.0, 5.0]


def test_candidate_flags_ignore_a_candidate_outside_every_window() -> None:
    scores = pl.DataFrame({"window_id": ["w0"], "start_s": [0.0], "end_s": [10.0], "score": [1.0]})
    ruled = RuledScores(scores, {"w0": ("stream_start",)}, {"w0": 0.5}, 0.5)
    candidate = Candidate(
        candidate_id="c001",
        rank=1,
        score=1.0,
        start_s=50.0,
        end_s=80.0,
        source="discovered",
        n_viewer_clips=0,
    )

    assert candidate_flags([candidate], ruled) == {}


def test_silent_seconds_handles_missing_features_and_no_muted_column() -> None:
    rules = RankingRules()
    assert silent_seconds(None, rules) == 0.0
    assert silent_seconds(pl.DataFrame({"audio_silence_frac": [1.0]}), rules) == 0.0

    without_muted = pl.DataFrame(
        {
            "start_s": [0.0, 10.0, 20.0],
            "end_s": [10.0, 20.0, 30.0],
            "audio_silence_frac": [1.0, 0.0, None],
        }
    )
    assert silent_seconds(without_muted, rules) == 10.0

    audible = pl.DataFrame({"start_s": [0.0], "end_s": [10.0], "audio_silence_frac": [0.0]})
    assert silent_seconds(audible, rules) == 0.0
