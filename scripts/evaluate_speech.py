"""Measure whether the shortlist speech features (#64) help the app's scorer rank moments.

The speech features exist per candidate, for the top 50 of a VOD (the shortlist), so the only
thing they can do is reorder that shortlist. This runner measures exactly that, on the four
non-test streamers of a frozen dataset, with the rotation, candidates and metrics of
``evaluate_rotation.py`` (exp-007, exp-008). It has three stages, each resumable:

1. **shortlists** (deterministic). In rotation *r* the base scorer (the app's: LightGBM averaged
   over the training seeds, `EnsembleScorer`) is trained on the three other non-test streamers
   and produces the validation streamer's shortlists. The reranker of rotation *r* must learn
   from candidates of those three streamers whose base scores are also out of sample, and that
   never saw the validation streamer; so for each training streamer *t* a nested base scorer is
   trained on the two streamers that are neither *t* nor the validation streamer, and produces
   *t*'s shortlists for that rotation. Every VOD so gets four shortlists: one it is evaluated
   on, three it trains another rotation's reranker with.
2. **transcribe** (Whisper; needs the ``captions`` extra and the dataset's audio). Everything
   goes through `autoclipper.features.speech.extract_speech_features`, the code the app runs:
   only shortlisted audio is transcribed, never a whole VOD. A VOD's four shortlists overlap,
   so their intervals are first merged where they overlap (`merged_spans`) and each merged
   span is transcribed once into the VOD's transcript cache; every candidate's features are
   then computed from the cached words. A candidate so has one transcript whichever shortlist
   it is in. Each WAV is checked against the SHA-256 the dataset's manifest pins before it is
   read. Transcripts and per-candidate features stay in ``--work-dir`` (private data; never
   committed).
3. **evaluate** (deterministic given stage 2's features). Per rotation, logistic regressions
   (`autoclipper.models.trained.LogisticRegressionScorer`) are fitted on the training
   streamers' shortlist candidates, target "the candidate matches a moment holding one of the
   VOD's 5 most-viewed clips"; the validation streamer's shortlists are rescored and the top 10
   by the new score evaluated like any scorer's. Rows:

   - the reference, the base scorer's own order (exp-008's ``lightgbm_5seed``);
   - each configured blend (`BlendSpec`): the base score's z-score over its shortlist plus a
     weight times the z-score of a speech-only model's output. The weight comes from a fixed
     grid that starts at 0 (the reference itself) and is chosen on the training streamers
     alone, by leave-one-streamer-out among them (`choose_blend_weight`), so speech that
     doesn't help there changes nothing;
   - each configured reranker (`RerankerSpec`): one logistic regression on the base score
     and/or the speech features, free to weigh the base score as it fits;
   - ``shortlist_random``: the shortlist in random order (mean of seeds 0-99), the floor a
     row without the base score is read against.

The report gives the top-10 metrics per rotation and pooled with 95% VOD-bootstrap intervals,
paired per-VOD differences against the reference with streamers better/worse, the verdict of
docs/ml/evaluation.md § 3a for the configured decision row, the sensitivity checks of exp-007,
and diagnostics that decide nothing: each feature's within-VOD AUC against the two candidate
labels, the models' coefficients, the blend weights and a summary of the speech features.

The test streamer's rows and audio are never read: tables go through
`autoclipper.labels.allowed` with the non-test streamers' VODs only, training reads only its
rotation's streamers, and only non-test VODs' WAVs are opened. The output holds no streamer or
VOD IDs, timestamps, paths or transcript text.
"""

import argparse
import hashlib
import itertools
import json
import logging
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Final, Literal, Self

import numpy as np
import polars as pl
import yaml
from evaluate_baselines import _metric_summary  # pyright: ignore[reportPrivateUsage]
from evaluate_rotation import (
    TABLES,
    _candidates,  # pyright: ignore[reportPrivateUsage]
    _pool,  # pyright: ignore[reportPrivateUsage]
    _rotations,  # pyright: ignore[reportPrivateUsage]
    paired_difference,
    sensitivity,
    verdict,
)
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sklearn.metrics import roc_auc_score

from autoclipper.analysis import Candidate
from autoclipper.eval.bootstrap import CONFIDENCE, N_RESAMPLES, bootstrap_mean
from autoclipper.eval.harness import (
    CLIP_COLUMNS,
    METRICS,
    MOMENT_COLUMNS,
    EvalResult,
    evaluate,
    evaluate_mean,
)
from autoclipper.eval.metrics import TOL_S, TOP_CLIPS, TOP_K, top_clip_moments
from autoclipper.export.captions import Transcriber
from autoclipper.features.speech import (
    FEATURE_COLUMNS,
    extract_speech_features,
    load_speech_keywords,
)
from autoclipper.features.transcript_cache import TranscriptCache
from autoclipper.fsutil import replace_with_retry
from autoclipper.labels.allowed import allowed_video_ids, file_sha256, read_allowed
from autoclipper.labels.splits import validate_version
from autoclipper.models.base import Scorer, ScorerError, load_scorer, make_scorer
from autoclipper.models.baselines import RANDOM_SEEDS, RandomScorer
from autoclipper.models.candidates import CandidateParams
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.train import TrainConfig, train
from autoclipper.models.trained import TrainedScorer

log = logging.getLogger(__name__)

REFERENCE: Final = "lightgbm_5seed"
"""The base scorer's own order, exp-008's row of that name: what the app ships."""
SHORTLIST_RANDOM: Final = "shortlist_random"
"""The shortlist in random order, mean of the documented random seeds."""
BASE_FEATURE: Final = "base_score_sz"
"""The base score as a z-score over its shortlist."""
SHORTLIST_Z: Final = "_sz"
"""Suffix of a speech feature's z-score over the transcribed candidates of its shortlist."""
LABELS: Final = ("top_clip", "any_moment")
"""Candidate labels: matches a moment holding a top-5 clip (the target), or any moment."""
SHORTLIST_COLUMNS: Final = (
    "video_id",
    "rotation",
    "role",
    "candidate_id",
    "rank",
    "start_s",
    "end_s",
    "score",
)
STAGES: Final = ("shortlists", "transcribe", "evaluate")


class BaseSpec(BaseModel):
    """The base scorer: one model whose window score is the training seeds' mean log-odds."""

    model_config = ConfigDict(extra="forbid")

    model: Literal["lightgbm"]
    params: dict[str, object] = Field(default_factory=dict)


class SpeechSpec(BaseModel):
    """How the shortlists are transcribed (`extract_speech_features`' settings)."""

    model_config = ConfigDict(extra="forbid")

    whisper_model: str = Field(min_length=1)
    top_n: int = Field(ge=1)
    pad_s: float = Field(ge=0)
    keywords: str = Field(min_length=1, description="The keyword file, from the working dir.")
    keywords_version: int = Field(ge=1)


class RerankerSpec(BaseModel):
    """One reranker row: which candidate features the logistic regression sees.

    Attributes:
        base_score: Include the base score, as a z-score over the shortlist.
        speech: ``shortlist_z``: each speech feature as a z-score over its shortlist's
            transcribed candidates (how a candidate compares with the same stream's others).
            ``raw``: the values as extracted, standardized on the training candidates.
            ``none``: no speech features (the control: what refitting the base score alone does).
    """

    model_config = ConfigDict(extra="forbid")

    base_score: bool
    speech: Literal["shortlist_z", "raw", "none"]

    @model_validator(mode="after")
    def _check_features(self) -> Self:
        if not self.base_score and self.speech == "none":
            raise ValueError("a reranker needs the base score or the speech features")
        return self


class BlendSpec(BaseModel):
    """One blend row: the base order, adjusted by a speech-only model (see `blended`)."""

    model_config = ConfigDict(extra="forbid")

    speech: Literal["shortlist_z", "raw"]


class DecisionSpec(BaseModel):
    """The one row evaluation.md § 3a's verdict is read from."""

    model_config = ConfigDict(extra="forbid")

    row: str
    reference: Literal["lightgbm_5seed"]


class SpeechConfig(BaseModel):
    """exp-010: speech-feature reranking of the app scorer's shortlist."""

    model_config = ConfigDict(extra="forbid")

    experiment_id: str
    dataset_version: str
    fold: int = Field(ge=0, le=4, description="The saved fold whose test streamer is held out.")
    seed: int = Field(ge=0, description="Bootstrap seed.")
    training_seeds: tuple[int, ...] = Field(min_length=1)
    feature_families: list[Literal["chat", "audio"]] = Field(
        default_factory=lambda: ["chat", "audio"], min_length=1
    )
    exclude_features: list[str] = Field(default_factory=list)
    random_seed_range: tuple[int, int]
    headline_metric: Literal["top_clip_recall_at_10"]
    candidate_params: CandidateParams
    base: BaseSpec
    speech: SpeechSpec
    reranker_target: Literal["top_clip"]
    reranker_params: dict[str, object] = Field(default_factory=dict)
    blends: dict[str, BlendSpec] = Field(min_length=1)
    blend_weights: tuple[float, ...] = Field(min_length=2)
    rerankers: dict[str, RerankerSpec] = Field(default_factory=dict)
    decision: DecisionSpec

    @model_validator(mode="after")
    def _check_rows(self) -> Self:
        taken = {REFERENCE, SHORTLIST_RANDOM}
        if taken & (set(self.rerankers) | set(self.blends)) or set(self.rerankers) & set(
            self.blends
        ):
            raise ValueError("a row's name is taken by another row of the report")
        if self.decision.row not in self.blends and self.decision.row not in self.rerankers:
            raise ValueError("decision.row must name a configured blend or reranker")
        weights = self.blend_weights
        if weights[0] != 0 or any(b <= a for a, b in itertools.pairwise(weights)):
            raise ValueError("blend_weights must start at 0 (the reference) and increase")
        if self.speech.top_n < self.candidate_params.shortlist_k:
            raise ValueError("speech.top_n must cover the whole shortlist")
        return self


class Dataset:
    """A frozen dataset opened for the non-test streamers only, its tables' hashes checked."""

    def __init__(self, config: SpeechConfig, data_dir: Path) -> None:
        validate_version(config.dataset_version)
        if config.random_seed_range != (RANDOM_SEEDS.start, RANDOM_SEEDS[-1]):
            raise ValueError("use the documented random seeds 0 through 99")
        self.root = data_dir.resolve()
        self.split_path = Path("splits") / f"{config.dataset_version}.json"
        self.directory = self.root / "processed" / "datasets" / config.dataset_version
        self.split_bytes = (self.root / self.split_path).read_bytes()
        if self.split_bytes != (self.directory / "manifest.json").read_bytes():
            raise ValueError("dataset manifest and saved split differ")
        self.manifest: dict = json.loads(self.split_bytes)
        if self.manifest["dataset_version"] != config.dataset_version:
            raise ValueError("manifest dataset version differs from config")
        self.test, self.rotations = _rotations(self.manifest, config.fold)
        pinned = {entry["path"]: entry["sha256"] for entry in self.manifest["outputs"]}
        for name in TABLES:
            path = self.directory / f"{name}.parquet"
            if pinned.get(path.relative_to(self.root).as_posix()) != file_sha256(path):
                raise ValueError(f"output checksum differs: {path.name}")
        # The non-test streamers' VODs, chosen before any other row is read.
        self.allowed = allowed_video_ids(self.directory, [v for _, v in self.rotations])
        self.vods = (
            self.read("vods").select("video_id", "broadcaster_id", "duration_s").sort("video_id")
        )
        if set(self.vods["broadcaster_id"]) & set(self.test):
            raise AssertionError("a test streamer's VOD was selected")

    def read(self, name: str) -> pl.DataFrame:
        """A table's rows of the non-test streamers' VODs."""
        return read_allowed(self.directory / f"{name}.parquet", self.allowed)

    def windows(self) -> pl.DataFrame:
        """Every non-test window with its chat and audio features."""
        return (
            self.read("windows")
            .select("video_id", "window_id", "start_s", "end_s")
            .join(self.read("features_chat").drop("feature_version"), on="window_id")
            .join(self.read("features_audio").drop("feature_version"), on="window_id")
            .sort("window_id")
        )

    def audio_sha256(self) -> dict[str, str]:
        """The SHA-256 the manifest pins for each non-test VOD's normalized WAV."""
        pinned: dict[str, str] = {}
        for entry in self.manifest["inputs"]:
            parts = Path(str(entry["path"]).replace("\\", "/")).parts
            if (
                len(parts) >= 3
                and parts[-3:-1] == ("interim", "audio")
                and parts[-1][-4:] == ".wav"
            ):
                pinned[parts[-1][:-4]] = entry["sha256"]
        missing = sorted(set(self.allowed) - set(pinned))
        if missing:
            raise ValueError(f"the manifest pins no audio for {len(missing)} VOD(s)")
        return {video_id: pinned[video_id] for video_id in self.allowed}


def _train_ensemble(
    config: SpeechConfig,
    dataset: Dataset,
    artifacts_dir: Path,
    *,
    label: str,
    validation: str,
    exclude: Sequence[str] = (),
) -> Scorer:
    """The base scorer trained without `validation` (and `exclude`): the seeds' mean log-odds."""
    loaded: list[Scorer] = []
    for training_seed in config.training_seeds:
        run_id = f"{config.experiment_id}-{label}-seed{training_seed}"
        path = train(
            TrainConfig(
                dataset_version=config.dataset_version,
                model=config.base.model,
                params=dict(config.base.params),
                fold=config.fold,
                seed=training_seed,
                feature_families=config.feature_families,
                exclude_features=config.exclude_features,
            ),
            data_dir=dataset.root,
            artifacts_dir=artifacts_dir,
            run_id=run_id,
            force=True,
            validation_streamer=validation,
            exclude_streamers=exclude,
        )
        log.info("trained run_id=%s", run_id)
        loaded.append(load_scorer(path))
    return EnsembleScorer.of(loaded, [f"seed{s}" for s in config.training_seeds])


def build_shortlists(config: SpeechConfig, dataset: Dataset, artifacts_dir: Path) -> pl.DataFrame:
    """Every VOD's four shortlists: one row per (VOD, rotation it is used in, candidate).

    ``role`` is ``eval`` for the rotation that validates on the VOD's streamer (base scorer
    trained on the other three) and ``train`` for the others (nested base scorer trained on the
    two streamers that are neither the VOD's nor that rotation's validation streamer).
    """
    windows = dataset.windows()
    streamers = [validation for _, validation in dataset.rotations]
    params = config.candidate_params

    def shortlist(scorer: Scorer, streamer: str, rotation: int, role: str) -> pl.DataFrame:
        vods = dataset.vods.filter(pl.col("broadcaster_id") == streamer)
        rows = windows.filter(pl.col("video_id").is_in(vods["video_id"].to_list()))
        found = _candidates(scorer.score(rows), rows, vods, params)
        return found.sort("video_id", "score", "start_s", descending=[False, True, False]).select(
            "video_id",
            pl.lit(rotation, dtype=pl.Int64).alias("rotation"),
            pl.lit(role).alias("role"),
            "candidate_id",
            pl.int_range(1, pl.len() + 1).over("video_id").alias("rank"),
            "start_s",
            "end_s",
            "score",
        )

    parts: list[pl.DataFrame] = []
    for rotation, validation in enumerate(streamers):
        scorer = _train_ensemble(
            config, dataset, artifacts_dir, label=f"r{rotation}-base", validation=validation
        )
        parts.append(shortlist(scorer, validation, rotation, "eval"))
    for first in range(len(streamers)):
        for second in range(first + 1, len(streamers)):
            # Trained on the streamers that are neither: out of sample for both, so each one's
            # shortlists can train the reranker of the rotation that validates on the other.
            scorer = _train_ensemble(
                config,
                dataset,
                artifacts_dir,
                label=f"n{first}{second}-base",
                validation=streamers[first],
                exclude=[streamers[second]],
            )
            parts.append(shortlist(scorer, streamers[first], second, "train"))
            parts.append(shortlist(scorer, streamers[second], first, "train"))
    return pl.concat(parts).sort("video_id", "rotation", "rank").select(SHORTLIST_COLUMNS)


SHORTLIST_SETTINGS: Final = frozenset(
    {
        "dataset_version",
        "fold",
        "training_seeds",
        "feature_families",
        "exclude_features",
        "candidate_params",
        "base",
    }
)
"""The config settings the shortlists stage's output depends on."""


def shortlist_inputs_sha256(config: SpeechConfig, dataset: Dataset) -> str:
    """What the shortlists depend on: the frozen dataset and the base scorer's settings."""
    payload = {
        "dataset_manifest_sha256": hashlib.sha256(dataset.split_bytes).hexdigest(),
        "settings": config.model_dump(mode="json", include=set(SHORTLIST_SETTINGS)),
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def _vod_inputs_sha256(rows: pl.DataFrame, spec: SpeechSpec, audio_sha256: str) -> str:
    """What one VOD's speech features depend on, so a finished VOD is only reused unchanged."""
    payload = {
        "audio_sha256": audio_sha256,
        "speech": spec.model_dump(mode="json", exclude={"keywords"}),
        "shortlists": rows.select("rotation", "candidate_id", "start_s", "end_s").rows(),
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def merged_spans(rows: pl.DataFrame) -> list[tuple[float, float]]:
    """A VOD's shortlisted intervals in time order, merged where they overlap or touch."""
    merged: list[tuple[float, float]] = []
    for start_s, end_s in rows.select("start_s", "end_s").sort("start_s", "end_s").iter_rows():
        if merged and start_s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end_s))
        else:
            merged.append((start_s, end_s))
    return merged


def _as_candidate(candidate_id: str, rank: int, start_s: float, end_s: float) -> Candidate:
    return Candidate(
        candidate_id=candidate_id,
        rank=rank,
        score=0.0,
        start_s=start_s,
        end_s=end_s,
        source="discovered",
        n_viewer_clips=0,
    )


def speech_for_vod(
    video_id: str,
    rows: pl.DataFrame,
    duration_s: float,
    wav_path: Path,
    audio_sha256: str,
    spec: SpeechSpec,
    work_dir: Path,
    transcriber: Transcriber | None = None,
) -> dict[str, int]:
    """Transcribe one VOD's shortlists and save their speech features; returns the counters.

    The merged spans of all its shortlists are transcribed first, each once (with the padding)
    into a transcript cache keyed on the pinned audio hash; the shortlists' features are then
    computed from the cached words. A candidate the merged spans don't cover (one reaching past
    the end of the audio) is transcribed by itself. A VOD already finished from the same inputs
    is skipped, and one interrupted halfway resumes from its cache.

    Raises:
        ValueError: The WAV is missing, differs from the hash the manifest pins, or the
            transcription couldn't run (no ``captions`` extra, or a failing model).
    """
    out = work_dir / "speech" / f"{video_id}.parquet"
    record = out.with_suffix(".json")
    inputs = _vod_inputs_sha256(rows, spec, audio_sha256)
    if out.is_file() and record.is_file():
        saved = json.loads(record.read_text(encoding="utf-8"))
        if saved.get("inputs_sha256") == inputs:
            return {k: int(v) for k, v in saved["counters"].items()}
    if not wav_path.is_file():
        raise ValueError("a VOD's audio is missing from --audio-dir")
    if file_sha256(wav_path) != audio_sha256:
        raise ValueError("a VOD's audio differs from the one the dataset was built from")
    cache = TranscriptCache(
        data_dir=work_dir,
        video_id=video_id,
        model_name=spec.whisper_model,
        source_identity={"kind": "dataset_input", "sha256": audio_sha256},
    )
    keywords = load_speech_keywords(Path(spec.keywords))
    if keywords.version != spec.keywords_version:
        raise ValueError("the speech keyword list's version differs from the config's")
    spans = merged_spans(rows)
    settings = {
        "video_id": video_id,
        "vod_duration_s": duration_s,
        "pad_s": spec.pad_s,
        "model_name": spec.whisper_model,
        "keywords": keywords,
        "transcriber": transcriber,
        "cache": cache,
    }
    seeded = extract_speech_features(
        [_as_candidate(f"span{i:04d}", i, a, b) for i, (a, b) in enumerate(spans, start=1)],
        wav_path,
        top_n=len(spans),
        **settings,
    )
    if seeded.skipped_unavailable:
        raise ValueError(seeded.warning or "speech features couldn't be extracted")
    counters = {
        "shortlists": 0,
        "candidates": 0,
        "merged_spans": len(spans),
        "transcribed": seeded.transcribed_candidates,
        "no_audio": 0,
    }
    parts: list[pl.DataFrame] = []
    for (rotation,), group in (
        rows.sort("rotation", "rank")
        .partition_by("rotation", as_dict=True, maintain_order=True)
        .items()
    ):
        candidates = [
            _as_candidate(row["candidate_id"], row["rank"], row["start_s"], row["end_s"])
            for row in group.iter_rows(named=True)
        ]
        extraction = extract_speech_features(candidates, wav_path, top_n=spec.top_n, **settings)
        if extraction.skipped_unavailable:
            raise ValueError(extraction.warning or "speech features couldn't be extracted")
        counters["shortlists"] += 1
        counters["candidates"] += len(candidates)
        counters["transcribed"] += extraction.transcribed_candidates
        counters["no_audio"] += extraction.empty_audio_candidates
        parts.append(
            extraction.features.select(
                "video_id",
                pl.lit(rotation, dtype=pl.Int64).alias("rotation"),
                "candidate_id",
                *FEATURE_COLUMNS,
                "feature_version",
            )
        )
    out.parent.mkdir(parents=True, exist_ok=True)
    # The record goes first: one left beside features of other inputs (a run stopped between
    # the two writes) would mark them finished for its own inputs.
    record.unlink(missing_ok=True)
    pl.concat(parts).write_parquet(out)
    record.write_text(
        json.dumps({"inputs_sha256": inputs, "counters": counters}, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return counters


def transcribe(
    config: SpeechConfig,
    dataset: Dataset,
    shortlists: pl.DataFrame,
    audio_dir: Path,
    work_dir: Path,
    *,
    transcriber: Transcriber | None = None,
) -> pl.DataFrame:
    """Speech features for every shortlist candidate, one VOD after another.

    Returns the table (``video_id``, ``rotation``, ``candidate_id``, the speech features and
    ``feature_version``), sorted. `transcriber` replaces Whisper (tests).
    """
    pinned = dataset.audio_sha256()
    durations = dict(zip(dataset.vods["video_id"], dataset.vods["duration_s"], strict=True))
    by_vod = shortlists.partition_by("video_id", as_dict=True)
    tasks = [
        (
            video_id,
            by_vod[(video_id,)],
            float(durations[video_id]),
            audio_dir / f"{video_id}.wav",
            pinned[video_id],
            config.speech,
            work_dir,
        )
        for video_id in dataset.allowed
        if (video_id,) in by_vod
    ]
    for done, task in enumerate(tasks, start=1):
        speech_for_vod(*task, transcriber=transcriber)
        log.info("speech features vods_done=%d of=%d", done, len(tasks))
    return pl.concat(
        [pl.read_parquet(work_dir / "speech" / f"{task[0]}.parquet") for task in tasks]
    ).sort("video_id", "rotation", "candidate_id")


def table_sha256(frame: pl.DataFrame, keys: Sequence[str]) -> str:
    """A hash of a table's values (floats rounded to 12 places), whatever its row order."""
    rows = [
        [round(v, 12) if isinstance(v, float) else v for v in row]
        for row in frame.sort(keys).rows()
    ]
    payload = json.dumps({"columns": frame.columns, "rows": rows}, allow_nan=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _shortlist_z(column: str) -> pl.Expr:
    """A column's z-score over its shortlist's non-null values (0 when they don't vary)."""
    value = pl.col(column)
    group = ("video_id", "rotation")
    std = value.std(ddof=0).over(group)
    return (
        pl.when(value.is_null())
        .then(None)
        .when(std.is_null() | (std < 1e-12))
        .then(0.0)
        .otherwise((value - value.mean().over(group)) / std)
    )


def candidate_table(
    shortlists: pl.DataFrame,
    speech: pl.DataFrame,
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    flagged: set[str],
) -> pl.DataFrame:
    """One row per shortlist candidate: the reranker's features and its labels.

    ``any_moment`` is whether the candidate overlaps a moment widened by `TOL_S` (the
    evaluation's match, without the one-to-one step, so it doesn't depend on the order);
    ``top_clip`` the same for the moments holding the VOD's `TOP_CLIPS` most-viewed clips, null
    for a VOD without them (a flagged snapshot, or no clip views). Labels are joined here, after
    every shortlist and speech feature was produced without them.
    """
    table = shortlists.join(
        speech.select("video_id", "rotation", "candidate_id", *FEATURE_COLUMNS),
        on=["video_id", "rotation", "candidate_id"],
        how="left",
        validate="1:1",
    ).with_columns(
        _shortlist_z("score").alias(BASE_FEATURE),
        *(_shortlist_z(column).alias(column + SHORTLIST_Z) for column in FEATURE_COLUMNS),
    )
    views: dict[str, dict[str, int]] = {}
    for video_id, clip_id, count in (
        clips.filter(pl.col("video_id").is_not_null())
        .group_by("video_id", "clip_id")
        .agg(pl.col("view_count").max())
        .iter_rows()
    ):
        views.setdefault(video_id, {})[clip_id] = count
    spans: dict[str, tuple[list[tuple[float, float]], list[tuple[float, float]] | None]] = {}
    for (video_id,), rows in moments.partition_by("video_id", as_dict=True).items():
        assert isinstance(video_id, str)
        top: set[str] | None = None
        if video_id not in flagged and views.get(video_id):
            clip_ids = {r["moment_id"]: r["clip_ids"] for r in rows.iter_rows(named=True)}
            top = top_clip_moments(clip_ids, views[video_id], n_clips=TOP_CLIPS) or None
        every = [(r["start_s"], r["end_s"]) for r in rows.iter_rows(named=True)]
        best = (
            None
            if top is None
            else [
                (r["start_s"], r["end_s"])
                for r in rows.iter_rows(named=True)
                if r["moment_id"] in top
            ]
        )
        spans[video_id] = (every, best)

    def overlaps(start_s: float, end_s: float, intervals: Sequence[tuple[float, float]]) -> bool:
        return any(start_s < hi + TOL_S and end_s > lo - TOL_S for lo, hi in intervals)

    any_moment: list[bool] = []
    top_clip: list[bool | None] = []
    for video_id, start_s, end_s in table.select("video_id", "start_s", "end_s").iter_rows():
        every, best = spans.get(video_id, ([], None))
        any_moment.append(overlaps(start_s, end_s, every))
        top_clip.append(None if best is None else overlaps(start_s, end_s, best))
    return table.with_columns(
        pl.Series("any_moment", any_moment, dtype=pl.Boolean),
        pl.Series("top_clip", top_clip, dtype=pl.Boolean),
    )


def speech_columns(kind: Literal["shortlist_z", "raw", "none"]) -> list[str]:
    """The speech feature columns of one kind, in model order."""
    if kind == "none":
        return []
    return [c + (SHORTLIST_Z if kind == "shortlist_z" else "") for c in FEATURE_COLUMNS]


def reranker_columns(spec: RerankerSpec) -> list[str]:
    """The candidate features a reranker row sees, in model order."""
    return [*([BASE_FEATURE] if spec.base_score else []), *speech_columns(spec.speech)]


def fit_candidate_model(
    config: SpeechConfig, rows: pl.DataFrame, columns: Sequence[str], what: str
) -> TrainedScorer:
    """A logistic regression on `rows`' candidates that have the target label.

    Raises:
        ValueError: The model can't be fitted (the labelled candidates are of one class).
    """
    labelled = rows.filter(pl.col(config.reranker_target).is_not_null())
    scorer = make_scorer("logreg", **config.reranker_params)
    if not isinstance(scorer, TrainedScorer):
        raise ValueError("the reranker must be a trained model")
    try:
        return scorer.fit(
            labelled.select(pl.col("candidate_id").alias("window_id"), *columns),
            labelled[config.reranker_target],
        )
    except ScorerError as exc:
        raise ValueError(f"can't fit {what}: {exc}") from exc


def candidate_scores(scorer: Scorer, rows: pl.DataFrame, columns: Sequence[str]) -> pl.DataFrame:
    """`scorer`'s score for each of `rows`' candidates, keyed ``window_id`` like any scorer's."""
    return scorer.score(rows.select(pl.col("candidate_id").alias("window_id"), *columns))


def blended(rows: pl.DataFrame, speech_scores: pl.DataFrame, weight: float) -> pl.DataFrame:
    """`rows`' candidates scored by the base order plus `weight` times the speech model.

    The score is the base score's z-score over its shortlist plus `weight` times the z-score,
    over the same shortlist, of `speech_scores` (a speech-only model's output, keyed
    ``window_id``). With weight 0 it orders a shortlist exactly as the base scorer does.
    `rows` must be of one rotation, so a VOD is one shortlist.
    """
    return (
        rows.select("video_id", "rotation", "candidate_id", "start_s", "end_s", BASE_FEATURE)
        .join(
            speech_scores.rename({"window_id": "candidate_id", "score": "speech_score"}),
            on="candidate_id",
            validate="1:1",
        )
        .with_columns((pl.col(BASE_FEATURE) + weight * _shortlist_z("speech_score")).alias("score"))
        .select("video_id", "candidate_id", "start_s", "end_s", "score")
    )


def choose_blend_weight(
    config: SpeechConfig,
    pool: pl.DataFrame,
    streamer_of: Mapping[str, str],
    columns: Sequence[str],
    moments: pl.DataFrame,
    clips: pl.DataFrame,
    flagged: set[str],
) -> tuple[float, dict[str, float | None]]:
    """The blend weight that does best on the training streamers, each held out in turn.

    For every streamer in `pool` (one rotation's training candidates) the speech model is
    fitted on the other streamers' candidates and blended into the held-out one's shortlists
    with each weight of the grid; a weight's result is the headline metric averaged over all of
    `pool`'s VODs. The best one wins, the smaller on a tie, so a weight above 0 is chosen only
    when speech improved on the base order there. Nothing of the validation streamer is read.

    Returns:
        The chosen weight and each weight's mean (None when no VOD has the metric).
    """
    video_ids = sorted(set(pool["video_id"]))
    per_vod: dict[float, list[pl.DataFrame]] = {weight: [] for weight in config.blend_weights}
    for held in sorted({streamer_of[v] for v in video_ids}):
        inner = [v for v in video_ids if streamer_of[v] == held]
        held_rows = pool.filter(pl.col("video_id").is_in(inner))
        scorer = fit_candidate_model(
            config, pool.filter(~pl.col("video_id").is_in(inner)), columns, "an inner speech model"
        )
        speech_scores = candidate_scores(scorer, held_rows, columns)
        for weight in config.blend_weights:
            result = evaluate(
                blended(held_rows, speech_scores, weight),
                moments.filter(pl.col("video_id").is_in(inner)),
                clips.filter(pl.col("video_id").is_in(inner)),
                seed=config.seed,
                video_ids=inner,
                flagged_video_ids=[v for v in inner if v in flagged],
            )
            per_vod[weight].append(result.per_vod)
    means: dict[float, float | None] = {}
    for weight, frames in per_vod.items():
        values = pl.concat(frames)[config.headline_metric].drop_nulls()
        means[weight] = float(values.mean()) if values.len() else None  # pyright: ignore[reportArgumentType]
    chosen = config.blend_weights[0]
    for weight in config.blend_weights[1:]:
        best, mean = means[chosen], means[weight]
        if mean is not None and (best is None or mean > best):
            chosen = weight
    return chosen, {
        format(weight, "g"): None if mean is None else round(mean, 12)
        for weight, mean in means.items()
    }


def _rescored(rows: pl.DataFrame, scores: pl.DataFrame) -> pl.DataFrame:
    """`rows`' candidates with `scores` (keyed ``window_id``) as their score, for `evaluate`."""
    return (
        rows.select("video_id", "candidate_id", "start_s", "end_s")
        .join(scores.rename({"window_id": "candidate_id"}), on="candidate_id", validate="1:1")
        .select("video_id", "candidate_id", "start_s", "end_s", "score")
    )


def _feature_auc(table: pl.DataFrame, column: str, label: str, seed: int) -> dict | None:
    """The mean over VODs of `column`'s AUC for `label` among the shortlist, VOD-bootstrapped.

    Candidates without a value are left out, and a VOD counts when the rest has both classes.
    0.5 is no association; above it, higher values go with the label.
    """
    values: list[float] = []
    for rows in table.sort("video_id").partition_by("video_id", maintain_order=True):
        known = rows.select(column, label).drop_nulls()
        y = known[label].cast(pl.Int64).to_numpy()
        if known.height == 0 or y.min() == y.max():
            continue
        values.append(float(roc_auc_score(y, known[column].to_numpy())))
    interval = bootstrap_mean(values, seed=seed) if values else None
    if interval is None:
        return None
    return {
        "mean": round(interval.mean, 12),
        "ci_low": round(interval.low, 12),
        "ci_high": round(interval.high, 12),
        "n_vods": len(values),
    }


def _speech_summary(table: pl.DataFrame) -> dict[str, object]:
    """What the transcription returned for the evaluated shortlists, aggregated."""
    transcribed = table.filter(pl.col("speech_word_rate").is_not_null())
    summary: dict[str, object] = {
        "candidates": table.height,
        "candidates_with_features": transcribed.height,
        "candidates_without_words": transcribed.filter(pl.col("speech_word_rate") == 0).height,
        "mean_candidate_length_s": round(float((table["end_s"] - table["start_s"]).mean()), 12),  # pyright: ignore[reportArgumentType]
    }
    for column in FEATURE_COLUMNS:
        values = transcribed[column].to_numpy()
        summary[column] = (
            None
            if values.size == 0
            else {
                "mean": round(float(values.mean()), 12),
                "quartiles": [round(float(q), 12) for q in np.quantile(values, [0.25, 0.5, 0.75])],
            }
        )
    return summary


def evaluate_rerankers(
    config: SpeechConfig, dataset: Dataset, shortlists: pl.DataFrame, speech: pl.DataFrame
) -> dict[str, object]:
    """Fit and evaluate every reranker per rotation; returns the aggregate report."""
    manifest = dataset.manifest
    coverage = {row["video_id"]: row for row in manifest["coverage"]}
    if not set(dataset.allowed) <= set(coverage):
        raise ValueError("the manifest must pin clip snapshot coverage for every VOD")
    flagged = {
        v for v in dataset.allowed if not (coverage[v]["complete"] and coverage[v]["mature"])
    }
    snapshots = pl.DataFrame(
        [(v, coverage[v]["snapshot_id"]) for v in dataset.allowed],
        schema={"video_id": pl.String, "snapshot_id": pl.String},
        orient="row",
    )
    moments_all = dataset.read("moments").select(MOMENT_COLUMNS)
    clips_all = (
        dataset.read("clips")
        .join(snapshots, on=["video_id", "snapshot_id"], how="semi")
        .select(CLIP_COLUMNS)
    )
    table = candidate_table(shortlists, speech, moments_all, clips_all, flagged)
    versions = sorted(set(speech["feature_version"].to_list()))

    names = [REFERENCE, SHORTLIST_RANDOM, *config.blends, *config.rerankers]
    results: dict[str, list[EvalResult]] = {name: [] for name in names}
    coefficients: dict[str, list[dict[str, float]]] = {
        name: [] for name in (*config.blends, *config.rerankers)
    }
    blend_weights: dict[str, list[float]] = {name: [] for name in config.blends}
    streamer_of = dict(zip(dataset.vods["video_id"], dataset.vods["broadcaster_id"], strict=True))
    rotation_reports: list[dict[str, object]] = []
    for rotation, (saved_fold, validation) in enumerate(dataset.rotations):
        vods = dataset.vods.filter(pl.col("broadcaster_id") == validation)
        video_ids = vods["video_id"].to_list()
        mine = table.filter(pl.col("rotation") == rotation)
        held_out = mine.filter(pl.col("role") == "eval")
        if set(held_out["video_id"]) - set(video_ids):
            raise AssertionError("an evaluated shortlist isn't the validation streamer's")
        # Candidates of the other three streamers (the models learn from those with a top-clip
        # label); the validation streamer's labels are used by nothing before the evaluation.
        pool = mine.filter(pl.col("role") == "train")
        training = pool.filter(pl.col(config.reranker_target).is_not_null())
        if set(pool["video_id"]) & set(video_ids):
            raise AssertionError("the validation streamer's candidates reached reranker training")
        moments = moments_all.filter(pl.col("video_id").is_in(video_ids))
        clips = clips_all.filter(pl.col("video_id").is_in(video_ids))
        common = {
            "seed": config.seed,
            "video_ids": video_ids,
            "flagged_video_ids": [v for v in video_ids if v in flagged],
        }
        keyed = held_out.with_columns(pl.col("candidate_id").alias("window_id"))
        rotation_results: dict[str, EvalResult] = {
            REFERENCE: evaluate(
                held_out.select("video_id", "candidate_id", "start_s", "end_s", "score"),
                moments,
                clips,
                **common,
            ),
            SHORTLIST_RANDOM: evaluate_mean(
                [
                    _rescored(held_out, RandomScorer(seed).score(keyed.select("window_id")))
                    for seed in RANDOM_SEEDS
                ],
                moments,
                clips,
                **common,
            ),
        }
        selection: dict[str, dict[str, object]] = {}
        for name, spec in config.blends.items():
            columns = speech_columns(spec.speech)
            weight, inner_means = choose_blend_weight(
                config,
                pool,
                streamer_of,
                columns,
                moments_all.filter(pl.col("video_id").is_in(pool["video_id"].unique().to_list())),
                clips_all.filter(pl.col("video_id").is_in(pool["video_id"].unique().to_list())),
                flagged,
            )
            scorer = fit_candidate_model(config, pool, columns, f"rotation {rotation}'s {name}")
            rotation_results[name] = evaluate(
                blended(held_out, candidate_scores(scorer, held_out, columns), weight),
                moments,
                clips,
                **common,
            )
            coefficients[name].append(scorer.importances())
            blend_weights[name].append(weight)
            selection[name] = {"weight": weight, f"inner_{config.headline_metric}": inner_means}
        for name, spec in config.rerankers.items():
            columns = reranker_columns(spec)
            scorer = fit_candidate_model(config, pool, columns, f"rotation {rotation}'s {name}")
            rotation_results[name] = evaluate(
                _rescored(held_out, candidate_scores(scorer, held_out, columns)),
                moments,
                clips,
                **common,
            )
            coefficients[name].append(scorer.importances())
        for name, result in rotation_results.items():
            results[name].append(result)
        rotation_reports.append(
            {
                "rotation": rotation,
                "validation": f"saved fold {saved_fold}'s validation streamer",
                "population": {
                    "vods": len(video_ids),
                    "moments": moments.height,
                    "shortlist_candidates": held_out.height,
                },
                "reranker_training": {
                    "vods": training["video_id"].n_unique(),
                    "candidates": training.height,
                    "positives": int(training[config.reranker_target].sum()),
                },
                "scorers": {
                    name: _metric_summary(result, METRICS)
                    for name, result in rotation_results.items()
                },
                "blends": selection,
                "coefficients": {
                    name: {k: round(v, 12) for k, v in by_rotation[-1].items()}
                    for name, by_rotation in coefficients.items()
                },
            }
        )

    pooled = {name: _pool(by_rotation, config.seed) for name, by_rotation in results.items()}
    pooled_paired: dict[str, dict[str, dict[str, object]]] = {}
    robustness: dict[str, dict[str, object]] = {}
    for reference in (REFERENCE, SHORTLIST_RANDOM):
        pooled_paired[reference] = {}
        robustness[reference] = {}
        for name in names:
            if name == reference:
                continue
            by_metric: dict[str, object] = {}
            for metric in METRICS:
                pooled_diffs, summary = paired_difference(
                    pooled[name].per_vod, pooled[reference].per_vod, metric, seed=config.seed
                )
                by_streamer = [
                    paired_difference(mine.per_vod, theirs.per_vod, metric, seed=config.seed)[0]
                    for mine, theirs in zip(results[name], results[reference], strict=True)
                ]
                means = [float(np.mean(diffs)) for diffs in by_streamer if diffs]
                by_metric[metric] = (
                    None
                    if summary is None
                    else {
                        **summary,
                        "n_streamers": len(means),
                        "streamers_better": sum(m > 0 for m in means),
                        "streamers_worse": sum(m < 0 for m in means),
                    }
                )
                if metric == config.headline_metric and summary is not None:
                    robustness[reference][name] = sensitivity(
                        by_streamer,
                        pooled_diffs,
                        seed=config.seed,
                        comparisons=len(config.blends) + len(config.rerankers),
                    )
            pooled_paired[reference][name] = by_metric

    headline = pooled_paired[REFERENCE][config.decision.row][config.headline_metric]
    if isinstance(headline, dict):
        better, worse = headline["streamers_better"], headline["streamers_worse"]
        assert isinstance(better, int)
        assert isinstance(worse, int)
        outcome = verdict(headline, better, worse)
    else:
        outcome = verdict(None, 0, 0)

    evaluated = table.filter(pl.col("role") == "eval")
    diagnostic_columns = [
        "score",
        *FEATURE_COLUMNS,
        *(c + SHORTLIST_Z for c in FEATURE_COLUMNS),
    ]
    return {
        "schema_version": 1,
        "config": config.model_dump(mode="json"),
        "split_file": dataset.split_path.as_posix(),
        "dataset_manifest_sha256": hashlib.sha256(dataset.split_bytes).hexdigest(),
        "label_rules_version": manifest["label_rules_version"],
        "clip_position": manifest["clip_position"],
        "feature_versions": manifest["feature_versions"],
        "speech_feature_versions": versions,
        "inputs": {
            "shortlists_sha256": table_sha256(shortlists, ["video_id", "rotation", "rank"]),
            "speech_features_sha256": table_sha256(
                speech, ["video_id", "rotation", "candidate_id"]
            ),
            "shortlists": shortlists.select("video_id", "rotation").unique().height,
            "shortlist_candidates": shortlists.height,
        },
        "bootstrap": {"resamples": N_RESAMPLES, "confidence": CONFIDENCE, "unit": "vod"},
        "k": TOP_K,
        "top_viewed_clips": TOP_CLIPS,
        "tolerance_s": TOL_S,
        "rotations": rotation_reports,
        "pooled": {
            "population": {
                "streamers": dataset.vods["broadcaster_id"].n_unique(),
                "vods": dataset.vods.height,
                "moments": moments_all.height,
                "shortlist_candidates": evaluated.height,
            },
            "scorers": {name: _metric_summary(r, METRICS) for name, r in pooled.items()},
            "paired": pooled_paired,
        },
        "sensitivity": {
            "metric": config.headline_metric,
            "note": "beside the decision rule, not part of it",
            "vs": robustness,
        },
        "decision": {
            "metric": config.headline_metric,
            "reference": config.decision.reference,
            "row": config.decision.row,
            "verdict": outcome,
        },
        "diagnostics": {
            "note": "describe the features; decide nothing",
            "speech": _speech_summary(evaluated),
            "label_rates": {
                label: round(float(evaluated[label].drop_nulls().mean()), 12)  # pyright: ignore[reportArgumentType]
                for label in LABELS
                if evaluated[label].drop_nulls().len()
            },
            "feature_auc": {
                label: {
                    column: _feature_auc(evaluated, column, label, config.seed)
                    for column in diagnostic_columns
                }
                for label in LABELS
            },
            "blend_weights": blend_weights,
            "mean_coefficients": {
                name: {
                    column: round(float(np.mean([c[column] for c in by_rotation])), 12)
                    for column in by_rotation[0]
                }
                for name, by_rotation in coefficients.items()
            },
        },
    }


def _write_json(path: Path, report: Mapping[str, object]) -> None:
    payload = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        staging = Path(tmp.name)
    try:
        staging.write_bytes(payload.encode("utf-8"))
        replace_with_retry(staging, path)
    finally:
        staging.unlink(missing_ok=True)


def run(
    config: SpeechConfig,
    data_dir: Path,
    work_dir: Path,
    *,
    audio_dir: Path | None = None,
    stages: Sequence[str] = STAGES,
    transcriber: Transcriber | None = None,
) -> dict[str, object] | None:
    """Run `stages` in order, each reading the earlier ones' files from `work_dir`.

    The base scorers' runs go to ``<work_dir>/models/``. Returns the report when ``evaluate``
    ran, else None.

    Raises:
        ValueError: A stage's input is missing (run the earlier stage first), ``transcribe``
            has no `audio_dir`, or as for the stages.
    """
    dataset = Dataset(config, data_dir)
    shortlist_path = work_dir / "shortlists.parquet"
    shortlist_record = work_dir / "shortlists.json"
    speech_path = work_dir / "speech_features.parquet"
    if "shortlists" in stages:
        shortlists = build_shortlists(config, dataset, work_dir)
        work_dir.mkdir(parents=True, exist_ok=True)
        shortlist_record.unlink(missing_ok=True)
        shortlists.write_parquet(shortlist_path)
        shortlist_record.write_text(
            json.dumps({"inputs_sha256": shortlist_inputs_sha256(config, dataset)}) + "\n",
            encoding="utf-8",
        )
    if "transcribe" in stages:
        if audio_dir is None:
            raise ValueError("the transcribe stage needs --audio-dir")
        if not shortlist_path.is_file():
            raise ValueError("no shortlists in the work dir: run the shortlists stage first")
        _check_shortlists(config, dataset, shortlist_record)
        # A run stopped halfway must not leave the previous run's table to be evaluated.
        speech_path.unlink(missing_ok=True)
        speech = transcribe(
            config,
            dataset,
            pl.read_parquet(shortlist_path),
            audio_dir,
            work_dir,
            transcriber=transcriber,
        )
        speech.write_parquet(speech_path)
    if "evaluate" not in stages:
        return None
    if not (shortlist_path.is_file() and speech_path.is_file()):
        raise ValueError("the evaluate stage needs the shortlists and transcribe stages' files")
    _check_shortlists(config, dataset, shortlist_record)
    shortlists = pl.read_parquet(shortlist_path)
    speech = pl.read_parquet(speech_path)
    check_speech_inputs(config, dataset, shortlists, speech, work_dir)
    return evaluate_rerankers(config, dataset, shortlists, speech)


def _check_shortlists(config: SpeechConfig, dataset: Dataset, record: Path) -> None:
    """Refuse shortlists built from another dataset or other base scorer settings.

    A work dir from before the shortlists were recorded has no record; it is used with a
    warning, since nothing tells what it was built from.
    """
    if not record.is_file():
        log.warning("the work dir's shortlists have no record of their settings; not checked")
        return
    try:
        saved = json.loads(record.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"can't read the shortlists' record: {exc}") from exc
    if not isinstance(saved, dict) or saved.get("inputs_sha256") != shortlist_inputs_sha256(
        config, dataset
    ):
        raise ValueError(
            "the work dir's shortlists were built with other settings or another dataset: "
            "run the shortlists stage again"
        )


def check_speech_inputs(
    config: SpeechConfig,
    dataset: Dataset,
    shortlists: pl.DataFrame,
    speech: pl.DataFrame,
    work_dir: Path,
) -> None:
    """Refuse speech features that weren't computed from `shortlists` with these settings.

    The table must hold exactly the shortlists' candidates, and each VOD's record (written by
    `speech_for_vod`) must name the same shortlist intervals, speech settings and audio.

    Raises:
        ValueError: The features are from other shortlists or settings.
    """
    stale = ValueError(
        "the speech features were computed from other shortlists or speech settings: "
        "run the transcribe stage again"
    )
    keys = ["video_id", "rotation", "candidate_id"]
    if not shortlists.select(keys).sort(keys).equals(speech.select(keys).sort(keys)):
        raise stale
    pinned = dataset.audio_sha256()
    for (video_id,), rows in shortlists.partition_by("video_id", as_dict=True).items():
        assert isinstance(video_id, str)
        record = work_dir / "speech" / f"{video_id}.json"
        try:
            saved = json.loads(record.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise stale from None
        audio = pinned.get(video_id)
        if (
            not isinstance(saved, dict)
            or audio is None
            or saved.get("inputs_sha256") != _vod_inputs_sha256(rows, config.speech, audio)
        ):
            raise stale


def main(argv: Sequence[str] | None = None) -> None:
    """Run a speech-feature config and write its aggregate metrics JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument(
        "--audio-dir",
        type=Path,
        help="Folder with the dataset's normalized WAVs, <video_id>.wav (the transcribe stage).",
    )
    parser.add_argument(
        "--work-dir",
        required=True,
        type=Path,
        help="Shortlists, transcripts and speech features go here (private; keep out of git).",
    )
    parser.add_argument("--out", type=Path, help="The metrics JSON (the evaluate stage).")
    parser.add_argument(
        "--stage", action="append", choices=STAGES, help="Stage(s) to run; default all three."
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    stages = tuple(s for s in STAGES if s in (args.stage or STAGES))
    try:
        if "evaluate" in stages and args.out is None:
            raise ValueError("the evaluate stage needs --out")
        config = SpeechConfig.model_validate(
            yaml.safe_load(args.config.read_text(encoding="utf-8"))
        )
        report = run(
            config,
            args.data_dir,
            args.work_dir,
            audio_dir=args.audio_dir,
            stages=stages,
        )
        if report is not None:
            _write_json(args.out, report)
            print(args.out)
    except (
        OSError,
        ValueError,
        KeyError,
        IndexError,
        yaml.YAMLError,
        pl.exceptions.PolarsError,
    ) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
