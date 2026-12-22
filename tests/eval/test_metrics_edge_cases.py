"""Direct unit tests for matching and top-k metrics (docs/ml/evaluation.md § 3)."""

import math

import pytest

from autoclipper.eval.metrics import (
    TOL_S,
    TOP_CLIPS,
    TOP_K,
    Candidate,
    Moment,
    hit_rate_at_k,
    match_candidates,
    moment_strengths,
    ndcg_at_k,
    rank_candidates,
    top_clip_moments,
    top_clip_recall_at_k,
)


def cand(cid: str, start: float, end: float, score: float) -> Candidate:
    return Candidate(cid, start, end, score)


def mom(mid: str, start: float, end: float) -> Moment:
    return Moment(mid, start, end)


def test_metric_constants_match_the_evaluation_doc() -> None:
    # evaluation.md § 3: ±15 s tolerance, top 10 candidates, 5 most-viewed clips.
    assert (TOL_S, TOP_K, TOP_CLIPS) == (15.0, 10, 5)


def test_rank_candidates_sorts_negative_and_zero_scores_without_mutating_input() -> None:
    candidates = [
        cand("neg", 0.0, 10.0, -1.0),
        cand("zero", 20.0, 30.0, 0.0),
        cand("low", 10.0, 20.0, -0.5),
    ]
    original = list(candidates)

    ranked = rank_candidates(candidates)

    # Descending score: 0.0 > -0.5 > -1.0.
    assert [c.candidate_id for c in ranked] == ["zero", "low", "neg"]
    assert candidates == original


def test_rank_candidates_breaks_ties_by_string_id_lexicographically() -> None:
    # Same score and start: as strings, "a10" is smaller than "a2".
    candidates = [cand("a2", 5.0, 15.0, 1.0), cand("a10", 5.0, 15.0, 1.0)]

    assert [c.candidate_id for c in rank_candidates(candidates)] == ["a10", "a2"]


def test_match_candidates_with_no_candidates_or_no_moments_returns_empty() -> None:
    assert match_candidates([], [mom("m0", 0.0, 30.0)]) == {}
    assert match_candidates([cand("a", 0.0, 30.0, 1.0)], []) == {}


def test_tied_candidates_are_processed_by_id_so_only_the_first_claims_the_moment() -> None:
    # Same score and start, so rank order is by candidate_id: "a" claims the only moment
    # before "b" is processed, and one-to-one matching leaves "b" unmatched.
    moments = [mom("m0", 0.0, 30.0)]
    candidates = [cand("b", 0.0, 30.0, 1.0), cand("a", 0.0, 30.0, 1.0)]

    assert match_candidates(candidates, moments) == {"a": "m0"}


def test_lower_scored_candidate_takes_the_remaining_matching_moment() -> None:
    # m0 [0,30) widened [-15,45); m1 [60,90) widened [45,105).
    # "high" [10,70) overlaps m0 by 35 s and m1 by 25 s -> claims m0.
    # "low" [0,80) would prefer m0 (45 s vs 35 s) but m0 is claimed -> claims m1.
    moments = [mom("m0", 0.0, 30.0), mom("m1", 60.0, 90.0)]
    candidates = [cand("high", 10.0, 70.0, 2.0), cand("low", 0.0, 80.0, 1.0)]

    assert match_candidates(candidates, moments) == {"high": "m0", "low": "m1"}


def test_zero_tolerance_requires_strict_half_open_overlap() -> None:
    # With tol_s=0 the widened moment is [100,130): matching needs s < 130 and e > 100,
    # so intervals touching at 100 or 130 do not match, while an interior overlap does.
    moments = [mom("m0", 100.0, 130.0)]
    touching_before = [cand("before", 70.0, 100.0, 1.0)]
    touching_after = [cand("after", 130.0, 160.0, 1.0)]
    inside = [cand("inside", 129.5, 140.0, 0.5)]

    assert match_candidates(touching_before, moments, tol_s=0.0) == {}
    assert match_candidates(touching_after, moments, tol_s=0.0) == {}
    assert match_candidates(inside, moments, tol_s=0.0) == {"inside": "m0"}


def test_hit_rate_with_ten_candidates_and_three_matching_candidates() -> None:
    # Moments m0 [100,130), m1 [500,530), m2 [900,930), widened by 15 s each side.
    moments = [mom("m0", 100.0, 130.0), mom("m1", 500.0, 530.0), mom("m2", 900.0, 930.0)]
    candidates = [
        cand("c0", 100.0, 130.0, 10.0),  # matches m0
        cand("c1", 0.0, 20.0, 9.0),  # too far from m0 (widened starts at 85)
        cand("c2", 135.0, 160.0, 8.0),  # overlaps widened m0 [85,145) but m0 is claimed
        cand("c3", 500.0, 530.0, 7.0),  # matches m1
        cand("c4", 115.0, 145.0, 6.0),  # overlaps widened m0 but m0 is claimed
        cand("c5", 200.0, 220.0, 5.0),  # matches nothing
        cand("c6", 900.0, 930.0, 4.0),  # matches m2
        cand("c7", 700.0, 720.0, 3.0),  # matches nothing
        cand("c8", 300.0, 320.0, 2.0),  # matches nothing
        cand("c9", 600.0, 620.0, 1.0),  # matches nothing
    ]

    # Matched candidates are c0, c3, c6: 3 of the top 10 -> 3/10.
    assert hit_rate_at_k(candidates, moments) == pytest.approx(0.3)
    # Top 2 are c0 and c1: 1 of 2 -> 1/2.
    assert hit_rate_at_k(candidates, moments, k=2) == pytest.approx(0.5)
    # Top 4 are c0..c3: c0 and c3 match -> 2/4.
    assert hit_rate_at_k(candidates, moments, k=4) == pytest.approx(0.5)


def test_hit_rate_uses_the_custom_tolerance_boundary() -> None:
    moments = [mom("m0", 100.0, 130.0)]
    # Candidate ends at 90, exactly 10 s before m0. Default tol 15 -> e > 85, hit;
    # tol_s=10 -> e > 90 is false, miss.
    candidates = [cand("a", 80.0, 90.0, 1.0)]

    assert hit_rate_at_k(candidates, moments) == 1.0
    assert hit_rate_at_k(candidates, moments, tol_s=10.0) == 0.0


def test_match_candidates_refuses_duplicate_candidate_ids() -> None:
    moments = [mom("m0", 0.0, 30.0)]
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("a", 5.0, 25.0, 1.0)]

    with pytest.raises(ValueError, match="duplicate candidate_id"):
        match_candidates(candidates, moments)


def test_hit_rate_refuses_duplicate_candidate_ids() -> None:
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0)]
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("a", 100.0, 130.0, 1.0)]

    with pytest.raises(ValueError, match="duplicate candidate_id"):
        hit_rate_at_k(candidates, moments)


def test_top_clip_recall_refuses_duplicate_candidate_ids() -> None:
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0)]
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("a", 100.0, 130.0, 1.0)]

    with pytest.raises(ValueError, match="duplicate candidate_id"):
        top_clip_recall_at_k(candidates, moments, {"m0", "m1"})


def test_top_clip_moments_empty_inputs_and_zero_or_large_n_clips() -> None:
    assert top_clip_moments({}, {}) == set()
    members = {"m0": ["a"]}
    views = {"a": 5, "b": 1}
    # n_clips=0 picks no clips; n_clips above the clip count keeps all clips.
    assert top_clip_moments(members, views, n_clips=0) == set()
    assert top_clip_moments(members, views, n_clips=10) == {"m0"}


def test_top_clip_moments_ties_zero_views_go_to_the_smaller_clip_id() -> None:
    # a and b both have 0 views; the smaller ID "a" wins the single top-clip slot.
    members = {"m0": ["b"], "m1": ["a"]}

    assert top_clip_moments(members, {"a": 0, "b": 0}, n_clips=1) == {"m1"}


def test_top_clip_recall_with_no_candidates_is_zero() -> None:
    moments = [mom("m0", 0.0, 30.0)]

    assert top_clip_recall_at_k([], moments, {"m0"}) == 0.0


def test_top_clip_recall_only_uses_the_top_k_candidates() -> None:
    # Ten misses score 10..1; the only hit on m_top scores 0.1 and ranks 11th.
    moments = [mom("m_top", 0.0, 30.0)]
    misses = [cand(f"x{i}", 1000.0 + 100.0 * i, 1020.0 + 100.0 * i, 10.0 - i) for i in range(10)]
    hit = cand("hit", 0.0, 30.0, 0.1)
    candidates = [*misses, hit]

    # Top 10 excludes the hit: 0 of 1 -> 0.0.
    assert top_clip_recall_at_k(candidates, moments, {"m_top"}) == 0.0
    # k=11 includes the hit: 1 of 1 -> 1.0.
    assert top_clip_recall_at_k(candidates, moments, {"m_top"}, k=11) == 1.0


def test_top_clip_recall_matches_against_all_moments_not_only_top_ones() -> None:
    # m_top [0,30) widened [-15,45); other [60,120) widened [45,135).
    # Candidate [40,100) overlaps m_top by 5 s and other by 55 s -> claims other.
    # The matched set is {"other"}, so recall on {"m_top"} is 0/1.
    moments = [mom("m_top", 0.0, 30.0), mom("other", 60.0, 120.0)]
    candidates = [cand("a", 40.0, 100.0, 1.0)]

    assert top_clip_recall_at_k(candidates, moments, {"m_top"}) == 0.0


def test_top_clip_recall_counts_two_candidates_on_one_moment_once() -> None:
    # Both candidates overlap m0 only; one-to-one matching matches m0 once -> 1/2.
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0)]
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("b", 5.0, 25.0, 1.0)]

    assert top_clip_recall_at_k(candidates, moments, {"m0", "m1"}) == 0.5


def test_top_clip_recall_counts_a_top_id_absent_from_moments_as_unmatched() -> None:
    # Two top IDs; only m0 exists and is matched -> 1/2.
    moments = [mom("m0", 0.0, 30.0)]
    candidates = [cand("a", 0.0, 30.0, 1.0)]

    assert top_clip_recall_at_k(candidates, moments, {"m0", "ghost"}) == 0.5


def test_moment_strengths_with_empty_maps_and_unlisted_clips() -> None:
    assert moment_strengths({}, {}) == {}
    assert moment_strengths({"m0": []}, {"a": 10}) == {"m0": 0.0}
    # Only clips listed in the moment are considered; extra entries in clip_views are ignored.
    assert moment_strengths({"m0": ["a", "b"]}, {"a": 10, "b": 30, "other": 999}) == {"m0": 30.0}


def test_ndcg_ideal_is_the_k_strongest_moments_by_hand() -> None:
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0), mom("m2", 500.0, 530.0)]
    strengths = {"m0": 1.0, "m1": 2.0, "m2": 100.0}
    # Ranked: a matches m0 (gain 1 at i=1), b matches m1 (gain 2 at i=2); k=2.
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("b", 100.0, 130.0, 1.0)]
    # Ideal k=2 uses m2 (100) then m1 (2).
    dcg = 1.0 / math.log2(2) + 2.0 / math.log2(3)
    ideal = 100.0 / math.log2(2) + 2.0 / math.log2(3)

    assert ndcg_at_k(candidates, moments, strengths, k=2) == pytest.approx(dcg / ideal)


def test_ndcg_gives_zero_gain_to_matched_moment_with_zero_or_missing_strength() -> None:
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0)]
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("b", 100.0, 130.0, 1.0)]
    # a matches m0 for 0 gain; b matches m1 (strength 5) at i=2.
    # DCG = 0/log2(2) + 5/log2(3); ideal = 5/log2(2) + 0/log2(3) = 5.
    expected = (5.0 / math.log2(3)) / 5.0

    assert ndcg_at_k(candidates, moments, {"m1": 5.0}) == pytest.approx(expected)
    assert ndcg_at_k(candidates, moments, {"m0": 0.0, "m1": 5.0}) == pytest.approx(expected)


def test_ndcg_uses_the_custom_tolerance_for_matching() -> None:
    moments = [mom("m0", 100.0, 130.0)]
    strengths = {"m0": 4.0}
    # Candidate ends at 90, 10 s before m0: tol 15 matches -> DCG 4 -> NDCG 4/4 = 1.0;
    # tol_s=10 gives e == ms - tol, no match -> DCG 0 -> NDCG 0.0.
    candidates = [cand("a", 80.0, 90.0, 1.0)]

    assert ndcg_at_k(candidates, moments, strengths) == pytest.approx(1.0)
    assert ndcg_at_k(candidates, moments, strengths, tol_s=10.0) == pytest.approx(0.0)


def test_ndcg_ignores_strengths_for_ids_that_are_not_moments() -> None:
    moments = [mom("m0", 0.0, 30.0)]
    candidates = [cand("a", 0.0, 30.0, 1.0)]
    # Only m0 is a moment, so the ideal is its strength 2; "extra" is never ranked.
    assert ndcg_at_k(candidates, moments, {"m0": 2.0, "extra": 100.0}) == pytest.approx(1.0)


@pytest.mark.parametrize("bad", [float("inf"), float("-inf"), float("nan")])
def test_ndcg_rejects_non_finite_strengths(bad: float) -> None:
    moments = [mom("m0", 0.0, 30.0)]

    with pytest.raises(ValueError, match="finite"):
        ndcg_at_k([cand("a", 0.0, 30.0, 1.0)], moments, {"m0": bad})


def test_ndcg_refuses_duplicate_candidate_ids() -> None:
    moments = [mom("m0", 0.0, 30.0), mom("m1", 100.0, 130.0)]
    strengths = {"m0": 10.0, "m1": 1.0}
    candidates = [cand("a", 0.0, 30.0, 2.0), cand("a", 100.0, 130.0, 1.0)]

    with pytest.raises(ValueError, match="duplicate candidate_id"):
        ndcg_at_k(candidates, moments, strengths)
