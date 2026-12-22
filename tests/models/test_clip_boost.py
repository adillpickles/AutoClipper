"""Viewer clips raise the moments people clipped, and nothing else (exp-012)."""

from collections.abc import Sequence

import polars as pl
import pytest

from autoclipper.models.clip_boost import ClipBoost, apply_clip_boost, clip_signal

BOOST = ClipBoost(weight=1.0, views_share=0.5)


def _scores(values: list[float]) -> pl.DataFrame:
    return pl.DataFrame(
        {
            "window_id": [f"v:{i}" for i in range(len(values))],
            "start_s": [10.0 * i for i in range(len(values))],
            "end_s": [10.0 * (i + 1) for i in range(len(values))],
            "score": values,
        }
    )


def _clips(rows: Sequence[tuple[str | None, float | None, int]]) -> pl.DataFrame:
    """``(creator, end offset, views)`` of 10-second clips."""
    return pl.DataFrame(
        [(f"clip{i}", who, end, 10.0, views) for i, (who, end, views) in enumerate(rows)],
        schema={
            "clip_id": pl.String,
            "creator_hash": pl.String,
            "vod_offset_s": pl.Float64,
            "duration_s": pl.Float64,
            "view_count": pl.Int64,
        },
        orient="row",
    )


def test_no_clips_leave_every_score_exactly_as_it_was() -> None:
    scores = _scores([0.1, 3.7, -2.0])
    assert apply_clip_boost(scores, _clips([]), BOOST).equals(scores)
    # A clip Twitch gives no position for can't raise anything either.
    assert apply_clip_boost(scores, _clips([("a", None, 900)]), BOOST).equals(scores)


def test_only_the_clipped_windows_rise() -> None:
    scores = _scores([0.0, 1.0, 5.0, 1.0, 0.0])
    # The clip ends at 40 s and is 10 s long: it covers the fourth window and touches no other.
    boosted = apply_clip_boost(scores, _clips([("a", 40.0, 50)]), BOOST)["score"].to_list()
    assert boosted[3] > 1.0
    assert [boosted[i] for i in (0, 1, 2, 4)] == [0.0, 1.0, 5.0, 0.0]


def test_one_clip_with_three_views_is_not_proof() -> None:
    # The only clip of the VOD: it still can't pass a clearly better moment.
    scores = _scores([0.0] * 18 + [2.0, 6.0])
    lone = apply_clip_boost(scores, _clips([("a", 10.0, 3)]), BOOST)["score"].to_list()
    crowd = apply_clip_boost(scores, _clips([(f"p{i}", 10.0, 400) for i in range(30)]), BOOST)[
        "score"
    ].to_list()
    assert 0.0 < lone[0] < 0.15 * 6.0
    assert crowd[0] > 0.7 * (6.0 - 2.0)


def test_a_lone_clipper_lifts_a_moment_a_third_of_the_way_to_the_best_one() -> None:
    scores = _scores([0.0] * 19 + [6.0])
    lone = apply_clip_boost(scores, _clips([("a", 10.0, 5000)]))["score"]
    assert lone[0] == pytest.approx(2.0)
    assert lone[19] == 6.0


def test_one_person_clipping_ten_times_counts_as_one_person() -> None:
    windows = _scores([0.0, 0.0])
    people = ClipBoost(views_share=0.0)
    same = clip_signal(windows, _clips([("a", 10.0, 1)] * 10), people)
    alone = clip_signal(windows, _clips([("a", 10.0, 1)]), people)
    ten = clip_signal(windows, _clips([(f"p{i}", 10.0, 1) for i in range(10)]), people)
    assert same[0] == pytest.approx(alone[0])
    assert ten[0] > 3 * same[0]
    # Clips whose creator is unknown are separate people.
    unknown = clip_signal(windows, _clips([(None, 10.0, 1)] * 10), people)
    assert unknown[0] == pytest.approx(ten[0])


def test_the_most_clipped_moment_of_a_busy_stream_stands_out() -> None:
    windows = _scores([0.0, 0.0, 0.0])
    clips = _clips(
        [(f"a{i}", 10.0, 10) for i in range(20)] + [(f"b{i}", 20.0, 10) for i in range(100)]
    )
    some, most, none = clip_signal(windows, clips, BOOST)
    assert none == 0.0
    assert some < most <= 1.0


def test_the_boost_follows_the_scorers_own_scale() -> None:
    values = [0.0, 1.0, 2.0, 3.0, 9.0]
    clips = _clips([(f"p{i}", 10.0, 100) for i in range(8)])
    small = apply_clip_boost(_scores(values), clips, BOOST)["score"]
    large = apply_clip_boost(_scores([100 * v for v in values]), clips, BOOST)["score"]
    assert large.to_list() == pytest.approx([100 * v for v in small])


def test_clips_still_rank_when_the_scores_are_flat() -> None:
    boosted = apply_clip_boost(_scores([2.0] * 4), _clips([("a", 20.0, 50)]), BOOST)["score"]
    assert boosted.arg_max() == 1


@pytest.mark.parametrize(
    ("bad", "message"),
    [
        ({"weight": -1.0}, "weight"),
        ({"weight": float("nan")}, "weight"),
        ({"views_share": 1.5}, "views_share"),
        ({"people_half": 0.0}, "people_half"),
    ],
)
def test_bad_settings_are_rejected(bad: dict[str, float], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        ClipBoost(**bad)
