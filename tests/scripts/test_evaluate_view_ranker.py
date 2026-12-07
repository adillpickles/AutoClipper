"""Tests for the view ranker's evaluation (exp-008, #371)."""

import hashlib
import json
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import build_extra_features
import evaluate_view_ranker as runner
import numpy as np
import numpy.typing as npt
import polars as pl
import pytest
import yaml

from autoclipper.labels.dataset import build_dataset
from autoclipper.models import train as train_module
from autoclipper.models.candidates import CandidateParams
from autoclipper.models.ranker import ViewRankScorer
from autoclipper.models.ranking_rules import load_ranking_rules
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-008-view-ranker/config.yaml"
EXP_007 = ROOT / "experiments/exp-007-all-streamers"
TABLES = Path("processed/datasets/v1")
EXTRAS = Path("processed/features_extra/v1")
EXTRA_FILES = {"features_reactions.parquet", "features_sound_events.parquet"}

# The dataset tables the fixture's feature build read through the VOD filter, by file name.
build_reads: set[str] = set()


def _forbid_eager_reads(monkeypatch: pytest.MonkeyPatch, root: Path) -> None:
    """Make `pl.read_parquet` fail on a dataset table or an extra feature table of `root`.

    An eager read has no VOD filter, so it would materialize the test streamer's rows. Chat
    replays and the cached detector output (other folders) are per VOD and stay readable.
    """
    guarded = {(root / TABLES).resolve(), (root / EXTRAS).resolve()}
    real = pl.read_parquet

    def read_parquet(source: Any, *args: Any, **kwargs: Any) -> pl.DataFrame:  # noqa: ANN401
        if isinstance(source, str | Path) and Path(source).resolve().parent in guarded:
            raise AssertionError(f"unfiltered read of {Path(source).name}")
        return real(source, *args, **kwargs)

    monkeypatch.setattr(pl, "read_parquet", read_parquet)


class QuietDetector:
    """A stand-in for YAMNet: every class at the waveform's mean loudness."""

    def score_frames(self, waveform: npt.NDArray[np.float32], /) -> npt.NDArray[np.float32]:
        level = float(np.clip(np.abs(waveform).mean() * 4, 0, 1)) if len(waveform) else 0.0
        return np.full((1, 521), level, dtype=np.float32)


def _relabel_both_classes(root: Path) -> None:
    """Give every non-test streamer confident windows of both classes, then re-pin the hash.

    As in the exp-007 runner's tests: the synthetic pilot has negative windows for one streamer
    only, and a rotation validating on it would leave LightGBM nothing to train on.
    """
    split = root / "splits/v1.json"
    manifest = json.loads(split.read_bytes())
    test = manifest["folds"][0]["test"]
    tables = root / TABLES
    owner = pl.read_parquet(tables / "windows.parquet").join(
        pl.read_parquet(tables / "vods.parquet").select("video_id", "broadcaster_id"),
        on="video_id",
    )
    relabel = owner.filter(~pl.col("broadcaster_id").is_in(test))["window_id"].to_list()
    chosen = pl.col("window_id").is_in(relabel)
    path = tables / "window_labels.parquet"
    labels = pl.read_parquet(path).sort("window_id")
    labels.with_columns(
        label_pos=pl.when(chosen)
        .then(pl.int_range(pl.len()) % 2 == 0)
        .otherwise(pl.col("label_pos")),
        train_eligible=pl.when(chosen).then(pl.lit(True)).otherwise(pl.col("train_eligible")),
        sample_weight=pl.when(chosen).then(pl.lit(1.0)).otherwise(pl.col("sample_weight")),
    ).write_parquet(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    for entry in manifest["outputs"]:
        if entry["path"].endswith("/window_labels.parquet"):
            entry["sha256"] = digest
    payload = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    split.write_bytes(payload)
    (tables / "manifest.json").write_bytes(payload)


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A synthetic dataset with its extra features, built from the non-test VODs' media only."""
    root = tmp_path_factory.mktemp("view-ranker") / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    _relabel_both_classes(root)
    # The test streamer's chat and audio are deleted first: the build can't have read them.
    manifest = json.loads((root / "splits/v1.json").read_bytes())
    vods = pl.read_parquet(root / TABLES / "vods.parquet")
    for video_id in vods.filter(pl.col("broadcaster_id").is_in(manifest["folds"][0]["test"]))[
        "video_id"
    ]:
        (root / "interim/chat" / f"{video_id}.parquet").unlink()
        (root / "interim/audio" / f"{video_id}.wav").unlink()
    real_read = build_extra_features.read_allowed

    def spy_read(path: Path, video_ids: Sequence[str]) -> pl.DataFrame:
        build_reads.add(path.name)
        return real_read(path, video_ids)

    with pytest.MonkeyPatch.context() as patched:
        _forbid_eager_reads(patched, root)
        patched.setattr(build_extra_features, "read_allowed", spy_read)
        build_extra_features.build(
            root,
            "v1",
            fold=0,
            chat_dir=root / "interim/chat",
            audio_dir=root / "interim/audio",
            lexicon_path=ROOT / "configs/lexicon.yaml",
            detector=QuietDetector(),
        )
    return root


@pytest.fixture(scope="module")
def small_config(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """exp-008's config with small models, so the synthetic VODs' few windows can train."""
    raw = yaml.safe_load(CONFIG.read_bytes())
    raw["view_ranker"]["params"].update(n_estimators=20, min_child_samples=5, n_seeds=2)
    raw["lightgbm"]["params"].update(n_estimators=20)
    path = tmp_path_factory.mktemp("config") / "config.yaml"
    path.write_text(yaml.safe_dump(raw), encoding="utf-8")
    return path


def test_report_is_reproducible_and_never_reads_the_test_streamer(
    dataset: Path, small_config: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = json.loads((dataset / "splits/v1.json").read_bytes())
    fold = manifest["folds"][0]
    vods = pl.read_parquet(dataset / TABLES / "vods.parquet")
    test_vods = set(vods.filter(pl.col("broadcaster_id").is_in(fold["test"]))["video_id"])
    other_vods = set(vods["video_id"]) - test_vods
    owner_of_vod = dict(zip(vods["video_id"], vods["broadcaster_id"], strict=True))
    scanned: set[str] = set()
    reads: dict[str, set[str]] = {"train": set(), "runner": set()}  # module -> files read
    fitted: list[set[str]] = []
    # Per Parquet file, the columns any reader predicate used (decoded for every row), and the
    # scans that had no predicate at all (as in the exp-007 runner's test).
    predicates: dict[str, set[str]] = {}
    unfiltered: list[str] = []
    real_read = train_module.read_allowed
    real_fit = ViewRankScorer.fit
    real_collect = pl.LazyFrame.collect

    def spy_read(module: str) -> Any:  # noqa: ANN401
        def read(path: Path, video_ids: Sequence[str]) -> pl.DataFrame:
            scanned.update(video_ids)
            reads[module].add(path.name)
            return real_read(path, video_ids)

        return read

    def spy_collect(self: pl.LazyFrame, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        scan: str | None = None
        if "Parquet SCAN" not in self.explain(optimized=False):  # in-memory queries: skip
            return real_collect(self, *args, **kwargs)
        for line in self.explain().splitlines():
            if "Parquet SCAN" in line:
                if scan is not None:
                    unfiltered.append(scan)
                scan = Path(line.split("[", 1)[1].rstrip("]")).name
            elif "SELECTION:" in line and scan is not None:
                predicates.setdefault(scan, set()).update(re.findall(r'col\("([^"]+)"\)', line))
                scan = None
        if scan is not None:
            unfiltered.append(scan)
        return real_collect(self, *args, **kwargs)

    def spy_fit(self: ViewRankScorer, features: pl.DataFrame, labels: pl.Series) -> ViewRankScorer:
        fitted.append({owner_of_vod[w.rsplit(":", 1)[0]] for w in features["window_id"]})
        return real_fit(self, features, labels)

    monkeypatch.setattr(train_module, "read_allowed", spy_read("train"))
    monkeypatch.setattr(runner, "read_allowed", spy_read("runner"))
    _forbid_eager_reads(monkeypatch, dataset)  # an eager read at any site fails the run
    monkeypatch.setattr(pl.LazyFrame, "collect", spy_collect)
    monkeypatch.setattr(ViewRankScorer, "fit", spy_fit)
    first, second = (tmp_path / name / "metrics.json" for name in ("first", "second"))
    for output in (first, second):
        runner.main(
            [
                "--config",
                str(small_config),
                "--data-dir",
                str(dataset),
                "--out",
                str(output),
                "--artifacts-dir",
                str(tmp_path / "artifacts"),
            ]
        )

    assert first.read_bytes() == second.read_bytes()
    assert scanned == other_vods  # no table read was ever allowed a test VOD
    # Every table, the extra feature tables included, was read through a VOD filter, and the
    # reader's predicate held only the VOD key (plus the streamer column of the VOD table).
    assert not unfiltered
    keys = {"video_id", "window_id"}
    tables = {f"{name}.parquet" for name in runner.TABLES}
    assert set(predicates) == tables | EXTRA_FILES
    # Each module read each of its tables through the filter: the runner everything but the
    # labels, training everything but the moments (the clips are for the view grades).
    assert reads["runner"] == tables - {"window_labels.parquet"} | EXTRA_FILES
    assert reads["train"] == tables - {"moments.parquet"} | EXTRA_FILES
    for name, columns in predicates.items():
        assert columns <= (keys | {"broadcaster_id"} if name == "vods.parquet" else keys), name
    # Each rotation's rankers trained on the three other non-test streamers.
    non_test = set(fold["train"] + fold["val"])
    assert len(fitted) == 2 * 4 * 2  # two runs, 4 rotations, the ranker and its chat-only row
    assert all(len(owners) == 3 and owners < non_test for owners in fitted)
    for path in (tmp_path / "artifacts/models").iterdir():
        streamers = json.loads((path / "run.json").read_text("utf-8"))["streamers"]
        assert not set(fold["test"]) & set(streamers["train"] + streamers["val"])

    report = json.loads(first.read_bytes())
    rows = {
        "chat_loudness_rules",
        "lightgbm_defaults",
        "lightgbm_best_seed",
        "lightgbm_5seed",
        "view_ranker",
        "view_ranker_rules",
        "view_ranker_lightgbm",
        "view_ranker_chat",
    }
    assert set(report["pooled"]["scorers"]) == rows
    assert report["population"] == {
        "streamers": 4,
        "vods": len(other_vods),
        "windows": report["population"]["windows"],
        "moments": report["population"]["moments"],
    }
    ranker = report["pooled"]["scorers"]["view_ranker"]
    assert set(ranker) == set(runner.ALL_METRICS)
    assert len(ranker["top_clip_recall_at_10"]["streamer_means"]) == 4
    references = set(runner.REFERENCES)
    assert set(report["pooled"]["paired"]) == references
    for reference in references:
        assert set(report["pooled"]["paired"][reference]) == rows - {reference}
        assert report["verdicts"][reference]["verdict"] in {
            "big win",
            "clear win",
            "edge on the guard metrics only",
            "worse",
            "no clear difference",
        }
    assert report["verdicts"]["lightgbm_5seed"]["bar"] == {
        "headline_gain": 0.10,
        "strict_gain": 0.10,
    }
    assert report["lightgbm_best_seed"] in (0, 1, 2)
    assert any(c.startswith("react_") for c in report["features"])
    assert any(c.startswith("sound_") for c in report["features"])
    assert "chat_msg_rate" not in report["features"]  # a raw rate, excluded
    assert set(report["feature_versions"]) >= {"features_reactions", "features_sound_events"}
    assert sum(report["view_ranker_gain_share_by_family"].values()) == pytest.approx(1, abs=1e-4)
    # No streamer or VOD ID reaches the report.
    text = first.read_text("utf-8")
    assert not any(video_id in text for video_id in vods["video_id"])
    assert not any(streamer in text for streamer in vods["broadcaster_id"])


def test_the_feature_build_reads_the_dataset_through_the_vod_filter_only(dataset: Path) -> None:
    # The fixture's build ran with eager reads of the dataset's tables forbidden.
    assert (dataset / EXTRAS / "features_reactions.parquet").is_file()
    assert build_reads == {"windows.parquet"}


def test_the_feature_build_pins_the_detector_threads(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The detector's last decimals depend on its thread count, so the default is fixed.
    made: list[int] = []

    class Detector(QuietDetector):
        def __init__(self, *, cache_dir: Path, intra_op_num_threads: int) -> None:
            made.append(intra_op_num_threads)

    monkeypatch.setattr(build_extra_features, "YamnetEventDetector", Detector)
    monkeypatch.setattr(build_extra_features, "extra_features_dir", lambda *_: tmp_path / "out")

    build_extra_features.main(
        [
            "--data-dir",
            str(dataset),
            "--dataset-version",
            "v1",
            "--chat-dir",
            str(dataset / "interim/chat"),
            "--audio-dir",
            str(dataset / "interim/audio"),
            "--lexicon",
            str(ROOT / "configs/lexicon.yaml"),
            "--model-cache",
            str(tmp_path / "model"),
        ]
    )

    assert build_extra_features.DETECTOR_THREADS == 6
    assert set(made) == {6}


def test_the_chat_only_row_reads_no_audio_feature(
    dataset: Path, small_config: Path, tmp_path: Path
) -> None:
    config = runner.ViewRankerConfig.model_validate(yaml.safe_load(small_config.read_bytes()))

    runner.run_experiment(config, dataset, tmp_path / "artifacts")

    models = tmp_path / "artifacts/models"
    chat_only = json.loads(
        (models / "exp-008-view-ranker-r0-view_ranker_chat/features.json").read_bytes()
    )
    full = json.loads((models / "exp-008-view-ranker-r0-view_ranker/features.json").read_bytes())
    assert all(c.startswith(("chat_", "react_")) for c in chat_only)
    assert set(chat_only) < set(full)
    assert not set(config.view_ranker.exclude_features) & set(full)


def summary(
    mean: float, low: float, better: int, t_low: float, worse: int = 0
) -> dict[str, object]:
    return {
        "mean": mean,
        "ci_low": low,
        "ci_high": mean + 0.2,
        "n_streamers": 4,
        "streamers_better": better,
        "streamers_worse": worse,
        "t_interval": {"ci_low": t_low, "ci_high": 0.5},
    }


BAR = runner.Bar(headline_gain=0.10, strict_gain=0.10)


def verdict_of(headline: object, strict: object, ndcg: object) -> str:
    paired = {
        "top_clip_recall_at_10": headline,
        runner.STRICT: strict,
        "ndcg_at_10": ndcg,
    }
    return str(runner.big_win_verdict(paired, BAR)["verdict"])  # pyright: ignore[reportArgumentType]


def test_a_big_win_needs_every_check() -> None:
    strict, ndcg = summary(0.12, 0.01, 4, 0.01), summary(0.02, -0.05, 2, -0.1)

    assert verdict_of(summary(0.12, 0.02, 4, 0.01), strict, ndcg) == "big win"
    # One check short each time: the gain, a streamer, the t interval, strict, NDCG.
    assert verdict_of(summary(0.09, 0.02, 4, 0.01), strict, ndcg) == "clear win"
    assert verdict_of(summary(0.12, 0.02, 3, 0.01), strict, ndcg) == "clear win"
    assert verdict_of(summary(0.12, 0.02, 4, -0.01), strict, ndcg) == "clear win"
    assert verdict_of(summary(0.12, 0.02, 4, 0.01), summary(0.09, 0.01, 4, 0.01), ndcg) == (
        "clear win"
    )
    assert verdict_of(summary(0.12, 0.02, 4, 0.01), strict, summary(0.0, -0.05, 2, -0.1)) == (
        "clear win"
    )
    checks = runner.big_win_verdict(
        {
            "top_clip_recall_at_10": summary(0.09, 0.02, 4, 0.01),
            runner.STRICT: strict,
            "ndcg_at_10": ndcg,
        },
        BAR,
    )["big_win_checks"]
    assert checks == {
        "headline_gain": False,
        "streamers_better": True,
        "t_interval_excludes_zero": True,
        "strict_gain": True,
        "ndcg_gain": True,
    }


def test_the_weaker_verdicts_follow_the_exp_007_rule() -> None:
    unclear = summary(0.09, -0.02, 4, -0.04)
    flat = summary(0.01, -0.05, 2, -0.1)

    assert verdict_of(unclear, summary(0.11, 0.02, 3, -0.01), flat) == (
        "edge on the guard metrics only"
    )
    assert verdict_of(unclear, flat, summary(0.05, 0.01, 4, 0.0)) == (
        "edge on the guard metrics only"
    )
    assert verdict_of(unclear, flat, flat) == "no clear difference"
    worse = {**summary(-0.1, -0.3, 0, -0.3, worse=3), "ci_high": -0.01}
    assert verdict_of(worse, flat, flat) == "worse"
    assert verdict_of(None, None, None) == "no clear difference"


def test_more_than_four_streamers_need_four_in_five_better() -> None:
    strict, ndcg = summary(0.12, 0.01, 4, 0.01), summary(0.02, -0.05, 2, -0.1)

    def headline(better: int) -> dict[str, object]:
        return {**summary(0.12, 0.02, better, 0.01), "n_streamers": 10}

    assert verdict_of(headline(8), strict, ndcg) == "big win"
    assert verdict_of(headline(7), strict, ndcg) == "clear win"


def test_seeds_are_averaged_as_within_vod_percentile_ranks() -> None:
    windows = pl.DataFrame(
        {"window_id": ["a:0", "a:1", "a:2", "b:0", "b:1"], "video_id": ["a"] * 3 + ["b"] * 2}
    )
    one = pl.DataFrame({"window_id": windows["window_id"], "score": [10.0, 20.0, 30.0, 5.0, 1.0]})
    # A model on another scale that agrees on VOD a and disagrees on VOD b.
    two = pl.DataFrame({"window_id": windows["window_id"], "score": [0.1, 0.2, 0.3, 0.0, 9.0]})

    ranks = runner.vod_percentiles(one, windows)
    averaged = runner.average_ranks([one, two], windows)

    assert ranks["score"].to_list() == pytest.approx([1 / 6, 0.5, 5 / 6, 0.75, 0.25])
    assert averaged["window_id"].to_list() == windows["window_id"].to_list()
    assert averaged["score"].to_list() == pytest.approx([1 / 6, 0.5, 5 / 6, 0.5, 0.5])


def test_strict_recall_per_vod() -> None:
    moments = pl.DataFrame(
        {
            "video_id": ["a", "a", "b"],
            "moment_id": ["a:m0", "a:m1", "b:m0"],
            "start_s": [0.0, 400.0, 0.0],
            "end_s": [300.0, 430.0, 30.0],
            "clip_ids": [["c1", "c2"], ["c3"], ["c4"]],
            "clip_position": ["end"] * 3,
        }
    )
    clips = pl.DataFrame(
        {
            "clip_id": ["c1", "c2", "c3", "c4"],
            "video_id": ["a", "a", "a", "b"],
            "view_count": [5, 90, 50, 7],
            "vod_offset_s": [30.0, 300.0, 430.0, 30.0],  # where each clip ends
            "duration_s": [30.0, 30.0, 30.0, 30.0],
        }
    )
    candidates = pl.DataFrame(
        {
            "video_id": ["a", "a", "b"],
            "candidate_id": ["x", "y", "z"],
            "start_s": [0.0, 405.0, 100.0],  # x is inside moment a:m0 but far from clip c2
            "end_s": [30.0, 435.0, 130.0],
            "score": [2.0, 1.0, 1.0],
        }
    )

    frame = runner.strict_recall(candidates, moments, clips, ["a", "b", "c"])
    flagged = runner.strict_recall(candidates, moments, clips, ["a"], flagged=["a"])

    assert frame.to_dicts() == [
        {"video_id": "a", runner.STRICT: 0.5},  # c3 found, c2 (270-300 s) missed
        {"video_id": "b", runner.STRICT: 0.0},
        {"video_id": "c", runner.STRICT: None},  # no moments
    ]
    assert flagged[runner.STRICT].to_list() == [None]


def test_the_reference_rows_must_reproduce_exp_007() -> None:
    reference = json.loads((EXP_007 / "metrics.json").read_bytes())
    theirs = reference["pooled"]["scorers"]
    mine = {
        name: {
            metric: {"mean": theirs[name]["metrics"][metric]["mean"]} for metric in runner.METRICS
        }
        for name in ("chat_loudness_rules", "lightgbm_defaults")
    }

    runner._check_reproduction(mine, reference)  # pyright: ignore[reportPrivateUsage]
    mine["lightgbm_defaults"]["top_clip_recall_at_10"]["mean"] += 0.001
    with pytest.raises(ValueError, match="lightgbm_defaults doesn't reproduce"):
        runner._check_reproduction(mine, reference)  # pyright: ignore[reportPrivateUsage]


def test_config_keeps_exp_007s_protocol_and_reference_model() -> None:
    config = runner.ViewRankerConfig.model_validate(yaml.safe_load(CONFIG.read_bytes()))
    exp007 = yaml.safe_load((EXP_007 / "config.yaml").read_bytes())

    assert config.ranking_rules == load_ranking_rules(ROOT / "configs/ranking.yaml")
    assert config.candidate_params == CandidateParams(**exp007["candidate_params"])
    assert config.lightgbm.params == exp007["models"]["lightgbm_defaults"]["params"]
    assert list(config.lightgbm.seeds) == exp007["training_seeds"]
    assert config.lightgbm.feature_families == exp007["feature_families"]
    assert (config.dataset_version, config.fold, config.seed) == (
        exp007["dataset_version"],
        exp007["fold"],
        exp007["seed"],
    )
    assert config.headline_metric == exp007["headline_metric"]
    assert config.bars["chat_loudness_rules"].headline_gain == 0.15
    assert config.bars["lightgbm_defaults"].headline_gain == 0.10
    # The scorer's defaults are the experiment's setting, so `make_scorer("view_ranker")` is it.
    defaults = ViewRankScorer().params()
    assert {k: defaults[k] for k in config.view_ranker.params} == config.view_ranker.params
