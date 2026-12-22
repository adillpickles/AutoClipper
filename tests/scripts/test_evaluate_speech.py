import hashlib
import itertools
import json
import shutil
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import evaluate_speech
import polars as pl
import pytest
import yaml
from pydantic import ValidationError

from autoclipper.export.captions import DEFAULT_MODEL, Word
from autoclipper.features.speech import (
    DEFAULT_SPEECH_PAD_S,
    DEFAULT_SPEECH_TOP_N,
    FEATURE_COLUMNS,
    load_speech_keywords,
)
from autoclipper.labels.dataset import build_dataset
from autoclipper.models import train as train_module
from autoclipper.models.train import TrainConfig, train
from autoclipper.synthetic import generate_dataset

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "experiments/exp-010-speech-features/config.yaml"
EXP_008 = ROOT / "experiments/exp-008-lightgbm-5-seed/config.yaml"
TABLES = Path("processed/datasets/v1")
KEYS = ["video_id", "rotation", "candidate_id"]


def _relabel_both_classes(root: Path) -> None:
    """Give every non-test streamer confident windows of both classes, then re-pin the hash.

    As in test_evaluate_rotation.py: the synthetic pilot's VODs are tiny and only one streamer
    has negative windows, so most rotations would have no negatives to train on. Labels only
    feed the base scorers' training; the top-10 metrics read moments and clips, left untouched.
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
    relabel = list(owner.filter(~pl.col("broadcaster_id").is_in(list(test)))["window_id"])
    order = pl.int_range(pl.len()).over(pl.lit(1))
    chosen = pl.col("window_id").is_in(relabel)
    labels = labels.sort("window_id").with_columns(
        label_pos=pl.when(chosen).then(order % 2 == 0).otherwise(pl.col("label_pos")),
        train_eligible=pl.when(chosen).then(pl.lit(True)).otherwise(pl.col("train_eligible")),
        sample_weight=pl.when(chosen).then(pl.lit(1.0)).otherwise(pl.col("sample_weight")),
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
    root = tmp_path_factory.mktemp("speech") / "dataset"
    generate_dataset(root, seed=1, pilot=True, video=None)
    build_dataset(root, version="v1", seed=1, lexicon_path=ROOT / "configs/lexicon.yaml")
    _relabel_both_classes(root)
    return root


def config(**changes: object) -> evaluate_speech.SpeechConfig:
    raw = yaml.safe_load(CONFIG.read_bytes())
    # Two seeds keep the 10 base scorers quick. The synthetic VODs last about four minutes, so
    # with the experiment's 60 s gap each has 3 candidates, all on a clipped moment; 10 s
    # candidates give every rotation's reranker both classes to learn from.
    raw["training_seeds"] = [0, 1]
    raw["candidate_params"].update(
        smooth_windows=1, min_gap_s=10, pre_s=0, post_s=0, min_len_s=10, max_len_s=10
    )
    raw["speech"]["keywords"] = str(ROOT / raw["speech"]["keywords"])
    raw.update(changes)
    return evaluate_speech.SpeechConfig.model_validate(raw)


def words_by_content(wav: Path, /) -> list[Word]:
    """A stand-in for Whisper: a slice's words depend only on its bytes."""
    count = int(hashlib.sha256(wav.read_bytes()).hexdigest(), 16) % 7
    return [Word("no way!" if i % 2 else "hello", 0.5 + i, 0.9 + i) for i in range(count)]


def streamers_of(dataset: Path) -> tuple[list[str], dict[str, str]]:
    """Fold 0's test streamers and each VOD's streamer."""
    manifest = json.loads((dataset / "splits/v1.json").read_bytes())
    vods = pl.read_parquet(dataset / TABLES / "vods.parquet")
    return manifest["folds"][0]["test"], dict(
        zip(vods["video_id"], vods["broadcaster_id"], strict=True)
    )


@pytest.fixture(scope="module")
def shortlists(dataset: Path, tmp_path_factory: pytest.TempPathFactory) -> pl.DataFrame:
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    return evaluate_speech.build_shortlists(cfg, opened, tmp_path_factory.mktemp("base"))


def test_the_config_measures_the_shipped_scorer_with_the_apps_speech_settings() -> None:
    mine = yaml.safe_load(CONFIG.read_bytes())
    shipped = yaml.safe_load(EXP_008.read_bytes())

    assert mine["base"]["params"] == shipped["models"]["lightgbm_5seed"]["params"]
    assert mine["base"]["model"] == shipped["models"]["lightgbm_5seed"]["model"]
    for key in ("dataset_version", "fold", "seed", "training_seeds", "candidate_params"):
        assert mine[key] == shipped[key], key
    assert mine["feature_families"] == shipped["feature_families"]
    assert mine["speech"]["whisper_model"] == DEFAULT_MODEL
    assert mine["speech"]["top_n"] == DEFAULT_SPEECH_TOP_N
    assert mine["speech"]["pad_s"] == DEFAULT_SPEECH_PAD_S
    keywords = load_speech_keywords(ROOT / mine["speech"]["keywords"])
    assert mine["speech"]["keywords_version"] == keywords.version
    assert mine["decision"] == {"row": "speech_blend", "reference": "lightgbm_5seed"}
    assert mine["blend_weights"][0] == 0  # the reference itself is one of the choices
    assert mine["speech"]["top_n"] >= mine["candidate_params"]["shortlist_k"]


def test_the_config_rejects_rows_that_cannot_be_decided() -> None:
    with pytest.raises(ValidationError, match="must name a configured blend or reranker"):
        config(decision={"row": "missing", "reference": "lightgbm_5seed"})
    with pytest.raises(ValidationError, match="taken by another row"):
        config(rerankers={"shortlist_random": {"base_score": True, "speech": "raw"}})
    with pytest.raises(ValidationError, match="taken by another row"):
        config(rerankers={"speech_blend": {"base_score": True, "speech": "raw"}})
    with pytest.raises(ValidationError, match="needs the base score or the speech features"):
        config(rerankers={"nothing": {"base_score": False, "speech": "none"}})
    for weights in ([0.1, 0.5], [0, 0.5, 0.5], [0, 1, 0.5]):
        with pytest.raises(ValidationError, match="start at 0"):
            config(blend_weights=weights)
    raw = yaml.safe_load(CONFIG.read_bytes())
    with pytest.raises(ValidationError, match="whole shortlist"):
        config(speech={**raw["speech"], "top_n": 10})


def test_every_vod_has_one_evaluated_shortlist_and_three_out_of_sample_training_ones(
    dataset: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    test, owner = streamers_of(dataset)
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    order = [validation for _, validation in opened.rotations]
    trained: dict[str, dict[str, list[str]]] = {}
    scanned: set[str] = set()
    real_read = train_module.read_allowed

    def spy_train(
        train_config: TrainConfig,
        *,
        run_id: str,
        **kwargs: Any,  # noqa: ANN401
    ) -> Path:
        path = train(train_config, run_id=run_id, **kwargs)
        label = run_id.removeprefix(f"{cfg.experiment_id}-").rsplit("-seed", 1)[0]
        trained[label] = json.loads((path / "run.json").read_text("utf-8"))["streamers"]
        return path

    def spy_read(path: Path, video_ids: Sequence[str]) -> pl.DataFrame:
        scanned.update(video_ids)
        return real_read(path, video_ids)

    monkeypatch.setattr(evaluate_speech, "train", spy_train)
    monkeypatch.setattr(train_module, "read_allowed", spy_read)
    monkeypatch.setattr(evaluate_speech, "read_allowed", spy_read)
    found = evaluate_speech.build_shortlists(cfg, opened, tmp_path)

    non_test = {v for v, s in owner.items() if s not in test}
    assert set(found["video_id"]) == non_test
    assert scanned <= non_test  # no table read was ever allowed a test VOD
    per_vod = found.group_by("video_id").agg(
        pl.col("rotation").unique().sort(), pl.col("role").unique().sort()
    )
    for video_id, rotations, roles in per_vod.iter_rows():
        assert rotations == [0, 1, 2, 3]
        assert roles == ["eval", "train"]
        mine = order.index(owner[video_id])
        evaluated = found.filter((pl.col("video_id") == video_id) & (pl.col("role") == "eval"))
        assert evaluated["rotation"].unique().to_list() == [mine]
    # The evaluated shortlist's base scorer never saw its streamer; a training shortlist's saw
    # neither that streamer nor the validation streamer of the rotation it is used in.
    for rotation, validation in enumerate(order):
        run = trained[f"r{rotation}-base"]
        assert validation not in run["train"]
        assert sorted(run["train"]) == sorted(set(order) - {validation})
    pairs = {(a, b) for a in range(4) for b in range(a + 1, 4)}
    assert {label for label in trained if label.startswith("n")} == {
        f"n{a}{b}-base" for a, b in pairs
    }
    for a, b in pairs:
        run = trained[f"n{a}{b}-base"]
        assert sorted(run["train"]) == sorted(set(order) - {order[a], order[b]})
    assert not any(set(test) & set(run["train"] + run["val"]) for run in trained.values())
    # Rank 1 is the highest score, and no shortlist is longer than the configured 50.
    assert all(n <= 50 for n in found.group_by("video_id", "rotation").len()["len"].to_list())
    best = found.filter(pl.col("rank") == 1).select("video_id", "rotation", "score")
    top = found.group_by("video_id", "rotation").agg(pl.col("score").max())
    assert best.sort("video_id", "rotation").equals(top.sort("video_id", "rotation"))


def test_report_is_reproducible_holds_no_ids_and_needs_no_test_streamer_audio(
    dataset: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    test, owner = streamers_of(dataset)
    audio = tmp_path / "audio"
    audio.mkdir()
    for video_id, streamer in owner.items():
        if streamer not in test:  # the test streamer's audio isn't even there
            shutil.copy(dataset / "interim/audio" / f"{video_id}.wav", audio)
    cfg = config()
    reports = [
        evaluate_speech.run(
            cfg, dataset, tmp_path / name, audio_dir=audio, transcriber=words_by_content
        )
        for name in ("first", "second")
    ]

    assert reports[0] is not None
    text = json.dumps(reports[0], sort_keys=True)
    assert text == json.dumps(reports[1], sort_keys=True)
    assert not any(video_id in text for video_id in owner)
    assert not any(streamer in text for streamer in owner.values())
    assert str(tmp_path) not in text
    report = json.loads(text)
    rows = {"lightgbm_5seed", "shortlist_random", "speech_blend", "speech_blend_raw"}
    rows |= {"speech_rerank", "speech_rerank_raw", "base_rerank", "speech_only"}
    assert set(report["pooled"]["scorers"]) == rows
    assert [r["rotation"] for r in report["rotations"]] == [0, 1, 2, 3]
    assert report["pooled"]["population"]["streamers"] == 4
    assert set(report["pooled"]["paired"]["lightgbm_5seed"]) == rows - {"lightgbm_5seed"}
    assert report["decision"]["row"] == "speech_blend"
    assert report["decision"]["verdict"] in {"beats", "worse", "no clear difference"}
    assert report["speech_feature_versions"] == ["speech-v1+keywords-v1"]
    assert report["inputs"]["shortlists"] == 4 * report["pooled"]["population"]["vods"]
    summary = report["diagnostics"]["speech"]
    assert summary["candidates_with_features"] == summary["candidates"]
    for rotation in report["rotations"]:
        assert set(rotation["coefficients"]["speech_rerank"]) == {
            "base_score_sz",
            *(c + "_sz" for c in FEATURE_COLUMNS),
        }
        assert set(rotation["coefficients"]["speech_rerank_raw"]) == {
            "base_score_sz",
            *FEATURE_COLUMNS,
        }
        assert set(rotation["coefficients"]["speech_only"]) == {c + "_sz" for c in FEATURE_COLUMNS}
        assert set(rotation["coefficients"]["base_rerank"]) == {"base_score_sz"}
        # A blend's model sees the speech features only; its weight is one of the grid's.
        assert set(rotation["coefficients"]["speech_blend"]) == {c + "_sz" for c in FEATURE_COLUMNS}
        assert set(rotation["coefficients"]["speech_blend_raw"]) == set(FEATURE_COLUMNS)
        for row in ("speech_blend", "speech_blend_raw"):
            chosen = rotation["blends"][row]
            assert chosen["weight"] in cfg.blend_weights
            assert set(chosen["inner_top_clip_recall_at_10"]) == {"0", "0.1", "0.25", "0.5", "1"}
    weights = report["diagnostics"]["blend_weights"]
    assert weights["speech_blend"] == [
        r["blends"]["speech_blend"]["weight"] for r in report["rotations"]
    ]

    # The command line writes the same report from the finished work dir.
    out = tmp_path / "out" / "metrics.json"
    written = tmp_path / "config.yaml"
    written.write_text(yaml.safe_dump(cfg.model_dump(mode="json")), encoding="utf-8")
    evaluate_speech.main(
        [
            "--config",
            str(written),
            "--data-dir",
            str(dataset),
            "--work-dir",
            str(tmp_path / "first"),
            "--out",
            str(out),
            "--stage",
            "evaluate",
        ]
    )
    assert json.loads(out.read_bytes()) == report
    assert capsys.readouterr().out.strip() == str(out)


def test_a_speech_feature_that_marks_the_top_clips_is_found(
    dataset: Path, shortlists: pl.DataFrame
) -> None:
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    flat = shortlists.select(*KEYS, *(pl.lit(0.0).alias(c) for c in FEATURE_COLUMNS)).with_columns(
        feature_version=pl.lit("speech-v1+keywords-v1")
    )
    labels = evaluate_speech.candidate_table(
        shortlists,
        flat,
        opened.read("moments").select(evaluate_speech.MOMENT_COLUMNS),
        opened.read("clips").select(evaluate_speech.CLIP_COLUMNS),
        set(),
    )
    # A made-up transcript signal: the streamer says a keyword exactly at the biggest moments.
    planted = flat.join(labels.select(*KEYS, "top_clip"), on=KEYS).with_columns(
        speech_keyword_rate=pl.col("top_clip").fill_null(False).cast(pl.Float64)
    )

    report = evaluate_speech.evaluate_rerankers(cfg, opened, shortlists, planted.drop("top_clip"))
    silent = evaluate_speech.evaluate_rerankers(cfg, opened, shortlists, flat)

    def recall(result: dict[str, Any], row: str) -> float:
        return result["pooled"]["scorers"][row]["metrics"]["top_clip_recall_at_10"]["mean"]

    auc = report["diagnostics"]["feature_auc"]["top_clip"]  # pyright: ignore[reportIndexIssue]
    assert auc["speech_keyword_rate"]["mean"] == pytest.approx(1.0)
    assert auc["speech_word_rate"]["mean"] == pytest.approx(0.5)
    for row in ("speech_blend", "speech_rerank", "speech_only"):
        assert recall(report, row) >= recall(report, "lightgbm_5seed")
        assert recall(report, row) >= recall(report, "shortlist_random")
        weights = report["diagnostics"]["mean_coefficients"][row]  # pyright: ignore[reportIndexIssue]
        assert weights["speech_keyword_rate_sz"] > 0
    # These VODs have at most 11 candidates, so a top 10 barely depends on the order and the
    # weights tie; `test_the_blend_weight_...` checks the choice on longer shortlists.
    chosen: Any = report["diagnostics"]["blend_weights"]  # pyright: ignore[reportIndexIssue]
    assert all(w in cfg.blend_weights for w in chosen["speech_blend"])

    # Speech features that say nothing get no weight: every blend weight stays 0 and the blend
    # is the base scorer's order, metric for metric.
    diagnostics: Any = silent["diagnostics"]
    assert diagnostics["blend_weights"] == {"speech_blend": [0] * 4, "speech_blend_raw": [0] * 4}
    for row in ("speech_blend", "speech_rerank", "speech_only"):
        weights = diagnostics["mean_coefficients"][row]
        assert all(weights[c + "_sz"] == 0 for c in FEATURE_COLUMNS)
    assert diagnostics["feature_auc"]["top_clip"]["speech_frac"]["mean"] == 0.5
    scorers: Any = silent["pooled"]["scorers"]  # pyright: ignore[reportIndexIssue]
    assert scorers["speech_blend"] == scorers["lightgbm_5seed"]
    paired: Any = silent["pooled"]["paired"]["lightgbm_5seed"]["speech_blend"]  # pyright: ignore[reportIndexIssue]
    assert paired["top_clip_recall_at_10"]["mean"] == 0
    assert silent["decision"] == {  # pyright: ignore[reportIndexIssue]
        "metric": "top_clip_recall_at_10",
        "reference": "lightgbm_5seed",
        "row": "speech_blend",
        "verdict": "no clear difference",
    }


def test_a_blend_with_weight_zero_keeps_the_base_order_and_a_large_one_follows_speech() -> None:
    rows = pl.DataFrame(
        {
            "video_id": ["v1"] * 3 + ["v2"] * 2,
            "rotation": [0] * 5,
            "candidate_id": ["a", "b", "c", "d", "e"],
            "start_s": [0.0, 100.0, 200.0, 0.0, 100.0],
            "end_s": [30.0, 130.0, 230.0, 30.0, 130.0],
            "base_score_sz": [1.0, 0.0, -1.0, 1.0, -1.0],
        }
    )
    speech = pl.DataFrame(
        {"window_id": ["a", "b", "c", "d", "e"], "score": [0.0, 0.0, 9.0, 5.0, 5.0]}
    )

    def order(weight: float) -> list[str]:
        scored = evaluate_speech.blended(rows, speech, weight)
        assert scored.columns == ["video_id", "candidate_id", "start_s", "end_s", "score"]
        return scored.sort("video_id", "score", descending=[False, True])["candidate_id"].to_list()

    assert order(0) == ["a", "b", "c", "d", "e"]
    assert order(0.1) == ["a", "b", "c", "d", "e"]  # a small nudge doesn't reorder
    assert order(5) == ["c", "a", "b", "d", "e"]  # v2's speech scores don't vary: base order
    zero = evaluate_speech.blended(rows, speech, 0)
    assert zero["score"].to_list() == rows["base_score_sz"].to_list()


def blend_pool(keyword_z: tuple[float, float]) -> tuple[pl.DataFrame, pl.DataFrame, pl.DataFrame]:
    """Three streamers' 14-candidate shortlists whose two top-clip moments rank 12th and 13th.

    `keyword_z` is the keyword feature of a top-clip candidate and of any other one.
    """
    candidates: list[dict[str, object]] = []
    moments: list[dict[str, object]] = []
    clips: list[dict[str, object]] = []
    for video_id in ("v1", "v2", "v3"):
        for i in range(14):
            big = i in (11, 12)
            candidates.append(
                {
                    "video_id": video_id,
                    "rotation": 0,
                    "candidate_id": f"{video_id}:c{i:03d}",
                    "start_s": 100.0 * i,
                    "end_s": 100.0 * i + 30.0,
                    "base_score_sz": 1.5 - 3.0 * i / 13,
                    "top_clip": big,
                    **{c + "_sz": 0.0 for c in FEATURE_COLUMNS},
                    "speech_keyword_rate_sz": keyword_z[0] if big else keyword_z[1],
                }
            )
            if big:
                moments.append(
                    {
                        "video_id": video_id,
                        "moment_id": f"{video_id}:m{i}",
                        "start_s": 100.0 * i + 5.0,
                        "end_s": 100.0 * i + 15.0,
                        "clip_ids": [f"{video_id}-clip{i}"],
                        "clip_position": "end",
                    }
                )
                clips.append(
                    {"clip_id": f"{video_id}-clip{i}", "video_id": video_id, "view_count": 9}
                )
    return pl.DataFrame(candidates), pl.DataFrame(moments), pl.DataFrame(clips)


def test_the_blend_weight_is_the_smallest_that_does_best_on_the_training_streamers() -> None:
    cfg = config()
    streamer_of = {"v1": "s1", "v2": "s2", "v3": "s3"}
    columns = evaluate_speech.speech_columns("shortlist_z")

    def choose(keyword_z: tuple[float, float]) -> tuple[float, dict[str, float | None]]:
        pool, moments, clips = blend_pool(keyword_z)
        return evaluate_speech.choose_blend_weight(
            cfg, pool, streamer_of, columns, moments, clips, set()
        )

    # The base order leaves both big moments outside the top 10. A keyword said only there
    # lifts one into it at weight 0.25 and both from 0.5; 1 does no better, so 0.5 is chosen.
    weight, means = choose((2.0, -0.3))
    assert means == {"0": 0.0, "0.1": 0.0, "0.25": 0.5, "0.5": 1.0, "1": 1.0}
    assert weight == 0.5
    # A feature that doesn't tell the candidates apart changes no order: the weight stays 0.
    weight, means = choose((0.0, 0.0))
    assert set(means.values()) == {0.0}
    assert weight == 0


def test_candidate_features_are_relative_to_their_shortlist_and_labels_use_the_tolerance() -> None:
    shortlists = pl.DataFrame(
        {
            "video_id": ["v1", "v1", "v1", "v2", "v2"],
            "rotation": [0, 0, 0, 0, 0],
            "role": ["eval"] * 5,
            "candidate_id": ["v1:c001", "v1:c002", "v1:c003", "v2:c001", "v2:c002"],
            "rank": [1, 2, 3, 1, 2],
            "start_s": [100.0, 300.0, 500.0, 0.0, 200.0],
            "end_s": [130.0, 330.0, 530.0, 30.0, 230.0],
            "score": [3.0, 2.0, 1.0, 5.0, 5.0],
        }
    )
    rates = [2.0, 4.0, None, 1.0, 1.0]
    speech = shortlists.select(*KEYS).with_columns(
        *(pl.Series(c, rates, dtype=pl.Float64) for c in FEATURE_COLUMNS)
    )
    moments = pl.DataFrame(
        {
            "video_id": ["v1", "v1", "v2"],
            "moment_id": ["m1", "m2", "m3"],
            "start_s": [140.0, 600.0, 10.0],  # m1 starts 10 s after c001 ends: inside ±15 s
            "end_s": [150.0, 620.0, 20.0],
            "clip_ids": [["a"], ["b"], ["c"]],
            "clip_position": ["end"] * 3,
        }
    )
    clips = pl.DataFrame(
        {"clip_id": ["a", "b", "c"], "video_id": ["v1", "v1", "v2"], "view_count": [9, 1, 4]}
    )

    table = evaluate_speech.candidate_table(shortlists, speech, moments, clips, flagged={"v2"})

    assert table["base_score_sz"].to_list()[:3] == pytest.approx([1.224744871, 0.0, -1.224744871])
    assert table["base_score_sz"].to_list()[3:] == [0.0, 0.0]  # a shortlist that doesn't vary
    # The z-score is over the transcribed candidates; one without features stays missing.
    assert table["speech_word_rate_sz"].to_list() == [-1.0, 1.0, None, 0.0, 0.0]
    assert table["speech_word_rate"].to_list() == rates
    assert table["any_moment"].to_list() == [True, False, False, True, False]
    # Both of v1's clips are among its top 5, so both moments count; c003 ends 70 s before m2.
    assert table["top_clip"].to_list() == [True, False, False, None, None]  # v2 is flagged


def test_finished_vods_are_reused_and_changed_audio_or_shortlists_are_not(
    dataset: Path, shortlists: pl.DataFrame, tmp_path: Path
) -> None:
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    video_id = opened.allowed[0]
    rows = shortlists.filter(pl.col("video_id") == video_id)
    wav = tmp_path / f"{video_id}.wav"
    shutil.copy(dataset / "interim/audio" / f"{video_id}.wav", wav)
    pinned = opened.audio_sha256()[video_id]
    calls: list[Path] = []

    def counting(path: Path, /) -> list[Word]:
        calls.append(path)
        return words_by_content(path)

    def extract(frame: pl.DataFrame = rows, sha256: str = pinned) -> dict[str, int]:
        return evaluate_speech.speech_for_vod(
            video_id, frame, 600.0, wav, sha256, cfg.speech, tmp_path / "work", counting
        )

    first = extract()
    assert first["shortlists"] == 4
    assert first["candidates"] == rows.height
    # Overlapping intervals of the four shortlists are transcribed once, as one span.
    spans = evaluate_speech.merged_spans(rows)
    assert first["merged_spans"] == len(spans) < rows.select("start_s", "end_s").n_unique()
    assert len(calls) == first["transcribed"] == len(spans)
    assert all(a < b for a, b in spans)
    assert all(later[0] > earlier[1] for earlier, later in itertools.pairwise(spans))
    for start_s, end_s in rows.select("start_s", "end_s").iter_rows():
        assert any(a <= start_s and end_s <= b for a, b in spans)
    saved = pl.read_parquet(tmp_path / "work/speech" / f"{video_id}.parquet")
    assert saved.select(KEYS).sort(KEYS).equals(rows.select(KEYS).sort(KEYS))
    assert saved.select(pl.col(FEATURE_COLUMNS).is_not_null().all()).row(0) == (True,) * 6

    assert extract() == first  # nothing is transcribed again
    assert len(calls) == first["transcribed"]

    shifted = rows.with_columns(start_s=pl.col("start_s") + 1.0, end_s=pl.col("end_s") + 1.0)
    extract(shifted)
    assert len(calls) > first["transcribed"]

    with pytest.raises(ValueError, match="differs from the one the dataset was built from"):
        extract(sha256="0" * 64)
    wav.unlink()
    with pytest.raises(ValueError, match="audio is missing"):
        extract(sha256="1" * 64)


def test_a_vod_stopped_while_saving_is_not_reused_for_its_old_inputs(
    dataset: Path, shortlists: pl.DataFrame, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    video_id = opened.allowed[0]
    rows = shortlists.filter(pl.col("video_id") == video_id)
    wav = tmp_path / f"{video_id}.wav"
    shutil.copy(dataset / "interim/audio" / f"{video_id}.wav", wav)
    pinned = opened.audio_sha256()[video_id]
    work = tmp_path / "work"
    out = work / "speech" / f"{video_id}.parquet"

    def extract(frame: pl.DataFrame) -> dict[str, int]:
        return evaluate_speech.speech_for_vod(
            video_id, frame, 600.0, wav, pinned, cfg.speech, work, words_by_content
        )

    extract(rows)
    shifted = rows.with_columns(start_s=pl.col("start_s") + 1.0, end_s=pl.col("end_s") + 1.0)
    real_write = pl.DataFrame.write_parquet

    def stopped_after_features(frame: pl.DataFrame, file: Path, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        real_write(frame, file, *args, **kwargs)
        if Path(file) == out:
            raise OSError("stopped before the record was written")

    with monkeypatch.context() as patched:
        patched.setattr(pl.DataFrame, "write_parquet", stopped_after_features)
        with pytest.raises(OSError, match="stopped"):
            extract(shifted)

    # The shifted intervals' features are on disk, but nothing marks them finished for the
    # original intervals: going back to those computes them again instead of reusing them.
    assert not out.with_suffix(".json").exists()
    real_extract = evaluate_speech.extract_speech_features
    extractions: list[object] = []

    def counting(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        extractions.append(args)
        return real_extract(*args, **kwargs)

    monkeypatch.setattr(evaluate_speech, "extract_speech_features", counting)
    extract(rows)
    assert extractions
    saved = pl.read_parquet(out)
    assert saved.select(KEYS).sort(KEYS).equals(rows.select(KEYS).sort(KEYS))
    assert json.loads(out.with_suffix(".json").read_text("utf-8"))["inputs_sha256"] == (
        evaluate_speech._vod_inputs_sha256(rows, cfg.speech, pinned)  # pyright: ignore[reportPrivateUsage]
    )


@pytest.fixture
def transcribed(
    dataset: Path, shortlists: pl.DataFrame, tmp_path: Path
) -> tuple[evaluate_speech.Dataset, Path, pl.DataFrame]:
    """A work dir with the module's shortlists and their speech features (no shortlist record)."""
    test, owner = streamers_of(dataset)
    audio = tmp_path / "audio"
    audio.mkdir()
    for video_id, streamer in owner.items():
        if streamer not in test:
            shutil.copy(dataset / "interim/audio" / f"{video_id}.wav", audio)
    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    work = tmp_path / "work"
    work.mkdir()
    shortlists.write_parquet(work / "shortlists.parquet")
    speech = evaluate_speech.transcribe(
        cfg, opened, shortlists, audio, work, transcriber=words_by_content
    )
    speech.write_parquet(work / "speech_features.parquet")
    return opened, work, speech


def test_the_evaluate_stage_refuses_speech_features_of_other_shortlists_or_settings(
    shortlists: pl.DataFrame, transcribed: tuple[evaluate_speech.Dataset, Path, pl.DataFrame]
) -> None:
    opened, work, speech = transcribed
    cfg = config()
    evaluate_speech.check_speech_inputs(cfg, opened, shortlists, speech, work)

    stale = "run the transcribe stage again"
    # The shortlists stage was run again with other candidates: same IDs, other intervals.
    moved = shortlists.with_columns(end_s=pl.col("end_s") + 1.0)
    with pytest.raises(ValueError, match=stale):
        evaluate_speech.check_speech_inputs(cfg, opened, moved, speech, work)
    # Other speech settings than the features were computed with.
    raw = yaml.safe_load(CONFIG.read_bytes())
    padded = config(speech={**raw["speech"], "keywords": cfg.speech.keywords, "pad_s": 9.0})
    with pytest.raises(ValueError, match=stale):
        evaluate_speech.check_speech_inputs(padded, opened, shortlists, speech, work)
    # A table that misses candidates.
    with pytest.raises(ValueError, match=stale):
        evaluate_speech.check_speech_inputs(cfg, opened, shortlists, speech.slice(1), work)
    # A VOD whose record is gone.
    (work / "speech" / f"{speech['video_id'][0]}.json").unlink()
    with pytest.raises(ValueError, match=stale):
        evaluate_speech.check_speech_inputs(cfg, opened, shortlists, speech, work)


def test_later_stages_refuse_shortlists_built_with_other_settings(
    dataset: Path, transcribed: tuple[evaluate_speech.Dataset, Path, pl.DataFrame]
) -> None:
    opened, work, _ = transcribed
    cfg = config()
    record = work / "shortlists.json"
    # The bootstrap seed and the evaluation's rows don't change the shortlists; the base
    # scorer's settings do.
    mine = evaluate_speech.shortlist_inputs_sha256(cfg, opened)
    assert evaluate_speech.shortlist_inputs_sha256(config(seed=7), opened) == mine
    assert evaluate_speech.shortlist_inputs_sha256(config(training_seeds=[0, 2]), opened) != mine

    record.write_text(json.dumps({"inputs_sha256": "0" * 64}), encoding="utf-8")
    for stage in ("transcribe", "evaluate"):
        with pytest.raises(ValueError, match="run the shortlists stage again"):
            evaluate_speech.run(cfg, dataset, work, audio_dir=work, stages=(stage,))
    # The transcribe stage stopped before it touched the finished table.
    assert (work / "speech_features.parquet").is_file()


def test_a_shortlist_setting_change_stops_the_later_stages(
    dataset: Path, transcribed: tuple[evaluate_speech.Dataset, Path, pl.DataFrame]
) -> None:
    opened, work, _ = transcribed
    cfg = config()
    # The record the shortlists stage leaves when the fixture's shortlists were built.
    (work / "shortlists.json").write_text(
        json.dumps({"inputs_sha256": evaluate_speech.shortlist_inputs_sha256(cfg, opened)}),
        encoding="utf-8",
    )
    changed = config(training_seeds=[0, 2])
    for stage in ("transcribe", "evaluate"):
        with pytest.raises(ValueError, match="run the shortlists stage again"):
            evaluate_speech.run(changed, dataset, work, audio_dir=work, stages=(stage,))


def test_the_shortlist_hash_names_only_real_config_fields(dataset: Path) -> None:
    fields = evaluate_speech.SpeechConfig.model_fields
    assert set(evaluate_speech.SHORTLIST_SETTINGS) <= set(fields)

    cfg = config()
    opened = evaluate_speech.Dataset(cfg, dataset)
    mine = evaluate_speech.shortlist_inputs_sha256(cfg, opened)
    candidates = yaml.safe_load(CONFIG.read_bytes())["candidate_params"]
    changes: dict[str, object] = {
        "dataset_version": "v2",
        "fold": 1,
        "training_seeds": (0, 2),
        "feature_families": ["chat"],
        "exclude_features": ["chat_burst"],
        "candidate_params": {**candidates, "min_gap_s": 11},
        "base": {"model": "lightgbm", "params": {}},
    }
    assert set(changes) == evaluate_speech.SHORTLIST_SETTINGS
    for name, value in changes.items():
        changed = config(**{name: value})
        assert evaluate_speech.shortlist_inputs_sha256(changed, opened) != mine, name


def test_the_stages_need_their_inputs(dataset: Path, tmp_path: Path) -> None:
    cfg = config()
    with pytest.raises(ValueError, match="run the shortlists stage first"):
        evaluate_speech.run(cfg, dataset, tmp_path, audio_dir=tmp_path, stages=("transcribe",))
    with pytest.raises(ValueError, match="needs --audio-dir"):
        evaluate_speech.run(cfg, dataset, tmp_path, stages=("transcribe",))
    with pytest.raises(ValueError, match="needs the shortlists and transcribe"):
        evaluate_speech.run(cfg, dataset, tmp_path, stages=("evaluate",))
    with pytest.raises(SystemExit) as stopped:
        evaluate_speech.main(
            ["--config", str(CONFIG), "--data-dir", str(dataset), "--work-dir", str(tmp_path)]
        )
    assert stopped.value.code == 1


def test_a_table_hash_ignores_row_order() -> None:
    frame = pl.DataFrame({"k": ["a", "b"], "x": [0.1 + 0.2, 1.0]})
    same = pl.DataFrame({"k": ["b", "a"], "x": [1.0, 0.3]})

    assert evaluate_speech.table_sha256(frame, ["k"]) == evaluate_speech.table_sha256(same, ["k"])
    other = same.with_columns(x=pl.col("x") + 0.001)
    assert evaluate_speech.table_sha256(frame, ["k"]) != evaluate_speech.table_sha256(other, ["k"])
