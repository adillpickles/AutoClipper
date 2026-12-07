"""Evaluate a scorer's candidates against viewer-clip moments and write a report.

`evaluate` computes, per VOD, hit rate@10, top-clip recall@10 and NDCG@10 (docs/ml/evaluation.md
§ 3), averages them over VODs with 95% bootstrap intervals that resample VODs, and records
which VODs were excluded and why. `write_report` saves ``metrics.json`` and ``summary.md`` to a
run directory, normally ``artifacts/reports/<run_id>/``.

Inputs are Polars frames:

- **candidates:** ``video_id``, ``candidate_id``, ``start_s``, ``end_s``, ``score``: every
  candidate the scorer produced for each VOD, made without access to clips. Only the top 10 per
  VOD by score count.
- **moments:** the ``moments`` table (`autoclipper.labels.moments`) from the same clips snapshot.
  Its ``clip_position`` column names how clip positions were read; every row must use the same
  rule, and the report records it with its label rules version so v0 and v1 numbers don't mix.
- **clips:** the ``clips`` table rows of that snapshot (``clip_id``, ``video_id``,
  ``view_count``), for the 5 most-viewed clips per VOD and each moment's strength (NDCG@10). A
  clip listed twice counts once, with its higher view count.

The VODs evaluated are those in `video_ids` (the test VODs of the split), by default every VOD
with candidates; moments of other VODs are ignored, so a dataset-wide moments table is fine. A
VOD without moments is excluded from both metrics; a VOD whose clip snapshot is flagged
(``flagged_video_ids``, labeling.md § 7) is excluded from the view-weighted metrics, top-clip
recall and NDCG, only.
"""

import json
import subprocess
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Final

import polars as pl

from autoclipper.eval.bootstrap import Interval, bootstrap_mean
from autoclipper.eval.metrics import (
    TOL_S,
    TOP_CLIPS,
    TOP_K,
    Candidate,
    Moment,
    hit_rate_at_k,
    moment_strengths,
    ndcg_at_k,
    top_clip_moments,
    top_clip_recall_at_k,
)
from autoclipper.labels.annotations import LABEL_RULES

# 2: adds ``clip_position`` and ``label_rules_version`` (#126). 3: adds ``ndcg_at_10`` (#346).
REPORT_SCHEMA_VERSION: Final = 3
CANDIDATE_COLUMNS: Final = ("video_id", "candidate_id", "start_s", "end_s", "score")
MOMENT_COLUMNS: Final = ("video_id", "moment_id", "start_s", "end_s", "clip_ids", "clip_position")
CLIP_COLUMNS: Final = ("clip_id", "video_id", "view_count")
METRICS: Final = ("hit_rate_at_10", "top_clip_recall_at_10", "ndcg_at_10")
LEGACY_METRICS: Final = METRICS[:2]
"""The metrics exp-004 to exp-006 report; their runners keep to these so they still reproduce."""


@dataclass(frozen=True, slots=True)
class EvalResult:
    """Per-VOD metrics and their averages.

    Attributes:
        per_vod: One row per evaluated VOD: ``video_id``, ``n_candidates``, ``n_moments``,
            the `METRICS` (null where the VOD is excluded) and ``excluded_reason``.
        summary: For each metric, its `Interval` over the VODs that have it (None if none do).
        n_vods: VODs in the population.
        excluded: ``{video_id: reason}`` for VODs left out of at least one metric.
        clip_position: The moments' ``clip_position`` (None when there are no moments).
    """

    per_vod: pl.DataFrame
    summary: dict[str, Interval | None]
    n_vods: int
    excluded: dict[str, str]
    clip_position: str | None = None

    @property
    def label_rules_version(self) -> str | None:
        """The label rules version that reads clip positions as `clip_position`, if any."""
        versions = [v for v, rule in LABEL_RULES.items() if rule.name == self.clip_position]
        return versions[0] if len(versions) == 1 else None


def evaluate(
    candidates: pl.DataFrame,
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    *,
    seed: int,
    video_ids: Iterable[str] | None = None,
    flagged_video_ids: Iterable[str] = (),
    k: int = TOP_K,
) -> EvalResult:
    """Score each VOD's top `k` candidates against its moments.

    Raises:
        ValueError: A column is missing or null, a ``candidate_id`` or ``moment_id`` repeats,
            a score or bound isn't finite, an interval ends before it starts, or the moments
            mix ``clip_position`` rules or use one no label rules version has.
    """
    _check(candidates, CANDIDATE_COLUMNS, "candidates", unique="candidate_id")
    if "clip_position" not in moments.columns:
        raise ValueError(
            "moments has no clip_position column: it was built before #126 and may read clip "
            "positions as starts; rebuild the dataset"
        )
    _check(moments, MOMENT_COLUMNS, "moments", unique="moment_id")
    positions = sorted(moments["clip_position"].unique().to_list())
    if len(positions) > 1:
        raise ValueError(f"moments mix clip_position rules: {', '.join(positions)}")
    known = {rule.name for rule in LABEL_RULES.values()}
    if positions and positions[0] not in known:
        raise ValueError(f"moments have an unknown clip_position {positions[0]!r}")
    clip_position = positions[0] if positions else None
    _check(clips, ("clip_id", "view_count"), "clips")
    if "video_id" not in clips.columns:
        raise ValueError("clips is missing columns: video_id")
    _check_types(candidates, moments, clips)
    for name, frame in (("candidates", candidates), ("moments", moments)):
        bounds = frame.select("start_s", "end_s")
        if not (bounds.select(pl.all().is_finite().all()).row(0) == (True, True)):
            raise ValueError(f"{name} has a start_s or end_s that isn't finite")
        if frame.filter(pl.col("end_s") <= pl.col("start_s")).height:
            raise ValueError(f"{name} has an interval that doesn't end after it starts")
    if not candidates["score"].is_finite().all():
        raise ValueError("candidates has a score that isn't finite")

    population = sorted(set(candidates["video_id"]) if video_ids is None else set(video_ids))
    if not population:
        raise ValueError("no VODs to evaluate: the candidates are empty and no video_ids given")
    flagged = set(flagged_video_ids)
    by_vod_candidates = candidates.partition_by("video_id", as_dict=True, include_key=True)
    by_vod_moments = moments.partition_by("video_id", as_dict=True, include_key=True)
    clip_views = (
        clips.filter(pl.col("video_id").is_not_null())
        .group_by("video_id", "clip_id")
        .agg(pl.col("view_count").max())
    )
    views_by_vod: dict[str, dict[str, int]] = {}
    for video_id, clip_id, views in clip_views.iter_rows():
        views_by_vod.setdefault(video_id, {})[clip_id] = views

    rows: list[dict[str, object]] = []
    excluded: dict[str, str] = {}
    for video_id in population:
        vod_candidates = [
            Candidate(r["candidate_id"], r["start_s"], r["end_s"], r["score"])
            for r in by_vod_candidates.get((video_id,), _empty(CANDIDATE_COLUMNS)).iter_rows(
                named=True
            )
        ]
        vod_moment_rows = list(
            by_vod_moments.get((video_id,), _empty(MOMENT_COLUMNS)).iter_rows(named=True)
        )
        vod_moments = [Moment(r["moment_id"], r["start_s"], r["end_s"]) for r in vod_moment_rows]
        hit = hit_rate_at_k(vod_candidates, vod_moments, k=k, tol_s=TOL_S)
        recall: float | None = None
        ndcg: float | None = None
        reason: str | None = None
        if not vod_moments:
            reason = "no observed moments"
        elif video_id in flagged:
            reason = "clip snapshot flagged: excluded from view-weighted metrics"
        else:
            clip_ids = {r["moment_id"]: r["clip_ids"] for r in vod_moment_rows}
            views = views_by_vod.get(video_id, {})
            top = top_clip_moments(clip_ids, views, n_clips=TOP_CLIPS)
            recall = top_clip_recall_at_k(vod_candidates, vod_moments, top, k=k, tol_s=TOL_S)
            ndcg = ndcg_at_k(
                vod_candidates, vod_moments, moment_strengths(clip_ids, views), k=k, tol_s=TOL_S
            )
            if recall is None:
                reason = "no clip views for top-clip recall"
            elif ndcg is None:
                reason = "no positive moment strength for NDCG"
        if reason is not None:
            excluded[video_id] = reason
        rows.append(
            {
                "video_id": video_id,
                "n_candidates": len(vod_candidates),
                "n_moments": len(vod_moments),
                "hit_rate_at_10": hit,
                "top_clip_recall_at_10": recall,
                "ndcg_at_10": ndcg,
                "excluded_reason": reason,
            }
        )
    per_vod = pl.DataFrame(
        rows,
        schema={
            "video_id": pl.String,
            "n_candidates": pl.Int64,
            "n_moments": pl.Int64,
            "hit_rate_at_10": pl.Float64,
            "top_clip_recall_at_10": pl.Float64,
            "ndcg_at_10": pl.Float64,
            "excluded_reason": pl.String,
        },
    )
    summary = {
        metric: bootstrap_mean(per_vod[metric].drop_nulls().to_list(), seed=seed)
        for metric in METRICS
    }
    return EvalResult(per_vod, summary, len(population), excluded, clip_position)


def evaluate_mean(
    runs: Sequence[pl.DataFrame],
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    *,
    seed: int,
    video_ids: Iterable[str] | None = None,
    flagged_video_ids: Iterable[str] = (),
    k: int = TOP_K,
) -> EvalResult:
    """Evaluate several candidate sets of one scorer and average them per VOD.

    For a randomized scorer: the random baseline is reported as the mean over 100 seeds
    (evaluation.md § 2). Each VOD's metric is the mean over `runs`; the bootstrap then resamples
    VODs of those means, so the interval is still over VODs.

    Raises:
        ValueError: `runs` is empty, or as for `evaluate`.
    """
    if not runs:
        raise ValueError("runs is empty")
    population = sorted(set(video_ids) if video_ids is not None else set(runs[0]["video_id"]))
    results = [
        evaluate(
            run,
            moments,
            clips,
            seed=seed,
            video_ids=population,
            flagged_video_ids=flagged_video_ids,
            k=k,
        )
        for run in runs
    ]
    stacked = pl.concat([r.per_vod for r in results])
    per_vod = (
        stacked.group_by("video_id", maintain_order=True)
        .agg(
            pl.col("n_candidates").mean().round().cast(pl.Int64),
            pl.col("n_moments").first(),
            *(pl.col(m).mean() for m in METRICS),
            pl.col("excluded_reason").first(),
        )
        .sort("video_id")
    )
    summary = {
        metric: bootstrap_mean(per_vod[metric].drop_nulls().to_list(), seed=seed)
        for metric in METRICS
    }
    first = results[0]
    return EvalResult(per_vod, summary, first.n_vods, first.excluded, first.clip_position)


def write_report(
    result: EvalResult,
    out_dir: Path,
    *,
    run_id: str,
    dataset_version: str,
    git_sha: str,
    seed: int,
    scorer: str,
    split: str | None = None,
    inputs: Sequence[Path] = (),
    created_at: datetime | None = None,
) -> tuple[Path, Path]:
    """Write ``metrics.json`` and ``summary.md`` into `out_dir` (created if needed).

    Returns:
        The two paths.
    """
    created = (created_at or datetime.now(tz=UTC)).astimezone(UTC)
    out_dir.mkdir(parents=True, exist_ok=True)
    metrics = {
        "schema_version": REPORT_SCHEMA_VERSION,
        "run_id": run_id,
        "created_at": created.isoformat().replace("+00:00", "Z"),
        "scorer": scorer,
        "dataset_version": dataset_version,
        "label_rules_version": result.label_rules_version,
        "clip_position": result.clip_position,
        "split": split,
        "git_sha": git_sha,
        "seed": seed,
        "k": TOP_K,
        "tol_s": TOL_S,
        "bootstrap": {"resamples": 1000, "confidence": 0.95, "unit": "vod"},
        "inputs": [str(path) for path in inputs],
        "n_vods": result.n_vods,
        "metrics": {
            name: None
            if interval is None
            else {
                "mean": interval.mean,
                "ci_low": interval.low,
                "ci_high": interval.high,
                "n_vods": result.per_vod[name].drop_nulls().len(),
            }
            for name, interval in result.summary.items()
        },
        "excluded": result.excluded,
        "per_vod": result.per_vod.to_dicts(),
    }
    metrics_path = out_dir / "metrics.json"
    metrics_path.write_text(
        json.dumps(metrics, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8"
    )
    summary_path = out_dir / "summary.md"
    summary_path.write_text(_summary_markdown(metrics), encoding="utf-8")
    return metrics_path, summary_path


def _summary_markdown(metrics: dict[str, object]) -> str:
    lines = [
        f"# Evaluation {metrics['run_id']}",
        "",
        f"- Scorer: `{metrics['scorer']}`",
        f"- Dataset version: `{metrics['dataset_version']}`",
        "- Label rules: "
        + (
            f"`{metrics['label_rules_version']}` (viewer-clip positions read as clip "
            f"{metrics['clip_position']}s)"
            if metrics["clip_position"]
            else "n/a (no moments)"
        ),
        f"- Split: {metrics['split'] or 'not given'}",
        f"- Git commit: `{metrics['git_sha']}`",
        f"- Seed: {metrics['seed']}",
        f"- Created: {metrics['created_at']}",
        f"- VODs: {metrics['n_vods']}",
        "",
        "| Metric | Mean | 95% CI | VODs |",
        "|---|---|---|---|",
    ]
    values = metrics["metrics"]
    assert isinstance(values, dict)
    for name in METRICS:
        value = values[name]
        if value is None:
            lines.append(f"| {name} | n/a | n/a | 0 |")
        else:
            lines.append(
                f"| {name} | {value['mean']:.3f} | {value['ci_low']:.3f} to {value['ci_high']:.3f} "
                f"| {value['n_vods']} |"
            )
    excluded = metrics["excluded"]
    assert isinstance(excluded, dict)
    if excluded:
        lines += ["", "Excluded VODs:", ""]
        lines += [f"- `{video_id}`: {reason}" for video_id, reason in sorted(excluded.items())]
    return "\n".join(lines) + "\n"


def _check(
    frame: pl.DataFrame, columns: Sequence[str], name: str, *, unique: str | None = None
) -> None:
    missing = sorted(set(columns) - set(frame.columns))
    if missing:
        raise ValueError(f"{name} is missing columns: {', '.join(missing)}")
    nulls = [c for c in columns if frame[c].null_count()]
    if nulls:
        raise ValueError(f"{name} has nulls in: {', '.join(nulls)}")
    if unique is not None and frame[unique].n_unique() != frame.height:
        raise ValueError(f"{name} lists a {unique} more than once")


def _check_types(candidates: pl.DataFrame, moments: pl.DataFrame, clips: pl.DataFrame) -> None:
    """IDs must be strings (Twitch IDs are never numbers here) and times and scores numeric."""
    expected = [
        (candidates, "candidates", ("video_id", "candidate_id"), ("start_s", "end_s", "score")),
        (moments, "moments", ("video_id", "moment_id"), ("start_s", "end_s")),
        (clips, "clips", ("clip_id", "video_id"), ("view_count",)),
    ]
    for frame, name, strings, numbers in expected:
        for column in strings:
            if frame.schema[column] != pl.String:
                raise ValueError(f"{name}.{column} must be strings, got {frame.schema[column]}")
        for column in numbers:
            if not frame.schema[column].is_numeric():
                raise ValueError(f"{name}.{column} must be numeric, got {frame.schema[column]}")


def _empty(columns: Sequence[str]) -> pl.DataFrame:
    return pl.DataFrame({c: [] for c in columns})


class ReportExistsError(FileExistsError):
    """The run directory already holds a report (pass ``force`` to replace it)."""


def evaluate_files(
    candidates_path: Path,
    moments_path: Path,
    clips_path: Path,
    *,
    out_dir: Path,
    run_id: str,
    dataset_version: str,
    scorer: str,
    seed: int,
    git_sha: str,
    split: str | None = None,
    video_ids: Iterable[str] | None = None,
    flagged_video_ids: Iterable[str] = (),
    force: bool = False,
) -> tuple[EvalResult, Path, Path]:
    """Read the three Parquet tables, `evaluate` and `write_report` into `out_dir`.

    `video_ids`, `flagged_video_ids` and `split` are passed through to `evaluate` and the report.

    Raises:
        FileNotFoundError: An input file doesn't exist.
        ReportExistsError: `out_dir` already has a ``metrics.json`` and `force` is False.
        ValueError: As for `evaluate`, or an input isn't a readable Parquet file.
    """
    paths = (candidates_path, moments_path, clips_path)
    for path in paths:
        if not path.is_file():
            raise FileNotFoundError(f"input not found: {path}")
    if (out_dir / "metrics.json").exists() and not force:
        raise ReportExistsError(f"{out_dir} already has a report; pick another run ID or --force")
    try:
        candidates, moments, clips = (pl.read_parquet(path) for path in paths)
    except pl.exceptions.PolarsError as exc:
        raise ValueError(f"can't read the inputs as Parquet: {exc}") from exc
    result = evaluate(
        candidates,
        moments,
        clips,
        seed=seed,
        video_ids=video_ids,
        flagged_video_ids=flagged_video_ids,
    )
    metrics_path, summary_path = write_report(
        result,
        out_dir,
        run_id=run_id,
        dataset_version=dataset_version,
        git_sha=git_sha,
        seed=seed,
        scorer=scorer,
        split=split,
        inputs=paths,
    )
    return result, metrics_path, summary_path


def current_git_sha(cwd: Path | None = None) -> str:
    """The commit of the checkout holding `cwd`, or ``"unknown"`` outside a git checkout.

    `cwd` defaults to this package's own directory, so the SHA is that of the code running,
    wherever the command is started from.

    ``-dirty`` is appended when tracked files have local changes, so a report never claims a
    commit it wasn't produced from.
    """
    cwd = Path(__file__).resolve().parent if cwd is None else cwd
    try:
        head = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout.strip()
        status = subprocess.run(
            ["git", "status", "--porcelain", "--untracked-files=no"],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    return f"{head}-dirty" if status else head


def default_run_id(scorer: str, now: datetime | None = None) -> str:
    """``eval-<scorer>-<UTC time>``, e.g. ``eval-chat_spike-20261104T120000Z``."""
    stamp = (now or datetime.now(tz=UTC)).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
    return f"eval-{scorer}-{stamp}"
