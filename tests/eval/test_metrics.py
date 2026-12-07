"""Hand-worked examples for the top-10 metrics and the bootstrap (docs/ml/evaluation.md § 3)."""

import math

import pytest

from autoclipper.eval.bootstrap import bootstrap_mean
from autoclipper.eval.metrics import (
    Candidate,
    Moment,
    hit_rate_at_k,
    match_candidates,
    moment_strengths,
    ndcg_at_k,
    rank_candidates,
    strict_top_clip_recall_at_k,
    top_clip_moments,
    top_clip_recall_at_k,
    top_clip_targets,
)


def c(cid: str, start: float, end: float, score: float) -> Candidate:
    return Candidate(cid, start, end, score)


def m(mid: str, start: float, end: float) -> Moment:
    return Moment(mid, start, end)


@pytest.mark.parametrize(
    ("candidate", "matches"),
    [
        ((100.0, 130.0), True),  # overlaps the moment
        ((60.0, 85.1), True),  # ends 14.9 s before the moment: within ±15 s
        ((60.0, 85.0), False),  # ends exactly 15 s before: the widened edges only touch
        ((214.9, 240.0), True),  # starts 14.9 s after the moment's end
        ((215.0, 240.0), False),  # starts exactly 15 s after
    ],
)
def test_matching_tolerance_is_15_seconds_on_each_side(
    candidate: tuple[float, float], matches: bool
) -> None:
    moments = [m("v:m0", 100.0, 200.0)]

    result = match_candidates([c("a", *candidate, 1.0)], moments)

    assert (result == {"a": "v:m0"}) is matches


def test_a_moment_is_matched_at_most_once_by_the_higher_scored_candidate() -> None:
    moments = [m("v:m0", 100.0, 130.0)]
    candidates = [c("low", 100.0, 130.0, 0.2), c("high", 105.0, 125.0, 0.9)]

    assert match_candidates(candidates, moments) == {"high": "v:m0"}
    assert hit_rate_at_k(candidates, moments) == 0.5


def test_a_candidate_claims_the_moment_it_overlaps_most() -> None:
    # The candidate touches both moments' widened spans; it overlaps m1 more.
    moments = [m("v:m0", 0.0, 30.0), m("v:m1", 60.0, 120.0)]
    candidates = [c("a", 40.0, 80.0, 1.0), c("b", 0.0, 20.0, 0.5)]

    assert match_candidates(candidates, moments) == {"a": "v:m1", "b": "v:m0"}


def test_equal_overlaps_go_to_the_earlier_moment() -> None:
    moments = [m("v:m1", 60.0, 70.0), m("v:m0", 20.0, 30.0)]

    # [40, 50) overlaps both widened spans ([5, 45) and [45, 85)) by 5 s.
    assert match_candidates([c("a", 40.0, 50.0, 1.0)], moments) == {"a": "v:m0"}


def test_score_ties_rank_the_earlier_start_then_the_smaller_id_first() -> None:
    candidates = [c("b", 50.0, 60.0, 1.0), c("a", 50.0, 60.0, 1.0), c("z", 10.0, 20.0, 1.0)]

    assert [x.candidate_id for x in rank_candidates(candidates)] == ["z", "a", "b"]


def test_hit_rate_uses_only_the_top_10_by_score() -> None:
    moments = [m(f"v:m{i}", 1000.0 * i, 1000.0 * i + 30) for i in range(11)]
    # 10 misses with high scores, then a hit ranked 11th.
    candidates = [c(f"miss{i}", 500.0 + 1000 * i, 520.0 + 1000 * i, 10.0 - i) for i in range(10)]
    candidates.append(c("hit", 0.0, 30.0, 0.1))

    assert hit_rate_at_k(candidates, moments) == 0.0
    assert hit_rate_at_k(candidates[-1:] + candidates[:3], moments) == 0.25


def test_fewer_than_10_candidates_divide_by_what_was_returned() -> None:
    moments = [m("v:m0", 0.0, 30.0)]

    assert hit_rate_at_k([c("a", 0.0, 30.0, 1.0), c("b", 900.0, 930.0, 0.5)], moments) == 0.5


def test_no_candidates_score_zero_and_no_moments_are_excluded() -> None:
    assert hit_rate_at_k([], [m("v:m0", 0.0, 30.0)]) == 0.0
    assert hit_rate_at_k([c("a", 0.0, 30.0, 1.0)], []) is None


def test_top_clip_moments_hold_the_5_most_viewed_clips() -> None:
    members = {"m0": ["a", "b"], "m1": ["c"], "m2": ["d"], "m3": ["e", "f"], "m4": ["g"]}
    views = {"a": 100, "b": 90, "c": 5, "d": 80, "e": 70, "f": 60, "g": 75, "x": 999}

    # Top 5 clips: x, a, b, d, g. "x" has no VOD offset (in no moment): it holds no moment and
    # is not replaced by the 6th clip (e), so m3 is not a top-clip moment.
    assert top_clip_moments(members, views) == {"m0", "m2", "m4"}


def test_top_clip_view_ties_go_to_the_smaller_clip_id() -> None:
    members = {"m0": ["a"], "m1": ["b"]}

    assert top_clip_moments(members, {"b": 10, "a": 10}, n_clips=1) == {"m0"}


def test_overlap_is_measured_against_the_widened_moment() -> None:
    # Raw overlap favours A (10 s vs 9 s); with ±15 s, A spans [-15, 25) and B [30, 69), so the
    # candidate [0, 100) overlaps A by 25 s and B by 39 s and claims B.
    moments = [m("A", 0.0, 10.0), m("B", 45.0, 54.0)]

    assert match_candidates([c("c", 0.0, 100.0, 1.0)], moments) == {"c": "B"}


def test_top_clip_recall_counts_matched_top_moments() -> None:
    moments = [m("m0", 0.0, 30.0), m("m1", 100.0, 130.0), m("m2", 500.0, 530.0)]
    candidates = [c("a", 0.0, 30.0, 1.0), c("b", 505.0, 520.0, 0.5)]

    assert top_clip_recall_at_k(candidates, moments, {"m0", "m1"}) == 0.5
    assert top_clip_recall_at_k(candidates, moments, set()) is None


def test_moment_strength_is_its_most_viewed_clip() -> None:
    members = {"m0": ["a", "b"], "m1": ["c"], "m2": ["unlisted"]}

    assert moment_strengths(members, {"a": 10, "b": 40, "c": 5}) == {
        "m0": 40.0,
        "m1": 5.0,
        "m2": 0.0,
    }


def test_ndcg_by_hand() -> None:
    moments = [m("m0", 0.0, 30.0), m("m1", 100.0, 130.0), m("m2", 500.0, 530.0)]
    strengths = {"m0": 1.0, "m1": 4.0, "m2": 2.0}
    # Ranked: a (m0, gain 1), miss, b (m2, gain 2).
    candidates = [
        c("a", 0.0, 30.0, 3.0),
        c("miss", 900.0, 930.0, 2.0),
        c("b", 500.0, 530.0, 1.0),
    ]
    dcg = 1.0 / math.log2(2) + 2.0 / math.log2(4)
    ideal = 4.0 / math.log2(2) + 2.0 / math.log2(3) + 1.0 / math.log2(4)

    assert ndcg_at_k(candidates, moments, strengths) == pytest.approx(dcg / ideal)


def test_ndcg_is_one_for_the_ideal_order_and_lower_when_reversed() -> None:
    moments = [m("m0", 0.0, 30.0), m("m1", 100.0, 130.0)]
    strengths = {"m0": 1.0, "m1": 9.0}
    best_first = [c("a", 100.0, 130.0, 2.0), c("b", 0.0, 30.0, 1.0)]
    worst_first = [c("a", 100.0, 130.0, 1.0), c("b", 0.0, 30.0, 2.0)]

    assert ndcg_at_k(best_first, moments, strengths) == pytest.approx(1.0)
    reversed_ndcg = ndcg_at_k(worst_first, moments, strengths)
    assert reversed_ndcg is not None
    assert reversed_ndcg < 1.0
    # Scaling every strength by one number (the channel's median views) changes nothing.
    scaled = {k: v / 7.0 for k, v in strengths.items()}
    assert ndcg_at_k(worst_first, moments, scaled) == pytest.approx(
        ndcg_at_k(worst_first, moments, strengths)
    )


def test_ndcg_counts_only_the_top_k_and_each_moment_once() -> None:
    moments = [m("m0", 0.0, 30.0), m("m1", 100.0, 130.0)]
    strengths = {"m0": 1.0, "m1": 1.0}
    # Both candidates sit on m0: the second can't claim it again, and m1 is ranked past k=1.
    candidates = [c("a", 0.0, 30.0, 3.0), c("b", 5.0, 25.0, 2.0), c("c", 100.0, 130.0, 1.0)]

    assert ndcg_at_k(candidates, moments, strengths, k=2) == pytest.approx(
        1.0 / (1.0 + 1.0 / math.log2(3))
    )
    assert ndcg_at_k(candidates, moments, strengths, k=1) == pytest.approx(1.0)


def test_ndcg_without_strength_is_none_and_bad_strength_fails() -> None:
    moments = [m("m0", 0.0, 30.0)]

    assert ndcg_at_k([c("a", 0.0, 30.0, 1.0)], moments, {"m0": 0.0}) is None
    assert ndcg_at_k([c("a", 0.0, 30.0, 1.0)], [], {}) is None
    assert ndcg_at_k([], moments, {"m0": 3.0}) == 0.0
    with pytest.raises(ValueError, match="finite"):
        ndcg_at_k([], moments, {"m0": -1.0})


def test_bootstrap_is_deterministic_and_brackets_the_mean() -> None:
    values = [0.0, 0.1, 0.5, 0.9, 1.0, 0.4]

    first = bootstrap_mean(values, seed=7)
    second = bootstrap_mean(values, seed=7)
    other = bootstrap_mean(values, seed=8)

    assert first == second
    assert first is not None
    assert other is not None
    assert first.mean == pytest.approx(sum(values) / len(values))
    assert 0.0 <= first.low < first.mean < first.high <= 1.0
    assert (first.low, first.high) != (other.low, other.high)


def test_bootstrap_interval_of_two_vods_by_hand() -> None:
    # Resampling two VODs with values 0 and 1 gives means 0, 0.5 or 1 with probabilities 1/4,
    # 1/2, 1/4, so the 2.5th and 97.5th percentiles of 1,000 resamples are 0 and 1.
    interval = bootstrap_mean([0.0, 1.0], seed=0)

    assert interval is not None
    assert (interval.mean, interval.low, interval.high) == (0.5, 0.0, 1.0)


def test_bootstrap_of_one_vod_is_a_point_and_of_none_is_none() -> None:
    interval = bootstrap_mean([0.3], seed=0)

    assert interval is not None
    assert (interval.mean, interval.low, interval.high) == pytest.approx((0.3, 0.3, 0.3))
    assert bootstrap_mean([], seed=0) is None


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [({"n_resamples": 0}, "n_resamples"), ({"confidence": 1.0}, "confidence")],
)
def test_bootstrap_rejects_bad_settings(kwargs: dict[str, float], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        bootstrap_mean([0.5], seed=0, **kwargs)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="finite"):
        bootstrap_mean([float("nan")], seed=0)


def test_strict_targets_are_the_top_clips_own_intervals() -> None:
    clip_ids = {"m0": ["a", "b"], "m1": ["c"], "m2": ["d", "e"]}
    views = {"a": 50, "b": 90, "c": 80, "d": 5, "e": 70, "lost": 99, "f": 1}
    intervals = {c: (10.0 * i, 10.0 * i + 30.0) for i, c in enumerate("abcdef")}

    # Top 5 by views: lost (in no moment), b, c, e, a. Moment m0 holds b and a: one target, b's.
    assert top_clip_targets(clip_ids, views, intervals) == [
        intervals["b"],
        intervals["c"],
        intervals["e"],
    ]
    assert top_clip_targets(clip_ids, views, intervals, n_clips=2) == [intervals["b"]]
    assert top_clip_targets(clip_ids, views, {}) == []


def test_strict_recall_needs_a_pick_near_the_clip_itself() -> None:
    targets = [(100.0, 130.0), (500.0, 530.0)]

    def picks(*starts: float) -> list[Candidate]:
        return [Candidate(f"c{i}", s, s + 30.0, 10.0 - i) for i, s in enumerate(starts)]

    assert strict_top_clip_recall_at_k(picks(140.0), targets) == 0.5  # within 15 s of the first
    assert strict_top_clip_recall_at_k(picks(145.0), targets) == 0.0  # 15 s away: no overlap
    assert strict_top_clip_recall_at_k(picks(55.0, 515.0), targets) == 0.5
    assert strict_top_clip_recall_at_k(picks(70.5, 515.0), targets) == 1.0
    assert strict_top_clip_recall_at_k(picks(), targets) == 0.0
    assert strict_top_clip_recall_at_k(picks(100.0), []) is None


def test_strict_recall_counts_only_the_top_k_and_is_not_one_to_one() -> None:
    near_both = [Candidate("c", 100.0, 140.0, 1.0)]
    assert strict_top_clip_recall_at_k(near_both, [(90.0, 110.0), (130.0, 160.0)]) == 1.0

    ranked = [Candidate(f"c{i}", 1000.0 + 100 * i, 1030.0 + 100 * i, 20.0 - i) for i in range(10)]
    late = Candidate("late", 100.0, 130.0, 0.5)
    assert strict_top_clip_recall_at_k([*ranked, late], [(100.0, 130.0)]) == 0.0
    assert strict_top_clip_recall_at_k([*ranked, late], [(100.0, 130.0)], k=11) == 1.0
