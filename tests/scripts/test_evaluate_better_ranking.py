"""The exp-012 script: what is hidden from the ranking, and the written rules."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import evaluate_better_ranking as ebr
import polars as pl
import pytest
import yaml

from autoclipper.models.app_model import APP_MODEL_ID
from autoclipper.models.clip_boost import ClipBoost

ROOT = Path(__file__).resolve().parents[2]
EXPERIMENT = ROOT / "experiments/exp-012-better-ranking"
CONFIG: dict[str, Any] = yaml.safe_load((EXPERIMENT / "config.yaml").read_text(encoding="utf-8"))
START = datetime(2026, 11, 1, tzinfo=UTC)


def _clip_tables(n: int = 400) -> dict[str, pl.DataFrame]:
    clips = pl.DataFrame(
        {
            "clip_id": [f"c{i}" for i in range(n)],
            "video_id": ["v"] * n,
            "broadcaster_id": ["b"] * n,
            "creator_hash": [f"p{i}" for i in range(n)],
            # Clip i shows the moment at 60 s and was made i minutes after it.
            "created_at": [START + timedelta(seconds=60 + 60 * i) for i in range(n)],
            "vod_offset_s": [60.0] * n,
            "duration_s": [30.0] * n,
            "view_count": [10 + i for i in range(n)],
        }
    )
    vods = pl.DataFrame({"video_id": ["v"], "created_at": [START]})
    return {"clips": clips, "vods": vods}


def test_quiet_chat_keeps_whole_chatters_and_smaller_shares_are_nested() -> None:
    messages = pl.DataFrame(
        {
            "user_hash": [f"u{i % 500}" for i in range(2000)],
            "text": [str(i) for i in range(2000)],
        }
    )
    assert ebr.thin_chat(messages, 100).equals(messages)
    fifth, twentieth = ebr.thin_chat(messages, 20), ebr.thin_chat(messages, 5)
    users = set(fifth["user_hash"])
    assert 60 < len(users) < 140
    assert fifth.height == 4 * len(users)  # every message of a kept chatter
    assert set(twentieth["user_hash"]) < users
    assert ebr.thin_chat(messages, 0).is_empty()


def test_the_first_hours_test_hides_later_clips_and_every_view_count() -> None:
    tables = _clip_tables()
    test = next(t for t in ebr.clip_tests(tables, CONFIG) if t["name"] == "first_1h")
    assert test["seen"]["clip_id"].to_list() == [f"c{i}" for i in range(61)]
    assert test["seen"]["view_count"].sum() == 0
    assert test["judged"].equals(tables["clips"])


@pytest.mark.parametrize("percent", [50, 20, 5])
def test_a_share_of_the_clips_is_never_judged_on_the_clips_it_saw(percent: int) -> None:
    tables = _clip_tables()
    tests = [t for t in ebr.clip_tests(tables, CONFIG) if t["name"] == f"share_{percent}"]
    assert len(tests) == len(CONFIG["share_seeds"])
    for test in tests:
        seen, judged = set(test["seen"]["clip_id"]), set(test["judged"]["clip_id"])
        assert not seen & judged
        assert seen | judged == set(tables["clips"]["clip_id"])
        assert abs(len(seen) / 400 - percent / 100) < 0.1


def test_better_needs_a_clear_gain_on_more_streamers_than_not() -> None:
    def frame(values: list[float]) -> pl.DataFrame:
        return pl.DataFrame(
            {"broadcaster_id": [str(i) for i in range(len(values))], ebr.HEADLINE: values}
        )

    zero = frame([0.0] * 6)
    assert ebr.wins(ebr.compare(frame([0.2, 0.1, 0.3, 0.2, 0.0, 0.1]), zero))
    # One streamer carries the whole gain.
    assert not ebr.wins(ebr.compare(frame([0.9, 0.0, 0.0, 0.0, 0.0, 0.0]), zero))
    assert not ebr.wins(ebr.compare(zero, zero))


def _model(full: float, thin: float, guard: float = 0.3) -> dict[str, Any]:
    level = {m: {"mean": guard} for m in ebr.METRICS}
    return {
        str(v): {**level, ebr.HEADLINE: {"mean": full if v == 100 else thin}} for v in ebr.LEVELS
    }


def _choose(models: dict[str, Any], boosts: dict[str, tuple[float, float]]) -> dict[str, Any]:
    """`boosts` maps a strength to its mean over the tests and its worst gain."""
    rows = {name: {ebr.HEADLINE: {"mean": mean}} for name, (mean, _) in boosts.items()}
    clips = {
        "all": {
            name: {**row, "gain": {ebr.HEADLINE: {"mean": boosts[name][1]}}}
            for name, row in rows.items()
        }
    }
    weak = dict.fromkeys(CONFIG["model_order"], _model(0.0, 0.0))
    return ebr.choose(clips, {"rules": _model(0.3, 0.2), **weak, **models}, CONFIG)


def test_the_simplest_choice_within_the_margin_wins() -> None:
    boosts = dict.fromkeys(["none", *CONFIG["boosts"]], (0.3, 0.0))
    boosts |= {"people_1": (0.395, 0.0), "both_1": (0.40, 0.0), "both_2": (0.5, -0.02)}
    picks = _choose(
        {
            "lgb": _model(0.45, 0.1),  # best but falls apart on quiet chat
            "ranker": _model(0.385, 0.2),
            "react": _model(0.40, 0.2),
            "react_rules": _model(0.50, 0.2, guard=0.2),  # worse on both guards
        },
        boosts,
    )
    assert picks["boost"] == "people_1"
    assert picks["models_within_guards"] == ["ranker", "react"]
    assert picks["model"] == "ranker"


def test_no_model_is_picked_when_none_passes_the_guards() -> None:
    boosts = dict.fromkeys(["none", *CONFIG["boosts"]], (0.3, 0.0))
    picks = _choose({}, boosts)
    assert picks["model"] is None
    assert picks["boost"] == "none"


def test_the_sealed_streamers_are_scored_once(tmp_path: Path) -> None:
    (tmp_path / "blind-ran.json").write_text(json.dumps({}), encoding="utf-8")
    with pytest.raises(SystemExit, match="already scored"):
        ebr.blind(tmp_path, tmp_path, CONFIG, {"model": None, "boost": "none"}, tmp_path)


def test_the_app_uses_the_strength_the_experiment_chose() -> None:
    assert ClipBoost() == ClipBoost(**CONFIG["boosts"]["people_2"])


def test_the_app_ranks_with_the_model_that_beat_the_rules() -> None:
    metrics = json.loads((EXPERIMENT / "metrics.json").read_text(encoding="utf-8"))
    sealed = metrics["blind"]["models"]
    assert metrics["choose"]["model"] == "react"
    assert ebr.wins(sealed["pick"]["100"]["gain"][ebr.HEADLINE])
    assert not ebr.wins(sealed["shipped_model"]["100"]["gain"][ebr.HEADLINE])
    assert APP_MODEL_ID == "view-ranker-v1"
