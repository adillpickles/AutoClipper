"""exp-012: viewer clips in the ranking, and a ranker trained on many more streamers (#371).

The design (population, candidates, metrics, decision rules) is in
experiments/exp-012-better-ranking/README.md and config.yaml, committed before the first run.

    prepare     the private bundle: windows, labels and features at every chat level
    clips-dev   Part A on the development streamers (hidden-clip and first-hours tests)
    models-dev  Part B on the development streamers (leave one streamer out)
    choose      applies the written rules to those results
    blind       the sealed streamers, once, with what `choose` picked
    report      joins the four results into the experiment's metrics.json (totals only)

The sealed streamers' rows live in their own folder, which only ``blind`` opens. Reports hold
aggregates only: streamers are letters, and per-VOD rows stay in the private output folder.
"""

import argparse
import hashlib
import json
import logging
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Final

import numpy as np
import polars as pl
import yaml
from scipy import stats

from autoclipper.eval.harness import evaluate
from autoclipper.features.chat import compute_chat_features, load_lexicon
from autoclipper.features.reactions import compute_reaction_features
from autoclipper.labels.annotations import label_windows
from autoclipper.labels.moments import clip_interval, merge_clips_into_moments
from autoclipper.labels.view_grades import view_grades
from autoclipper.labels.windows import windows_for_vods
from autoclipper.models.app_model import load_app_model
from autoclipper.models.base import make_scorer
from autoclipper.models.candidates import candidates_frame, generate_candidates
from autoclipper.models.clip_boost import ClipBoost, apply_clip_boost
from autoclipper.models.ranker import ViewRankScorer
from autoclipper.models.ranking_rules import RankingRules, apply_ranking_rules
from autoclipper.models.trained import LightGBMScorer

LEVELS: Final = (100, 20, 5, 0)
"""Percent of a VOD's chatters kept; 100 is the real chat."""
METRICS: Final = ("top_clip_recall_at_10", "strict_recall_at_10", "ndcg_at_10")
HEADLINE: Final = METRICS[0]
TOL_S: Final = 15.0
VOD_TABLES: Final = ("vods", "windows", "clips", "moments", "labels", "audio")

type Tables = dict[str, pl.DataFrame]


# --- The private bundle -------------------------------------------------------------------------


def thin_chat(messages: pl.DataFrame, percent: int) -> pl.DataFrame:
    """The messages of `percent` % of the chatters, picked by hash: nested, and repeatable."""
    if percent == 100:
        return messages
    keep = {
        user
        for user in messages["user_hash"].unique()
        if int.from_bytes(hashlib.blake2b(f"thin:{user}".encode(), digest_size=8).digest(), "big")
        < percent / 100 * 2**64
    }
    return messages.filter(pl.col("user_hash").is_in(list(keep)))


def _prepare_vod(job: Mapping[str, Any]) -> dict[str, pl.DataFrame]:
    vod = pl.read_parquet(job["vods"]).filter(pl.col("video_id") == job["video_id"])
    video_id, streamer = job["video_id"], vod["broadcaster_id"][0]
    windows = windows_for_vods(vod)
    clips = pl.concat(
        [pl.read_parquet(p).filter(pl.col("video_id") == video_id) for p in job["clips"]]
    ).select(
        *("clip_id", "video_id", "broadcaster_id", "creator_hash", "created_at"),
        *("vod_offset_s", "duration_s", "view_count", "fetched_at"),
    )
    moments = merge_clips_into_moments(clips).moments
    labels = label_windows(
        windows, moments, clips, broadcaster_id=streamer, split="train", mature=True
    ).join(view_grades(windows, clips), on="window_id")
    lexicon = load_lexicon(Path(job["lexicon"]))
    chat = pl.read_parquet(job["chat"])
    out = {"windows": windows, "clips": clips, "moments": moments, "labels": labels}
    for level in LEVELS:
        thinned = thin_chat(chat, level)
        out[f"chat_{level}"] = compute_chat_features(windows, thinned, lexicon=lexicon).drop(
            "feature_version"
        )
        out[f"react_{level}"] = compute_reaction_features(windows, thinned, lexicon=lexicon).drop(
            "feature_version"
        )
    audio = [
        frame
        for path in job["audio"]
        if (frame := pl.read_parquet(path).join(windows, on="window_id", how="semi")).height
    ]
    if audio:
        out["audio"] = audio[0].drop("feature_version")
    out["vods"] = vod.select("video_id", "broadcaster_id", "duration_s", "created_at").with_columns(
        tier=pl.lit(job["tier"]), has_audio=pl.lit(bool(audio)), n_messages=pl.lit(chat.height)
    )
    return out


def prepare(sources: Path, out: Path, workers: int) -> None:
    """Build the ``dev`` and ``blind`` folders from the private `sources` list (JSON)."""
    plan = json.loads(sources.read_text(encoding="utf-8"))
    for side in ("dev", "blind"):
        jobs = [job for job in plan if job["side"] == side]
        parts: dict[str, list[pl.DataFrame]] = {}
        with ProcessPoolExecutor(workers) as pool:
            for tables in pool.map(_prepare_vod, jobs):
                for name, frame in tables.items():
                    parts.setdefault(name, []).append(frame)
        (out / side).mkdir(parents=True, exist_ok=True)
        for name, frames in parts.items():
            pl.concat(frames).write_parquet(out / side / f"{name}.parquet")
        print(side, "VODs", len(jobs))


def load(folder: Path) -> Tables:
    """Every table of one side of the bundle."""
    return {p.stem: pl.read_parquet(p) for p in sorted(folder.glob("*.parquet"))}


# --- Scoring ------------------------------------------------------------------------------------


def features_of(tables: Tables, video_ids: Sequence[str], level: int) -> pl.DataFrame:
    """Windows with chat, reaction and audio columns (null audio where a VOD has none)."""
    keep = tables["windows"].filter(pl.col("video_id").is_in(list(video_ids)))
    frame = keep.select("window_id", "video_id", "start_s", "end_s")
    for name in (f"chat_{level}", f"react_{level}", "audio"):
        frame = frame.join(tables[name], on="window_id", how="left", maintain_order="left")
    return frame


def rules_scores(frame: pl.DataFrame, duration_s: float) -> pl.DataFrame:
    """The app's fallback: chat + loudness with the ranking rules (chat alone without audio)."""
    has_audio = frame["audio_rms_max_z"].null_count() < frame.height
    if not has_audio:
        frame = frame.select(c for c in frame.columns if not c.startswith("audio_"))
    raw = make_scorer("chat_loudness" if has_audio else "chat_spike").score(frame)
    scores = frame.select("window_id", "start_s", "end_s").join(raw, on="window_id")
    return apply_ranking_rules(scores, frame, duration_s=duration_s, rules=RankingRules()).scores


def top_candidates(video_id: str, scores: pl.DataFrame, duration_s: float) -> pl.DataFrame:
    """The candidates of one VOD's window scores, as the app makes them without viewer clips."""
    return candidates_frame(video_id, generate_candidates(scores, duration_s=duration_s))


def score_vods(
    tables: Tables,
    video_ids: Sequence[str],
    level: int,
    scorer: Callable[[pl.DataFrame, float], pl.DataFrame],
) -> pl.DataFrame:
    """Candidates of `scorer` (features and VOD length in, window scores out) for each VOD."""
    lengths = dict(tables["vods"].select("video_id", "duration_s").iter_rows())
    parts = features_of(tables, video_ids, level).partition_by("video_id", as_dict=True)
    return pl.concat(
        [top_candidates(v, scorer(parts[(v,)], lengths[v]), lengths[v]) for v in video_ids]
    )


def measure(
    candidates: pl.DataFrame, moments: pl.DataFrame, clips: pl.DataFrame, video_ids: Sequence[str]
) -> pl.DataFrame:
    """Per VOD: the headline metric, strict recall and NDCG@10."""
    result = evaluate(candidates, moments, clips, seed=0, video_ids=video_ids).per_vod
    strict = [
        (v, _strict_recall(candidates.filter(pl.col("video_id") == v), v, moments, clips))
        for v in video_ids
    ]
    return result.join(
        pl.DataFrame(
            strict, schema={"video_id": pl.String, "strict_recall_at_10": pl.Float64}, orient="row"
        ),
        on="video_id",
    ).select("video_id", *METRICS)


def _strict_recall(
    candidates: pl.DataFrame, video_id: str, moments: pl.DataFrame, clips: pl.DataFrame
) -> float | None:
    """Share of the top clips themselves (not their long moments) that a top-10 pick overlaps."""
    owner = {
        clip: moment
        for moment, ids in moments.filter(pl.col("video_id") == video_id)
        .select("moment_id", "clip_ids")
        .iter_rows()
        for clip in ids
    }
    ranked = clip_interval(clips.filter(pl.col("video_id") == video_id)).sort(
        ["view_count", "clip_id"], descending=[True, False]
    )
    targets: dict[str, tuple[float, float]] = {}
    for clip, start, end in ranked.head(5).select("clip_id", "start_s", "end_s").iter_rows():
        if clip in owner:
            targets.setdefault(owner[clip], (start, end))
    if not targets:
        return None
    top = candidates.sort(["score", "start_s"], descending=[True, False]).head(10)
    picks = list(top.select("start_s", "end_s").iter_rows())
    found = sum(
        any(s < end + TOL_S and e > start - TOL_S for s, e in picks)
        for start, end in targets.values()
    )
    return found / len(targets)


# --- Statistics: every streamer counts once -----------------------------------------------------


def by_streamer(per_vod: pl.DataFrame, vods: pl.DataFrame) -> pl.DataFrame:
    """Each streamer's mean over their VODs."""
    return (
        per_vod.join(vods.select("video_id", "broadcaster_id", "tier"), on="video_id")
        .group_by("broadcaster_id", "tier")
        .agg(pl.col(m).mean() for m in METRICS)
        .sort("broadcaster_id")
    )


def summary(values: Iterable[float | None], confidence: float = 0.95) -> dict[str, float | int]:
    """Mean over streamers with a t interval."""
    x = np.array([v for v in values if v is not None], dtype=float)
    half = float("nan")
    if len(x) > 1:
        half = float(stats.t.ppf((1 + confidence) / 2, len(x) - 1) * x.std(ddof=1) / len(x) ** 0.5)
    mean = float(x.mean())
    return {
        "mean": round(mean, 4),
        "low": round(mean - half, 4),
        "high": round(mean + half, 4),
        "n": len(x),
    }


def compare(ours: pl.DataFrame, reference: pl.DataFrame, metric: str = HEADLINE) -> dict[str, Any]:
    """Paired gain per streamer: mean, 95 % interval, one-sided 90 % bound, better / worse."""
    joined = ours.join(reference, on="broadcaster_id", suffix="_ref").drop_nulls(
        [metric, f"{metric}_ref"]
    )
    gain = (joined[metric] - joined[f"{metric}_ref"]).to_list()
    return {
        **summary(gain),
        "bound_90": summary(gain, 0.8)["low"],
        "better": sum(g > 1e-9 for g in gain),
        "worse": sum(g < -1e-9 for g in gain),
    }


def wins(gain: Mapping[str, Any]) -> bool:
    """The written rule for "better": one-sided 90 % bound above 0, more better than worse."""
    return gain["bound_90"] > 0 and gain["better"] > gain["worse"]


def describe(per_vod: pl.DataFrame, vods: pl.DataFrame) -> dict[str, Any]:
    """One row of a report: every metric over streamers, and the headline per tier."""
    rows = by_streamer(per_vod, vods)
    return {
        **{m: summary(rows[m]) for m in METRICS},
        "tiers": {
            tier: summary(part[HEADLINE])
            for (tier,), part in sorted(rows.partition_by("tier", as_dict=True).items())
        },
    }


# --- Part A: viewer clips -----------------------------------------------------------------------


def clip_tests(tables: Tables, config: Mapping[str, Any]) -> list[dict[str, Any]]:
    """What the app could see and what it is judged on, for every test and VOD set.

    - ``first_hours``: sees clips made within H hours of the moment, without views (their count
      then is unknown); judged on the final top clips.
    - ``share``: sees a random share of the clips with their views; judged on the top clips among
      the clips it did NOT see.
    """
    clips = tables["clips"].join(
        tables["vods"].select("video_id", stream_start="created_at"), on="video_id"
    )
    tests: list[dict[str, Any]] = []
    for hours in config["first_hours"]:
        delay = (pl.col("created_at") - pl.col("stream_start")).dt.total_seconds()
        seen = clips.filter(delay - pl.col("vod_offset_s") <= hours * 3600).with_columns(
            view_count=pl.lit(0, dtype=pl.Int64)
        )
        tests.append({"name": f"first_{hours}h", "seen": seen, "judged": tables["clips"]})
    for percent in config["shares"]:
        for seed in config["share_seeds"]:
            draw = clips["clip_id"].map_elements(
                lambda c, seed=seed: (
                    int.from_bytes(
                        hashlib.blake2b(f"{seed}:{c}".encode(), digest_size=8).digest(), "big"
                    )
                    / 2**64
                ),
                return_dtype=pl.Float64,
            )
            kept = draw < percent / 100
            tests.append(
                {
                    "name": f"share_{percent}",
                    "seen": clips.filter(kept),
                    "judged": tables["clips"].join(
                        clips.filter(~kept).select("clip_id"), on="clip_id", how="semi"
                    ),
                }
            )
    return tests


def run_clip_tests(
    tables: Tables,
    config: Mapping[str, Any],
    boosts: Mapping[str, ClipBoost | None],
    base: Callable[[pl.DataFrame, float], pl.DataFrame],
) -> dict[str, dict[str, pl.DataFrame]]:
    """``{test: {boost: per-VOD metrics}}``, a share's seeds averaged per VOD.

    The extra test ``all`` is each VOD's mean over the tests.
    """
    video_ids = tables["vods"]["video_id"].to_list()
    lengths = dict(tables["vods"].select("video_id", "duration_s").iter_rows())
    parts = features_of(tables, video_ids, 100).partition_by("video_id", as_dict=True)
    scores = {v: base(parts[(v,)], lengths[v]) for v in video_ids}
    runs: dict[str, dict[str, list[pl.DataFrame]]] = {}
    for test in clip_tests(tables, config):
        seen = test["seen"].partition_by("video_id", as_dict=True)
        moments = merge_clips_into_moments(test["judged"]).moments
        judged = [v for v in video_ids if v in set(moments["video_id"])]
        for name, boost in boosts.items():
            found = pl.concat(
                [
                    top_candidates(
                        v,
                        scores[v]
                        if boost is None or (v,) not in seen
                        else apply_clip_boost(scores[v], seen[(v,)], boost),
                        lengths[v],
                    )
                    for v in judged
                ]
            )
            metrics = measure(found, moments, test["judged"], judged)
            runs.setdefault(test["name"], {}).setdefault(name, []).append(metrics)
    out = {
        test: {name: _mean_per_vod(frames) for name, frames in rows.items()}
        for test, rows in runs.items()
    }
    out["all"] = {name: _mean_per_vod([rows[name] for rows in out.values()]) for name in boosts}
    return out


def _mean_per_vod(frames: Sequence[pl.DataFrame]) -> pl.DataFrame:
    return (pl.concat(frames).group_by("video_id").agg(pl.col(m).mean() for m in METRICS)).sort(
        "video_id"
    )


def boosts_of(config: Mapping[str, Any]) -> dict[str, ClipBoost | None]:
    """The boosts to try, simplest first, with "none" as the reference."""
    out: dict[str, ClipBoost | None] = {"none": None}
    for name, params in config["boosts"].items():
        out[name] = ClipBoost(**params)
    return out


def report_clips(
    results: Mapping[str, Mapping[str, pl.DataFrame]], vods: pl.DataFrame
) -> dict[str, Any]:
    """Each boost's metrics and its gain over no boost, per test."""
    out: dict[str, Any] = {}
    for test, rows in results.items():
        none = by_streamer(rows["none"], vods)
        out[test] = {
            name: {
                **describe(frame, vods),
                "gain": {m: compare(by_streamer(frame, vods), none, m) for m in METRICS},
            }
            for name, frame in rows.items()
        }
    return out


# --- Part B: models -----------------------------------------------------------------------------


def training_rows(
    tables: Tables, streamers: Sequence[str], spec: Mapping[str, Any]
) -> pl.DataFrame:
    """The training windows of `streamers`: the real chat, plus one thinned copy per VOD.

    A copy is its own VOD (``<id>@<level>``), so a ranker compares its windows with each other
    only. The thinned levels are dealt out in turn over the sorted VOD IDs.
    """
    vods = tables["vods"].filter(pl.col("broadcaster_id").is_in(list(streamers)))
    video_ids = sorted(vods["video_id"])
    frames = [features_of(tables, video_ids, 100).with_columns(copy=pl.lit(""))]
    if spec["thin"]:
        thin_levels = LEVELS[1:]
        for i, level in enumerate(thin_levels):
            chosen = video_ids[i :: len(thin_levels)]
            if chosen:
                frames.append(
                    features_of(tables, chosen, level).with_columns(copy=pl.lit(f"@{level}"))
                )
    return (
        pl.concat(frames)
        .join(
            tables["labels"].select(
                "window_id", "label_pos", "train_eligible", "sample_weight", "view_grade"
            ),
            on="window_id",
        )
        .with_columns(
            window_id=pl.concat_str(
                pl.col("video_id"), pl.col("copy"), pl.col("window_id").str.extract(r"(:\d+)$")
            )
        )
    )


def feature_columns(
    tables: Tables, spec: Mapping[str, Any], config: Mapping[str, Any]
) -> list[str]:
    """The model's columns: the spec's families, minus raw rates for the scale-free ones."""
    columns: list[str] = []
    for family in spec["families"]:
        table = tables["audio" if family == "audio" else f"{family}_100"]
        columns += [c for c in table.columns if c != "window_id"]
    dropped = set(config["not_scale_free"]) if spec["scale_free"] else set()
    return [c for c in columns if c not in dropped]


def fit_model(
    tables: Tables, streamers: Sequence[str], spec: Mapping[str, Any], config: Mapping[str, Any]
) -> list[Any]:
    """The trained scorers of one candidate (their scores are averaged)."""
    rows = training_rows(tables, streamers, spec)
    columns = feature_columns(tables, spec, config)
    if spec["kind"] == "lightgbm":
        rows = rows.filter("train_eligible").sort("window_id")
        return [
            LightGBMScorer(**config["lightgbm"], seed=seed).fit(
                rows.select("window_id", *columns), rows["label_pos"], weights=rows["sample_weight"]
            )
            for seed in config["seeds"]
        ]
    # A ranker compares windows inside a VOD: keep every clipped one and a sample of the rest.
    rows = (
        rows.with_columns(
            order=pl.when(pl.col("view_grade") > 0)
            .then(pl.lit(-1.0))
            .otherwise(pl.col("window_id").hash(seed=0) / 2**64)
        )
        .with_columns(
            place=pl.col("order").rank("ordinal").over("video_id", "copy")
            - (pl.col("view_grade") > 0).sum().over("video_id", "copy")
        )
        .filter((pl.col("view_grade") > 0) | (pl.col("place") <= config["unclipped_per_vod"]))
    )
    return [
        ViewRankScorer(**config["ranker"], n_seeds=len(config["seeds"])).fit(
            rows.select("window_id", *columns), rows["view_grade"]
        )
    ]


def percentile(scores: pl.DataFrame) -> pl.Series:
    """Each window's rank within the VOD, in (0, 1)."""
    return (scores["score"].rank("average") - 0.5) / scores.height


def model_scorer(
    models: Sequence[Any], *, with_rules: bool
) -> Callable[[pl.DataFrame, float], pl.DataFrame]:
    """Window scores of a trained candidate; `with_rules` averages in the rules' ranking."""

    def score(frame: pl.DataFrame, duration_s: float) -> pl.DataFrame:
        values = np.mean([m.score(frame)["score"].to_numpy() for m in models], axis=0)
        out = frame.select("window_id", "start_s", "end_s").with_columns(score=pl.Series(values))
        if with_rules:
            rules = percentile(rules_scores(frame, duration_s))
            out = out.with_columns(score=(percentile(out) + rules) / 2)
        return out

    return score


_WORKER: dict[str, Any] = {}


def _start_worker(folder: str, config: Mapping[str, Any]) -> None:
    logging.disable(logging.WARNING)
    _WORKER.update(tables=load(Path(folder)), config=config)


def _fold(job: tuple[str, str]) -> dict[str, pl.DataFrame]:
    """One left-out streamer, one training spec: its candidates at every chat level."""
    spec_name, streamer = job
    tables, config = _WORKER["tables"], _WORKER["config"]
    spec = config["models"][spec_name]
    others = sorted(set(tables["vods"]["broadcaster_id"]) - {streamer})
    models = fit_model(tables, others, spec, config)
    mine = tables["vods"].filter(pl.col("broadcaster_id") == streamer)["video_id"].to_list()
    names = {spec_name: False, **({f"{spec_name}_rules": True} if spec["blend"] else {})}
    return {
        f"{name}|{level}": score_vods(tables, mine, level, model_scorer(models, with_rules=rules))
        for name, rules in names.items()
        for level in LEVELS
    }


def models_dev(bundle: Path, out: Path, config: Mapping[str, Any], workers: int) -> dict[str, Any]:
    """Leave-one-streamer-out results of every candidate and the rules, at every chat level."""
    tables = load(bundle / "dev")
    vods = tables["vods"]
    video_ids = vods["video_id"].to_list()
    streamers = sorted(vods["broadcaster_id"].unique())
    jobs = [(spec, s) for spec in config["models"] for s in streamers]
    parts: dict[str, list[pl.DataFrame]] = {}
    started = time.monotonic()
    with ProcessPoolExecutor(
        workers, initializer=_start_worker, initargs=(str(bundle / "dev"), config)
    ) as pool:
        for done, result in enumerate(pool.map(_fold, jobs), start=1):
            for key, frame in result.items():
                parts.setdefault(key, []).append(frame)
            if done % 10 == 0:
                print(f"{done}/{len(jobs)} folds, {time.monotonic() - started:.0f} s", flush=True)
    for level in LEVELS:
        parts[f"rules|{level}"] = [score_vods(tables, video_ids, level, rules_scores)]
    out.mkdir(parents=True, exist_ok=True)
    per_vod = {
        key: measure(pl.concat(frames), tables["moments"], tables["clips"], video_ids)
        for key, frames in parts.items()
    }
    for key, frame in per_vod.items():
        frame.write_parquet(out / f"dev-{key.replace('|', '-')}.parquet")
    return report_models(per_vod, vods)


def report_models(per_vod: Mapping[str, pl.DataFrame], vods: pl.DataFrame) -> dict[str, Any]:
    """Each row's metrics and its gain over the rules, per chat level."""
    out: dict[str, Any] = {}
    for key, frame in per_vod.items():
        name, level = key.split("|")
        rules = by_streamer(per_vod[f"rules|{level}"], vods)
        gain = {m: compare(by_streamer(frame, vods), rules, m) for m in METRICS}
        out.setdefault(name, {})[level] = {
            **describe(frame, vods),
            "gain": gain,
            "beats_rules": wins(gain[HEADLINE]),
        }
    return out


# --- The written rules --------------------------------------------------------------------------


def choose(clips: Mapping[str, Any], models: Mapping[str, Any], config: Mapping[str, Any]) -> dict:
    """Pick one boost and one model by the rules in the experiment's README."""
    boosts = ["none", *config["boosts"]]

    def boost_score(name: str) -> float:
        return clips["all"][name][HEADLINE]["mean"]

    allowed = [
        b
        for b in boosts
        if all(clips[t][b]["gain"][HEADLINE]["mean"] >= -config["guard"] for t in clips)
    ]
    best = max(boost_score(b) for b in allowed)
    boost = next(b for b in allowed if boost_score(b) >= best - config["level_margin_boost"])

    rules = models["rules"]
    order = config["model_order"]
    fine = [
        m
        for m in order
        if all(
            models[m]["100"][g]["mean"] >= rules["100"][g]["mean"] - config["guard"]
            for g in METRICS[1:]
        )
        and np.mean([models[m][str(v)][HEADLINE]["mean"] for v in LEVELS[1:]])
        >= np.mean([rules[str(v)][HEADLINE]["mean"] for v in LEVELS[1:]]) - config["guard"]
    ]
    pick = None
    if fine:
        top = max(models[m]["100"][HEADLINE]["mean"] for m in fine)
        pick = next(
            m
            for m in fine
            if models[m]["100"][HEADLINE]["mean"] >= top - config["level_margin_model"]
        )
    return {
        "boost": boost,
        "boost_scores": {b: round(boost_score(b), 4) for b in boosts},
        "model": pick,
        "models_within_guards": fine,
    }


# --- The sealed streamers -----------------------------------------------------------------------


def blind(
    bundle: Path, out: Path, config: Mapping[str, Any], picks: Mapping[str, Any], app_model: Path
) -> dict[str, Any]:
    """Everything measured on the sealed streamers, in one go."""
    done = out / "blind-ran.json"
    if done.exists():
        raise SystemExit(f"the sealed streamers were already scored ({done})")
    dev, sealed = load(bundle / "dev"), load(bundle / "blind")
    vods = sealed["vods"]
    video_ids = vods["video_id"].to_list()
    app = load_app_model(app_model)
    scorers: dict[str, Callable[[pl.DataFrame, float], pl.DataFrame]] = {
        "rules": rules_scores,
        "shipped_model": model_scorer([app.scorer], with_rules=False),
    }
    if picks["model"] is not None:
        spec_name = picks["model"].removesuffix("_rules")
        streamers = sorted(dev["vods"]["broadcaster_id"].unique())
        models = fit_model(dev, streamers, config["models"][spec_name], config)
        scorers["pick"] = model_scorer(models, with_rules=picks["model"].endswith("_rules"))
    done.parent.mkdir(parents=True, exist_ok=True)
    done.write_text(json.dumps(dict(picks)), encoding="utf-8")
    per_vod = {
        f"{name}|{level}": measure(
            score_vods(sealed, video_ids, level, scorer),
            sealed["moments"],
            sealed["clips"],
            video_ids,
        )
        for name, scorer in scorers.items()
        for level in LEVELS
    }
    for level in LEVELS:
        runs = [
            measure(
                score_vods(sealed, video_ids, level, _random_scorer(seed)),
                sealed["moments"],
                sealed["clips"],
                video_ids,
            )
            for seed in range(config["random_seeds"])
        ]
        per_vod[f"random|{level}"] = _mean_per_vod(runs)
    for key, frame in per_vod.items():
        frame.write_parquet(out / f"blind-{key.replace('|', '-')}.parquet")
    chosen = {"none": None, **{k: v for k, v in boosts_of(config).items() if k == picks["boost"]}}
    clip_results = {
        base: report_clips(run_clip_tests(sealed, config, chosen, scorers[base]), vods)
        for base in scorers
    }
    return {"models": report_models(per_vod, vods), "clips": clip_results}


def _random_scorer(seed: int) -> Callable[[pl.DataFrame, float], pl.DataFrame]:
    def score(frame: pl.DataFrame, _duration_s: float) -> pl.DataFrame:
        raw = make_scorer("random", seed=seed).score(frame)
        return frame.select("window_id", "start_s", "end_s").join(raw, on="window_id")

    return score


# --- Command line -------------------------------------------------------------------------------


def population(tables: Tables) -> dict[str, Any]:
    """Counts for the report."""
    vods = tables["vods"]
    return {
        "vods": vods.height,
        "streamers": vods["broadcaster_id"].n_unique(),
        "with_audio": int(vods["has_audio"].sum()),
        "hours": round(vods["duration_s"].sum() / 3600),
        "clips": tables["clips"].height,
        "streamers_by_tier": dict(
            vods.group_by("tier").agg(pl.col("broadcaster_id").n_unique()).sort("tier").iter_rows()
        ),
    }


def main() -> None:
    """Run one step."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "step", choices=["prepare", "clips-dev", "models-dev", "choose", "blind", "report"]
    )
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--sources", type=Path)
    parser.add_argument("--app-model", type=Path)
    parser.add_argument("--workers", type=int, default=6)
    args = parser.parse_args()
    logging.disable(logging.WARNING)
    config = yaml.safe_load(args.config.read_text(encoding="utf-8"))
    args.out.mkdir(parents=True, exist_ok=True)

    def read(name: str) -> dict[str, Any]:
        return json.loads((args.out / f"{name}.json").read_text(encoding="utf-8"))

    if args.step == "prepare":
        prepare(args.sources, args.bundle, args.workers)
        return
    if args.step == "report":
        path = args.config.parent / "metrics.json"
        steps = ("clips-dev", "models-dev", "choose", "blind")
        metrics = {
            "experiment_id": config["experiment_id"],
            **{step.replace("-", "_"): read(step) for step in steps},
        }
        path.write_text(json.dumps(metrics, indent=1) + "\n", encoding="utf-8", newline="\n")
        print("wrote", path)
        return
    if args.step == "clips-dev":
        tables = load(args.bundle / "dev")
        results = run_clip_tests(tables, config, boosts_of(config), rules_scores)
        report = {"population": population(tables), "tests": report_clips(results, tables["vods"])}
    elif args.step == "models-dev":
        report = {
            "population": population(load(args.bundle / "dev")),
            "models": models_dev(args.bundle, args.out, config, args.workers),
        }
    elif args.step == "choose":
        report = choose(read("clips-dev")["tests"], read("models-dev")["models"], config)
    else:
        picks = read("choose")
        report = {
            "population": population(load(args.bundle / "blind")),
            "picks": picks,
            **blind(args.bundle, args.out, config, picks, args.app_model),
        }
    path = args.out / f"{args.step}.json"
    path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("wrote", path)


if __name__ == "__main__":
    main()
