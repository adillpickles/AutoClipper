"""Tests for `autoclipper.eval.taste_test_ratings`: selection, blinding and the statistics.

Synthetic analysis results and ratings only; the renderer writes the clip's interval as text,
so nothing needs FFmpeg or media.
"""

import csv
import json
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest
import yaml

from autoclipper.analysis import AnalysisResult, Candidate, ScorerInfo, VodSummary
from autoclipper.eval import taste_test_ratings as ttr
from autoclipper.eval.taste_test import MethodPair, TasteTestError

NOW = datetime(2026, 12, 17, 12, tzinfo=UTC)
REPO = Path(__file__).resolve().parents[2]


def result(video_id: str, name: str, starts: list[float]) -> AnalysisResult:
    return AnalysisResult(
        generated_at=NOW,
        vod=VodSummary(
            video_id=video_id,
            title="Synthetic stream",
            broadcaster_id="9100000001",
            broadcaster_display_name="user_001",
            duration_s=7200.0,
            created_at=datetime(2026, 10, 12, 18, tzinfo=UTC),
        ),
        scorer=ScorerInfo(kind="heuristic" if name == "chat_spike" else "trained_model", name=name),
        n_viewer_clips_total=0,
        candidates=tuple(
            Candidate(
                candidate_id=f"{name}-{video_id}-{i}",
                rank=i,
                score=100.0 - i,
                start_s=start,
                end_s=start + 30.0,
                source="discovered",
                n_viewer_clips=0,
            )
            for i, start in enumerate(starts, start=1)
        ),
    )


def pair(
    video_id: str, ours: list[float], base: list[float], video: Path | None = None
) -> MethodPair:
    return MethodPair(
        ours=result(video_id, "lightgbm-v1", ours),
        baseline=result(video_id, "chat_spike", base),
        video=video,
        ours_path=f"{video_id}-ours.json",
        baseline_path=f"{video_id}-chat_spike.json",
    )


def spaced(first: float, n: int, step: float = 100.0) -> list[float]:
    return [first + i * step for i in range(n)]


def fake_render(video: Path, start_s: float, end_s: float, output: Path) -> None:
    output.write_text(f"{start_s:.3f}-{end_s:.3f}", encoding="utf-8")


def video_file(tmp_path: Path, name: str = "vod.mp4") -> Path:
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"not really a video")
    return path


# --- profanity ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "hits"),
    [
        ("what the fuck was that", 1),
        ("Shitty aim, F*** this", 2),
        ("let me assume the class is classic", 0),
        ("my ass", 1),
        ("cocktail scunthorpe", 0),
        ("***", 0),
        ("GG well played", 0),
    ],
)
def test_profanity_hits(text: str, hits: int) -> None:
    assert ttr.ProfanityCheck().hits(text) == hits


def test_extra_profanity_words_and_stems() -> None:
    check = ttr.ProfanityCheck().with_words(["# comment", "", "darn", "heck*"])
    assert check.hits("darn") == 1
    assert check.hits("darnit") == 0
    assert check.hits("heckin") == 1


def test_spoken_profanity_flags_but_chat_needs_a_share() -> None:
    check = ttr.ProfanityCheck()
    spoken = ttr.check_clip(check, ttr.ClipText(("oh", "shit"), 1.0, None))
    assert spoken.flagged
    assert spoken.spoken_hits == 1
    # 2 profane messages: fewer than chat_min_hits.
    few = ttr.check_clip(check, ttr.ClipText(None, 0.0, ("fuck", "shit", "gg", "lol")))
    assert not few.flagged
    # 3 of 10 (30%): flagged.
    share = ("fuck", "shit", "wtf", *["gg"] * 7)
    assert ttr.check_clip(check, ttr.ClipText(None, 0.0, share)).flagged
    # 3 of 20 (15%): below the share.
    assert not ttr.check_clip(check, ttr.ClipText(None, 0.0, (*share, *["gg"] * 10))).flagged
    unknown = ttr.check_clip(check, ttr.ClipText(None, 0.0, None))
    assert not unknown.flagged
    assert unknown.spoken_hits is None
    assert unknown.chat_messages is None


def test_data_text_source_reads_transcripts_and_chat(tmp_path: Path) -> None:
    vod = "9000000001"
    transcripts = tmp_path / "interim" / "transcripts" / vod
    transcripts.mkdir(parents=True)
    words = [
        {"text": "hello", "start_s": 101.0, "end_s": 101.5},
        {"text": "fuck", "start_s": 110.0, "end_s": 110.4},
        {"text": "later", "start_s": 140.0, "end_s": 140.5},
    ]
    (transcripts / "base_abc.json").write_text(
        json.dumps({"spans": [{"start_s": 95.0, "end_s": 120.0, "words": words}]}),
        encoding="utf-8",
    )
    (transcripts / "broken.json").write_text("{not json", encoding="utf-8")
    chat = tmp_path / "interim" / "chat"
    chat.mkdir(parents=True)
    pl.DataFrame(
        {"offset_s": [99.0, 105.0, 129.0, 200.0], "text": ["early", "gg", "lol", "after"]}
    ).write_parquet(chat / f"{vod}.parquet")

    source = ttr.data_text_source(tmp_path)
    text = source(vod, 100.0, 130.0)
    assert text.spoken == ("hello", "fuck")
    assert text.spoken_coverage == pytest.approx(20 / 30)
    assert text.chat == ("gg", "lol")
    none = source("9000000002", 0.0, 30.0)
    assert none == ttr.ClipText(None, 0.0, None)


# --- selection ---------------------------------------------------------------------------------


def test_selection_leaves_out_shared_moments_and_balances_each_vod() -> None:
    # Ours 0 s, baseline 5 s: one shared moment (IoU 25/35 ≥ 0.5), left out of both.
    inputs = [
        pair("9000000001", spaced(0, 10), [5.0, *spaced(5050, 9)]),
        pair("9000000002", spaced(0, 10), spaced(5000, 10)),
    ]
    sel = ttr.select_clips(inputs, n_per_method=10, seed=1)
    assert sel.n_per_method == 10
    by = {(c.method, c.video_id) for c in sel.clips}
    assert by == {(m, v) for m in ttr.METHODS for v in ("9000000001", "9000000002")}
    for vod in ("9000000001", "9000000002"):
        counts = [sum(c.video_id == vod and c.method == m for c in sel.clips) for m in ttr.METHODS]
        assert counts == [5, 5]
    assert len(sel.shared) == 2
    assert {(s["method"], s["rank"]) for s in sel.shared} == {("ours", 1), ("baseline", 1)}
    assert not any(c.candidate.start_s in (0.0, 5.0) for c in sel.clips if c.video_id.endswith("1"))
    # Taken rank by rank: the best remaining ranks first.
    ranks = sorted(c.candidate.rank for c in sel.clips if c.method == "ours")
    assert ranks == [1, 2, 2, 3, 3, 4, 4, 5, 5, 6]


def test_selection_skips_profane_and_hand_skipped_clips() -> None:
    flagged_at = 200.0

    def text(video_id: str, start_s: float, end_s: float) -> ttr.ClipText:
        return ttr.ClipText(("shit",) if start_s == flagged_at else ("nice",), 1.0, None)

    inputs = [pair("9000000001", spaced(0, 10), spaced(5000, 10))]
    sel = ttr.select_clips(
        inputs, n_per_method=3, seed=0, text_source=text, skip_times=[("9000000001", 5010.0)]
    )
    ours = [c.candidate.start_s for c in sel.clips if c.method == "ours"]
    base = [c.candidate.start_s for c in sel.clips if c.method == "baseline"]
    assert ours == [0.0, 100.0, 300.0]
    assert base == [5100.0, 5200.0, 5300.0]
    reasons = {(s["method"], s["start_s"]): s["reason"] for s in sel.skipped}
    assert reasons == {("ours", 200.0): "profanity", ("baseline", 5000.0): "skipped by hand"}
    assert all(not c.profanity.flagged for c in sel.clips)


def test_selection_only_considers_the_top_max_rank() -> None:
    inputs = [pair("9000000001", spaced(0, 20), spaced(5000, 20))]
    with pytest.raises(TasteTestError, match="only 10 clips per method"):
        ttr.select_clips(inputs, n_per_method=12, seed=0)
    sel = ttr.select_clips(inputs, n_per_method=12, seed=0, max_rank=12)
    assert max(c.candidate.rank for c in sel.clips) == 12


def test_selection_with_too_few_clips_fails_unless_allowed() -> None:
    inputs = [pair("9000000001", spaced(0, 4), spaced(5000, 10))]
    with pytest.raises(TasteTestError, match="only 4 clips per method"):
        ttr.select_clips(inputs, seed=0)
    sel = ttr.select_clips(inputs, seed=0, allow_fewer=True)
    assert sel.n_per_method == 4
    assert len(sel.clips) == 8
    same = [pair("9000000001", spaced(0, 3), spaced(0, 3))]
    with pytest.raises(TasteTestError, match="no clips left"):
        ttr.select_clips(same, seed=0, allow_fewer=True)


def test_selection_rejects_mismatched_or_repeated_vods() -> None:
    mismatched = MethodPair(
        ours=result("9000000001", "lightgbm-v1", [0.0]),
        baseline=result("9000000002", "chat_spike", [500.0]),
    )
    with pytest.raises(TasteTestError, match="different VODs"):
        ttr.select_clips([mismatched], seed=0)
    twice = [pair("9000000001", [0.0], [500.0])] * 2
    with pytest.raises(TasteTestError, match="given twice"):
        ttr.select_clips(twice, seed=0)


def test_selection_is_seeded() -> None:
    inputs = [pair(f"900000000{v}", spaced(0, 10), spaced(5000, 10)) for v in range(1, 4)]

    def picked(seed: int) -> list[tuple[str, str, int]]:
        sel = ttr.select_clips(inputs, n_per_method=4, seed=seed)
        return [(c.method, c.video_id, c.candidate.rank) for c in sel.clips]

    assert picked(3) == picked(3)
    # 4 clips from 3 VODs: which VOD gives the second-round clip depends on the seed.
    assert len({tuple(picked(s)) for s in range(10)}) > 1


# --- build -------------------------------------------------------------------------------------


def build(tmp_path: Path, *, seed: int = 7, test_id: str = "rt-1") -> ttr.BuiltRatingTest:
    video = video_file(tmp_path)
    inputs = [
        pair("9000000001", spaced(0, 10), spaced(5000, 10), video),
        pair("9000000002", spaced(0, 10), spaced(5000, 10), video),
    ]
    sel = ttr.select_clips(inputs, n_per_method=10, seed=seed)
    return ttr.build_rating_test(
        sel,
        tmp_path / test_id,
        ttr.RatingBuildOptions(test_id=test_id, seed=seed),
        renderer=fake_render,
        clip_cache=tmp_path / "clips",
        git_sha="abc123",
        now=NOW,
    )


def page_data(page: Path) -> dict[str, Any]:
    text = page.read_text(encoding="utf-8")
    start = text.index("const TEST = ") + len("const TEST = ")
    return json.loads(text[start : text.index(";\n", start)].replace("<\\/", "</"))


def test_build_writes_a_blind_page_and_a_private_key(tmp_path: Path) -> None:
    built = build(tmp_path)
    page_dir = built.page.parent
    assert built.key.parent == page_dir.parent  # the key is never inside the folder raters get
    assert (built.n_clips, built.n_per_method, built.n_rendered, built.n_reused) == (20, 10, 20, 0)
    files = sorted(p.relative_to(page_dir).as_posix() for p in page_dir.rglob("*") if p.is_file())
    assert files == ["index.html"] + [f"media/clip-{i:02d}.mp4" for i in range(1, 21)]

    key = json.loads(built.key.read_text(encoding="utf-8"))
    text = built.page.read_text(encoding="utf-8")
    # Nothing on the page tells the methods apart: no method, scorer, VOD, rank or time.
    secrets = {"ours", "baseline", "lightgbm", "chat_spike", "9000000001", "9000000002", "rank"}
    secrets |= {c["candidate_id"] for c in key["clips"]}
    secrets |= {c["clip_file"] for c in key["clips"]}
    secrets |= {f"{c['start_s']:.3f}" for c in key["clips"]}
    lowered = text.casefold()
    assert not [s for s in secrets if s.casefold() in lowered]
    data = page_data(built.page)
    assert data == {
        "format": ttr.ANSWERS_FORMAT,
        "test_id": "rt-1",
        "columns": list(ttr.CSV_COLUMNS),
        "clips": [{"id": f"clip-{i:02d}", "src": f"media/clip-{i:02d}.mp4"} for i in range(1, 21)],
    }

    # The key maps each neutral ID to the clip that was actually placed there.
    assert key["format"] == ttr.KEY_FORMAT
    assert [c["clip_id"] for c in key["clips"]] == [f"clip-{i:02d}" for i in range(1, 21)]
    assert sum(c["method"] == "ours" for c in key["clips"]) == 10
    for clip in key["clips"]:
        media = page_dir / "media" / f"{clip['clip_id']}.mp4"
        assert media.read_text(encoding="utf-8") == f"{clip['start_s']:.3f}-{clip['end_s']:.3f}"
    assert key["git_sha"] == "abc123"
    assert key["created_at"] == "2026-12-17T12:00:00Z"


def test_build_shuffles_methods_with_the_seed(tmp_path: Path) -> None:
    runs = iter(range(100))

    def methods(seed: int) -> list[str]:
        built = build(tmp_path / str(next(runs)), seed=seed)
        return [c["method"] for c in json.loads(built.key.read_text(encoding="utf-8"))["clips"]]

    first = methods(7)
    assert first == methods(7)  # same seed, same order
    assert first != ["ours", "baseline"] * 10  # not left in selection order
    assert len({tuple(methods(s)) for s in range(4)}) > 1


def test_page_media_share_one_timestamp_and_are_copies(tmp_path: Path) -> None:
    built = build(tmp_path)
    files = [*sorted((built.page.parent / "media").iterdir()), built.page]
    assert {f.stat().st_mtime for f in files} == {NOW.timestamp()}
    for f in files[:-1]:
        assert not f.is_symlink()
        assert f.stat().st_nlink == 1


def test_build_reuses_the_cache_and_refuses_an_existing_test(tmp_path: Path) -> None:
    build(tmp_path)
    again = build(tmp_path, test_id="rt-2")
    assert (again.n_rendered, again.n_reused) == (0, 20)
    with pytest.raises(TasteTestError, match="already holds"):
        build(tmp_path, test_id="rt-2")


def test_build_without_video_needs_cached_clips(tmp_path: Path) -> None:
    sel = ttr.select_clips([pair("9000000001", spaced(0, 10), spaced(5000, 10))], seed=0)
    with pytest.raises(TasteTestError, match="isn't rendered"):
        ttr.build_rating_test(
            sel, tmp_path / "rt", ttr.RatingBuildOptions(test_id="rt", seed=0), renderer=None
        )
    assert not (tmp_path / "rt" / "page").exists()


# --- answers and statistics --------------------------------------------------------------------


def write_key(path: Path, methods: list[str]) -> Path:
    clips = [
        {
            "clip_id": f"clip-{i:02d}",
            "method": m,
            "video_id": "9000000001",
            "scorer": "lightgbm-v1" if m == "ours" else "chat_spike",
            "start_s": 100.0 * i,
            "end_s": 100.0 * i + 30,
        }
        for i, m in enumerate(methods, start=1)
    ]
    key = {
        "format": ttr.KEY_FORMAT,
        "test_id": "rt-1",
        "git_sha": "abc123",
        "seed": 1,
        "sources": [{"video_id": "9000000001"}],
        "shared": [],
        "skipped": [],
        "clips": clips,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(key), encoding="utf-8")
    return path


def write_answers(
    path: Path,
    code: str,
    ratings: dict[str, int | None],
    *,
    submitted: str = "2026-12-18T10:00:00Z",
    comments: dict[str, str] | None = None,
) -> Path:
    data = {
        "format": ttr.ANSWERS_FORMAT,
        "test_id": "rt-1",
        "rater_code": code,
        "submitted_at": submitted,
        "answers": [
            {
                "clip_id": clip,
                "position": n,
                "rating": rating,
                "played": True,
                "comment": (comments or {}).get(clip, ""),
            }
            for n, (clip, rating) in enumerate(ratings.items(), start=1)
        ],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def sheet(code: str, ratings: dict[str, int | None]) -> ttr.RatingSheet:
    answers = tuple(
        ttr.Answer(clip, rating, True, n, "")
        for n, (clip, rating) in enumerate(ratings.items(), start=1)
    )
    return ttr.RatingSheet(Path(f"{code}.json"), code, code, "", answers)


KEY4 = {
    "clips": [
        {"clip_id": f"c{i}", "method": m}
        for i, m in enumerate(["ours", "ours", "baseline", "baseline"], 1)
    ]
}


def test_known_answer_means_and_paired_difference() -> None:
    # Rater 1 rates ours 5 and 3, the baseline 2 and 2: +2. Rater 2 rates ours 4 and the
    # baseline 1, skipping one of each: +3. Rater 3 rates only ours, so has no difference.
    sheets = [
        sheet("R-AAAA", {"c1": 5, "c2": 3, "c3": 2, "c4": 2}),
        sheet("R-BBBB", {"c1": 4, "c2": None, "c3": 1, "c4": None}),
        sheet("R-CCCC", {"c1": 1}),
    ]
    summary = ttr.summarize_ratings(KEY4, sheets, seed=0, n_resamples=200, min_raters=2)
    assert summary["methods"]["ours"]["mean"] == pytest.approx((5 + 3 + 4 + 1) / 4, abs=1e-4)
    assert summary["methods"]["baseline"]["mean"] == pytest.approx((2 + 2 + 1) / 3, abs=1e-4)
    assert summary["paired_difference"]["mean"] == pytest.approx(2.5, abs=1e-4)
    assert summary["n_raters"] == 3
    assert summary["n_raters_rated_both"] == 2
    assert summary["methods"]["ours"]["distribution"] == {"1": 1, "2": 0, "3": 1, "4": 1, "5": 1}
    assert summary["paired_difference"]["raters_higher_for_ours"] == 2
    low, high = summary["paired_difference"]["ci95_two_way_bootstrap"]
    assert low <= 2.5 <= high


def test_constant_ratings_give_exact_intervals() -> None:
    sheets = [sheet(f"R-{c}AAA", {"c1": 4, "c2": 4, "c3": 2, "c4": 2}) for c in "ABCDEFGHJKLM"]
    summary = ttr.summarize_ratings(KEY4, sheets, seed=3, n_resamples=300)
    assert summary["methods"]["ours"]["ci95_two_way_bootstrap"] == [4.0, 4.0]
    assert summary["methods"]["baseline"]["ci95_two_way_bootstrap"] == [2.0, 2.0]
    assert summary["paired_difference"]["ci95_two_way_bootstrap"] == [2.0, 2.0]
    assert summary["verdict"]["result"] == "ours rated higher"


def test_bootstrap_resamples_raters_and_clips() -> None:
    # Every rater agrees exactly, so only the clips vary: a raters-only bootstrap would give
    # a zero-width interval, the two-way one must not.
    sheets = [sheet(f"R-{c}AAA", {"c1": 5, "c2": 1, "c3": 3, "c4": 3}) for c in "ABCDEFGHJKLM"]
    summary = ttr.summarize_ratings(KEY4, sheets, seed=0, n_resamples=500)
    low, high = summary["methods"]["ours"]["ci95_two_way_bootstrap"]
    assert low < 3 < high
    assert summary["verdict"]["result"] == "no clear difference"


def test_bootstrap_is_seeded() -> None:
    rng = np.random.default_rng(5)
    matrix = rng.integers(1, 6, size=(12, 20)).astype(float)
    ours, base = np.arange(10), np.arange(10, 20)
    one = ttr.two_way_bootstrap(matrix, ours, base, seed=9, n_resamples=300)
    assert one == ttr.two_way_bootstrap(matrix, ours, base, seed=9, n_resamples=300)
    assert one != ttr.two_way_bootstrap(matrix, ours, base, seed=10, n_resamples=300)


def test_bootstrap_reports_skipped_resamples_and_message(tmp_path: Path) -> None:
    key = write_key(tmp_path / "test" / "key.json", ["ours", "baseline"])
    answers = tmp_path / "test" / "answers"
    # Rater A rates only our clip, so a resample that draws only A has no paired difference.
    write_answers(answers / "a.json", "R-AAAA", {"clip-01": 5})
    write_answers(answers / "b.json", "R-BBBB", {"clip-01": 4, "clip-02": 2})
    done = ttr.analyze_ratings(key, [answers], tmp_path / "out", seed=0, n_resamples=400)
    dropped = done.summary["bootstrap"]["dropped_resamples"]
    assert 0 < dropped < 200
    assert done.summary["paired_difference"]["ci95_two_way_bootstrap"] is not None
    markdown = done.markdown_path.read_text(encoding="utf-8")
    assert f"{dropped} of 400 resamples had no usable votes and were skipped" in markdown


def test_bootstrap_reports_no_skipped_resamples_or_message(tmp_path: Path) -> None:
    key = write_key(tmp_path / "test" / "key.json", ["ours", "baseline"])
    answers = tmp_path / "test" / "answers"
    write_answers(answers / "a.json", "R-AAAA", {"clip-01": 5, "clip-02": 2})
    write_answers(answers / "b.json", "R-BBBB", {"clip-01": 4, "clip-02": 1})
    done = ttr.analyze_ratings(key, [answers], tmp_path / "out", seed=0, n_resamples=400)
    assert done.summary["bootstrap"]["dropped_resamples"] == 0
    assert done.summary["paired_difference"]["ci95_two_way_bootstrap"] is not None
    markdown = done.markdown_path.read_text(encoding="utf-8")
    assert "had no usable votes" not in markdown


def test_bootstrap_interval_unavailable_when_over_half_resamples_skipped(
    tmp_path: Path,
) -> None:
    key = write_key(tmp_path / "test" / "key.json", ["ours", "baseline"])
    answers = tmp_path / "test" / "answers"
    # No rater rates both methods, so no resample has a paired difference.
    write_answers(answers / "a.json", "R-AAAA", {"clip-01": 5})
    write_answers(answers / "b.json", "R-BBBB", {"clip-02": 2})
    done = ttr.analyze_ratings(key, [answers], tmp_path / "out", seed=0, n_resamples=400)
    assert done.summary["bootstrap"]["dropped_resamples"] == 400
    assert done.summary["paired_difference"]["ci95_two_way_bootstrap"] is None
    markdown = done.markdown_path.read_text(encoding="utf-8")
    assert "400 of 400 resamples had no usable votes and were skipped" in markdown


def test_simulated_studies_reach_the_expected_verdicts() -> None:
    rng = np.random.default_rng(0)
    clips = {
        "clips": [
            {"clip_id": f"c{i}", "method": "ours" if i < 10 else "baseline"} for i in range(20)
        ]
    }

    def study(shift: float, n_raters: int) -> str:
        sheets = []
        quality = rng.normal(3, 0.4, size=20) + np.where(np.arange(20) < 10, shift, 0)
        for r in range(n_raters):
            leniency = rng.normal(0, 0.5)
            ratings = np.clip(np.rint(quality + leniency + rng.normal(0, 0.5, 20)), 1, 5)
            sheets.append(sheet(f"R-{r:04d}", {f"c{i}": int(v) for i, v in enumerate(ratings)}))
        return ttr.summarize_ratings(clips, sheets, seed=0, n_resamples=500)["verdict"]["result"]

    assert study(1.5, 12) == "ours rated higher"
    assert study(-1.5, 12) == "baseline rated higher"
    assert study(1.5, 6) == "too few raters"


def test_verdict_rule() -> None:
    assert ttr.rating_verdict(10, [0.1, 0.9])["result"] == "ours rated higher"
    assert ttr.rating_verdict(10, [-0.9, -0.1])["result"] == "baseline rated higher"
    assert ttr.rating_verdict(10, [-0.1, 0.9])["result"] == "no clear difference"
    assert ttr.rating_verdict(9, [0.1, 0.9])["result"] == "too few raters"
    assert ttr.rating_verdict(10, None)["result"] == "no clear difference"


def test_load_sheets_reads_json_and_csv_and_keeps_a_raters_latest(tmp_path: Path) -> None:
    answers = tmp_path / "answers"
    write_answers(answers / "a.json", "R-AAAA", {"clip-01": 3}, submitted="2026-12-18T10:00:00Z")
    write_answers(answers / "b.json", "r-aaaa", {"clip-01": 5}, submitted="2026-12-18T11:00:00Z")
    with (answers / "c.csv").open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(ttr.CSV_COLUMNS)
        writer.writerow(
            [
                ttr.ANSWERS_FORMAT,
                "rt-1",
                "R-CCCC",
                "2026-12-18T09:00:00Z",
                "clip-01",
                2,
                4,
                "true",
                'fine, "ok"\nreally',
            ]
        )
        writer.writerow(
            [
                ttr.ANSWERS_FORMAT,
                "rt-1",
                "R-CCCC",
                "2026-12-18T09:00:00Z",
                "clip-02",
                1,
                "",
                "false",
                "",
            ]
        )
    sheets, replaced = ttr.load_rating_sheets([answers], "rt-1")
    assert [s.rater_code for s in sorted(sheets, key=lambda s: s.rater_code)] == [
        "R-AAAA",
        "R-CCCC",
    ]
    assert replaced == [(answers / "a.json", answers / "b.json")]
    by = {s.rater_code: s for s in sheets}
    assert by["R-AAAA"].answers[0].rating == 5
    csv_answers = by["R-CCCC"].answers
    assert [(a.clip_id, a.rating, a.played, a.position) for a in csv_answers] == [
        ("clip-01", 4, True, 2),
        ("clip-02", None, False, 1),
    ]
    assert csv_answers[0].comment == 'fine, "ok"\nreally'
    assert sheets == sorted(sheets, key=lambda s: s.digest)


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda d: d.update(test_id="other"), "is for test"),
        (lambda d: d.update(format="x"), "isn't a rating answer file"),
        (lambda d: d.update(rater_code="Ada Lovelace"), "no valid rater code"),
        (lambda d: d["answers"][0].update(rating=6), "isn't 1-5"),
        (lambda d: d["answers"][0].update(rating=True), "rating True isn't 1-5"),
        (lambda d: d["answers"].append(dict(d["answers"][0])), "answers a clip twice"),
        (lambda d: d["answers"][0].pop("clip_id"), "has no clip_id"),
    ],
)
def test_bad_answer_files_are_rejected(
    tmp_path: Path, mutate: Callable[[dict[str, Any]], object], message: str
) -> None:
    path = write_answers(tmp_path / "a.json", "R-AAAA", {"clip-01": 3})
    data = json.loads(path.read_text(encoding="utf-8"))
    mutate(data)
    path.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(TasteTestError, match=message):
        ttr.load_rating_sheets([path], "rt-1")


def test_analyze_writes_reproducible_anonymous_results(tmp_path: Path) -> None:
    methods = ["ours", "baseline"] * 2
    key = write_key(tmp_path / "test" / "key.json", methods)
    answers = tmp_path / "test" / "answers"
    write_answers(
        answers / "1.json",
        "R-AAAA",
        {"clip-01": 5, "clip-02": 2, "clip-03": 4, "clip-04": 3},
        comments={"clip-02": "Ada said this was boring"},
    )
    write_answers(
        answers / "2.json", "R-BBBB", {"clip-01": 4, "clip-02": 1, "clip-03": None, "clip-04": 2}
    )
    out = tmp_path / "experiments" / "exp-011-taste-test"
    done = ttr.analyze_ratings(key, [answers], out, seed=0, n_resamples=200, git_sha="def456")

    summary = json.loads(done.summary_path.read_text(encoding="utf-8"))
    assert summary["format"] == ttr.SUMMARY_FORMAT
    assert summary["scorers"] == {"ours": ["lightgbm-v1"], "baseline": ["chat_spike"]}
    assert summary["methods"]["ours"]["mean"] == pytest.approx(13 / 3, abs=1e-4)
    assert summary["methods"]["baseline"]["mean"] == pytest.approx(8 / 4, abs=1e-4)
    assert summary["paired_difference"]["mean"] == pytest.approx(
        ((4.5 - 2.5) + (4 - 1.5)) / 2, abs=1e-4
    )
    assert summary["verdict"]["result"] == "too few raters"

    # The README's numbers can be recomputed from ratings.csv alone.
    with done.ratings_path.open(encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    assert {r["rater"] for r in rows} == {"rater_1", "rater_2"}
    ours = [int(r["rating"]) for r in rows if r["method"] == "ours"]
    assert sum(ours) / len(ours) == pytest.approx(summary["methods"]["ours"]["mean"], abs=1e-4)
    # No codes, comments or names reach experiments/; comments stay next to the key.
    published = "".join(p.read_text(encoding="utf-8") for p in out.iterdir())
    assert "R-AAAA" not in published
    assert "Ada" not in published
    comments_path = done.comments_path
    assert comments_path is not None
    assert comments_path == key.parent / "comments.md"
    assert "Ada said" in comments_path.read_text(encoding="utf-8")
    assert "Verdict: **too few raters**" in done.markdown_path.read_text(encoding="utf-8")

    # A rerun without comments removes the stale comments file.
    write_answers(answers / "1.json", "R-AAAA", {"clip-01": 5})
    ttr.analyze_ratings(key, [answers], out, seed=0, n_resamples=200)
    assert not (key.parent / "comments.md").exists()


def test_analyze_never_invents_results(tmp_path: Path) -> None:
    key = write_key(tmp_path / "key.json", ["ours", "baseline"])
    out = tmp_path / "out"
    (tmp_path / "answers").mkdir()
    with pytest.raises(TasteTestError, match="no answer files"):
        ttr.analyze_ratings(key, [tmp_path / "answers"], out)
    write_answers(tmp_path / "answers" / "1.json", "R-AAAA", {"clip-01": None})
    with pytest.raises(TasteTestError, match="no ratings"):
        ttr.analyze_ratings(key, [tmp_path / "answers"], out)
    write_answers(tmp_path / "answers" / "1.json", "R-AAAA", {"clip-99": 3})
    with pytest.raises(TasteTestError, match="unknown clip"):
        ttr.analyze_ratings(key, [tmp_path / "answers"], out)
    assert not out.exists()


def test_experiment_config_matches_the_code() -> None:
    config = yaml.safe_load(
        (REPO / "experiments" / "exp-011-taste-test" / "config.yaml").read_text(encoding="utf-8")
    )
    assert config["build"]["n_per_method"] == ttr.DEFAULT_CLIPS_PER_METHOD
    assert config["build"]["max_rank"] == ttr.DEFAULT_MAX_RANK
    check = ttr.ProfanityCheck()
    assert config["build"]["profanity_check"]["chat_share"] == check.chat_share
    assert config["build"]["profanity_check"]["chat_min_hits"] == check.chat_min_hits
    assert config["analysis"]["n_resamples"] == ttr.N_RESAMPLES
    assert config["analysis"]["min_raters"] == ttr.MIN_RATERS
    assert config["analysis"]["seed"] == 0
