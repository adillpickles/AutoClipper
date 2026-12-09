import hashlib
import json
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import evaluate_models
import evaluate_rotation
import polars as pl
import pytest
import yaml
from pydantic import ValidationError

from autoclipper.analysis import Candidate
from autoclipper.labels.dataset import build_dataset
from autoclipper.models import train as train_module
from autoclipper.models.candidates import CandidateParams, MomentInput, generate_candidates
from autoclipper.models.ranking_rules import load_ranking_rules
from autoclipper.models.train import TrainConfig, rotate_validation, train
from autoclipper.models.trained import TrainedScorer
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-007-all-streamers/config.yaml"
TABLES = Path("processed/datasets/v1")
APP = evaluate_rotation.APP_SCORER


def _relabel_both_classes(root: Path) -> None:
    """Give every non-test streamer confident windows of both classes, then re-pin the hash.

    The synthetic pilot's VODs are tiny and only one streamer has negative windows, so a
    rotation validating on it would leave no negatives to train on. Labels only feed training
    and window average precision; the top-10 metrics read moments and clips, left untouched.
    """
    split = root / "splits/v1.json"
    manifest = json.loads(split.read_bytes())
    test = set(manifest["folds"][0]["test"])
    tables = root / TABLES
    owner = pl.read_parquet(tables / "windows.parquet").join(
        pl.read_parquet(tables / "vods.parquet").select("video_id", "broadcaster_id"),
        on="video_id",
    )
    labels = pl.read_parquet(tables / "window_labels.parquet")
    relabel = set(owner.filter(~pl.col("broadcaster_id").is_in(list(test)))["window_id"])
    order = pl.int_range(pl.len()).over(pl.lit(1))
    labels = labels.sort("window_id").with_columns(
        label_pos=pl.when(pl.col("window_id").is_in(list(relabel)))
        .then(order % 2 == 0)
        .otherwise(pl.col("label_pos")),
        train_eligible=pl.when(pl.col("window_id").is_in(list(relabel)))
        .then(pl.lit(True))
        .otherwise(pl.col("train_eligible")),
        sample_weight=pl.when(pl.col("window_id").is_in(list(relabel)))
        .then(pl.lit(1.0))
        .otherwise(pl.col("sample_weight")),
    )
    path = tables / "window_labels.parquet"
    labels.write_parquet(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    for entry in manifest["outputs"]:
        if entry["path"].endswith("/window_labels.parquet"):
            entry["sha256"] = digest
    payload = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    split.write_bytes(payload)
    (tables / "manifest.json").write_bytes(payload)


@pytest.fixture(scope="module")
def dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("rotation") / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    _relabel_both_classes(root)
    return root


def config(**changes: object) -> evaluate_rotation.RotationConfig:
    raw = yaml.safe_load(CONFIG.read_bytes())
    raw.update(changes)
    return evaluate_rotation.RotationConfig.model_validate(raw)


def as_json(report: dict[str, object]) -> dict[str, Any]:
    return json.loads(json.dumps(report))


def test_report_is_reproducible_and_never_reads_the_test_streamer(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = json.loads((dataset / "splits/v1.json").read_bytes())
    test = manifest["folds"][0]["test"]
    vods = pl.read_parquet(dataset / TABLES / "vods.parquet")
    test_vods = set(vods.filter(pl.col("broadcaster_id").is_in(test))["video_id"])
    other_vods = set(vods["video_id"]) - test_vods
    owner_of_vod = dict(zip(vods["video_id"], vods["broadcaster_id"], strict=True))
    non_test = set(manifest["folds"][0]["train"] + manifest["folds"][0]["val"])
    seen: set[str] = set()
    validated: list[str] = []
    fitted: list[set[str]] = []  # the streamers whose rows each fit received
    measured: list[set[str]] = []  # the streamers of the rows each _metrics call scored
    scanned: set[str] = set()  # every VOD a table read was allowed to return
    # Per Parquet file, the columns any reader predicate used (decoded for every row) and how
    # many scans had no predicate at all.
    predicates: dict[str, set[str]] = {}
    unfiltered: list[str] = []

    def owners(window_ids: Sequence[str]) -> set[str]:
        return {owner_of_vod[w.rsplit(":", 1)[0]] for w in window_ids}

    real_fit = TrainedScorer.fit
    real_metrics = train_module._metrics  # pyright: ignore[reportPrivateUsage]
    real_read = train_module.read_allowed
    real_collect = pl.LazyFrame.collect

    def spy_fit(
        self: TrainedScorer, features: pl.DataFrame, *args: object, **kw: object
    ) -> TrainedScorer:
        fitted.append(owners(features["window_id"].to_list()))
        return real_fit(self, features, *args, **kw)  # pyright: ignore[reportArgumentType]

    def spy_metrics(scorer: object, rows: pl.DataFrame, columns: object) -> object:
        measured.append(owners(rows["window_id"].to_list()))
        return real_metrics(scorer, rows, columns)  # pyright: ignore[reportArgumentType]

    def spy_read(path: Path, video_ids: Sequence[str]) -> pl.DataFrame:
        scanned.update(video_ids)
        loaded = real_read(path, video_ids)
        key = "video_id" if "video_id" in loaded.columns else "window_id"
        vods_loaded = {v.rsplit(":", 1)[0] if key == "window_id" else v for v in loaded[key]}
        assert vods_loaded <= set(video_ids)
        return loaded

    def spy_collect(self: pl.LazyFrame, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        # The optimized plan of every query actually run, callers' filters included: a Parquet
        # scan's SELECTION is what the reader decodes for every row before filtering.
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

    def check_discovery(
        scores: pl.DataFrame,
        *,
        duration_s: float,
        params: CandidateParams,
        moments: Sequence[MomentInput] = (),
    ) -> list[Candidate]:
        assert not moments  # viewer clips stay hidden during discovery
        seen.update(scores["video_id"])
        return generate_candidates(scores, duration_s=duration_s, params=params)

    def check_training(
        config: TrainConfig, *, validation_streamer: str | None = None, **kwargs: object
    ) -> Path:
        assert validation_streamer is not None
        assert validation_streamer not in test
        validated.append(validation_streamer)
        fitted.clear()
        measured.clear()
        run = train(config, validation_streamer=validation_streamer, **kwargs)  # pyright: ignore[reportArgumentType]
        # The rows actually used, by owner: fit gets exactly the other three non-test streamers,
        # validation exactly the rotation's one, and the test streamer appears in neither.
        assert fitted == [non_test - {validation_streamer}]
        assert measured == [non_test - {validation_streamer}, {validation_streamer}]
        return run

    monkeypatch.setattr(TrainedScorer, "fit", spy_fit)
    monkeypatch.setattr(train_module, "_metrics", spy_metrics)
    monkeypatch.setattr(train_module, "read_allowed", spy_read)
    monkeypatch.setattr(evaluate_rotation, "read_allowed", spy_read)
    monkeypatch.setattr(pl.LazyFrame, "collect", spy_collect)

    monkeypatch.setattr(evaluate_rotation, "generate_candidates", check_discovery)
    monkeypatch.setattr(evaluate_rotation, "train", check_training)
    first, second = (tmp_path / name / "metrics.json" for name in ("first", "second"))
    for output in (first, second):
        evaluate_rotation.main(
            [
                "--config",
                str(CONFIG),
                "--data-dir",
                str(dataset),
                "--out",
                str(output),
                "--artifacts-dir",
                str(tmp_path / "artifacts"),
            ]
        )
    assert seen == other_vods
    assert not seen & test_vods
    assert scanned == other_vods  # no table read was ever allowed a test VOD
    # Every data table was read through a VOD filter, and the reader's predicate held only the
    # VOD key (and, for the VOD table, the streamer column that maps VODs to streamers): no
    # other column, `train_eligible` included, was decoded for a test VOD's rows.
    assert not unfiltered
    keys = {"video_id", "window_id"}
    assert set(predicates) == {f"{name}.parquet" for name in evaluate_rotation.TABLES}
    for name, columns in predicates.items():
        assert columns <= (keys | {"broadcaster_id"} if name == "vods.parquet" else keys), name
    assert first.read_bytes() == second.read_bytes()
    # Each of the four non-test streamers is validated once per model and seed, fold 0's first.
    rotations = list(dict.fromkeys(validated))
    assert rotations[0] == manifest["folds"][0]["val"][0]
    assert sorted(rotations) == sorted(manifest["folds"][0]["train"] + manifest["folds"][0]["val"])
    assert len(validated) == 2 * 4 * 3 * 3  # two runs, 4 rotations, 3 models, 3 seeds
    for path in (tmp_path / "artifacts/models").iterdir():
        streamers = json.loads((path / "run.json").read_text("utf-8"))["streamers"]
        assert not set(test) & set(streamers["train"] + streamers["val"])

    report = json.loads(first.read_bytes())
    assert [r["rotation"] for r in report["rotations"]] == [0, 1, 2, 3]
    assert report["pooled"]["population"]["vods"] == len(other_vods)
    assert report["pooled"]["population"]["streamers"] == 4
    names = {"random", "chat_spike", "loudness", "chat_loudness", "chat_loudness_rules"}
    names |= {"logreg", "lightgbm_defaults", "lightgbm_tuned"}
    assert names <= set(report["pooled"]["scorers"])
    assert "lightgbm_tuned_seed2" in report["pooled"]["scorers"]
    for metric in ("hit_rate_at_10", "top_clip_recall_at_10", "ndcg_at_10"):
        assert metric in report["pooled"]["scorers"]["chat_loudness"]["metrics"]
    # Every scorer is paired with both references, the untuned LightGBM included.
    app = report["pooled"]["paired"]["chat_loudness_rules"]
    assert set(app) == names - {"chat_loudness_rules"}
    assert set(report["pooled"]["paired"]["chat_loudness"]) == names - {"chat_loudness"}
    headline = app["lightgbm_defaults"]["top_clip_recall_at_10"]
    if headline is not None:
        assert headline["streamers_better"] + headline["streamers_worse"] <= 4
    assert set(report["decision"]["models"]) == {"logreg", "lightgbm_defaults", "lightgbm_tuned"}
    assert set(report["decision"]["models"].values()) <= {"beats", "worse", "no clear difference"}
    # No streamer or VOD ID reaches the report.
    text = first.read_text("utf-8")
    assert not any(video_id in text for video_id in vods["video_id"])
    assert not any(streamer in text for streamer in vods["broadcaster_id"])


def test_rotation_zero_reproduces_the_saved_fold_evaluation(dataset: Path, tmp_path: Path) -> None:
    exp006 = yaml.safe_load((ROOT / "experiments/exp-006-lightgbm/config.yaml").read_bytes())
    saved = as_json(
        evaluate_models.run_experiment(
            evaluate_models.ModelExperimentConfig.model_validate(exp006), dataset, tmp_path / "a"
        )
    )
    rotated = as_json(evaluate_rotation.run_experiment(config(), dataset, tmp_path / "b"))
    first = rotated["rotations"][0]["scorers"]
    for name, theirs in {
        "random": "random",
        "chat_spike": "chat_spike",
        "loudness": "loudness",
        "chat_loudness": "chat_loudness",
        "logreg": "logreg",
        "lightgbm_defaults": "lightgbm_defaults",
        "lightgbm_tuned": "lightgbm",
    }.items():
        for metric in ("hit_rate_at_10", "top_clip_recall_at_10"):
            assert first[name]["metrics"][metric] == saved["scorers"][theirs]["metrics"][metric]
    paired = rotated["rotations"][0]["paired"]["chat_loudness"]["lightgbm_tuned"]
    for metric in ("hit_rate_at_10", "top_clip_recall_at_10"):
        assert paired[metric] == saved["paired_vs_baselines"]["chat_loudness"][metric]


def test_the_app_row_is_the_shipped_rules_not_the_plain_baseline(
    dataset: Path, tmp_path: Path
) -> None:
    raw = yaml.safe_load(CONFIG.read_bytes())
    one_model = {"logreg": raw["models"]["logreg"]}

    def app_rows(name: str, rules: dict[str, object]) -> list[tuple[object, object]]:
        report = as_json(
            evaluate_rotation.run_experiment(
                config(models=one_model, ranking_rules=rules), dataset, tmp_path / name
            )
        )
        return [
            (r["window_average_precision"]["chat_loudness"], r["window_average_precision"][APP])
            for r in report["rotations"]
        ]

    shipped = app_rows("shipped", raw["ranking_rules"])
    turned_off = app_rows("off", {**raw["ranking_rules"], "enabled": False})

    # The shipped rules reorder this data's windows, so the app row differs from plain
    # chat + loudness; with the rules off, it is the plain baseline exactly.
    assert any(plain != app for plain, app in shipped)
    assert all(plain == app for plain, app in turned_off)
    assert [plain for plain, _ in shipped] == [plain for plain, _ in turned_off]


def test_paired_difference_is_scorer_minus_reference() -> None:
    scorer = pl.DataFrame({"video_id": ["a", "b", "c"], "m": [0.6, 0.4, None]})
    reference = pl.DataFrame({"video_id": ["b", "a", "c"], "m": [0.5, 0.2, 0.3]})

    diffs, summary = evaluate_rotation.paired_difference(scorer, reference, "m", seed=0)

    assert diffs == pytest.approx([0.4, -0.1])  # a, b; c has no scorer value
    assert summary is not None
    assert summary["mean"] == pytest.approx(0.15)
    assert (summary["vods_better"], summary["vods_worse"], summary["n_vods"]) == (1, 1, 2)
    flipped = evaluate_rotation.paired_difference(reference, scorer, "m", seed=0)[1]
    assert flipped is not None
    assert flipped["mean"] == pytest.approx(-0.15)


def test_saved_fold_paired_difference_is_model_minus_baseline() -> None:
    def result(values: list[float]) -> evaluate_models.EvalResult:
        per_vod = pl.DataFrame(
            {
                "video_id": ["a", "b"],
                "hit_rate_at_10": values,
                "top_clip_recall_at_10": values,
            }
        )
        return evaluate_models.EvalResult(per_vod, {}, 2, {})

    paired = evaluate_models._paired(result([0.9, 0.8]), result([0.5, 0.8]), seed=0)  # pyright: ignore[reportPrivateUsage]

    summary = paired["hit_rate_at_10"]
    assert isinstance(summary, dict)
    assert summary["mean"] == pytest.approx(0.2)
    assert (summary["vods_better"], summary["vods_worse"]) == (1, 0)


@pytest.mark.parametrize(
    ("low", "high", "better", "worse", "expected"),
    [
        (0.01, 0.2, 3, 1, "beats"),
        (0.01, 0.2, 2, 1, "no clear difference"),  # interval clear, but only 2 of 4 streamers
        (-0.01, 0.2, 4, 0, "no clear difference"),  # every streamer, but the interval reaches 0
        (0.0, 0.2, 4, 0, "no clear difference"),  # a lower bound of exactly 0 isn't above zero
        (-0.2, -0.01, 0, 3, "worse"),
        (-0.2, -0.01, 1, 2, "no clear difference"),
    ],
)
def test_decision_rule(low: float, high: float, better: int, worse: int, expected: str) -> None:
    pooled = {"mean": (low + high) / 2, "ci_low": low, "ci_high": high}

    assert evaluate_rotation.verdict(pooled, better, worse) == expected


def test_no_comparison_is_no_clear_difference() -> None:
    assert evaluate_rotation.verdict(None, 0, 0) == "no clear difference"


def test_ranking_rules_are_applied_per_vod_like_the_app() -> None:
    windows = pl.DataFrame(
        {
            "video_id": ["a"] * 100 + ["b"] * 100,
            "window_id": [f"a:w{i:03d}" for i in range(100)] + [f"b:w{i:03d}" for i in range(100)],
            "start_s": [10.0 * i for i in range(100)] * 2,
            "end_s": [10.0 * i + 10 for i in range(100)] * 2,
            "audio_silence_frac": [0.0] * 200,
        }
    )
    vods = pl.DataFrame({"video_id": ["a", "b"], "duration_s": [1000.0, 1000.0]})
    # A peak in a's first 3 minutes and one mid-stream; b sits far higher overall.
    a = [1.0] * 100
    a[2], a[50] = 9.0, 9.0
    b = [100.0] * 100
    scores = pl.DataFrame({"window_id": windows["window_id"], "score": a + b})

    ruled = evaluate_rotation._with_ranking_rules(  # pyright: ignore[reportPrivateUsage]
        scores, windows, vods, evaluate_rotation.RankingRules()
    )

    by_id = dict(zip(ruled["window_id"], ruled["score"], strict=True))
    assert by_id["a:w002"] == pytest.approx(1.0 + 0.5 * 8.0)  # half its height over a's median
    assert by_id["a:w050"] == 9.0
    assert by_id["b:w050"] == 100.0  # b's own median, not one pooled over both VODs


def test_config_matches_the_shipped_rules_and_earlier_settings() -> None:
    loaded = config()
    assert loaded.ranking_rules == load_ranking_rules(ROOT / "configs/ranking.yaml")
    exp006 = yaml.safe_load((ROOT / "experiments/exp-006-lightgbm/config.yaml").read_bytes())
    exp005 = yaml.safe_load((ROOT / "experiments/exp-005-logreg/config.yaml").read_bytes())
    assert loaded.models["lightgbm_tuned"].params == exp006["params"]
    assert (
        loaded.models["lightgbm_defaults"].params
        == (exp006["references"]["lightgbm_defaults"]["params"])
    )
    assert loaded.models["logreg"].params == exp005["params"]
    assert loaded.candidate_params == CandidateParams(**exp006["candidate_params"])


def test_config_rejects_taken_names_and_other_headlines() -> None:
    with pytest.raises(ValidationError, match="taken"):
        config(models={"chat_loudness_rules": {"model": "logreg"}})
    with pytest.raises(ValidationError, match="taken"):
        config(models={"logreg_seed0": {"model": "logreg"}})
    with pytest.raises(ValidationError, match="top_clip_recall_at_10"):
        config(headline_metric="hit_rate_at_10")
    with pytest.raises(ValidationError, match="extra"):
        config(colour="blue")


def test_rotation_keeps_the_test_streamer_out() -> None:
    fold = {"train": ["s1", "s2", "s4"], "val": ["s3"], "test": ["s0"]}

    assert rotate_validation(fold, "s2") == {
        "train": ["s1", "s3", "s4"],
        "val": ["s2"],
        "test": ["s0"],
    }
    assert rotate_validation(fold, "s3") == fold
    with pytest.raises(ValueError, match="non-test"):
        rotate_validation(fold, "s0")
    with pytest.raises(ValueError, match="non-test"):
        rotate_validation(fold, "unknown")


EXP008 = ROOT / "experiments/exp-008-lightgbm-5-seed/config.yaml"


def exp008(**changes: object) -> evaluate_rotation.RotationConfig:
    raw = yaml.safe_load(EXP008.read_bytes())
    raw.update(changes)
    return evaluate_rotation.RotationConfig.model_validate(raw)


def test_exp008_config_is_exp007s_untuned_lightgbm_with_the_shipped_rules() -> None:
    loaded = exp008()
    untuned = config().models["lightgbm_defaults"].params
    assert loaded.ranking_rules == load_ranking_rules(ROOT / "configs/ranking.yaml")
    assert loaded.training_seeds == (0, 1, 2, 3, 4)
    assert loaded.candidate_params == config().candidate_params
    for name, rules in (("lightgbm_5seed", False), ("lightgbm_5seed_rules", True)):
        spec = loaded.models[name]
        assert (spec.model, spec.params, spec.average, spec.ranking_rules) == (
            "lightgbm",
            untuned,
            "scores",
            rules,
        )
    assert loaded.rules_check is not None
    assert loaded.record_checks


def test_rules_check_must_name_rows_that_differ_only_in_the_rules() -> None:
    models = yaml.safe_load(EXP008.read_bytes())["models"]
    with pytest.raises(ValidationError, match="two configured models"):
        exp008(rules_check={"with_rules": "lightgbm_5seed_rules", "without_rules": "nope"})
    with pytest.raises(ValidationError, match="must use the rules"):
        exp008(
            rules_check={"with_rules": "lightgbm_5seed", "without_rules": "lightgbm_5seed_rules"}
        )
    other = {**models["lightgbm_5seed"], "params": {"n_estimators": 10}}
    with pytest.raises(ValidationError, match="differ only"):
        exp008(models={**models, "lightgbm_5seed": other})


def test_seed_averaged_rows_share_runs_decide_the_rules_and_record_checks(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    trained: list[str] = []
    real_train = evaluate_rotation.train

    def counting(config: TrainConfig, **kwargs: Any) -> Path:  # noqa: ANN401
        trained.append(kwargs["run_id"])
        return real_train(config, **kwargs)

    monkeypatch.setattr(evaluate_rotation, "train", counting)
    report = as_json(evaluate_rotation.run_experiment(exp008(), dataset, tmp_path))

    # Both rows score the same 20 runs (4 rotations x 5 seeds), named after the first row.
    assert len(trained) == len(set(trained)) == 4 * 5
    assert all("-lightgbm_5seed-seed" in run_id for run_id in trained)
    scorers = report["pooled"]["scorers"]
    assert {"lightgbm_5seed", "lightgbm_5seed_rules", "chat_loudness_rules"} <= set(scorers)
    for name in ("lightgbm_5seed", "lightgbm_5seed_rules"):
        assert {f"{name}_seed{s}" for s in range(5)} <= set(scorers)
        assert report["decision"]["models"][name] in {"beats", "worse", "no clear difference"}

    rules = report["decision"]["ranking_rules"]
    assert (rules["with_rules"], rules["without_rules"]) == (
        "lightgbm_5seed_rules",
        "lightgbm_5seed",
    )
    if rules["with_rules_mean"] is not None and rules["without_rules_mean"] is not None:
        assert rules["keep"] == (rules["with_rules_mean"] >= rules["without_rules_mean"])

    checks = report["checks"]
    assert checks["features"] == len(report["features"]) > 0
    assert checks["features_not_chat_or_audio"] == []
    assert checks["features_from_labels_moments_or_clips"] == []
    assert len(checks["rotations"]) == 4
    for rotation in checks["rotations"]:
        assert rotation == {
            "runs": 5,
            "same_split_for_every_run": True,
            "training_streamers": 3,
            "validation_streamers": 1,
            "training_and_validation_overlap": 0,
            "test_streamer_used": False,
        }

    display = report["display"]["models"]
    assert set(display) == {"lightgbm_5seed", "lightgbm_5seed_rules"}
    for rows in display.values():
        assert len(rows) == report["pooled"]["population"]["vods"]
        for row in rows:
            scores = [score for score, _, _ in row["top10"]]
            assert scores == sorted(scores, reverse=True)
            assert len(row["window_quantiles"]) == len(evaluate_rotation.WINDOW_QUANTILES)
            assert row["window_quantiles"] == sorted(row["window_quantiles"])


def test_leakage_check_flags_label_columns_and_mixed_splits(dataset: Path, tmp_path: Path) -> None:
    directory = dataset / TABLES
    run = tmp_path / "run"
    run.mkdir()
    (run / "run.json").write_text(
        json.dumps({"streamers": {"train": ["a", "t"], "val": ["a"], "test": ["t"]}}), "utf-8"
    )
    checks = evaluate_rotation._leakage_checks(  # pyright: ignore[reportPrivateUsage]
        ["chat_msg_rate", "label_pos", "moment_strength"], directory, {0: {"m": {0: run}}}, ["t"]
    )
    assert checks["features_not_chat_or_audio"] == ["label_pos", "moment_strength"]
    assert checks["features_from_labels_moments_or_clips"] == ["label_pos", "moment_strength"]
    assert checks["rotations"] == [
        {
            "runs": 1,
            "same_split_for_every_run": True,
            "training_streamers": 2,
            "validation_streamers": 1,
            "training_and_validation_overlap": 1,
            "test_streamer_used": True,
        }
    ]
