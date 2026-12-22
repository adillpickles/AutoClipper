"""Tests for the AnalysisResult models and the invariants of api-contract.md § 4.5."""

import json
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from autoclipper.analysis import (
    Activity,
    AnalysisRange,
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    CandidateGrades,
    CandidatePeak,
    RuleAdjustment,
    ScorerInfo,
    SignalDetail,
    SignalGrade,
    SignalStrength,
    SpeechFeatures,
    ViewerMoment,
    VodSummary,
    WindowScores,
    WindowSignals,
)

VOD = VodSummary(
    video_id="9000000001",
    title="Synthetic stream 1",
    broadcaster_id="9100000001",
    broadcaster_display_name="user_001",
    duration_s=360.0,
    created_at=datetime(2026, 10, 12, 18, tzinfo=UTC),
)


def candidate(rank: int, score: float = 1.0, start: float = 10.0, **changes: object) -> Candidate:
    data: dict[str, object] = {
        "candidate_id": f"c{rank:03d}",
        "rank": rank,
        "score": score,
        "start_s": start,
        "end_s": start + 30.0,
        "source": "discovered",
        "n_viewer_clips": 0,
        "top_signals": (),
    }
    data.update(changes)
    return Candidate(**data)  # type: ignore[arg-type]


def result(*candidates: Candidate, **changes: object) -> AnalysisResult:
    data: dict[str, object] = {
        "generated_at": datetime(2026, 10, 19, 15, 2, 41, tzinfo=UTC),
        "vod": VOD,
        "scorer": ScorerInfo(kind="mock", name="mock"),
        "n_viewer_clips_total": 4,
        "candidates": candidates,
    }
    data.update(changes)
    return AnalysisResult(**data)  # type: ignore[arg-type]


def test_a_valid_result_serializes_like_the_contract_example() -> None:
    doc = result(
        candidate(
            1,
            3.42,
            118.0,
            source="both",
            n_viewer_clips=3,
            top_signals=("chat_msg_rate_z",),
            title="Loud audio & laughing chat",
            reason=(
                "Chat jumped to 6\u00d7 its usual rate with lots of laugh reactions; 3 viewer clips"
            ),
            signal_details=(
                SignalDetail(
                    kind="chat_rate", label="Chat rate", detail="6\u00d7 usual stream rate"
                ),
            ),
        ),
        candidate(2, 2.87, 251.5),
    )

    data = doc.model_dump(mode="json")

    assert data["schema_version"] == "1.1"
    assert data["generated_at"] == "2026-10-19T15:02:41Z"
    assert data["vod"]["created_at"] == "2026-10-12T18:00:00Z"
    assert data["candidates"][0]["top_signals"] == ["chat_msg_rate_z"]
    assert data["candidates"][0]["title"] == "Loud audio & laughing chat"
    assert data["candidates"][0]["reason"] == (
        "Chat jumped to 6\u00d7 its usual rate with lots of laugh reactions; 3 viewer clips"
    )
    assert data["candidates"][0]["signal_details"] == [
        {"kind": "chat_rate", "label": "Chat rate", "detail": "6\u00d7 usual stream rate"}
    ]
    assert data["candidates"][1]["title"] is None
    assert data["candidates"][1]["reason"] is None
    assert data["candidates"][1]["signal_details"] == []
    assert AnalysisResult.model_validate_json(doc.model_dump_json()) == doc


def test_old_v1_0_result_json_without_explanation_fields_still_loads() -> None:
    legacy_json = """
    {
      "schema_version": "1.0",
      "generated_at": "2026-10-19T15:02:41Z",
      "vod": {
        "video_id": "9000000001",
        "title": "Synthetic stream 1",
        "broadcaster_id": "9100000001",
        "broadcaster_display_name": "user_001",
        "duration_s": 360.0,
        "created_at": "2026-10-12T18:00:00Z"
      },
      "scorer": { "kind": "mock", "name": "mock", "run_id": null },
      "n_viewer_clips_total": 3,
      "warnings": [],
      "candidates": [
        {
          "candidate_id": "c001",
          "rank": 1,
          "score": 3.42,
          "start_s": 118.0,
          "end_s": 148.0,
          "source": "both",
          "n_viewer_clips": 3,
          "top_signals": ["chat_msg_rate_z", "audio_rms_max_z"]
        }
      ]
    }
    """

    parsed = AnalysisResult.model_validate_json(legacy_json)

    assert parsed.schema_version == "1.0"
    assert parsed.candidates[0].title is None
    assert parsed.candidates[0].reason is None
    assert parsed.candidates[0].signal_details == ()


def test_blank_explanation_fields_are_rejected() -> None:
    with pytest.raises(ValidationError, match="blank"):
        candidate(1, title="   ")
    with pytest.raises(ValidationError, match="blank"):
        candidate(1, reason="")
    with pytest.raises(ValidationError, match="blank"):
        SignalDetail(kind="chat_rate", label="Chat rate", detail="   ")


def test_timestamps_are_normalized_to_utc_and_naive_ones_rejected() -> None:
    eastern = datetime(2026, 10, 19, 11, 2, 41, tzinfo=timezone(timedelta(hours=-4)))

    assert (
        result(generated_at=eastern).model_dump(mode="json")["generated_at"]
        == "2026-10-19T15:02:41Z"
    )
    with pytest.raises(ValidationError, match="timezone-aware"):
        result(generated_at=datetime(2026, 10, 19))  # noqa: DTZ001


@pytest.mark.parametrize(
    ("candidates", "message"),
    [
        ((candidate(1, 1.0), candidate(1, 0.5, candidate_id="c009")), "rank"),
        ((candidate(1, 1.0), candidate(2, 2.0)), "ordered"),
        ((candidate(1, 1.0, 50.0), candidate(2, 1.0, 10.0)), "ordered"),
        ((candidate(1, 1.0), candidate(2, 0.5, candidate_id="c001")), "unique"),
        ((candidate(1, 1.0, 340.0),), "ends after the VOD"),
        ((candidate(1, 1.0, source="both", n_viewer_clips=5),), "more viewer clips"),
    ],
)
def test_result_invariants_are_enforced(candidates: tuple[Candidate, ...], message: str) -> None:
    with pytest.raises(ValidationError, match=message):
        result(*candidates)


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"end_s": 10.0}, "end_s must be after"),
        ({"source": "both"}, "exactly when"),
        ({"n_viewer_clips": 2}, "exactly when"),
        ({"top_signals": ("a", "a")}, "distinct"),
        ({"score": float("inf")}, "finite"),
        ({"start_s": -1.0}, "greater than or equal"),
    ],
)
def test_candidate_invariants_are_enforced(changes: dict[str, object], message: str) -> None:
    with pytest.raises(ValidationError, match=message):
        candidate(1, **changes)  # type: ignore[arg-type]


def test_missing_viewer_clips_need_the_warning_and_only_discovered_candidates() -> None:
    warning = AnalysisWarning(code="viewer_clips_missing", message="Clips couldn't be fetched.")

    ok = result(candidate(1, 1.0), n_viewer_clips_total=None, warnings=(warning,))
    assert ok.n_viewer_clips_total is None
    with pytest.raises(ValidationError, match="exactly when warnings"):
        result(candidate(1, 1.0), n_viewer_clips_total=None)
    with pytest.raises(ValidationError, match="must be 'discovered'"):
        result(
            candidate(1, 1.0, source="viewer_clips", n_viewer_clips=1),
            n_viewer_clips_total=None,
            warnings=(warning,),
        )


def test_zero_candidates_are_valid_and_more_than_200_are_not() -> None:
    assert result().candidates == ()
    many = [candidate(i, 1000.0 - i, start=0.0) for i in range(1, 202)]
    with pytest.raises(ValidationError, match="200"):
        result(*many)


def test_speech_features_are_omitted_when_none_and_roundtrip_when_set() -> None:
    plain = result(candidate(1, 1.0))
    assert "speech_features" not in plain.model_dump(mode="json")["candidates"][0]

    sf = SpeechFeatures(
        speech_word_rate=3.0,
        speech_exclaim_density=0.25,
        speech_question_density=0.1,
        speech_keyword_rate=0.08,
        speech_frac=0.72,
        speech_peak_loudness_align=0.95,
    )
    enriched = result(candidate(1, 1.0, speech_features=sf))
    dumped = enriched.model_dump_json()
    assert AnalysisResult.model_validate_json(dumped) == enriched
    assert (
        enriched.model_dump(mode="json")["candidates"][0]["speech_features"]["speech_frac"] == 0.72
    )


def test_pipeline_counts_are_omitted_when_unknown_and_roundtrip_when_set() -> None:
    plain = result(candidate(1, 1.0))
    dumped = plain.model_dump(mode="json")
    assert "n_chat_messages" not in dumped
    assert "n_windows" not in dumped
    assert plain.n_chat_messages is None
    assert plain.n_windows is None

    counted = result(candidate(1, 1.0), n_chat_messages=2418, n_windows=36)
    assert AnalysisResult.model_validate_json(counted.model_dump_json()) == counted
    assert counted.model_dump(mode="json")["n_windows"] == 36
    with pytest.raises(ValidationError):
        result(n_chat_messages=-1)


def test_clip_count_is_optional_and_limited_to_1_to_20() -> None:
    plain = result(candidate(1, 1.0))
    assert plain.clip_count is None
    assert "clip_count" not in plain.model_dump(mode="json")

    counted = result(candidate(1, 1.0), clip_count=5)
    dumped = counted.model_dump(mode="json")
    assert dumped["clip_count"] == 5
    assert AnalysisResult.model_validate_json(counted.model_dump_json()) == counted
    # The candidate list is not required to reach the clip count, nor limited by it.
    assert len(counted.candidates) == 1
    for bad in (0, 21, -1):
        with pytest.raises(ValidationError):
            result(candidate(1, 1.0), clip_count=bad)


# --- Activity (#213) -----------------------------------------------------------------------------


def test_activity_is_omitted_when_absent_and_old_files_load() -> None:
    plain = result(candidate(1, 1.0))
    assert "activity" not in plain.model_dump(mode="json")
    old = plain.model_dump(mode="json")
    old["schema_version"] = "1.0"
    assert AnalysisResult.model_validate(old).activity is None


def test_activity_roundtrips_with_gaps_and_a_missing_family() -> None:
    activity = Activity(step_s=10.0, chat=None, loudness=(-30.5, None, *([-20.0] * 34)))
    with_activity = result(candidate(1, 1.0), activity=activity)
    dumped = with_activity.model_dump(mode="json")
    assert dumped["activity"]["chat"] is None
    assert dumped["activity"]["loudness"][1] is None
    assert AnalysisResult.model_validate_json(with_activity.model_dump_json()) == with_activity


@pytest.mark.parametrize(
    "fields",
    [
        {"step_s": 10.0},  # neither family
        {"step_s": 0.0, "chat": (1.0,)},
        {"step_s": 10.0, "chat": (1.0, 2.0), "loudness": (-20.0,)},  # lengths differ
        {"step_s": 10.0, "chat": (-1.0,)},
        {"step_s": 10.0, "loudness": (-61.0,)},
        {"step_s": 10.0, "loudness": (1.0,)},
        {"step_s": 1.0, "chat": (0.0,) * 401},
        {"step_s": 10.0, "chat": (float("nan"),)},
    ],
)
def test_invalid_activity_is_rejected(fields: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        Activity.model_validate(fields)


@pytest.mark.parametrize("n_points", [34, 35, 37])
def test_activity_must_tile_the_vod(n_points: int) -> None:
    # A 360 s VOD has windows starting at 0..350 s, so 36 points of 10 s; 35 lost one.
    with pytest.raises(ValidationError, match="one point per step_s"):
        result(activity=Activity(step_s=10.0, chat=(0.0,) * n_points))


def test_activity_covers_the_vod_up_to_a_tail_too_short_for_a_window() -> None:
    # A 360 s VOD: the last window starts at 350 s, so 36 points of 10 s.
    assert result(activity=Activity(step_s=10.0, chat=(0.0,) * 36)).activity is not None


# --- Analysis range and signal strength (#265) ---------------------------------------------------

WEB_FIXTURES = Path(__file__).parents[1] / "web" / "src" / "lib" / "api" / "fixtures"


def test_signal_strength_and_analysis_range_are_omitted_when_absent() -> None:
    plain = result(candidate(1, 1.0))
    dumped = plain.model_dump(mode="json")
    assert "analysis_range" not in dumped
    assert "signal_strength" not in dumped["candidates"][0]

    strong = SignalStrength(chat_z=3.4, audio_z=None)
    ranged = result(
        candidate(1, 1.0, start=120.0, signal_strength=strong),
        analysis_range=AnalysisRange(start_s=100.0, end_s=300.0),
    )
    data = ranged.model_dump(mode="json")
    assert data["analysis_range"] == {"start_s": 100.0, "end_s": 300.0}
    assert data["candidates"][0]["signal_strength"] == {"chat_z": 3.4, "audio_z": None}
    assert AnalysisResult.model_validate_json(ranged.model_dump_json()) == ranged


@pytest.mark.parametrize(
    ("span", "start", "message"),
    [
        ((100.0, 300.0), 90.0, "outside analysis_range"),  # starts before the range
        ((100.0, 300.0), 280.0, "outside analysis_range"),  # ends after it
        ((100.0, 400.0), 120.0, "ends after the VOD"),
        ((300.0, 100.0), 120.0, "end_s must be after start_s"),
    ],
)
def test_candidates_must_lie_inside_the_analysis_range(
    span: tuple[float, float], start: float, message: str
) -> None:
    with pytest.raises(ValidationError, match=message):
        result(
            candidate(1, 1.0, start=start),
            analysis_range={"start_s": span[0], "end_s": span[1]},
        )


@pytest.mark.parametrize("name", sorted(p.name for p in WEB_FIXTURES.glob("result-*.json")))
def test_saved_results_without_the_new_fields_still_load(name: str) -> None:
    """Results saved before #265, #303 and #354 load unchanged, and serialize back without the new
    fields."""
    raw = json.loads((WEB_FIXTURES / name).read_text(encoding="utf-8"))
    raw.pop("analysis_range", None)  # as a file saved before #265
    raw.pop("window_scores", None)  # and before #354
    raw.pop("viewer_moments", None)  # and before #354
    for item in raw["candidates"]:
        item.pop("signal_strength", None)
        item.pop("display_score", None)  # and before #303
        item.pop("grades", None)

    loaded = AnalysisResult.model_validate(raw)

    assert loaded.analysis_range is None
    assert loaded.window_scores is None
    assert loaded.viewer_moments is None
    assert all(c.signal_strength is None for c in loaded.candidates)
    assert all(c.display_score is None and c.grades is None for c in loaded.candidates)
    assert loaded.model_dump(mode="json") == raw


GRADES = CandidateGrades(
    chat=SignalGrade(grade="B", note="Chat was clearly busier than usual"),
    audio=SignalGrade(grade=None, note="Twitch muted the audio here, so the score leaves it out"),
    viewer_clips=SignalGrade(grade="A", note="Lots of viewers clipped this moment"),
)


def test_display_score_and_grades_are_omitted_when_absent_and_roundtrip_when_set() -> None:
    plain = result(candidate(1, 1.0)).model_dump(mode="json")["candidates"][0]
    assert "display_score" not in plain
    assert "grades" not in plain

    graded = result(candidate(1, 1.0, display_score=74, grades=GRADES))
    data = graded.model_dump(mode="json")["candidates"][0]
    assert data["display_score"] == 74
    # All three families are always present; an unavailable one keeps its null grade and note.
    assert data["grades"] == {
        "chat": {"grade": "B", "note": "Chat was clearly busier than usual"},
        "audio": {
            "grade": None,
            "note": "Twitch muted the audio here, so the score leaves it out",
        },
        "viewer_clips": {"grade": "A", "note": "Lots of viewers clipped this moment"},
    }
    assert AnalysisResult.model_validate_json(graded.model_dump_json()) == graded


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"display_score": 101}, "less than or equal to 100"),
        ({"display_score": -1}, "greater than or equal to 0"),
        ({"display_score": 72.5}, "integer"),
        (
            {"grades": {**GRADES.model_dump(), "chat": {"grade": "A-", "note": "x"}}},
            "Input should be",
        ),
        ({"grades": {**GRADES.model_dump(), "chat": {"grade": "A", "note": " "}}}, "blank"),
        ({"grades": {"chat": GRADES.chat.model_dump()}}, "Field required"),
    ],
)
def test_invalid_display_scores_and_grades_are_rejected(
    changes: dict[str, object], message: str
) -> None:
    with pytest.raises(ValidationError, match=message):
        candidate(1, **changes)  # type: ignore[arg-type]


def test_window_scores_roundtrip_and_invariants() -> None:
    plain = result(candidate(1, 2.5, start=100.0))
    assert "window_scores" not in plain.model_dump(mode="json")

    ws = WindowScores(
        start_s=100.0,
        window_s=10.0,
        stride_s=10.0,
        scores=(0.2, 2.5, 0.4, 1.8, 0.1),
        smoothed=(1.35, 1.0333, 1.5667, 0.7667, 0.95),
        smooth_windows=3,
        min_gap_s=60.0,
        rules_applied=True,
        peak_indices=(1, 3),
        kept_peak_indices=(1,),
        candidate_peaks=(CandidatePeak(candidate_id="c001", window_index=1),),
    )
    ranged = result(
        candidate(1, 2.5, start=100.0),
        n_windows=5,
        analysis_range=AnalysisRange(start_s=100.0, end_s=160.0),
        window_scores=ws,
    )
    assert AnalysisResult.model_validate_json(ranged.model_dump_json()) == ranged

    # Invalid smoothed length
    with pytest.raises(ValidationError, match="same length"):
        WindowScores(
            start_s=0.0,
            window_s=10.0,
            stride_s=10.0,
            scores=(1.0, 2.0),
            smoothed=(1.0,),
            smooth_windows=3,
            min_gap_s=60.0,
        )

    # kept_peak_indices must be a subset of peak_indices
    with pytest.raises(ValidationError, match="subset of peak_indices"):
        WindowScores(
            start_s=0.0,
            window_s=10.0,
            stride_s=10.0,
            scores=(1.0, 2.0, 1.0),
            smoothed=(1.5, 1.3, 1.5),
            smooth_windows=3,
            min_gap_s=60.0,
            peak_indices=(1,),
            kept_peak_indices=(0,),
        )

    # Unknown candidate reference rejected on AnalysisResult
    with pytest.raises(ValidationError, match="unknown candidate"):
        result(
            candidate(1, 2.5, start=100.0),
            n_windows=5,
            window_scores=ws.model_copy(
                update={"candidate_peaks": (CandidatePeak(candidate_id="c999", window_index=1),)}
            ),
        )

    # Length mismatch against n_windows rejected
    with pytest.raises(ValidationError, match="must match n_windows"):
        result(candidate(1, 2.5, start=100.0), n_windows=6, window_scores=ws)

    # Window scores outside analysis_range rejected
    with pytest.raises(ValidationError, match="starts before analysis_range"):
        result(
            candidate(1, 2.5, start=110.0),
            n_windows=5,
            analysis_range=AnalysisRange(start_s=105.0, end_s=160.0),
            window_scores=ws,
        )


def test_how_it_works_backend_fixture_matches_the_contract() -> None:
    """The `/how-it-works` web tests use a result `analyze_vod` wrote on synthetic data (#354);
    it must stay a valid result with exact full-precision window scores and viewer moments."""
    path = WEB_FIXTURES.parents[2] / "test" / "how-it-works-synthetic-result.json"
    loaded = AnalysisResult.model_validate_json(path.read_text(encoding="utf-8"))
    ws = loaded.window_scores
    assert ws is not None
    assert len(ws.scores) == loaded.n_windows
    by_id = {cp.candidate_id: cp.window_index for cp in ws.candidate_peaks}
    assert set(by_id) == {c.candidate_id for c in loaded.candidates}
    for cand in loaded.candidates:
        assert ws.scores[by_id[cand.candidate_id]] == cand.score
    assert loaded.viewer_moments is not None
    assert len(loaded.viewer_moments) > 0
    assert sum(vm.n_clips for vm in loaded.viewer_moments) <= (loaded.n_viewer_clips_total or 0)


def test_viewer_moments_invariants_and_downgrade_helper() -> None:
    moments = (
        ViewerMoment(start_s=20.0, end_s=50.0, n_clips=2),
        ViewerMoment(start_s=120.0, end_s=145.0, n_clips=1),
    )
    ws = WindowScores(
        start_s=0.0,
        window_s=10.0,
        stride_s=10.0,
        scores=(0.2, 2.5, 0.4),
        smoothed=(1.35, 1.0333333333333334, 1.45),
        smooth_windows=3,
        min_gap_s=60.0,
        rules_applied=True,
        peak_indices=(1,),
        kept_peak_indices=(1,),
        candidate_peaks=(CandidatePeak(candidate_id="c001", window_index=1),),
    )
    full = result(
        candidate(1, 2.5, start=10.0, source="both", n_viewer_clips=2),
        n_viewer_clips_total=3,
        n_windows=3,
        window_scores=ws,
        viewer_moments=moments,
    )
    assert AnalysisResult.model_validate_json(full.model_dump_json()) == full

    # Downgrade helper strips #354 fields so pre-#354 Python readers (`extra="forbid"`) accept it.
    downgraded = full.without_walkthrough_fields()
    dumped = downgraded.model_dump(mode="json")
    assert "window_scores" not in dumped
    assert "viewer_moments" not in dumped
    assert downgraded.candidates == full.candidates
    assert downgraded.n_viewer_clips_total == 3

    # Invariants: missing viewer clips forbids viewer_moments, unsorted or exceeding total fails.
    with pytest.raises(ValidationError, match="must be null when viewer clips are missing"):
        result(
            candidate(1, 2.5, start=10.0),
            n_viewer_clips_total=None,
            warnings=(AnalysisWarning(code="viewer_clips_missing", message="missing"),),
            viewer_moments=moments,
        )
    with pytest.raises(ValidationError, match="sorted by start_s"):
        result(
            candidate(1, 2.5, start=10.0),
            n_viewer_clips_total=3,
            viewer_moments=(moments[1], moments[0]),
        )
    with pytest.raises(ValidationError, match="exceeds n_viewer_clips_total"):
        result(
            candidate(1, 2.5, start=10.0),
            n_viewer_clips_total=2,
            viewer_moments=moments,
        )
    with pytest.raises(ValidationError, match=r"extends past vod\.duration_s"):
        result(
            candidate(1, 2.5, start=10.0),
            n_viewer_clips_total=2,
            viewer_moments=(ViewerMoment(start_s=100.0, end_s=VOD.duration_s + 10.0, n_clips=1),),
        )


def test_window_scores_walkthrough_fields_roundtrip_and_checks() -> None:
    """The #354 walkthrough fields: one entry per window, adjustments in range and ascending."""

    def trace(
        base_scores: tuple[float, ...] | None = None,
        rules_median: float | None = None,
        rule_adjustments: tuple[RuleAdjustment, ...] | None = None,
        signals: WindowSignals | None = None,
        clip_points: tuple[float, ...] | None = None,
    ) -> WindowScores:
        return WindowScores(
            start_s=0.0,
            window_s=10.0,
            stride_s=10.0,
            scores=(0.0, 1.5, 3.0),
            smoothed=(0.75, 1.5, 2.25),
            smooth_windows=3,
            min_gap_s=60.0,
            rules_applied=True,
            base_scores=base_scores,
            rules_median=rules_median,
            rule_adjustments=rule_adjustments,
            signals=signals,
            clip_points=clip_points,
        )

    signals = WindowSignals(
        chat_rate=(1.0, 2.0, 4.0),
        chat_z=(-1.0, 0.0, 2.0),
        chat_mean=2.0,
        chat_std=1.0,
        loudness=(0.1, 0.2, None),
        loudness_z=(0.0, 1.0, None),
        loudness_mean=0.1,
        loudness_std=0.1,
    )
    ws = trace(
        base_scores=(-1.0, 1.0, 2.0),
        rules_median=1.0,
        rule_adjustments=(RuleAdjustment(window_index=2, flags=("stream_end",), factor=0.5),),
        signals=signals,
        clip_points=(0.0, 0.5, 0.0),
    )
    assert WindowScores.model_validate_json(ws.model_dump_json()) == ws
    # Older traces leave them out of the JSON.
    assert not {"signals", "clip_points"} & set(trace().model_dump(mode="json"))

    with pytest.raises(ValidationError, match="clip_points must have the same length"):
        trace(base_scores=(-1.0, 1.0, 2.0), clip_points=(0.5,))
    with pytest.raises(ValidationError, match="clip_points needs base_scores"):
        trace(clip_points=(0.0, 0.5, 0.0))
    with pytest.raises(ValidationError, match="greater than or equal to 0"):
        trace(base_scores=(-1.0, 1.0, 2.0), clip_points=(0.0, -0.5, 0.0))

    with pytest.raises(ValidationError, match="base_scores must have the same length"):
        trace(base_scores=(1.0,), rules_median=1.0)
    with pytest.raises(ValidationError, match="ascending and unique"):
        trace(
            base_scores=(-1.0, 1.0, 2.0),
            rules_median=1.0,
            rule_adjustments=(RuleAdjustment(window_index=5, flags=("silent_audio",), factor=0.5),),
        )
    with pytest.raises(ValidationError, match="needs base_scores"):
        trace(
            rule_adjustments=(RuleAdjustment(window_index=1, flags=("greetings",), factor=0.5),),
        )
    with pytest.raises(ValidationError, match="one entry per window"):
        trace(
            signals=WindowSignals(chat_rate=(1.0,), chat_z=(0.0,), chat_mean=1.0, chat_std=0.0),
        )
    with pytest.raises(ValidationError, match="series and stats go together"):
        WindowSignals(chat_rate=(1.0,), chat_z=(0.0,))


def test_mock_example_window_scores_match_production_peak_finder_and_web_fixture() -> None:
    """`mock.py` and `web/src/lib/api/fixtures/result-example.json` share the exact trace produced
    by `generate_candidates_with_trace` (no hand-rolled peak finder mismatch)."""
    import polars as pl

    from autoclipper.api.mock import _example_result
    from autoclipper.models.candidates import CandidateParams, generate_candidates_with_trace

    py_example = _example_result("9000000001")
    web_fixture = AnalysisResult.model_validate_json(
        (WEB_FIXTURES / "result-example.json").read_text(encoding="utf-8")
    )
    assert web_fixture.window_scores == py_example.window_scores
    assert web_fixture.viewer_moments == py_example.viewer_moments
    ws = py_example.window_scores
    assert ws is not None

    n = len(ws.scores)
    df = pl.DataFrame(
        {
            "window_id": [f"w{i}" for i in range(n)],
            "start_s": [ws.start_s + i * ws.stride_s for i in range(n)],
            "end_s": [
                min(ws.start_s + i * ws.stride_s + ws.window_s, py_example.vod.duration_s)
                for i in range(n)
            ],
            "score": list(ws.scores),
        }
    )
    _, rerun = generate_candidates_with_trace(
        df,
        duration_s=py_example.vod.duration_s,
        params=CandidateParams(smooth_windows=ws.smooth_windows, min_gap_s=ws.min_gap_s),
        rules_applied=ws.rules_applied,
    )
    assert rerun is not None
    assert ws.smoothed == rerun.smoothed
    assert ws.peak_indices == rerun.peak_indices
    assert ws.kept_peak_indices == rerun.kept_peak_indices


def test_title_source_requires_a_title_and_roundtrips() -> None:
    with pytest.raises(ValidationError, match="title_source is set only together with a title"):
        candidate(1, title_source="llm")
    titled = result(candidate(1, title="Chat wakes up", title_source="llm"))
    assert titled.model_dump(mode="json")["candidates"][0]["title_source"] == "llm"
    assert AnalysisResult.model_validate_json(titled.model_dump_json()) == titled


def test_viewer_moment_must_end_after_it_starts() -> None:
    with pytest.raises(ValidationError, match="viewer_moment end_s must be after start_s"):
        ViewerMoment(start_s=20.0, end_s=20.0, n_clips=1)
    assert ViewerMoment(start_s=20.0, end_s=20.5, n_clips=1).end_s == 20.5


def test_window_signals_series_must_have_the_same_length_as_their_z_scores() -> None:
    with pytest.raises(ValidationError, match="chat: series lengths differ"):
        WindowSignals(chat_rate=(1.0, 2.0), chat_z=(0.0,), chat_mean=1.5, chat_std=0.5)
    with pytest.raises(ValidationError, match="loudness: series lengths differ"):
        WindowSignals(loudness=(0.1, 0.2), loudness_z=(0.0,), loudness_mean=0.15, loudness_std=0.05)


def _window_scores(**changes: object) -> WindowScores:
    data: dict[str, object] = {
        "start_s": 0.0,
        "window_s": 10.0,
        "stride_s": 10.0,
        "scores": (1.0, 2.0),
        "smoothed": (1.5, 1.5),
        "smooth_windows": 3,
        "min_gap_s": 60.0,
    }
    data.update(changes)
    return WindowScores(**data)  # type: ignore[arg-type]


def test_window_scores_peak_indices_are_in_range_and_unique() -> None:
    with pytest.raises(ValidationError, match="peak_indices out of range for 2 windows"):
        _window_scores(peak_indices=(2,))
    with pytest.raises(
        ValidationError, match="peak_indices must be strictly increasing and unique"
    ):
        _window_scores(peak_indices=(0, 0))
    with pytest.raises(
        ValidationError, match="peak_indices must be strictly increasing and unique"
    ):
        _window_scores(peak_indices=(1, 0))


def test_window_scores_candidate_peaks_are_in_range_and_unique() -> None:
    with pytest.raises(ValidationError, match="out of range for 2 windows"):
        _window_scores(candidate_peaks=(CandidatePeak(candidate_id="c001", window_index=2),))
    with pytest.raises(ValidationError, match="candidate_peaks lists c001 more than once"):
        _window_scores(
            candidate_peaks=(
                CandidatePeak(candidate_id="c001", window_index=0),
                CandidatePeak(candidate_id="c001", window_index=1),
            )
        )


def test_window_scores_must_lie_inside_the_vod_and_analysis_range() -> None:
    past_vod = _window_scores(
        start_s=350.0,
        scores=(1.0, 2.0, 3.0),
        smoothed=(1.0, 2.0, 3.0),
    )
    with pytest.raises(ValidationError, match=r"extends past vod\.duration_s"):
        result(candidate(1, 2.5, start=10.0), window_scores=past_vod)

    past_range = _window_scores(
        start_s=100.0,
        scores=(1.0, 2.0, 3.0, 4.0, 5.0),
        smoothed=(1.0, 2.0, 3.0, 4.0, 5.0),
    )
    with pytest.raises(ValidationError, match="window_scores ends after analysis_range"):
        result(
            candidate(1, 2.5, start=110.0),
            analysis_range=AnalysisRange(start_s=100.0, end_s=145.0),
            window_scores=past_range,
        )


def test_ai_fields_need_ai_helper_info() -> None:
    with pytest.raises(ValidationError, match="ai_summary and ai_nudge need ai_helper"):
        result(candidate(1, 1.0, ai_summary="A loud moment"))
    with pytest.raises(ValidationError, match="ai_summary and ai_nudge need ai_helper"):
        result(candidate(1, 1.0, ai_nudge=0.01))
