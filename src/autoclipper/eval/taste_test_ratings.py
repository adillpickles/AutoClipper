"""Blind 1-5 rating test: people rate single clips without knowing which method picked them (#69).

The paired A/B test (`autoclipper.eval.taste_test`, docs/ml/evaluation.md § 7) asks raters to
choose between two clips. This is the simpler design the issue describes: N clips from our
scorer and N from a comparison method (normally the chat-spike baseline), shuffled into one list
under neutral IDs, each rated on its own from 1 to 5.

Two steps, with real people rating in between:

1. **Build** (`select_clips`, then `build_rating_test`): per VOD, take each method's top
   candidates, leave out the moments both methods picked (temporal IoU ≥ 0.5, as in § 7) and
   the clips a simple profanity check flags (`ProfanityCheck`), then take clips rank by rank,
   the same number from both methods in every VOD, until each method has N. The clips are
   rendered (or reused from the clip cache the paired test shares), shuffled with a saved seed
   and renamed ``clip-01``... The test folder gets ``page/`` (an offline rating page,
   ``index.html``, and the clips under ``media/``) and ``key.json``, the private map from clip
   ID to method. Raters only ever get ``page/``.
2. **Analyze** (`analyze_ratings`): reads the answer files the page exports (JSON or CSV) and
   the key, and reports each method's mean rating and the paired difference (per rater: mean
   rating of our clips minus mean rating of the baseline's, averaged over raters), all with
   95% bootstrap intervals that resample raters *and* clips. Raters are identified only by a
   random code the page makes; comments stay next to the key, out of ``experiments/``.

Times are float seconds from VOD start. Nothing here needs a server or an outside service.
"""

import csv
import hashlib
import html
import io
import json
import logging
import math
import os
import random
import re
import shutil
import warnings
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from importlib import resources
from pathlib import Path
from typing import Any, Final, Literal, TypedDict

import numpy as np

from autoclipper.analysis import AnalysisResult, Candidate
from autoclipper.eval.taste_test import (
    SHARED_IOU,
    BuildOptions,
    MethodPair,
    Renderer,
    TasteTestError,
    clip_cache_name,
    clip_cache_prefix,
    iou,
    settings_hash,
    source_hash,
)

logger = logging.getLogger(__name__)

KEY_FORMAT: Final = "autoclipper-taste-ratings-key/1"
ANSWERS_FORMAT: Final = "autoclipper-taste-ratings/1"
SUMMARY_FORMAT: Final = "autoclipper-taste-ratings-summary/1"
DEFAULT_CLIPS_PER_METHOD: Final = 10
DEFAULT_MAX_RANK: Final = 10
"""Only each VOD's top this-many candidates are considered: what the app shows."""
N_RESAMPLES: Final = 2000
MIN_RATERS: Final = 10
"""The verdict needs at least this many raters who rated clips of both methods (#69)."""
CSV_COLUMNS: Final = (
    "format",
    "test_id",
    "rater_code",
    "submitted_at",
    "clip_id",
    "position",
    "rating",
    "played",
    "comment",
)
"""Columns of the page's CSV export, in order."""

type Method = Literal["ours", "baseline"]
METHODS: Final[tuple[Method, Method]] = ("ours", "baseline")

_RATER_CODE = re.compile(r"^[A-Z0-9-]{4,32}$")


# --- profanity check ---------------------------------------------------------------------------

# Word stems: a token starting with one of these is flagged ("fucking", "shitty"). Kept short and
# unambiguous; slurs are listed by stem so the file doesn't spell them out. Extend with
# `ProfanityCheck.with_words` (the build script's --profanity-words file).
DEFAULT_PROFANE_STEMS: Final = frozenset(
    {
        "fuck",
        "fuk",
        "shit",
        "bitch",
        "cunt",
        "motherf",
        "asshole",
        "bullshit",
        "dickhead",
        "pussy",
        "whore",
        "slut",
        "bastard",
        "wank",
        "twat",
        "nigg",
        "fagg",
        "retard",
    }
)
# Whole words only: as stems these would also flag ordinary words ("assume", "cocktail").
DEFAULT_PROFANE_WORDS: Final = frozenset(
    {"ass", "asses", "dick", "dicks", "cock", "cocks", "cum", "fag", "fags", "tits", "wtf", "stfu"}
)
_TOKEN = re.compile(r"[a-z*]+")


@dataclass(frozen=True, slots=True)
class ProfanityCheck:
    """A simple word-list check of the words spoken in a clip and its chat.

    A clip is flagged when the transcript of its interval holds any profane word, or when at
    least `chat_min_hits` of its chat messages, and at least `chat_share` of them, do. Chat is
    only a stand-in for what happened on stream (raters don't see it), and Twitch chat swears a
    lot, so it takes a share rather than one message. Bleeped words (``f***``) count.

    Attributes:
        stems: A token starting with one of these is profane.
        words: A token equal to one of these is profane.
        chat_share: Share of the clip's chat messages with a profane word that flags it.
        chat_min_hits: Fewest profane chat messages that flag it.
    """

    stems: frozenset[str] = DEFAULT_PROFANE_STEMS
    words: frozenset[str] = DEFAULT_PROFANE_WORDS
    chat_share: float = 0.25
    chat_min_hits: int = 3

    def with_words(self, extra: Iterable[str]) -> "ProfanityCheck":
        """This check plus `extra` whole words (lower-cased; a trailing ``*`` makes a stem)."""
        stems, words = set(self.stems), set(self.words)
        for raw in extra:
            word = raw.strip().casefold()
            if not word or word.startswith("#"):
                continue
            if word.endswith("*") and len(word) > 1:
                stems.add(word[:-1])
            else:
                words.add(word)
        return ProfanityCheck(
            frozenset(stems), frozenset(words), self.chat_share, self.chat_min_hits
        )

    def hits(self, text: str) -> int:
        """How many profane tokens `text` holds."""
        count = 0
        for token in _TOKEN.findall(text.casefold()):
            if "*" in token:
                # A bleep: at least one letter and one star, like "f***" or "sh*t".
                count += token.strip("*") != "" and len(token) >= 3
            elif token in self.words or any(token.startswith(s) for s in self.stems):
                count += 1
        return count


@dataclass(frozen=True, slots=True)
class ClipText:
    """What is known of the words in one clip interval.

    Attributes:
        spoken: The transcript's words inside the interval, or None when no transcript covers
            any of it.
        spoken_coverage: Share of the interval the transcript covers (0 when none).
        chat: The chat messages sent inside the interval, or None when the VOD has no chat
            table.
    """

    spoken: tuple[str, ...] | None
    spoken_coverage: float
    chat: tuple[str, ...] | None


type TextSource = Callable[[str, float, float], ClipText]
"""Returns the `ClipText` of ``(video_id, start_s, end_s)``."""


def no_text(_video_id: str, _start_s: float, _end_s: float) -> ClipText:
    """A `TextSource` that knows nothing (the check then flags nothing)."""
    return ClipText(None, 0.0, None)


@dataclass(frozen=True, slots=True)
class ProfanityResult:
    """The check of one clip; counts only, never the words."""

    flagged: bool
    reason: str | None
    spoken_hits: int | None
    spoken_coverage: float
    chat_messages: int | None
    chat_hits: int | None

    def record(self) -> dict[str, Any]:
        """The check as saved in the key."""
        return {
            "flagged": self.flagged,
            "reason": self.reason,
            "spoken_hits": self.spoken_hits,
            "spoken_coverage": round(self.spoken_coverage, 3),
            "chat_messages": self.chat_messages,
            "chat_hits": self.chat_hits,
        }


def check_clip(check: ProfanityCheck, text: ClipText) -> ProfanityResult:
    """Apply `check` to one clip's `text`."""
    spoken_hits = None if text.spoken is None else sum(check.hits(w) for w in text.spoken)
    chat_hits = None if text.chat is None else sum(check.hits(m) > 0 for m in text.chat)
    n_chat = None if text.chat is None else len(text.chat)
    reason = None
    if spoken_hits:
        reason = f"{spoken_hits} profane word(s) spoken"
    elif (
        chat_hits is not None
        and n_chat
        and chat_hits >= check.chat_min_hits
        and chat_hits / n_chat >= check.chat_share
    ):
        reason = f"{chat_hits} of {n_chat} chat messages profane"
    return ProfanityResult(
        reason is not None, reason, spoken_hits, text.spoken_coverage, n_chat, chat_hits
    )


def _transcript_spans(directory: Path) -> list[tuple[float, float, list[tuple[str, float, float]]]]:
    """Every span of every transcript cache file in one VOD's folder (any model or source)."""
    spans: list[tuple[float, float, list[tuple[str, float, float]]]] = []
    if not directory.is_dir():
        return spans
    for file in sorted(directory.glob("*.json")):
        try:
            raw = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            logger.warning("can't read transcript cache %s; skipping it", file)
            continue
        for span in raw.get("spans", []) if isinstance(raw, dict) else []:
            try:
                words = [
                    (str(w["text"]), float(w["start_s"]), float(w["end_s"])) for w in span["words"]
                ]
                spans.append((float(span["start_s"]), float(span["end_s"]), words))
            except (KeyError, TypeError, ValueError):
                continue
    return spans


def _coverage(spans: Sequence[tuple[float, float]], start_s: float, end_s: float) -> float:
    """Share of ``[start_s, end_s]`` covered by the union of `spans`."""
    pieces = sorted((max(a, start_s), min(b, end_s)) for a, b in spans if b > start_s and a < end_s)
    covered, reach = 0.0, start_s
    for a, b in pieces:
        if b > reach:
            covered += b - max(a, reach)
            reach = b
    return covered / (end_s - start_s) if end_s > start_s else 0.0


def data_text_source(data_dir: Path) -> TextSource:
    """A `TextSource` reading what ingest and analysis left under `data_dir`.

    Spoken words come from the shortlist transcript cache
    (``interim/transcripts/<video_id>/``, any Whisper model), chat from
    ``interim/chat/<video_id>.parquet``. Missing files mean "unknown", not "clean".
    """
    import polars as pl

    from autoclipper.features.transcript_cache import vod_transcripts_dir
    from autoclipper.ingest.vod import chat_path

    chat_cache: dict[str, Any] = {}
    span_cache: dict[str, list[tuple[float, float, list[tuple[str, float, float]]]]] = {}

    def source(video_id: str, start_s: float, end_s: float) -> ClipText:
        if video_id not in span_cache:
            span_cache[video_id] = _transcript_spans(vod_transcripts_dir(data_dir, video_id))
        spans = span_cache[video_id]
        coverage = _coverage([(a, b) for a, b, _ in spans], start_s, end_s)
        spoken: tuple[str, ...] | None = None
        if coverage > 0:
            spoken = tuple(
                text
                for a, b, words in spans
                if b > start_s and a < end_s
                for text, ws, we in words
                if start_s <= (ws + we) / 2 <= end_s
            )
        if video_id not in chat_cache:
            path = chat_path(data_dir, video_id)
            try:
                chat_cache[video_id] = (
                    pl.read_parquet(path, columns=["offset_s", "text"]) if path.is_file() else None
                )
            except (OSError, pl.exceptions.PolarsError) as exc:
                logger.warning("can't read chat %s: %s", path, exc)
                chat_cache[video_id] = None
        frame = chat_cache[video_id]
        chat: tuple[str, ...] | None = None
        if frame is not None:
            rows = frame.filter((pl.col("offset_s") >= start_s) & (pl.col("offset_s") <= end_s))
            chat = tuple(str(t) for t in rows["text"].to_list() if t is not None)
        return ClipText(spoken, coverage, chat)

    return source


# --- selection ---------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SelectedClip:
    """One clip chosen for the test, before it gets its neutral ID."""

    method: Method
    video_id: str
    video: Path | None
    result: AnalysisResult
    candidate: Candidate
    profanity: ProfanityResult

    def record(self) -> dict[str, Any]:
        """The clip as saved in the key (before its clip ID)."""
        return {
            "method": self.method,
            "video_id": self.video_id,
            "scorer": self.result.scorer.name,
            "scorer_kind": self.result.scorer.kind,
            "run_id": self.result.scorer.run_id,
            "candidate_id": self.candidate.candidate_id,
            "rank": self.candidate.rank,
            "start_s": self.candidate.start_s,
            "end_s": self.candidate.end_s,
            "profanity": self.profanity.record(),
        }


@dataclass(frozen=True, slots=True)
class Selection:
    """What `select_clips` chose and why it left the rest out."""

    clips: list[SelectedClip]
    shared: list[dict[str, Any]]
    skipped: list[dict[str, Any]]
    sources: list[dict[str, Any]]
    n_per_method: int


def _skip_record(
    method: Method, video_id: str, candidate: Candidate, reason: str, extra: Mapping[str, Any]
) -> dict[str, Any]:
    return {
        "method": method,
        "video_id": video_id,
        "rank": candidate.rank,
        "start_s": candidate.start_s,
        "end_s": candidate.end_s,
        "reason": reason,
        **extra,
    }


def _shared_flags(
    ours: Sequence[Candidate], baseline: Sequence[Candidate], min_iou: float
) -> tuple[list[bool], list[bool]]:
    """Which candidates of each list overlap any candidate of the other list (IoU ≥ min_iou)."""
    spans_o = [(c.start_s, c.end_s) for c in ours]
    spans_b = [(c.start_s, c.end_s) for c in baseline]
    flags_o = [any(iou(o, b) >= min_iou for b in spans_b) for o in spans_o]
    flags_b = [any(iou(b, o) >= min_iou for o in spans_o) for b in spans_b]
    return flags_o, flags_b


def select_clips(
    inputs: Sequence[MethodPair],
    *,
    n_per_method: int = DEFAULT_CLIPS_PER_METHOD,
    max_rank: int = DEFAULT_MAX_RANK,
    seed: int,
    shared_iou: float = SHARED_IOU,
    profanity: ProfanityCheck | None = None,
    text_source: TextSource = no_text,
    skip_times: Sequence[tuple[str, float]] = (),
    allow_fewer: bool = False,
) -> Selection:
    """Choose up to `n_per_method` clips of each method, the same number from both.

    Per VOD, each method's candidates ranked 1 to `max_rank` are considered. Left out: a moment
    both methods picked (it would be rated twice and says nothing about the difference), a
    clip `profanity` flags, and a clip containing one of `skip_times` (``(video_id, t_s)``,
    for clips found unsuitable by hand). The rest are taken rank by rank: in each round every
    VOD (in a seeded order) gives its next clip of *both* methods, so each VOD contributes as
    many clips to one method as to the other and a better VOD can't favour either.

    Raises:
        TasteTestError: No inputs, mismatched VODs, or fewer than `n_per_method` clips per
            method available (unless `allow_fewer`; with none at all, always).
    """
    if not inputs:
        raise TasteTestError("a taste test needs at least one pair of analysis results")
    if n_per_method < 1 or max_rank < 1:
        raise TasteTestError("n_per_method and max_rank must be at least 1")
    check = profanity or ProfanityCheck()
    available: list[tuple[list[SelectedClip], list[SelectedClip]]] = []
    shared: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    sources: list[dict[str, Any]] = []
    seen_vods: set[str] = set()
    for item in inputs:
        vod = item.ours.vod.video_id
        if item.baseline.vod.video_id != vod:
            raise TasteTestError(
                f"results are for different VODs ({vod} and {item.baseline.vod.video_id})"
            )
        if vod in seen_vods:
            raise TasteTestError(f"VOD {vod} is given twice")
        seen_vods.add(vod)
        tops = {
            "ours": [c for c in item.ours.candidates if c.rank <= max_rank],
            "baseline": [c for c in item.baseline.candidates if c.rank <= max_rank],
        }
        for method in METHODS:
            tops[method].sort(key=lambda c: c.rank)
        flags = dict(
            zip(METHODS, _shared_flags(tops["ours"], tops["baseline"], shared_iou), strict=True)
        )
        lists: dict[Method, list[SelectedClip]] = {"ours": [], "baseline": []}
        for method in METHODS:
            result = item.ours if method == "ours" else item.baseline
            for cand, is_shared in zip(tops[method], flags[method], strict=True):
                if is_shared:
                    shared.append(_skip_record(method, vod, cand, "shared", {}))
                    continue
                if any(v == vod and cand.start_s <= t <= cand.end_s for v, t in skip_times):
                    skipped.append(_skip_record(method, vod, cand, "skipped by hand", {}))
                    continue
                checked = check_clip(check, text_source(vod, cand.start_s, cand.end_s))
                if checked.flagged:
                    skipped.append(
                        _skip_record(method, vod, cand, "profanity", {"check": checked.record()})
                    )
                    continue
                lists[method].append(SelectedClip(method, vod, item.video, result, cand, checked))
        available.append((lists["ours"], lists["baseline"]))
        sources.append(
            {
                "video_id": vod,
                "ours": item.ours_path,
                "baseline": item.baseline_path,
                "ours_scorer": item.ours.scorer.name,
                "baseline_scorer": item.baseline.scorer.name,
                "n_ours_available": len(lists["ours"]),
                "n_baseline_available": len(lists["baseline"]),
            }
        )

    order = list(range(len(available)))
    random.Random(seed).shuffle(order)
    chosen: list[SelectedClip] = []
    taken = 0
    round_ = 0
    while taken < n_per_method:
        progressed = False
        for v in order:
            ours, base = available[v]
            if taken < n_per_method and round_ < min(len(ours), len(base)):
                chosen += [ours[round_], base[round_]]
                taken += 1
                progressed = True
        if not progressed:
            break
        round_ += 1
    if taken == 0:
        raise TasteTestError("no clips left after leaving out shared, skipped and flagged ones")
    if taken < n_per_method:
        message = (
            f"only {taken} clips per method available (asked for {n_per_method}); add VODs, "
            "raise max_rank or allow fewer"
        )
        if not allow_fewer:
            raise TasteTestError(message)
        logger.warning(message)
    return Selection(chosen, shared, skipped, sources, taken)


# --- build -------------------------------------------------------------------------------------


def export_renderer(layout: str, captions: bool) -> Renderer:
    """Renders clips exactly like ``autoclipper export`` with the given layout and captions."""

    def render(video: Path, start_s: float, end_s: float, output: Path) -> None:
        from typing import cast

        from autoclipper.config import get_settings
        from autoclipper.export.clip import ClipSpec, LayoutName, render_clip
        from autoclipper.export.cut import Interval
        from autoclipper.export.facecam import FacecamCache
        from autoclipper.export.facecam import detect_facecam as find_facecam

        settings = get_settings()
        cache = FacecamCache(settings.artifacts_dir / "cache" / "facecam")
        spec = ClipSpec(
            source=video,
            interval=Interval(start_s, end_s),
            output=output,
            layout=cast(LayoutName, layout),
            captions=captions,
        )
        render_clip(
            spec,
            region=settings.export_region,
            facecam_region=settings.export_facecam_region,
            facecam_detector=lambda source, interval: find_facecam(source, interval, cache=cache),
        )
        logger.info("rendered %s", output.name)

    return render


@dataclass(frozen=True, slots=True)
class RatingBuildOptions:
    """How a rating test is built; everything here is saved in the key.

    Attributes:
        test_id: Shown on the page; must not hint at the methods.
        seed: Seeds the VOD order of the selection and the clips' shuffled order.
        n_per_method: Clips of each method.
        max_rank: Only candidates ranked this high or better are considered.
        shared_iou: Candidates of both methods at least this close are one shared moment.
        layout, captions, render_settings: As `autoclipper.eval.taste_test.BuildOptions`; also
            name the clip cache, which both kinds of test share.
    """

    test_id: str
    seed: int
    n_per_method: int = DEFAULT_CLIPS_PER_METHOD
    max_rank: int = DEFAULT_MAX_RANK
    shared_iou: float = SHARED_IOU
    layout: str = "center_crop"
    captions: bool = False
    render_settings: Mapping[str, object] = field(default_factory=dict[str, object])

    def cache_settings(self) -> str:
        """The clip cache's settings hash (same as the paired test's for the same renders)."""
        return settings_hash(
            BuildOptions(
                test_id=self.test_id,
                seed=self.seed,
                layout=self.layout,
                captions=self.captions,
                render_settings=self.render_settings,
            )
        )


@dataclass(frozen=True, slots=True)
class BuiltRatingTest:
    """What `build_rating_test` wrote."""

    directory: Path
    page: Path
    key: Path
    n_clips: int
    n_per_method: int
    n_shared: int
    n_skipped: int
    n_rendered: int
    n_reused: int


def rating_page_html(test_id: str, clips: Sequence[Mapping[str, str]]) -> str:
    """The rating page with the clips embedded: neutral IDs and media paths only."""
    template = resources.files("autoclipper.eval").joinpath("taste_test_ratings_page.html")
    data = json.dumps(
        {"format": ANSWERS_FORMAT, "test_id": test_id, "columns": CSV_COLUMNS, "clips": clips}
    )
    data = data.replace("</", "<\\/")  # inside <script>, "</" could close the tag early
    text = template.read_text(encoding="utf-8")
    return text.replace("__TITLE__", html.escape(test_id)).replace("__TEST_DATA__", data)


def _place_media(source: Path, target: Path, stamp: float) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)  # a copy, never a link back into the named cache
    os.utime(target, (stamp, stamp))


def build_rating_test(
    selection: Selection,
    out_dir: Path,
    options: RatingBuildOptions,
    *,
    renderer: Renderer | None,
    clip_cache: Path | None = None,
    profanity: ProfanityCheck | None = None,
    git_sha: str = "unknown",
    now: datetime | None = None,
) -> BuiltRatingTest:
    """Render, shuffle and anonymize the selected clips; write the page and the private key.

    Every clip is rendered (or found in the cache) before anything is written. The page's
    media are copies named ``clip-NN.mp4`` with one shared timestamp, so neither names nor
    file dates tell which method made a clip; the page holds no method, scorer, rank, VOD or
    time.

    Raises:
        TasteTestError: An existing test in `out_dir`, a clip that can't be rendered or found.
    """
    page_dir = out_dir / "page"
    key_path = out_dir / "key.json"
    if key_path.exists() or page_dir.exists():
        raise TasteTestError(f"{out_dir} already holds a taste test; pick another test ID")
    cache = clip_cache or out_dir / "clips"
    settings = options.cache_settings()
    files: list[Path] = []
    n_rendered = n_reused = 0
    for clip in selection.clips:
        prefix = clip_cache_prefix(clip.video_id, clip.candidate, settings)
        if clip.video is None:
            found = sorted(cache.glob(f"{prefix}_*.mp4"))
            if len(found) != 1:
                raise TasteTestError(
                    f"clip {prefix} isn't rendered (or is, from several sources) and no video "
                    f"was given for VOD {clip.video_id}"
                )
            files.append(found[0])
            n_reused += 1
            continue
        if not clip.video.is_file():
            raise TasteTestError(f"video {clip.video} isn't a file")
        path = cache / clip_cache_name(
            clip.video_id, clip.candidate, settings, source_hash(clip.video)
        )
        files.append(path)
        if path.is_file():
            n_reused += 1
            continue
        if renderer is None:
            raise TasteTestError(f"clip {path.name} isn't rendered and there's no renderer")
        path.parent.mkdir(parents=True, exist_ok=True)
        renderer(clip.video, clip.candidate.start_s, clip.candidate.end_s, path)
        if not path.is_file():
            raise TasteTestError(f"rendering {path.name} produced no file")
        n_rendered += 1

    built_at = (now or datetime.now(UTC)).astimezone(UTC)
    stamp = built_at.timestamp()
    order = list(range(len(selection.clips)))
    # A separate stream from the selection's, so changing the VODs' order doesn't change this.
    random.Random(f"order-{options.seed}").shuffle(order)
    width = max(2, len(str(len(order))))
    key_clips: list[dict[str, Any]] = []
    page_clips: list[dict[str, str]] = []
    for number, index in enumerate(order, start=1):
        clip_id = f"clip-{number:0{width}d}"
        media = f"media/{clip_id}.mp4"
        _place_media(files[index], page_dir / media, stamp)
        key_clips.append(
            {"clip_id": clip_id, **selection.clips[index].record(), "clip_file": files[index].name}
        )
        page_clips.append({"id": clip_id, "src": media})
    page = page_dir / "index.html"
    page.write_text(rating_page_html(options.test_id, page_clips), encoding="utf-8")
    os.utime(page, (stamp, stamp))
    check = profanity or ProfanityCheck()
    key = {
        "format": KEY_FORMAT,
        "test_id": options.test_id,
        "created_at": built_at.isoformat().replace("+00:00", "Z"),
        "git_sha": git_sha,
        "seed": options.seed,
        "n_per_method": selection.n_per_method,
        "n_per_method_asked": options.n_per_method,
        "max_rank": options.max_rank,
        "shared_iou": options.shared_iou,
        "layout": options.layout,
        "captions": options.captions,
        "render_settings": dict(options.render_settings),
        "settings_hash": settings,
        "profanity_check": {
            "n_stems": len(check.stems),
            "n_words": len(check.words),
            "chat_share": check.chat_share,
            "chat_min_hits": check.chat_min_hits,
        },
        "sources": selection.sources,
        "shared": selection.shared,
        "skipped": selection.skipped,
        "clips": key_clips,
    }
    key_path.write_text(json.dumps(key, indent=2) + "\n", encoding="utf-8")
    return BuiltRatingTest(
        directory=out_dir,
        page=page,
        key=key_path,
        n_clips=len(key_clips),
        n_per_method=selection.n_per_method,
        n_shared=len(selection.shared),
        n_skipped=len(selection.skipped),
        n_rendered=n_rendered,
        n_reused=n_reused,
    )


# --- answers -----------------------------------------------------------------------------------


def load_rating_key(path: Path) -> dict[str, Any]:
    """Read and check a rating test's key file."""
    try:
        key = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TasteTestError(f"can't read key {path}: {exc}") from None
    if not isinstance(key, dict) or key.get("format") != KEY_FORMAT:
        raise TasteTestError(f"{path} isn't a rating test key ({KEY_FORMAT})")
    return key  # pyright: ignore[reportUnknownVariableType]


@dataclass(frozen=True, slots=True)
class Answer:
    """One rater's answer for one clip."""

    clip_id: str
    rating: int | None
    played: bool
    position: int | None
    comment: str


@dataclass(frozen=True, slots=True)
class RatingSheet:
    """One answer file."""

    file: Path
    digest: str
    rater_code: str
    submitted_at: str
    answers: tuple[Answer, ...]


def _rating(value: object, where: str) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, str):
        try:
            value = float(value)
        except ValueError:
            raise TasteTestError(f"{where}: rating {value!r} isn't 1-5") from None
    if isinstance(value, bool) or not isinstance(value, int | float) or value not in range(1, 6):
        raise TasteTestError(f"{where}: rating {value!r} isn't 1-5")
    return int(value)


def _flag(value: object) -> bool:
    if isinstance(value, str):
        return value.strip().casefold() in ("true", "1", "yes")
    return bool(value)


def _position(value: object) -> int | None:
    try:
        return None if value in (None, "") else int(value)  # pyright: ignore[reportArgumentType]
    except (TypeError, ValueError):
        return None


def _parse_json_sheet(file: Path, data: object, test_id: str) -> tuple[str, str, list[Answer]]:
    if not isinstance(data, dict) or data.get("format") != ANSWERS_FORMAT:  # pyright: ignore[reportUnknownMemberType]
        raise TasteTestError(f"{file} isn't a rating answer file ({ANSWERS_FORMAT})")
    sheet: dict[str, Any] = data  # pyright: ignore[reportUnknownVariableType]
    if sheet.get("test_id") != test_id:
        raise TasteTestError(f"{file} is for test {sheet.get('test_id')!r}, not {test_id!r}")
    answers = sheet.get("answers")
    if not isinstance(answers, list):
        raise TasteTestError(f"{file}: answers must be a list")
    parsed: list[Answer] = []
    for n, raw in enumerate(answers, start=1):  # pyright: ignore[reportUnknownVariableType, reportUnknownArgumentType]
        where = f"{file}: answer {n}"
        if not isinstance(raw, dict) or not isinstance(raw.get("clip_id"), str):  # pyright: ignore[reportUnknownMemberType]
            raise TasteTestError(f"{where} has no clip_id")
        comment = raw.get("comment") or ""  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        if not isinstance(comment, str):
            raise TasteTestError(f"{where}: comment must be text")
        parsed.append(
            Answer(
                clip_id=raw["clip_id"],  # pyright: ignore[reportUnknownArgumentType]
                rating=_rating(raw.get("rating"), where),  # pyright: ignore[reportUnknownMemberType]
                played=_flag(raw.get("played")),  # pyright: ignore[reportUnknownMemberType]
                position=_position(raw.get("position")),  # pyright: ignore[reportUnknownMemberType]
                comment=comment.strip(),
            )
        )
    return str(sheet.get("rater_code") or ""), str(sheet.get("submitted_at") or ""), parsed


def _parse_csv_sheet(file: Path, text: str, test_id: str) -> tuple[str, str, list[Answer]]:
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows:
        raise TasteTestError(f"{file} holds no answers")
    missing = set(CSV_COLUMNS) - set(rows[0])
    if missing:
        raise TasteTestError(f"{file} isn't a rating answer file (missing {sorted(missing)})")
    codes = {r["rater_code"] for r in rows}
    if len(codes) != 1:
        raise TasteTestError(f"{file} mixes rater codes; send one file per rater")
    for n, row in enumerate(rows, start=2):
        if row["format"] != ANSWERS_FORMAT or row["test_id"] != test_id:
            raise TasteTestError(f"{file}: line {n} isn't for test {test_id!r} ({ANSWERS_FORMAT})")
    parsed = [
        Answer(
            clip_id=row["clip_id"],
            rating=_rating(row["rating"], f"{file}: line {n}"),
            played=_flag(row["played"]),
            position=_position(row["position"]),
            comment=(row["comment"] or "").strip(),
        )
        for n, row in enumerate(rows, start=2)
    ]
    return rows[0]["rater_code"], max(r["submitted_at"] for r in rows), parsed


def load_rating_sheets(
    paths: Sequence[Path], test_id: str
) -> tuple[list[RatingSheet], list[tuple[Path, Path]]]:
    """Read answer files (folders mean their ``*.json`` and ``*.csv``), one per rater code.

    A rater code sent twice (say JSON and CSV, or a later file) keeps only the latest by
    ``submitted_at`` (the later file on a tie). Sheets come back ordered by the SHA-256 of
    their file, so ``rater_N`` doesn't follow file names or codes.

    Returns:
        ``(sheets, replaced)``, `replaced` holding ``(dropped, kept)`` file pairs.
    """
    files: list[Path] = []
    for path in paths:
        if path.is_dir():
            files.extend(sorted([*path.glob("*.json"), *path.glob("*.csv")]))
        else:
            files.append(path)
    by_code: dict[str, RatingSheet] = {}
    replaced: list[tuple[Path, Path]] = []
    for file in files:
        try:
            raw = file.read_bytes()
            text = raw.decode("utf-8-sig")
        except (OSError, UnicodeDecodeError) as exc:
            raise TasteTestError(f"can't read answers {file}: {exc}") from None
        if file.suffix.casefold() == ".csv":
            code, submitted, answers = _parse_csv_sheet(file, text, test_id)
        else:
            try:
                data = json.loads(text)
            except json.JSONDecodeError as exc:
                raise TasteTestError(f"can't read answers {file}: {exc}") from None
            code, submitted, answers = _parse_json_sheet(file, data, test_id)
        code = code.strip().upper()
        if not _RATER_CODE.match(code):
            raise TasteTestError(f"{file} has no valid rater code")
        ids = [a.clip_id for a in answers]
        if len(ids) != len(set(ids)):
            raise TasteTestError(f"{file} answers a clip twice")
        sheet = RatingSheet(file, hashlib.sha256(raw).hexdigest(), code, submitted, tuple(answers))
        old = by_code.get(code)
        if old is None:
            by_code[code] = sheet
        elif submitted >= old.submitted_at:
            replaced.append((old.file, file))
            by_code[code] = sheet
        else:
            replaced.append((file, old.file))
    if not by_code:
        raise TasteTestError("no answer files found")
    for dropped, kept in replaced:
        logger.warning("answers %s replaced by the same rater's later %s", dropped, kept)
    return sorted(by_code.values(), key=lambda s: s.digest), replaced


# --- statistics --------------------------------------------------------------------------------


def rating_matrix(
    key: Mapping[str, Any], sheets: Sequence[RatingSheet]
) -> tuple[np.ndarray, list[str], list[Method]]:
    """Raters x clips matrix of ratings (NaN where none), with the clip IDs and their methods.

    Raises:
        TasteTestError: An answer for a clip the key doesn't know.
    """
    clip_ids = [c["clip_id"] for c in key["clips"]]
    methods: list[Method] = [c["method"] for c in key["clips"]]
    column = {cid: i for i, cid in enumerate(clip_ids)}
    matrix = np.full((len(sheets), len(clip_ids)), np.nan)
    for row, sheet in enumerate(sheets):
        for answer in sheet.answers:
            if answer.clip_id not in column:
                raise TasteTestError(f"{sheet.file.name} rates unknown clip {answer.clip_id!r}")
            if answer.rating is not None:
                matrix[row, column[answer.clip_id]] = answer.rating
    return matrix, clip_ids, methods


def _nanmean(values: np.ndarray, axis: int | None = None) -> np.ndarray:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # all-NaN slices are expected
        return np.asarray(np.nanmean(values, axis=axis))


def method_mean(matrix: np.ndarray, columns: np.ndarray) -> float:
    """Mean of all ratings in `columns` (NaN when there are none)."""
    return float(_nanmean(matrix[:, columns]))


def paired_difference(matrix: np.ndarray, ours: np.ndarray, baseline: np.ndarray) -> float:
    """Mean over raters of (their mean rating of our clips minus of the baseline's clips).

    Only raters who rated clips of both methods count. Pairing by rater takes out each rater's
    own leniency; with every clip rated by everyone it equals the difference of the two means.
    """
    per_rater = _nanmean(matrix[:, ours], axis=1) - _nanmean(matrix[:, baseline], axis=1)
    return float(_nanmean(per_rater))


class BootstrapResult(TypedDict):
    """Percentile intervals from `two_way_bootstrap` and how many resamples it skipped."""

    ours: tuple[float, float] | None
    baseline: tuple[float, float] | None
    difference: tuple[float, float] | None
    dropped_resamples: int


def two_way_bootstrap(
    matrix: np.ndarray,
    ours: np.ndarray,
    baseline: np.ndarray,
    *,
    seed: int,
    n_resamples: int = N_RESAMPLES,
) -> BootstrapResult:
    """Percentile 95% intervals of the two means and the paired difference.

    Each resample draws raters with replacement and, separately within each method, clips with
    replacement, so the intervals carry both the raters' and the clips' variation: the test
    should say something about the methods' clips in general, not only these 10 and these
    raters. A resample whose statistic is NaN (no usable ratings for it) is skipped and
    counted; when more than half the resamples are skipped, that interval is None.
    """
    rng = np.random.default_rng(seed)
    n_raters = matrix.shape[0]
    stats: dict[str, list[float]] = {"ours": [], "baseline": [], "difference": []}
    skipped: dict[str, int] = {"ours": 0, "baseline": 0, "difference": 0}
    for _ in range(n_resamples):
        rows = rng.integers(0, n_raters, size=n_raters)
        o = ours[rng.integers(0, len(ours), size=len(ours))]
        b = baseline[rng.integers(0, len(baseline), size=len(baseline))]
        sample = matrix[rows]
        for name, value in (
            ("ours", method_mean(sample, o)),
            ("baseline", method_mean(sample, b)),
            ("difference", paired_difference(sample, o, b)),
        ):
            if math.isnan(value):
                skipped[name] += 1
            else:
                stats[name].append(value)
    out: dict[str, tuple[float, float] | None] = {}
    for name, values in stats.items():
        if values and skipped[name] * 2 <= n_resamples:
            low, high = np.percentile(values, [2.5, 97.5])
            out[name] = (float(low), float(high))
        else:
            out[name] = None
    return {
        "ours": out["ours"],
        "baseline": out["baseline"],
        "difference": out["difference"],
        "dropped_resamples": skipped["difference"],
    }


def _r(value: float | None, digits: int = 4) -> float | None:
    return None if value is None or math.isnan(value) else round(value, digits)


def _ci(bounds: tuple[float, float] | None) -> list[float | None] | None:
    return None if bounds is None else [_r(bounds[0]), _r(bounds[1])]


def rating_verdict(
    n_paired_raters: int, ci: Sequence[float | None] | None, *, min_raters: int = MIN_RATERS
) -> dict[str, Any]:
    """The decision rule set before rating (experiments/exp-011-taste-test/config.yaml).

    ``ours rated higher`` when at least `min_raters` raters rated both methods' clips and the
    95% interval of the paired difference lies above 0; ``baseline rated higher`` when it
    lies below 0; else ``no clear difference``, or ``too few raters``.
    """
    if n_paired_raters < min_raters:
        result = "too few raters"
    elif ci is None or ci[0] is None or ci[1] is None:
        result = "no clear difference"
    elif ci[0] > 0:
        result = "ours rated higher"
    elif ci[1] < 0:
        result = "baseline rated higher"
    else:
        result = "no clear difference"
    return {
        "result": result,
        "rule": f"95% two-way bootstrap interval of the paired difference above (below) 0 with "
        f"at least {min_raters} raters rating both methods",
    }


def summarize_ratings(
    key: Mapping[str, Any],
    sheets: Sequence[RatingSheet],
    *,
    seed: int,
    n_resamples: int = N_RESAMPLES,
    min_raters: int = MIN_RATERS,
) -> dict[str, Any]:
    """Every number of the results: means, intervals, the paired difference and checks."""
    matrix, _, methods = rating_matrix(key, sheets)
    cols = {m: np.array([i for i, x in enumerate(methods) if x == m], dtype=int) for m in METHODS}
    if not all(len(c) for c in cols.values()):
        raise TasteTestError("the key needs clips of both methods")
    rated = ~np.isnan(matrix)
    boot = two_way_bootstrap(
        matrix, cols["ours"], cols["baseline"], seed=seed, n_resamples=n_resamples
    )
    per_method: dict[str, Any] = {}
    for m in METHODS:
        c = cols[m]
        per_method[m] = {
            "n_clips": len(c),
            "n_ratings": int(rated[:, c].sum()),
            "n_raters": int(rated[:, c].any(axis=1).sum()),
            "mean": _r(method_mean(matrix, c)),
            "ci95_two_way_bootstrap": _ci(boot[m]),
            "distribution": {str(s): int((matrix[:, c] == s).sum()) for s in range(1, 6)},
        }
    per_rater = _nanmean(matrix[:, cols["ours"]], axis=1) - _nanmean(
        matrix[:, cols["baseline"]], axis=1
    )
    paired = per_rater[~np.isnan(per_rater)]
    difference = _r(paired_difference(matrix, cols["ours"], cols["baseline"]))
    ci = _ci(boot["difference"])
    n_ratings = int(rated.sum())
    answers = [a for s in sheets for a in s.answers if a.rating is not None]
    # Position effect: are clips seen later rated differently (fatigue)? Halves of each
    # rater's own order; a diagnostic only.
    early: list[int] = []
    late: list[int] = []
    for s in sheets:
        positioned = [a for a in s.answers if a.rating is not None and a.position is not None]
        if not positioned:
            continue
        cut = len(key["clips"]) / 2
        for a in positioned:
            assert a.rating is not None
            assert a.position is not None
            (early if a.position <= cut else late).append(a.rating)
    return {
        "n_raters": len(sheets),
        "n_raters_rated_both": len(paired),
        "n_ratings": n_ratings,
        "n_clips": matrix.shape[1],
        "share_cells_rated": _r(n_ratings / matrix.size if matrix.size else None),
        "n_rated_without_playing": sum(not a.played for a in answers),
        "n_comments": sum(bool(a.comment) for s in sheets for a in s.answers),
        "methods": per_method,
        "paired_difference": {
            "definition": "mean over raters of (mean rating of ours' clips - of the baseline's)",
            "mean": difference,
            "ci95_two_way_bootstrap": ci,
            "raters_higher_for_ours": int((paired > 0).sum()),
            "raters_higher_for_baseline": int((paired < 0).sum()),
            "raters_even": int((paired == 0).sum()),
        },
        "position_effect": {
            "mean_first_half": _r(sum(early) / len(early) if early else None),
            "mean_second_half": _r(sum(late) / len(late) if late else None),
            "n_first_half": len(early),
            "n_second_half": len(late),
        },
        "verdict": rating_verdict(len(paired), ci, min_raters=min_raters),
        "bootstrap": {
            "seed": seed,
            "n_resamples": n_resamples,
            "resamples": "raters and clips",
            "dropped_resamples": boot["dropped_resamples"],
        },
    }


def _fmt(value: float | None) -> str:
    return "—" if value is None else f"{value:.2f}"


def _fmt_ci(bounds: Sequence[float | None] | None) -> str:
    return "—" if bounds is None else f"{_fmt(bounds[0])} to {_fmt(bounds[1])}"


def rating_markdown(summary: Mapping[str, Any]) -> str:
    """The results as Markdown, for the experiment README."""
    m, d = summary["methods"], summary["paired_difference"]
    lines = [
        f"# Rating test {summary['test_id']}",
        "",
        f"{summary['n_raters']} raters ({summary['n_raters_rated_both']} rated both methods), "
        f"{summary['n_ratings']} ratings of {summary['n_clips']} clips, bootstrap seed "
        f"{summary['bootstrap']['seed']} ({summary['bootstrap']['n_resamples']} resamples of "
        f"raters and clips), scored at `{summary['git_sha']}`.",
        "",
    ]
    dropped = summary["bootstrap"].get("dropped_resamples", 0)
    if dropped:
        lines += [
            f"{dropped} of {summary['bootstrap']['n_resamples']} resamples had no usable votes "
            "and were skipped.",
            "",
        ]
    lines += [
        "| Method | Scorer | Clips | Ratings | Mean rating (95% CI) |",
        "|---|---|---|---|---|",
    ]
    for role in METHODS:
        r = m[role]
        lines.append(
            f"| {role} | {', '.join(summary['scorers'][role])} | {r['n_clips']} | "
            f"{r['n_ratings']} | {_fmt(r['mean'])} ({_fmt_ci(r['ci95_two_way_bootstrap'])}) |"
        )
    lines += [
        "",
        f"Paired difference (ours - baseline, per rater): **{_fmt(d['mean'])}** "
        f"(95% CI {_fmt_ci(d['ci95_two_way_bootstrap'])}); {d['raters_higher_for_ours']} raters "
        f"rated ours higher, {d['raters_higher_for_baseline']} the baseline, {d['raters_even']} "
        f"even. Verdict: **{summary['verdict']['result']}** ({summary['verdict']['rule']}).",
        "",
        f"Ratings given without playing the clip: {summary['n_rated_without_playing']}. "
        f"Mean rating in the first / second half of each rater's order: "
        f"{_fmt(summary['position_effect']['mean_first_half'])} / "
        f"{_fmt(summary['position_effect']['mean_second_half'])}.",
        "",
    ]
    return "\n".join(lines)


@dataclass(frozen=True, slots=True)
class AnalyzedRatings:
    """What `analyze_ratings` wrote."""

    summary: dict[str, Any]
    summary_path: Path
    markdown_path: Path
    ratings_path: Path
    comments_path: Path | None
    replaced: list[tuple[Path, Path]]


def analyze_ratings(
    key_path: Path,
    answer_paths: Sequence[Path],
    out_dir: Path,
    *,
    seed: int = 0,
    n_resamples: int = N_RESAMPLES,
    min_raters: int = MIN_RATERS,
    comments_path: Path | None = None,
    git_sha: str = "unknown",
) -> AnalyzedRatings:
    """Analyze the answers and write ``summary.json``, ``summary.md`` and ``ratings.csv``.

    ``ratings.csv`` has one row per rating (``rater_N``, clip, method, rating, played,
    position) and no codes or comments, so the README's numbers can be recomputed from it.
    Comments go to `comments_path` only (default ``comments.md`` next to the key, in the
    git-ignored artifacts), which is removed when a rerun has none.

    Raises:
        TasteTestError: A bad key or answer file, or no ratings at all (results are never
            made up).
    """
    key = load_rating_key(key_path)
    sheets, replaced = load_rating_sheets(answer_paths, key["test_id"])
    matrix, clip_ids, methods = rating_matrix(key, sheets)
    if not (~np.isnan(matrix)).any():
        raise TasteTestError("the answer files hold no ratings")
    scorers = {m: sorted({c["scorer"] for c in key["clips"] if c["method"] == m}) for m in METHODS}
    summary = {
        "format": SUMMARY_FORMAT,
        "test_id": key["test_id"],
        "key_sha256": hashlib.sha256(key_path.read_bytes()).hexdigest(),
        "built_at_git_sha": key.get("git_sha"),
        "git_sha": git_sha,
        "scorers": scorers,
        "build": {
            k: key.get(k)
            for k in (
                "seed",
                "n_per_method",
                "max_rank",
                "shared_iou",
                "layout",
                "captions",
                "settings_hash",
                "profanity_check",
            )
        },
        "n_vods": len(key["sources"]),
        "n_shared_left_out": len(key["shared"]),
        "n_skipped": len(key["skipped"]),
        "n_answer_files_replaced": len(replaced),
        **summarize_ratings(key, sheets, seed=seed, n_resamples=n_resamples, min_raters=min_raters),
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    summary_path = out_dir / "summary.json"
    summary_path.write_bytes((json.dumps(summary, indent=2) + "\n").encode("utf-8"))
    markdown_path = out_dir / "summary.md"
    markdown_path.write_bytes(rating_markdown(summary).encode("utf-8"))
    ratings_path = out_dir / "ratings.csv"
    column = {cid: i for i, cid in enumerate(clip_ids)}
    with ratings_path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(["rater", "clip_id", "method", "rating", "played", "position"])
        for number, sheet in enumerate(sheets, start=1):
            for a in sorted(sheet.answers, key=lambda x: column.get(x.clip_id, 0)):
                if a.rating is None:
                    continue
                writer.writerow(
                    [
                        f"rater_{number}",
                        a.clip_id,
                        methods[column[a.clip_id]],
                        a.rating,
                        str(a.played).lower(),
                        "" if a.position is None else a.position,
                    ]
                )
    target = comments_path or key_path.parent / "comments.md"
    written: Path | None = None
    comments = [
        (number, a) for number, s in enumerate(sheets, start=1) for a in s.answers if a.comment
    ]
    if comments:
        body = ["# Rater comments (private: keep out of git)", ""]
        body += [
            f"- rater_{n}, {a.clip_id} ({methods[column[a.clip_id]]}, rating "
            f"{a.rating if a.rating is not None else '—'}): {a.comment}"
            for n, a in comments
        ]
        target.write_bytes(("\n".join(body) + "\n").encode("utf-8"))
        written = target
    else:
        target.unlink(missing_ok=True)
    return AnalyzedRatings(summary, summary_path, markdown_path, ratings_path, written, replaced)
