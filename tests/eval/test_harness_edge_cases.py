"""Edge-case tests for `autoclipper.eval.harness` beyond test_harness.py."""

import json
from dataclasses import replace
from pathlib import Path

import polars as pl
import pytest

from autoclipper.eval.harness import (
    MOMENT_COLUMNS,
    EvalResult,
    _empty,
    evaluate,
    evaluate_mean,
    write_report,
)


def candidates_frame(rows: list[tuple[str, str, float, float, float]]) -> pl.DataFrame:
    return pl.DataFrame(
        rows,
        schema={
            "video_id": pl.String,
            "candidate_id": pl.String,
            "start_s": pl.Float64,
            "end_s": pl.Float64,
            "score": pl.Float64,
        },
        orient="row",
    )


def moments_frame(
    rows: list[tuple[str, str, float, float, list[str]]], clip_position: str = "end"
) -> pl.DataFrame:
    return pl.DataFrame(
        rows,
        schema={
            "video_id": pl.String,
            "moment_id": pl.String,
            "start_s": pl.Float64,
            "end_s": pl.Float64,
            "clip_ids": pl.List(pl.String),
        },
        orient="row",
    ).with_columns(clip_position=pl.lit(clip_position))


def clips_frame(views: dict[str, tuple[str, int]]) -> pl.DataFrame:
    return pl.DataFrame(
        {
            "clip_id": list(views),
            "video_id": [v for v, _ in views.values()],
            "view_count": [n for _, n in views.values()],
        }
    )


def base_inputs() -> tuple[pl.DataFrame, pl.DataFrame, pl.DataFrame]:
    candidates = candidates_frame([("a", "a:c0", 0.0, 30.0, 1.0)])
    moments = moments_frame([("a", "a:m0", 5.0, 35.0, ["x1"])])
    return candidates, moments, clips_frame({"x1": ("a", 10)})


def test_empty_moments_exclude_every_vod_and_have_no_label_rules(tmp_path: Path) -> None:
    candidates, moments, clips = base_inputs()

    result = evaluate(candidates, moments.clear(), clips, seed=0)

    assert result.clip_position is None
    assert result.label_rules_version is None
    assert result.excluded == {"a": "no observed moments"}
    assert result.per_vod["hit_rate_at_10"].to_list() == [None]
    assert all(interval is None for interval in result.summary.values())

    _, summary_path = write_report(
        result,
        tmp_path / "run",
        run_id="r",
        dataset_version="v",
        git_sha="abc",
        seed=0,
        scorer="s",
    )
    text = summary_path.read_text(encoding="utf-8")
    assert "n/a (no moments)" in text
    assert "- Split: not given" in text
    assert "| hit_rate_at_10 | n/a | n/a | 0 |" in text


def test_label_rules_version_is_none_for_an_unknown_clip_position() -> None:
    candidates, moments, clips = base_inputs()
    result = evaluate(candidates, moments, clips, seed=0)

    assert result.label_rules_version == "v1"
    assert replace(result, clip_position="middle").label_rules_version is None
    assert replace(result, clip_position="start").label_rules_version == "v0"
    assert replace(result, clip_position=None).label_rules_version is None


def test_evaluate_mean_averages_runs_and_propagates_exclusions() -> None:
    moments = moments_frame([("a", "a:m0", 0.0, 30.0, ["x"]), ("b", "b:m0", 0.0, 30.0, ["y"])])
    clips = clips_frame({"x": ("a", 10), "y": ("b", 10)})
    hit = candidates_frame([("a", "a:c", 0.0, 30.0, 1.0), ("b", "b:c", 0.0, 30.0, 1.0)])
    miss = candidates_frame(
        [
            ("a", "a:c", 500.0, 530.0, 1.0),
            ("b", "b:c", 500.0, 530.0, 1.0),
            ("b", "b:c2", 600.0, 630.0, 0.5),
        ]
    )

    result = evaluate_mean([hit, miss], moments, clips, seed=0, video_ids=["a", "b"])

    rows = {row["video_id"]: row for row in result.per_vod.iter_rows(named=True)}
    assert rows["a"]["hit_rate_at_10"] == pytest.approx(0.5)
    assert rows["b"]["hit_rate_at_10"] == pytest.approx(0.5)
    assert rows["a"]["n_candidates"] == 1
    assert rows["b"]["n_candidates"] == 2  # ((1 + 2) / 2) rounded to an integer count
    assert result.clip_position == "end"
    assert result.n_vods == 2

    flagged = evaluate_mean(
        [hit, miss], moments, clips, seed=0, video_ids=["a"], flagged_video_ids=["a"]
    )
    assert flagged.per_vod["video_id"].to_list() == ["a"]
    assert flagged.excluded == {"a": "clip snapshot flagged: excluded from view-weighted metrics"}
    assert flagged.summary["hit_rate_at_10"] is not None
    assert flagged.summary["top_clip_recall_at_10"] is None


def test_duplicate_moment_ids_and_missing_clip_columns_are_rejected() -> None:
    candidates, moments, clips = base_inputs()

    with pytest.raises(ValueError, match="moment_id more than once"):
        evaluate(candidates, pl.concat([moments, moments]), clips, seed=0)
    with pytest.raises(ValueError, match="clips is missing columns: view_count"):
        evaluate(candidates, moments, clips.drop("view_count"), seed=0)
    with pytest.raises(ValueError, match="clips is missing columns: clip_id"):
        evaluate(candidates, moments, clips.drop("clip_id"), seed=0)


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda m: m.with_columns(end_s=pl.lit(float("inf"))), "moments has a start_s or end_s"),
        (lambda m: m.with_columns(end_s=pl.col("start_s")), "moments has an interval"),
    ],
)
def test_bad_moment_bounds_are_rejected(change: object, message: str) -> None:
    candidates, moments, clips = base_inputs()

    with pytest.raises(ValueError, match=message):
        evaluate(candidates, change(moments), clips, seed=0)  # type: ignore[operator]


@pytest.mark.parametrize(
    ("which", "column", "cast", "message"),
    [
        ("moments", "video_id", pl.Categorical, "moments.video_id must be strings"),
        ("moments", "start_s", pl.String, "moments.start_s must be numeric"),
        ("clips", "clip_id", pl.Categorical, "clips.clip_id must be strings"),
        ("clips", "view_count", pl.String, "clips.view_count must be numeric"),
        ("candidates", "candidate_id", pl.Categorical, "candidates.candidate_id must be strings"),
    ],
)
def test_wrong_column_types_are_rejected(
    which: str, column: str, cast: pl.DataType, message: str
) -> None:
    candidates, moments, clips = base_inputs()
    frames = {"candidates": candidates, "moments": moments, "clips": clips}
    frames[which] = frames[which].with_columns(pl.col(column).cast(cast))

    with pytest.raises(ValueError, match=message):
        evaluate(frames["candidates"], frames["moments"], frames["clips"], seed=0)


def test_write_report_records_inputs_and_an_overwrite_replaces_the_report(
    tmp_path: Path,
) -> None:
    candidates, moments, clips = base_inputs()
    result = evaluate(candidates, moments, clips, seed=0)
    out_dir = tmp_path / "run"
    inputs = [tmp_path / "candidates.parquet", tmp_path / "moments.parquet"]

    metrics_path, _ = write_report(
        result,
        out_dir,
        run_id="first",
        dataset_version="v",
        git_sha="abc",
        seed=0,
        scorer="s",
        inputs=inputs,
    )
    assert json.loads(metrics_path.read_text(encoding="utf-8"))["inputs"] == [
        str(path) for path in inputs
    ]

    write_report(
        result,
        out_dir,
        run_id="second",
        dataset_version="v",
        git_sha="abc",
        seed=0,
        scorer="s",
    )
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
    assert metrics["run_id"] == "second"
    assert metrics["created_at"].endswith("Z")
    assert metrics["split"] is None


def test_empty_frame_helper_has_the_named_columns_typed_by_polars() -> None:
    frame = _empty(MOMENT_COLUMNS)

    assert frame.columns == list(MOMENT_COLUMNS)
    assert frame.height == 0


def test_eval_result_defaults_clip_position_to_none() -> None:
    candidates, moments, clips = base_inputs()
    result = evaluate(candidates, moments, clips, seed=0)
    bare = EvalResult(result.per_vod, result.summary, result.n_vods, result.excluded)

    assert bare.clip_position is None
    assert isinstance(bare, EvalResult)
