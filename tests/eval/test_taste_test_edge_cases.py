"""Edge cases of `autoclipper.eval.taste_test`: error paths and edge inputs.

Synthetic analysis results and fake renders only, following test_taste_test.py.
"""

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import pytest

from autoclipper.analysis import AnalysisResult, Candidate, ScorerInfo, VodSummary
from autoclipper.eval import taste_test as tt

NOW = datetime(2026, 11, 28, 12, tzinfo=UTC)


def vod(video_id: str = "9000000001") -> VodSummary:
    return VodSummary(
        video_id=video_id,
        title="Synthetic stream",
        broadcaster_id="9100000001",
        broadcaster_display_name="user_001",
        duration_s=3600.0,
        created_at=datetime(2026, 10, 12, 18, tzinfo=UTC),
    )


def result(name: str, starts: list[float], video_id: str = "9000000001") -> AnalysisResult:
    candidates = [
        Candidate(
            candidate_id=f"{name}-{i:02d}",
            rank=i,
            score=100.0 - i,
            start_s=start,
            end_s=start + 30.0,
            source="discovered",
            n_viewer_clips=0,
        )
        for i, start in enumerate(starts, start=1)
    ]
    return AnalysisResult(
        generated_at=NOW,
        vod=vod(video_id),
        scorer=ScorerInfo(kind="heuristic", name=name),
        n_viewer_clips_total=0,
        candidates=tuple(candidates),
    )


class FakeRenderer:
    def __init__(self) -> None:
        self.calls: list[tuple[float, float]] = []

    def __call__(self, video: Path, start_s: float, end_s: float, output: Path) -> None:
        self.calls.append((start_s, end_s))
        output.write_text(f"{video.name} {start_s}-{end_s}", encoding="utf-8")


OURS = [100.0, 400.0, 700.0, 1000.0, 1300.0]
BASE = [200.0, 405.0, 800.0, 1100.0, 1400.0]


def inputs(tmp_path: Path) -> list[tt.MethodPair]:
    video = tmp_path / "vod.mp4"
    video.write_text("not a video", encoding="utf-8")
    return [
        tt.MethodPair(
            ours=result("lightgbm", OURS), baseline=result("chat_spike", BASE), video=video
        )
    ]


def judgment(
    pair: str,
    winner: tt.Role | Literal["tie"] | None,
    *,
    video: str = "v1",
    rater: str = "r1",
    comparison: str = "x vs y",
    rating_ours: int | None = None,
    rating_baseline: int | None = None,
) -> tt.Judgment:
    choice: tt.Choice | None = None if winner is None else ("tie" if winner == "tie" else "A")
    return tt.Judgment(
        rater=rater,
        pair_id=pair,
        video_id=video,
        comparison=comparison,
        choice=choice,
        winner=winner,
        rating_ours=rating_ours,
        rating_baseline=rating_baseline,
        note="",
    )


def minimal_sheet(tmp_path: Path, **overrides: object) -> Path:
    sheet: dict[str, Any] = {
        "format": tt.ANSWERS_FORMAT,
        "test_id": "t1",
        "rater": "Sam",
        "submitted_at": "2026-11-28T12:00:00Z",
        "answers": [],
    }
    sheet.update(overrides)
    path = tmp_path / "a.json"
    path.write_text(json.dumps(sheet), encoding="utf-8")
    return path


def minimal_key() -> dict[str, Any]:
    return {
        "format": tt.KEY_FORMAT,
        "test_id": "t1",
        "pairs": [
            {
                "pair_id": "pair-01",
                "video_id": "v1",
                "A": {"role": "ours", "scorer": "lightgbm"},
                "B": {"role": "baseline", "scorer": "chat_spike"},
            }
        ],
    }


# --- pairing helpers ---------------------------------------------------------------------------


def test_iou_of_zero_length_intervals_is_zero() -> None:
    assert tt.iou((5.0, 5.0), (5.0, 5.0)) == 0.0
    assert tt.iou((0.0, 100.0), (10.0, 20.0)) == pytest.approx(10 / 100)
    assert tt.iou((20.0, 10.0), (0.0, 5.0)) == 0.0


def test_shared_moments_drops_a_baseline_duplicate_of_a_shared_moment() -> None:
    ours = result("a", [400.0]).candidates
    # 405 s matches ours' 400 s; 410 s also overlaps it (IoU exactly 0.5) and must go too.
    base = result("b", [405.0, 410.0]).candidates

    ours_only, base_only, shared = tt.shared_moments(ours, base)

    assert ours_only == []
    assert base_only == []
    assert [(o.start_s, b.start_s) for o, b in shared] == [(400.0, 405.0)]


def test_pairs_stop_at_the_shorter_unshared_list(tmp_path: Path) -> None:
    pairs = [
        tt.MethodPair(
            ours=result("lightgbm", [100.0, 400.0, 700.0]),
            baseline=result("chat_spike", [900.0]),
            video=inputs(tmp_path)[0].video,
        )
    ]

    built = tt.build_test(
        pairs,
        tmp_path / "test",
        tt.BuildOptions(test_id="t", seed=1),
        renderer=FakeRenderer(),
        clip_cache=tmp_path / "clips",
        now=NOW,
    )

    assert built.n_pairs == 1
    assert built.n_rendered == 2
    key = json.loads(built.key.read_text(encoding="utf-8"))
    pair = key["pairs"][0]
    sides = {pair["A"]["role"]: pair["A"], pair["B"]["role"]: pair["B"]}
    assert sides["ours"]["start_s"] == 100.0
    assert sides["baseline"]["start_s"] == 900.0


def test_portable_path_defaults_to_the_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)

    assert tt.portable_path(tmp_path / "analysis" / "a.json") == "analysis/a.json"
    assert tt.portable_path(Path("/elsewhere/b.json").resolve()) == "b.json"


# --- build errors ----------------------------------------------------------------------------


def test_build_rejects_no_inputs_and_bad_clips_per_method(tmp_path: Path) -> None:
    with pytest.raises(tt.TasteTestError, match="at least one pair"):
        tt.build_test([], tmp_path / "t", tt.BuildOptions(test_id="t", seed=1), renderer=None)
    with pytest.raises(tt.TasteTestError, match="clips_per_method must be at least 1"):
        tt.build_test(
            inputs(tmp_path),
            tmp_path / "t2",
            tt.BuildOptions(test_id="t", seed=1, clips_per_method=0),
            renderer=FakeRenderer(),
        )


def test_build_rejects_an_existing_page_folder_without_a_key(tmp_path: Path) -> None:
    out_dir = tmp_path / "t"
    (out_dir / "page").mkdir(parents=True)

    with pytest.raises(tt.TasteTestError, match="already holds a taste test"):
        tt.build_test(
            inputs(tmp_path),
            out_dir,
            tt.BuildOptions(test_id="t", seed=1),
            renderer=FakeRenderer(),
            clip_cache=tmp_path / "clips",
        )


def test_build_rejects_a_missing_video_file_and_writes_nothing(tmp_path: Path) -> None:
    pairs = [
        tt.MethodPair(
            ours=result("lightgbm", OURS),
            baseline=result("chat_spike", BASE),
            video=tmp_path / "nope.mp4",
        )
    ]
    out_dir = tmp_path / "t"

    with pytest.raises(tt.TasteTestError, match=r"nope\.mp4 isn't a file"):
        tt.build_test(
            pairs,
            out_dir,
            tt.BuildOptions(test_id="t", seed=1),
            renderer=FakeRenderer(),
            clip_cache=tmp_path / "clips",
        )
    assert not (out_dir / "key.json").exists()
    assert not (out_dir / "page").exists()


def test_build_rejects_a_renderer_that_writes_no_file(tmp_path: Path) -> None:
    def silent_renderer(video: Path, start_s: float, end_s: float, output: Path) -> None:
        return None

    with pytest.raises(tt.TasteTestError, match="produced no file"):
        tt.build_test(
            inputs(tmp_path),
            tmp_path / "t",
            tt.BuildOptions(test_id="t", seed=1),
            renderer=silent_renderer,
            clip_cache=tmp_path / "clips",
        )


def test_build_without_now_stamps_every_page_file_the_same(tmp_path: Path) -> None:
    built = tt.build_test(
        inputs(tmp_path),
        tmp_path / "t",
        tt.BuildOptions(test_id="t", seed=1),
        renderer=FakeRenderer(),
        clip_cache=tmp_path / "clips",
    )

    key = json.loads(built.key.read_text(encoding="utf-8"))
    assert key["created_at"].endswith("Z")
    media = sorted((built.page.parent / "media").iterdir())
    assert {p.stat().st_mtime for p in media} == {built.page.stat().st_mtime}


# --- loading keys and answer files -----------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "message"),
    [
        (None, "can't read key"),
        ("{not json", "can't read key"),
        ("[1, 2]", "isn't a taste test key"),
        (json.dumps({"format": "other"}), "isn't a taste test key"),
    ],
)
def test_load_key_rejects_unreadable_or_foreign_keys(
    tmp_path: Path, text: str | None, message: str
) -> None:
    path = tmp_path / "key.json"
    if text is not None:
        path.write_text(text, encoding="utf-8")

    with pytest.raises(tt.TasteTestError, match=message):
        tt.load_key(path)


def test_load_key_accepts_a_byte_order_mark(tmp_path: Path) -> None:
    path = tmp_path / "key.json"
    path.write_bytes(b"\xef\xbb\xbf" + json.dumps({"format": tt.KEY_FORMAT}).encode("utf-8"))

    assert tt.load_key(path) == {"format": tt.KEY_FORMAT}


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"submitted_at": 123}, "submitted_at must be a string"),
        ({"session_id": 123}, "session_id must be a string"),
        ({"submitted_at": None}, "submitted_at must be a string"),
    ],
)
def test_load_answers_rejects_non_string_sheet_fields(
    tmp_path: Path, overrides: dict[str, object], message: str
) -> None:
    with pytest.raises(tt.TasteTestError, match=message):
        tt.load_answers([minimal_sheet(tmp_path, **overrides)], "t1")


@pytest.mark.parametrize("body", ["{not json", None])
def test_load_answers_rejects_unreadable_files(tmp_path: Path, body: str | None) -> None:
    path = tmp_path / "a.json"
    if body is None:  # invalid UTF-8 bytes
        path.write_bytes(b"\xff\xfe{}")
    else:
        path.write_text(body, encoding="utf-8")

    with pytest.raises(tt.TasteTestError, match="can't read answers"):
        tt.load_answers([path], "t1")
    with pytest.raises(tt.TasteTestError, match="can't read answers"):
        tt.load_answers([tmp_path / "missing.json"], "t1")


def test_load_answers_with_no_files_is_an_error(tmp_path: Path) -> None:
    empty = tmp_path / "answers"
    empty.mkdir()

    with pytest.raises(tt.TasteTestError, match="no answer files found"):
        tt.load_answers([], "t1")
    with pytest.raises(tt.TasteTestError, match="no answer files found"):
        tt.load_answers([empty], "t1")


def test_an_older_answer_file_arriving_later_does_not_replace_the_newer_one(
    tmp_path: Path,
) -> None:
    newer = minimal_sheet(
        tmp_path, rater="Sam", submitted_at="2026-11-28T12:00:00Z", session_id="new"
    )
    older = tmp_path / "b.json"
    older.write_text(
        json.dumps(
            {
                "format": tt.ANSWERS_FORMAT,
                "test_id": "t1",
                "rater": "SAM",
                "submitted_at": "2026-11-28T11:00:00Z",
                "session_id": "old",
                "answers": [],
            }
        ),
        encoding="utf-8",
    )

    loaded = tt.load_answers([newer, older], "t1")

    assert loaded.replaced == [(older, newer)]
    assert loaded.files == [newer]
    assert loaded.sheets[0]["session_id"] == "new"


def test_on_a_tie_the_later_answer_file_replaces_the_earlier(tmp_path: Path) -> None:
    first = minimal_sheet(tmp_path, session_id="first")
    second = tmp_path / "b.json"
    second.write_text(
        json.dumps(
            {
                "format": tt.ANSWERS_FORMAT,
                "test_id": "t1",
                "rater": "sam",
                "submitted_at": "2026-11-28T12:00:00Z",
                "session_id": "second",
                "answers": [],
            }
        ),
        encoding="utf-8",
    )

    loaded = tt.load_answers([first, second], "t1")

    assert loaded.replaced == [(first, second)]
    assert loaded.sheets[0]["session_id"] == "second"


# --- resolving answers -----------------------------------------------------------------------


def test_resolve_rejects_a_pair_answered_twice_and_names_the_file() -> None:
    answers = [
        {
            "answers": [
                {"pair_id": "pair-01", "choice": "A"},
                {"pair_id": "pair-01", "choice": "B"},
            ]
        }
    ]

    with pytest.raises(tt.TasteTestError, match=r"answers-1\.json answered pair-01 twice"):
        tt.resolve(minimal_key(), answers, ["answers-1.json"])


def test_resolve_names_raters_when_no_sources_are_given() -> None:
    with pytest.raises(tt.TasteTestError, match="rater_1 answered unknown pair 'pair-99'"):
        tt.resolve(minimal_key(), [{"answers": [{"pair_id": "pair-99", "choice": "A"}]}])


def test_an_empty_choice_is_no_choice_but_ratings_still_count() -> None:
    skipped = tt.resolve(minimal_key(), [{"answers": [{"pair_id": "pair-01", "choice": ""}]}])
    rated = tt.resolve(
        minimal_key(),
        [{"answers": [{"pair_id": "pair-01", "choice": "", "rating_a": 5, "rating_b": 2}]}],
    )

    assert skipped == []
    assert len(rated) == 1
    assert rated[0].choice is None
    assert rated[0].winner is None
    assert (rated[0].rating_ours, rated[0].rating_baseline) == (5, 2)
    assert rated[0].comparison == "lightgbm vs chat_spike"


@pytest.mark.parametrize("rating", [True, 4.5, "4", 0])
def test_resolve_rejects_ratings_that_are_not_1_to_5(rating: object) -> None:
    answers = [{"answers": [{"pair_id": "pair-01", "choice": "A", "rating_a": rating}]}]

    with pytest.raises(tt.TasteTestError, match="isn't 1-5"):
        tt.resolve(minimal_key(), answers)


def test_a_float_integral_rating_is_accepted_as_an_int() -> None:
    answers = [{"answers": [{"pair_id": "pair-01", "choice": "A", "rating_a": 4.0}]}]

    judgments = tt.resolve(minimal_key(), answers)

    assert judgments[0].rating_ours == 4
    assert isinstance(judgments[0].rating_ours, int)


# --- summarizing -----------------------------------------------------------------------------


def test_ratings_only_judgments_have_no_win_rate_or_verdict_direction() -> None:
    judgments = [
        judgment("p1", None, rating_ours=5, rating_baseline=3),
        judgment("p2", None, video="v2", rating_ours=4, rating_baseline=2),
    ]

    result = tt.summarize(judgments, seed=0)["comparisons"]["x vs y"]

    assert result["n_pairs"] == 0
    assert result["win_rate"] is None
    assert result["win_rate_ci95_wilson"] is None
    assert result["win_rate_ci95_pair_bootstrap"] is None
    assert result["win_rate_ties_half"] is None
    assert result["sign_test_p"] is None
    assert result["mean_rating"]["ours"]["mean"] == pytest.approx(4.5)
    verdict = result["verdict"]
    assert verdict["result"] == "inconclusive"
    assert "a win-rate interval includes 50 %" in verdict["reasons"]
    assert "sign_test_p = None (need < 0.05)" in verdict["reasons"]


def test_the_verdict_rejects_a_worse_result_whose_pair_majorities_disagree() -> None:
    # 10 pairs swept by the baseline (20 raters each) but 40 pairs taken by one ours vote each:
    # the judgments favor the baseline, most pairs went to ours.
    many = [
        judgment(f"p{p}", "baseline", video=f"v{p % 2}", rater=f"r{r}")
        for p in range(10)
        for r in range(20)
    ]
    single = [judgment(f"q{p}", "ours", video=f"v{p % 2}") for p in range(40)]

    result = tt.summarize(many + single, seed=0)["comparisons"]["x vs y"]

    assert result["pair_majority"] == {"ours": 40, "baseline": 10, "even": 0}
    assert result["win_rate"] == pytest.approx(40 / 240, abs=1e-4)
    assert result["win_rate_ci95_wilson"][1] < 0.5
    assert result["win_rate_ci95_pair_bootstrap"][1] < 0.5
    assert result["sign_test_p"] < 0.05
    assert result["pair_majority_sign_test_p"] < 0.05
    assert result["verdict"]["result"] == "inconclusive"
    assert result["verdict"]["reasons"] == [
        "the baseline won the majority of only 10 pairs against 40 for ours"
    ]


def test_summary_markdown_lists_reasons_only_for_inconclusive_comparisons() -> None:
    strong = [
        judgment(
            f"p{p}",
            "ours" if r < 8 else "baseline",
            video=f"v{p % 2}",
            rater=f"r{r}",
            comparison="a vs b",
        )
        for p in range(12)
        for r in range(10)
    ]
    weak = [judgment("q1", "tie", comparison="c vs d")]
    summary = tt.summarize(strong + weak, seed=0)
    full = {"test_id": "t1", "git_sha": "abc", "seed": 0, **summary}

    markdown = tt.summary_markdown(full)

    assert "| a vs b |" in markdown
    assert "a vs b inconclusive because" not in markdown
    assert "c vs d inconclusive because:" in markdown
    assert markdown.count("inconclusive because") == 1


# --- scoring end to end ----------------------------------------------------------------------


def sheet(key: dict[str, Any], rater: str) -> dict[str, Any]:
    return {
        "format": tt.ANSWERS_FORMAT,
        "test_id": key["test_id"],
        "rater": rater,
        "submitted_at": "2026-11-28T12:00:00Z",
        "answers": [
            {"pair_id": p["pair_id"], "choice": "A", "rating_a": 4, "rating_b": 2, "note": ""}
            for p in key["pairs"]
        ],
    }


def build(tmp_path: Path) -> tt.BuiltTest:
    return tt.build_test(
        inputs(tmp_path),
        tmp_path / "test",
        tt.BuildOptions(test_id="tt-a", seed=7),
        renderer=FakeRenderer(),
        clip_cache=tmp_path / "clips",
        now=NOW,
    )


def write(path: Path, data: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def test_score_rejects_answer_files_with_only_skipped_pairs(tmp_path: Path) -> None:
    built = build(tmp_path)
    key = json.loads(built.key.read_text(encoding="utf-8"))
    data = sheet(key, "a")
    for answer in data["answers"]:
        answer["choice"] = None
        answer["rating_a"] = answer["rating_b"] = None

    with pytest.raises(tt.TasteTestError, match="answer files hold no answers"):
        tt.score_test(built.key, [write(tmp_path / "a.json", data)], tmp_path / "out")


def test_score_writes_a_ratings_only_note_to_the_given_path(tmp_path: Path) -> None:
    built = build(tmp_path)
    key = json.loads(built.key.read_text(encoding="utf-8"))
    data = sheet(key, "a")
    data["answers"][0].update({"choice": None, "note": "only ratings here"})
    path = write(tmp_path / "a.json", data)
    notes_path = tmp_path / "private" / "notes.md"
    notes_path.parent.mkdir()

    scored = tt.score_test(built.key, [path], tmp_path / "out", seed=123, notes_path=notes_path)

    assert scored.summary["seed"] == 123
    assert scored.notes_path == notes_path
    text = notes_path.read_text(encoding="utf-8")
    assert "no choice" in text
    assert "only ratings here" in text

    data["answers"][0]["note"] = ""
    write(path, data)
    rescored = tt.score_test(built.key, [path], tmp_path / "out", seed=123, notes_path=notes_path)
    assert rescored.notes_path is None
    assert not notes_path.exists()
