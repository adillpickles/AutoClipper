r"""Export finished analyses into the static sample set the web app's sample mode serves (#347).

It never writes to the library it reads. It copies what the chosen jobs need (their library
records, result JSON, finished renders, caption caches, chat and audio tables, and the VOD
segments their previews cut from) into a disposable sandbox, runs the backend in this process
against that copy, and reads the API contract's own shapes from it, so the web app reads the
sample like a server's answers. The source library database is copied with plain file reads (never
opened in place by SQLite); the source folders are only read and copied from. Only renders that
already exist are packaged: a clip without a finished, current, captioned render is left out,
never rendered.

The set it writes:

    index.json                  {"format": 2, "generated_at", "jobs": [JobSummary, ...],
                                 "curation": {"<job_id>": SampleCuration}}
    jobs/<job_id>.json          {"job": Job, "result": AnalysisResult, "curation": ...,
                                 "candidates": {"<candidate_id>": {"media", "framing",
                                                "timeline", "captions", "export",
                                                "poster_url"}}}
    media/<job_id>/<id>.mp4     the 9:16 clip, re-encoded for the web
    media/<job_id>/<id>-poster.jpg      the clip's poster frame (`write_poster`)
    media/<job_id>/<id>-source.mp4      the 16:9 video around the moment (editor, timeline)
    media/<job_id>/<id>-filmstrip.jpg   the editor timeline's frames
    media/<job_id>/thumbnail.jpg, avatar.<ext>

Media URLs in the JSON are relative to the folder (``media/...``); the web app resolves them
against where it serves the set (``/sample`` by default). The kept clips keep their order, score
and grades and are numbered 1..N (a clip left out leaves no gap); ``curation`` counts how many of
the job's top clips the sample leaves out and why ("language" for the captions screen), for the
export report only (the app shows no label), and names the clip the guided tour opens.

What is published is an explicit allowlist projection (`public_job`, `public_summary`,
`public_result`, `public_entry`): no local paths, no free-form error or warning text beyond the
reviewed warning summaries, no chat text or usernames (the result's activity is counts; the
captions are the streamer's own words), and `assert_public` refuses a set that still has a path
or a server URL in it.

Captions are screened twice: the transcript of the exact render packaged (the caption
response must name that render's ID) and a fresh transcription of the final web-encoded MP4.
A blocked word in either drops the clip. Every clip's full transcripts go to the review log
(``--review-log``, never inside the set), for a person to read before publishing.

A rerun builds the new set in a staging folder beside ``--out`` and replaces the old set only
after every job passed (enough clips kept, every file the JSON names present, the public
check); a failed run leaves the old set as it was.

Usage::

    uv run python scripts/export_sample.py \
        --source-artifacts /path/to/temp-v2/artifacts \
        --source-data /path/to/temp-v2/data \
        --job <KAI_JOB_ID> --job <CASEOH_JOB_ID> \
        --tour <KAI_JOB_ID>:c001 \
        --out web/public/sample --review-dir artifacts/sample/review

    # After inspecting every contact-sheet page and approving in caption-review.json:
    uv run python scripts/export_sample.py --pack-only \
        --out web/public/sample --zip artifacts/sample/sample-data-v2.zip \
        --approve-captions artifacts/sample/review/caption-review.json

(``--drop job_id:candidate_id`` leaves out a clip the screen didn't catch.)
"""

from __future__ import annotations

import bisect
import hashlib
import json
import math
import os
import re
import secrets
import shutil
import sqlite3
import tempfile
import time
import zipfile
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Final, Never

import httpx
import typer

from autoclipper.ffmpeg import ffmpeg_command, ffprobe_command, run_command
from autoclipper.fsutil import replace_with_retry

if TYPE_CHECKING:
    from fastapi.testclient import TestClient

    from autoclipper.api.store import StoredRenderRecord
    from autoclipper.export.captions import Transcriber
    from autoclipper.ingest.media import VideoSegment

app = typer.Typer(add_completion=False, help="Export analyses into the web app's sample set.")

REPO_ROOT: Final = Path(__file__).resolve().parents[1]
SAMPLE_FORMAT: Final = 2
API_PREFIX: Final = "/api/v1"
OUT_MARKER: Final = ".autoclipper-sample-out"
REVIEW_MARKER: Final = ".autoclipper-sample-review"
# Seconds of video kept around a moment for the editor and the timeline: enough to trim a
# little either way, small enough to keep the download light.
SOURCE_PAD_S: Final = 4.0
POLL_S: Final = 1.0
POLL_TIMEOUT_S: Final = 900.0
# The tour opens a clip with at least this many caption lines, unless `--tour` names one.
TOUR_MIN_LINES: Final = 4

# Web encodes (H.264 + AAC, faststart). The clip is 720x1280 and the source video around the
# moment (the editor's canvas and the timeline) 1280x720, both near 3 Mbit/s: quality-capped
# (CRF) with a peak cap, so busy gameplay stays sharp and quiet scenes stay small. `--clip-bitrate`
# and `--source-bitrate` / `--source-height` change them; a 45 s clip is about 15-20 MB.
DEFAULT_CLIP_BITRATE: Final = "3M"
DEFAULT_SOURCE_BITRATE: Final = "3M"
DEFAULT_SOURCE_HEIGHT: Final = 720
_BITRATE: Final = re.compile(r"^(\d+(?:\.\d+)?)([kM])$")


def _bitrate_kbps(bitrate: str) -> int:
    """`"3M"` or `"2500k"` in kbit/s; ValueError for anything else."""
    match = _BITRATE.match(bitrate.strip())
    if match is None:
        raise ValueError(f"bitrate {bitrate!r} isn't like 3M or 2500k")
    value = float(match.group(1)) * (1000 if match.group(2) == "M" else 1)
    if not 100 <= value <= 20_000:
        raise ValueError(f"bitrate {bitrate!r} is outside 100k-20M")
    return round(value)


def clip_encode(bitrate: str = DEFAULT_CLIP_BITRATE) -> tuple[str, ...]:
    """FFmpeg output options for a shipped 9:16 clip, peaking near `bitrate`."""
    kbps = _bitrate_kbps(bitrate)
    return (
        "-vf", "scale=720:1280:flags=lanczos", "-r", "30",
        "-c:v", "libx264", "-preset", "slow", "-crf", "21",
        "-maxrate", f"{kbps}k", "-bufsize", f"{kbps * 2}k", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart",
    )  # fmt: skip


def source_encode(
    height: int = DEFAULT_SOURCE_HEIGHT, bitrate: str = DEFAULT_SOURCE_BITRATE
) -> tuple[str, ...]:
    """FFmpeg output options for the 16:9 video around a moment, `height` px tall."""
    if height not in (360, 480, 540, 720, 1080):
        raise ValueError(f"source height {height} isn't one of 360, 480, 540, 720, 1080")
    kbps = _bitrate_kbps(bitrate)
    return (
        "-vf", f"scale=-2:{height}:flags=lanczos", "-r", "30", "-g", "30",
        "-c:v", "libx264", "-preset", "slow", "-crf", "22",
        "-maxrate", f"{kbps}k", "-bufsize", f"{kbps * 2}k", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-ac", "1",
        "-movflags", "+faststart",
    )  # fmt: skip


CLIP_ENCODE: Final = clip_encode()
SOURCE_ENCODE: Final = source_encode()

# Captions screen: slurs and heavy profanity a public sample shouldn't burn in, as whole words
# (`\w*` where every form of the word counts), matched case-insensitively. A match drops the
# clip; review the rest by hand (the review log has every clip's full transcripts).
BLOCKED_WORDS: Final = (
    r"f+u+c+k\w*", r"motherf\w*", r"sh[i1]t\w*", r"bitch\w*", r"cunt\w*", r"cocks?",
    r"dicks?", r"puss(?:y|ies)", r"whores?", r"sluts?", r"cucks?", r"nigg\w*", r"f[a@]gs?",
    r"faggot\w*", r"retard(?:s|ed)?", r"trann(?:y|ies)", r"spics?", r"chinks?", r"kikes?",
    r"wetbacks?",
)  # fmt: skip
_BLOCKED: Final = re.compile(r"\b(?:" + "|".join(BLOCKED_WORDS) + r")\b", re.IGNORECASE)

# The analysis warnings the sample may show (§ 3.5), by code, always emitted with these reviewed
# summaries (never free-form server text). Other codes are dropped.
PUBLIC_WARNINGS: Final[Mapping[str, str]] = {
    "audio_missing": "The stream's audio wasn't available, so moments were ranked on chat.",
    "audio_partly_muted": "Twitch muted part of the stream's audio, so audio signals are "
    "unavailable there.",
    "audio_partly_silent": "Part of the stream's audio is silent, so audio signals are "
    "unreliable there.",
    "chat_missing": "The stream's chat replay wasn't available, so moments were ranked on audio.",
    "chat_partly_missing": "Part of the stream's chat replay was missing.",
    "viewer_clips_missing": "Viewer clips weren't available when this stream was analyzed.",
    "viewer_clips_incomplete": "Only part of this stream's viewer clips could be fetched.",
}
PUBLIC_WARNING_REASONS: Final = frozenset({"download_failed", "no_replay"})
# A string anywhere in the published JSON that looks like a local path or a server address.
_LOCAL_PATH: Final = re.compile(
    r"^(?:[A-Za-z]:[\\/]|\\\\|/(?!/)|~[\\/])|\\|(?:127\.0\.0\.1|localhost)(?::\d+)?|/api/v1/"
)


def flagged_words(text: str) -> list[str]:
    """The words of `text` the captions screen blocks, lower-cased, in order of appearance."""
    return [match.group(0).lower() for match in _BLOCKED.finditer(text)]


def caption_text(captions: Mapping[str, Any]) -> str:
    """A `ClipCaptions` response's words as one line."""
    return " ".join(str(line.get("text", "")) for line in captions.get("lines") or [])


def parse_pairs(values: Iterable[str], option: str) -> set[tuple[str, str]]:
    """``job_id:candidate_id`` pairs from a repeated option."""
    pairs: set[tuple[str, str]] = set()
    for value in values:
        job_id, sep, candidate_id = value.partition(":")
        if not sep or not job_id or not candidate_id:
            raise typer.BadParameter(f"{option} takes job_id:candidate_id, got {value!r}")
        pairs.add((job_id, candidate_id))
    return pairs


def parse_drops(values: Iterable[str]) -> set[tuple[str, str]]:
    """``job_id:candidate_id`` pairs from ``--drop``."""
    return parse_pairs(values, "--drop")


def source_span(
    candidate: Mapping[str, Any], preview: Mapping[str, Any], pad_s: float = SOURCE_PAD_S
) -> tuple[float, float]:
    """The VOD-time span of video kept around a candidate, inside what the preview covers."""
    media_start = float(preview["media_start_s"])
    media_end = float(preview["media_end_s"])
    start = max(media_start, float(candidate["start_s"]) - pad_s)
    end = min(media_end, float(candidate["end_s"]) + pad_s)
    if not start < end:
        raise ValueError(f"the preview doesn't cover candidate {candidate['candidate_id']}")
    return round(start, 3), round(end, 3)


def kept_candidates(result: Mapping[str, Any], keep: Sequence[str]) -> dict[str, Any]:
    """`result` with only the `keep` candidates in rank order, each with its score and grades."""
    wanted = set(keep)
    return {
        **result,
        "candidates": sorted(
            (c for c in result["candidates"] if c["candidate_id"] in wanted),
            key=lambda c: c["rank"],
        ),
    }


def validate_zip_target(
    zip_path: Path,
    *,
    out: Path,
    source_roots: Sequence[Path] = (),
    extra_forbidden: Sequence[tuple[Path, str]] = (),
) -> None:
    """Validate `--zip` before packing: must end with `.zip`, not exist, and not overlap roots."""
    if zip_path.suffix.lower() != ".zip":
        raise typer.BadParameter(f"--zip ({zip_path}) must end with .zip")
    if zip_path.exists() or zip_path.is_symlink():
        raise typer.BadParameter(
            f"--zip ({zip_path}) already exists; pass a new .zip path or remove it first"
        )
    refuse_overlap(zip_path, (out,), "--zip", label="the sample output folder")
    if source_roots:
        refuse_overlap(zip_path, source_roots, "--zip")
        refuse_overlap(out, source_roots, "--out")
    for root, label in extra_forbidden:
        refuse_overlap(zip_path, (root,), "--zip", label=label)


def _create_unique_partial(zip_path: Path, *, out: Path, source_roots: Sequence[Path]) -> Path:
    """Exclusively create a unique partial file beside `zip_path` (never overwrites any file)."""
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    for _ in range(32):
        candidate = zip_path.parent / f".{zip_path.name}.part-{os.getpid()}-{secrets.token_hex(6)}"
        refuse_overlap(candidate, (out,), "partial zip", label="the sample output folder")
        if source_roots:
            refuse_overlap(candidate, source_roots, "partial zip")
        try:
            fd = os.open(candidate, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            continue
        os.close(fd)
        return candidate
    raise RuntimeError(f"couldn't create a unique partial zip beside {zip_path}")


def write_zip(folder: Path, target: Path, *, source_roots: Sequence[Path] = ()) -> int:
    """Pack ONLY the structured manifest files in `folder` into a new `target` ZIP."""
    validate_zip_target(target, out=folder, source_roots=source_roots)
    manifest = build_sample_manifest(folder)
    partial = _create_unique_partial(target, out=folder, source_roots=source_roots)
    try:
        with zipfile.ZipFile(partial, "w") as archive:
            for name in manifest.files:
                path = folder / name
                method = zipfile.ZIP_DEFLATED if path.suffix == ".json" else zipfile.ZIP_STORED
                # A fixed timestamp, so the same set packs into the same bytes.
                info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                info.compress_type = method
                info.external_attr = 0o644 << 16
                archive.writestr(info, path.read_bytes())
        if target.exists() or target.is_symlink():
            raise RuntimeError(f"{target} appeared while writing the zip; refusing to overwrite")
        try:
            os.link(partial, target)
            partial.unlink()
        except FileExistsError:
            raise RuntimeError(
                f"{target} appeared while writing the zip; refusing to overwrite"
            ) from None
        except OSError:
            if target.exists() or target.is_symlink():
                raise RuntimeError(
                    f"{target} appeared while writing the zip; refusing to overwrite"
                ) from None
            partial.replace(target)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    return target.stat().st_size


# --- The public projection ----------------------------------------------------------------------

_JOB_FIELDS: Final = (
    "job_id", "video_id", "state", "created_at", "started_at", "updated_at", "finished_at",
    "automatic_renders",
)  # fmt: skip
_SUMMARY_FIELDS: Final = (
    "job_id", "video_id", "state", "title", "broadcaster_id", "broadcaster_display_name",
    "broadcaster_login", "duration_s", "created_at", "started_at", "updated_at", "finished_at",
    "result_available",
)  # fmt: skip
_OPTIONS_FIELDS: Final = (
    "range_start_s", "range_end_s", "clip_length", "clip_count", "outputs", "layout",
    "caption_style", "captions", "caption_options",
)  # fmt: skip
_VOD_FIELDS: Final = (
    "video_id", "title", "broadcaster_id", "broadcaster_display_name", "duration_s", "created_at",
)  # fmt: skip
_SCORER_FIELDS: Final = ("kind", "name", "run_id")
_CANDIDATE_FIELDS: Final = (
    "candidate_id", "rank", "score", "start_s", "end_s", "source", "n_viewer_clips",
    "top_signals", "title", "reason", "signal_details", "speech_features", "title_source",
    "signal_strength", "display_score", "grades",
)  # fmt: skip
_PREVIEW_FIELDS: Final = ("status", "kind", "url", "media_start_s", "media_end_s")
_EXPORT_AVAIL_FIELDS: Final = ("status", "min_start_s", "max_end_s", "max_duration_s", "layouts")
_FRAMING_FIELDS: Final = (
    "status", "source_width", "source_height", "facecam", "facecam_source", "face",
    "default_layout", "stacked_facecam_fraction", "parts", "facecam_remembered",
)  # fmt: skip
_TIMELINE_FIELDS: Final = ("status", "start_s", "end_s", "step_s", "waveform", "chat")
_FILMSTRIP_FIELDS: Final = (
    "status", "url", "frame_count", "frame_times_s", "tile_width", "tile_height",
)  # fmt: skip
_EXPORT_FIELDS: Final = (
    "export_id", "job_id", "candidate_id", "video_id", "start_s", "end_s", "layout", "captions",
    "state", "download_url", "filename", "effective_layout", "layout_note", "layout_note_kind",
    "crop", "facecam_crop", "caption_style", "caption_options", "parts", "facecam_remembered",
    "created_at", "started_at", "updated_at", "finished_at",
)  # fmt: skip
_KNOWN_LAYOUT_NOTE_KINDS: Final = frozenset(
    {"no_facecam", "full_camera", "facecam_part", "detection_failed"}
)
_WINDOW_SCORES_FIELDS: Final = (
    "start_s", "window_s", "stride_s", "scores", "smoothed", "smooth_windows", "min_gap_s",
    "rules_applied", "peak_indices", "kept_peak_indices",
)  # fmt: skip
# What each window score is made from (#360): the scores before the ranking rules, the rules'
# median and what each rule lowered, what viewer clips added, and the chat and loudness each
# window was scored from.
_WINDOW_SCORES_TRACE_FIELDS: Final = ("base_scores", "rules_median", "clip_points")
_RULE_ADJUSTMENT_FIELDS: Final = ("window_index", "flags", "factor")
_WINDOW_SIGNALS_FIELDS: Final = (
    "chat_rate", "chat_z", "chat_mean", "chat_std",
    "loudness", "loudness_z", "loudness_mean", "loudness_std",
)  # fmt: skip
_VIEWER_MOMENT_FIELDS: Final = ("start_s", "end_s", "n_clips")


def _pick(mapping: Mapping[str, Any], keys: Sequence[str]) -> dict[str, Any]:
    return {key: mapping[key] for key in keys if key in mapping}


def public_options(options: object) -> dict[str, Any] | None:
    """Allowlisted `JobOptions` (or None)."""
    if not isinstance(options, Mapping):
        return None
    out = _pick(options, _OPTIONS_FIELDS)
    outputs = out.get("outputs")
    if isinstance(outputs, Mapping):
        out["outputs"] = {
            "clips": bool(outputs.get("clips", True)),
            "highlights": bool(outputs.get("highlights", False)),
        }
    return out


def public_warnings(warnings: Iterable[Mapping[str, Any]]) -> list[dict[str, str]]:
    """The warnings the sample may show: known § 3.5 codes only, always with reviewed summaries."""
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for warning in warnings:
        code = warning.get("code")
        if not isinstance(code, str) or code not in PUBLIC_WARNINGS or code in seen:
            continue
        seen.add(code)
        item = {"code": code, "message": PUBLIC_WARNINGS[code]}
        reason = warning.get("reason")
        if isinstance(reason, str) and reason in PUBLIC_WARNING_REASONS:
            item["reason"] = reason
        out.append(item)
    return out


def public_job(job: Mapping[str, Any], warnings: list[dict[str, str]]) -> dict[str, Any]:
    """A finished `Job` allowlisted for public shipping (no path, error or private text)."""
    return {
        **{key: job.get(key) for key in _JOB_FIELDS},
        "options": public_options(job.get("options")),
        "video_path": None,
        "video_source": "download",
        "progress": None,
        "error": None,
        "queue_position": None,
        "warnings": warnings,
    }


def public_summary(
    summary: Mapping[str, Any],
    *,
    warning_count: int,
    renders: list[dict[str, Any]],
    thumbnail_url: str | None,
    profile_image_url: str | None,
) -> dict[str, Any]:
    """A `JobSummary` allowlisted for public shipping, over the packaged renders."""
    done = len(renders)
    return {
        **{key: summary.get(key) for key in _SUMMARY_FIELDS},
        "options": public_options(summary.get("options")),
        "video_path": None,
        "video_source": "download",
        "progress": None,
        "error": None,
        "queue_position": None,
        "thumbnail_url": thumbnail_url,
        "profile_image_url": profile_image_url,
        "candidate_count": done,
        "export_count": done,
        "missing_export_count": 0,
        "highlights_count": 0,
        "missing_highlights_count": 0,
        "exports": renders,
        "highlights": [],
        "warning_count": warning_count,
        "automatic_renders": {"total": done, "done": done, "failed": 0, "queuing": False},
    }


def public_result(
    result: Mapping[str, Any],
    keep: Sequence[str],
    warnings: list[dict[str, str]],
) -> dict[str, Any]:
    """An `AnalysisResult` allowlisted for public shipping.

    The kept clips keep their order, scores and grades and are numbered 1..N: a clip left out
    for language leaves no gap in the ranks.
    """
    wanted = set(keep)
    candidates = [
        {**_pick(c, _CANDIDATE_FIELDS), "rank": rank}
        for rank, c in enumerate(
            (
                c
                for c in sorted(result.get("candidates") or (), key=lambda item: item["rank"])
                if c["candidate_id"] in wanted
            ),
            start=1,
        )
    ]
    out: dict[str, Any] = {
        "schema_version": result.get("schema_version"),
        "generated_at": result.get("generated_at"),
        "vod": _pick(result["vod"], _VOD_FIELDS) if isinstance(result.get("vod"), Mapping) else {},
        "scorer": (
            _pick(result["scorer"], _SCORER_FIELDS)
            if isinstance(result.get("scorer"), Mapping)
            else {}
        ),
        "n_viewer_clips_total": result.get("n_viewer_clips_total"),
        "warnings": warnings,
        "candidates": candidates,
    }
    for optional in (
        "n_chat_messages",
        "n_windows",
        "display_score_is_model_rating",
        "clip_count",
    ):
        if optional in result and result[optional] is not None:
            out[optional] = result[optional]
    activity = result.get("activity")
    if isinstance(activity, Mapping):
        out["activity"] = _pick(activity, ("step_s", "chat", "loudness"))
    analysis_range = result.get("analysis_range")
    if isinstance(analysis_range, Mapping):
        out["analysis_range"] = _pick(analysis_range, ("start_s", "end_s"))
    # PR #360's per-window score trace and merged viewer moments: keep the full schema and
    # drop only candidate_peaks whose candidate didn't survive curation.
    window_scores = result.get("window_scores")
    if isinstance(window_scores, Mapping):
        projected_ws = _pick(window_scores, _WINDOW_SCORES_FIELDS)
        raw_peaks = window_scores.get("candidate_peaks")
        if isinstance(raw_peaks, list):
            projected_ws["candidate_peaks"] = [
                {
                    "candidate_id": cp["candidate_id"],
                    "window_index": cp["window_index"],
                }
                for cp in raw_peaks
                if isinstance(cp, Mapping)
                and cp.get("candidate_id") in wanted
                and "window_index" in cp
            ]
        for key in _WINDOW_SCORES_TRACE_FIELDS:
            if window_scores.get(key) is not None:
                projected_ws[key] = window_scores[key]
        adjustments = window_scores.get("rule_adjustments")
        if isinstance(adjustments, list):
            projected_ws["rule_adjustments"] = [
                _pick(a, _RULE_ADJUSTMENT_FIELDS) for a in adjustments if isinstance(a, Mapping)
            ]
        signals = window_scores.get("signals")
        if isinstance(signals, Mapping):
            projected_ws["signals"] = _pick(signals, _WINDOW_SIGNALS_FIELDS)
        out["window_scores"] = projected_ws
    viewer_moments = result.get("viewer_moments")
    if isinstance(viewer_moments, list):
        out["viewer_moments"] = [
            _pick(vm, _VIEWER_MOMENT_FIELDS) for vm in viewer_moments if isinstance(vm, Mapping)
        ]
    return out


def _public_captions(captions: Mapping[str, Any]) -> dict[str, Any]:
    lines = [
        {
            "text": str(line.get("text", "")),
            "start_s": line.get("start_s"),
            "end_s": line.get("end_s"),
            "words": [
                {
                    "text": str(word.get("text", "")),
                    "start_s": word.get("start_s"),
                    "end_s": word.get("end_s"),
                }
                for word in (line.get("words") or ())
                if isinstance(word, Mapping)
            ],
        }
        for line in (captions.get("lines") or ())
        if isinstance(line, Mapping)
    ]
    return {
        "status": captions.get("status"),
        "export_id": captions.get("export_id"),
        "start_s": captions.get("start_s"),
        "end_s": captions.get("end_s"),
        "lines": lines,
    }


def public_entry(entry: Mapping[str, Any]) -> dict[str, Any]:
    """A clip's media, framing, timeline, captions and export allowlisted for public shipping."""
    media = entry["media"]
    timeline = entry["timeline"]
    export = _pick(entry["export"], _EXPORT_FIELDS)
    # Keep only known, safe layout notes (clear free-form fallback messages).
    note_kind = export.get("layout_note_kind")
    if note_kind not in _KNOWN_LAYOUT_NOTE_KINDS:
        export["layout_note_kind"] = None
        export["layout_note"] = None
    return {
        "media": {
            "job_id": media.get("job_id"),
            "candidate_id": media.get("candidate_id"),
            "video_id": media.get("video_id"),
            "preview": {
                **_pick(media["preview"], _PREVIEW_FIELDS),
                "reason": None,
                "message": None,
            },
            "export": {
                **_pick(media["export"], _EXPORT_AVAIL_FIELDS),
                "reason": None,
                "message": None,
            },
        },
        "framing": {**_pick(entry["framing"], _FRAMING_FIELDS), "message": None},
        "timeline": {
            **_pick(timeline, _TIMELINE_FIELDS),
            "message": None,
            "filmstrip": _pick(timeline["filmstrip"], _FILMSTRIP_FIELDS),
        },
        "captions": _public_captions(entry["captions"]),
        "export": {**export, "error": None, "progress": None},
        "poster_url": entry.get("poster_url"),
    }


def assert_public(value: object, where: str = "$") -> None:
    """Raise ValueError when `value` holds a local path or a server address anywhere."""
    if isinstance(value, str):
        if _LOCAL_PATH.search(value):
            raise ValueError(f"{where} isn't public: {value!r}")
    elif isinstance(value, Mapping):
        for key, item in value.items():
            assert_public(item, f"{where}.{key}")
    elif isinstance(value, list | tuple):
        for n, item in enumerate(value):
            assert_public(item, f"{where}[{n}]")


# --- The sandbox: a disposable copy of what the jobs need --------------------------------------


@dataclass(frozen=True)
class Source:
    """The library to read: its artifacts and data folders (only ever read)."""

    artifacts: Path
    data: Path

    @property
    def library(self) -> Path:
        """The library database."""
        return self.artifacts / "library.db"


@dataclass
class Sandbox:
    """The copy the backend runs on: its own database, data and artifacts folders."""

    root: Path
    # Per job: the render packaged for each candidate.
    renders: dict[str, dict[str, str]] = field(default_factory=dict)
    # Per job: candidates left out before the export (no finished, current render).
    unrendered: dict[str, list[str]] = field(default_factory=dict)
    # Per render_id: exact clip-relative cues recorded by the renderer (absent for legacy renders).
    rendered_cues: dict[str, list[dict[str, Any]]] = field(default_factory=dict)

    @property
    def artifacts(self) -> Path:
        """The sandbox's artifacts folder (its library, results, renders and caches)."""
        return self.root / "artifacts"

    @property
    def data(self) -> Path:
        """The sandbox's data folder (chat and audio tables, VOD segments)."""
        return self.root / "data"


def paths_overlap(a: Path, b: Path) -> bool:
    """True when `a` and `b` are identical or either path lies inside the other."""
    ra, rb = a.resolve(), b.resolve()
    return ra == rb or ra.is_relative_to(rb) or rb.is_relative_to(ra)


def refuse_overlap(
    path: Path, roots: Iterable[Path], what: str, *, label: str = "the source library"
) -> None:
    """Raise typer.BadParameter when `path` overlaps any path in `roots` in either direction."""
    for root in roots:
        if paths_overlap(path, root):
            raise typer.BadParameter(f"{what} ({path}) overlaps {label} ({root})")


def _write_marker(folder: Path, marker: str) -> None:
    """Write the exporter ownership marker file inside `folder`."""
    folder.mkdir(parents=True, exist_ok=True)
    (folder / marker).write_text(marker + "\n", encoding="utf-8")


def _has_marker(folder: Path, marker: str) -> bool:
    """True when `folder` holds a verified exporter ownership marker."""
    marker_path = folder / marker
    if not marker_path.is_file():
        return False
    try:
        return marker_path.read_text(encoding="utf-8").strip() == marker
    except OSError:
        return False


def validate_owned_dir(
    path: Path,
    *,
    what: str,
    marker: str,
    forbidden_overlaps: Sequence[tuple[Path, str]] = (),
) -> None:
    """Require `path` to either not exist, be empty, or hold `marker` written by a prior run."""
    for root, label in forbidden_overlaps:
        refuse_overlap(path, (root,), what, label=label)
    if path.exists() and not path.is_dir():
        raise typer.BadParameter(f"{what} ({path}) exists and isn't a folder")
    resolved = path.resolve()
    protected = {
        resolved.parent if resolved == resolved.parent else Path(resolved.anchor),
        REPO_ROOT.resolve(),
        (REPO_ROOT / "web").resolve(),
        (REPO_ROOT / "web" / "public").resolve(),
    }
    if resolved in protected:
        raise typer.BadParameter(f"{what} ({path}) can't be a root or project folder")
    if path.is_dir() and any(path.iterdir()) and not _has_marker(path, marker):
        raise typer.BadParameter(
            f"{what} ({path}) isn't empty and has no {marker} marker (refusing to replace it)"
        )


def validate_out(out: Path, roots: Iterable[Path]) -> None:
    """Validate `--out` before doing any work or replacing anything."""
    validate_owned_dir(
        out,
        what="--out",
        marker=OUT_MARKER,
        forbidden_overlaps=[(root, "the source library") for root in roots],
    )


def validate_review_dir(review_dir: Path, roots: Iterable[Path], out: Path) -> None:
    """Validate `--review-dir` before doing any work or replacing anything."""
    validate_owned_dir(
        review_dir,
        what="--review-dir",
        marker=REVIEW_MARKER,
        forbidden_overlaps=[
            *((root, "the source library") for root in roots),
            (out, "the sample output folder"),
        ],
    )


def snapshot_library(source: Path, target: Path) -> None:
    """Copy the SQLite database `source` into `target` without ever opening `source` via SQLite.

    Copying `library.db` (and its `-wal` if present) with plain file reads avoids SQLite creating
    a `-shm` file or changing mtimes inside the source artifacts directory.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="autoclipper-db-copy-", dir=target.parent) as temp:
        copied = Path(temp) / source.name
        shutil.copy2(source, copied)
        wal = source.with_name(source.name + "-wal")
        if wal.is_file():
            shutil.copy2(wal, copied.with_name(copied.name + "-wal"))
        with (
            contextlib_closing(sqlite3.connect(copied)) as src,
            contextlib_closing(sqlite3.connect(target)) as dst,
        ):
            src.backup(dst)


@contextmanager
def contextlib_closing(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """`conn`, closed afterwards (sqlite3's own context manager only commits)."""
    try:
        yield conn
    finally:
        conn.close()


def _copy(source: Path, target: Path) -> Path:
    """Copy one file, keeping its modification time (caches are keyed on it)."""
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)
    return target


def _packaged_render(
    renders: Sequence[StoredRenderRecord], candidate_id: str
) -> StoredRenderRecord | None:
    """Choose the packaged render for `candidate_id`.

    Picks the newest current, finished, captioned export with a file on disk, preferring
    automatic renders (what the results page shows).
    """
    usable = [
        r
        for r in renders
        if r.kind == "export"
        and r.request is not None
        and r.request.candidate_id == candidate_id
        and r.state == "done"
        and r.captions
        and r.superseded_by is None
        and r.file is not None
        and r.file.is_file()
    ]
    if not usable:
        return None
    return max(usable, key=lambda r: (r.automatic, r.finished_at or r.updated_at))


def _read_rendered_cues(render: StoredRenderRecord) -> list[dict[str, Any]] | None:
    """Read the renderer-tied cue sidecar next to `render.file`, or None for a legacy render.

    Requires `<render_file>.captions.json` with `source == "rendered"`, matching `render_id`,
    and `mp4_sha256` equal to the exact bytes of `render.file`.
    """
    if render.file is None or not render.file.is_file():
        return None
    sidecar = render.file.with_suffix(".captions.json")
    if not sidecar.is_file():
        return None
    try:
        data = json.loads(sidecar.read_text(encoding="utf-8"))
        if (
            isinstance(data, Mapping)
            and data.get("version") == 1
            and data.get("source") == "rendered"
            and data.get("render_id") == render.render_id
            and data.get("mp4_sha256") == _file_sha256(render.file)
            and isinstance(data.get("lines"), list)
        ):
            return [
                {
                    "text": str(line.get("text", "")),
                    "start_s": float(line["start_s"]),
                    "end_s": float(line["end_s"]),
                }
                for line in data["lines"]
                if isinstance(line, Mapping)
            ]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return None


def build_sandbox(source: Source, job_ids: Sequence[str], root: Path, *, top: int) -> Sandbox:
    """Copy what `job_ids` need from `source` into `root` (see the module docstring).

    Only the jobs' records and each top candidate's packaged render go into the sandbox's
    library, with their files copied; the source database is opened read-only.
    """
    from autoclipper.analysis import AnalysisResult
    from autoclipper.api.store import JobStore
    from autoclipper.ingest.media import normalized_audio_path
    from autoclipper.ingest.vod import chat_path

    sandbox = Sandbox(root)
    snapshot = root / "snapshot.db"
    snapshot_library(source.library, snapshot)
    store = JobStore(snapshot)
    try:
        jobs, renders = store.load_all()
    finally:
        store.close()
    by_id = {job.job_id: job for job in jobs}
    target = JobStore(sandbox.artifacts / "library.db")
    try:
        for job_id in job_ids:
            job = by_id.get(job_id)
            if job is None:
                raise typer.BadParameter(f"{job_id} isn't in {source.library}")
            if job.state != "done" or job.result_path is None or not job.result_path.is_file():
                raise typer.BadParameter(f"{job_id} isn't a finished analysis with a result")
            result_copy = _copy(
                job.result_path, sandbox.artifacts / "analysis" / job.result_path.name
            )
            result = AnalysisResult.model_validate_json(result_copy.read_text(encoding="utf-8"))
            if job.upload_id:
                uploads_src = source.artifacts / "uploads"
                if uploads_src.is_dir():
                    for upload_file in sorted(uploads_src.glob(f"{job.upload_id}*")):
                        if upload_file.is_file():
                            _copy(upload_file, sandbox.artifacts / "uploads" / upload_file.name)
            # Settled and tracked, so the sandbox's backend queues no render of its own.
            target.upsert_job(
                replace(job, result_path=result_copy, renders_settled=True, renders_tracked=True)
            )
            own = [r for r in renders if r.job_id == job_id]
            chosen: dict[str, str] = {}
            missing: list[str] = []
            for candidate in sorted(result.candidates, key=lambda c: c.rank)[:top]:
                render = _packaged_render(own, candidate.candidate_id)
                if render is None:
                    missing.append(candidate.candidate_id)
                    continue
                assert render.file is not None
                file_copy = _copy(render.file, sandbox.artifacts / "exports" / render.file.name)
                cache = source.artifacts / "cache" / "captions" / f"{render.render_id}.json"
                if cache.is_file():
                    _copy(cache, sandbox.artifacts / "cache" / "captions" / cache.name)
                if (rendered := _read_rendered_cues(render)) is not None:
                    sandbox.rendered_cues[render.render_id] = rendered
                target.upsert_render(
                    replace(render, file=file_copy, copied_to=None, copy_held=False)
                )
                chosen[candidate.candidate_id] = render.render_id
            sandbox.renders[job_id] = chosen
            sandbox.unrendered[job_id] = missing
            video_id = job.video_id
            for path in (
                normalized_audio_path(source.data, video_id),
                chat_path(source.data, video_id),
            ):
                if path.is_file():
                    _copy(path, sandbox.data / path.relative_to(source.data))
    finally:
        target.close()
    for name in ("vods.parquet", "broadcasters.parquet"):
        table = source.data / "processed" / name
        if table.is_file():
            _copy(table, sandbox.data / "processed" / name)
    # Facecam memory (framing reads it) and the face detector's weights (so none downloads).
    for folder in (source.artifacts / "facecam", source.artifacts / "cache" / "models"):
        if folder.is_dir():
            shutil.copytree(
                folder, sandbox.artifacts / folder.relative_to(source.artifacts), dirs_exist_ok=True
            )
    snapshot.unlink(missing_ok=True)
    return sandbox


_SEGMENT_RE: Final = re.compile(r"^segment-(\d+)-(\d+)\.[^.]+$")


def segment_fetcher(
    source: Source, sandbox: Sandbox, *, allow_download: bool
) -> Callable[[str, float, float], VideoSegment]:
    """Build the sandbox backend's VOD segment fetcher.

    A segment the source already downloaded is copied into the sandbox and checked there; any
    other is downloaded into the sandbox only with `allow_download`, else the preview reports
    it unavailable.
    """
    from autoclipper.ffmpeg import probe
    from autoclipper.ingest.media import (
        DownloadNetworkError,
        VideoSegment,
        download_video_segment,
        raw_video_dir,
    )

    def fetch(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
        begin, end = round(begin_s), round(end_s)
        name = f"segment-{begin:g}-{end:g}"
        here = raw_video_dir(sandbox.data) / video_id
        there = raw_video_dir(source.data) / video_id
        if there.is_dir():
            for path in sorted(there.glob(f"{name}.*")):
                if path.name.count(".") == 1 and not (here / path.name).is_file():
                    _copy(path, here / path.name)
        if any(p.name.count(".") == 1 for p in here.glob(f"{name}.*")):
            return download_video_segment(video_id, begin_s=begin_s, end_s=end_s, output_dir=here)
        # Check if the source already holds a wider segment covering [begin, end].
        if there.is_dir():
            for path in sorted(there.iterdir()):
                if not path.is_file():
                    continue
                match = _SEGMENT_RE.match(path.name)
                if match is None:
                    continue
                seg_begin, seg_end = int(match.group(1)), int(match.group(2))
                if seg_begin <= begin and seg_end >= end:
                    copied = _copy(path, here / path.name)
                    info = probe(copied)
                    return VideoSegment(copied, float(seg_begin), seg_begin + info.duration_s)
        if not allow_download:
            raise DownloadNetworkError(
                video_id,
                f"{name} isn't downloaded in the source library "
                "(pass --allow-download to fetch it into the sandbox)",
            )
        return download_video_segment(video_id, begin_s=begin_s, end_s=end_s, output_dir=here)

    return fetch


@contextmanager
def sandbox_settings(sandbox: Sandbox) -> Iterator[None]:
    """Point AutoClipper's settings at the sandbox while it runs.

    Ensures no code path reading settings (facecam memory, caption caches, model weights)
    touches the source.
    """
    from autoclipper.config import get_settings

    names = {
        "AUTOCLIPPER_DATA_DIR": str(sandbox.data),
        "AUTOCLIPPER_ARTIFACTS_DIR": str(sandbox.artifacts),
        "AUTOCLIPPER_RECORD_RENDERED_CAPTIONS": "1",
    }
    saved = {name: os.environ.get(name) for name in names}
    os.environ.update(names)
    get_settings.cache_clear()
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        get_settings.cache_clear()


@contextmanager
def sandbox_api(
    source: Source,
    sandbox: Sandbox,
    *,
    allow_download: bool,
    transcriber: Transcriber | None = None,
) -> Iterator[TestClient]:
    """The backend over the sandbox, in this process: an in-process API client."""
    from fastapi.testclient import TestClient

    from autoclipper.api.app import create_app
    from autoclipper.api.service import MockService, ensure_sample_media
    from autoclipper.config import get_settings
    from autoclipper.export.reframe import load_channel_stacked_layouts
    from autoclipper.features.chat import load_lexicon

    def no_ingest() -> Never:
        raise RuntimeError("the sample export never analyzes")

    with sandbox_settings(sandbox):
        settings = get_settings()
        service = MockService(
            samples=ensure_sample_media(sandbox.artifacts / "mock-media"),
            output_dir=sandbox.artifacts,
            job_runner="pipeline",
            synchronous=True,
            data_dir=sandbox.data,
            artifacts_dir=sandbox.artifacts,
            lexicon=load_lexicon(REPO_ROOT / "configs" / "lexicon.yaml"),
            tools_for=no_ingest,
            segment_fetcher=segment_fetcher(source, sandbox, allow_download=allow_download),
            transcriber=transcriber,
            export_region=settings.export_region,
            export_facecam_region=settings.export_facecam_region,
            channel_layouts=load_channel_stacked_layouts(REPO_ROOT / "configs" / "channels.yaml"),
            record_rendered_captions=settings.record_rendered_captions,
            auto_export_top=0,
        )
        with TestClient(create_app(service, cors_origins=())) as client:
            yield client


# --- Reading the sandbox's API and writing the set ---------------------------------------------


@dataclass
class Api:
    """The few API calls the export needs (all reads)."""

    client: httpx.Client | TestClient
    sleep: Callable[[float], None] = time.sleep

    def get(self, path: str, params: Mapping[str, float] | None = None) -> dict[str, Any]:
        """`GET` an API path's JSON object."""
        response = self.client.get(API_PREFIX + path, params=dict(params or {}))
        response.raise_for_status()
        return response.json()

    def summary(self, job_id: str) -> dict[str, Any]:
        """A job's `JobSummary` (`POST /jobs/status`, a read)."""
        response = self.client.post(API_PREFIX + "/jobs/status", json={"job_ids": [job_id]})
        response.raise_for_status()
        (summary,) = response.json()
        return summary

    def until(
        self,
        path: str,
        ready: Callable[[dict[str, Any]], bool],
        params: Mapping[str, float] | None = None,
    ) -> dict[str, Any]:
        """Poll `path` until `ready` (§ 9.1) or `POLL_TIMEOUT_S` passes."""
        waited = 0.0
        while True:
            value = self.get(path, params)
            if ready(value):
                return value
            if waited >= POLL_TIMEOUT_S:
                raise RuntimeError(f"gave up waiting for {path}")
            self.sleep(POLL_S)
            waited += POLL_S

    def download(self, url: str, target: Path) -> None:
        """Save a root-relative URL the API answered with (a render, a preview, a sprite)."""
        target.parent.mkdir(parents=True, exist_ok=True)
        with self.client.stream("GET", url) as response:
            response.raise_for_status()
            with target.open("wb") as out:
                for chunk in response.iter_bytes():
                    out.write(chunk)


def _encode(source: Path, target: Path, encode: Sequence[str], *, span: tuple[float, float] | None,
            duration_s: float) -> None:  # fmt: skip
    target.parent.mkdir(parents=True, exist_ok=True)
    cut: list[str] = (
        [] if span is None else ["-ss", f"{span[0]:.3f}", "-t", f"{span[1] - span[0]:.3f}"]
    )
    command = ffmpeg_command(
        "-y", *cut, "-i", source, "-map", "0:v:0", "-map", "0:a:0?", *encode, "-f", "mp4", target
    )
    run_command(command, timeout_s=max(120.0, duration_s * 20))


# A clip's poster: the same rule as the web app's `web/src/lib/clip-poster.ts`, so a set's posters
# match what the app would grab itself. The first try is a little way in; while a frame is mostly
# dark (a cutscene, a fade), later ones inside the clip's first part are tried.
POSTER_WIDTH: Final = 540
_POSTER_LATER_TRIES_S: Final = (1.5, 3.0, 4.5, 6.5, 8.5, 10.5)
_POSTER_TRY_WITHIN: Final = 0.4
_DARK_LUMA: Final = 32
DARK_FRAME_SHARE: Final = 0.5
# Frames are judged at this size (raw RGB): plenty for a share of dark pixels.
_JUDGE_SIZE: Final = (90, 160)


def poster_tries(duration_s: float) -> list[float]:
    """The times a clip's poster is tried at, in order (`posterTries` in the web app)."""
    if not math.isfinite(duration_s) or duration_s <= 0:
        return [0.0]
    last = max(0.0, duration_s - 0.1)
    first = min(1.5, duration_s * 0.3, last)
    limit = min(last, first + duration_s * _POSTER_TRY_WITHIN)
    return [first, *(first + s for s in _POSTER_LATER_TRIES_S if first + s <= limit)]


def dark_share(rgb: bytes) -> float:
    """The share of pixels in raw RGB24 `rgb` that are near black (luma below 32)."""
    total = len(rgb) // 3
    if total == 0:
        return 0.0
    dark = sum(
        1
        for i in range(0, total * 3, 3)
        if 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2] < _DARK_LUMA
    )
    return dark / total


def pick_poster(shares: Sequence[float], tries: int) -> int | None:
    """The first try that isn't mostly dark, else the least dark (earliest of equals).

    `None` while a later try might still do better (`pickPoster` in the web app).
    """
    for n, share in enumerate(shares):
        if share <= DARK_FRAME_SHARE:
            return n
    if len(shares) < tries:
        return None
    return min(range(len(shares)), key=lambda n: (shares[n], n))


def write_poster(clip: Path, target: Path, duration_s: float, work: Path) -> float:
    """Write `clip`'s poster frame to `target` as a JPEG; return the time it was taken at.

    Frames are only read from the finished MP4: nothing is rendered or encoded again.
    """
    tries = poster_tries(duration_s)
    shares: list[float] = []
    raw = work / f"{target.stem}.rgb"
    picked: int | None = None
    try:
        while picked is None:
            at = tries[len(shares)]
            width, height = _JUDGE_SIZE
            run_command(
                ffmpeg_command(
                    "-y", "-ss", f"{at:.3f}", "-i", clip, "-frames:v", "1",
                    "-vf", f"scale={width}:{height},format=rgb24", "-f", "rawvideo", raw,
                ),
                timeout_s=60,
            )  # fmt: skip
            shares.append(dark_share(raw.read_bytes()))
            picked = pick_poster(shares, len(tries))
    finally:
        raw.unlink(missing_ok=True)
    at = tries[picked]
    target.parent.mkdir(parents=True, exist_ok=True)
    run_command(
        ffmpeg_command(
            "-y", "-ss", f"{at:.3f}", "-i", clip, "-frames:v", "1",
            "-vf", f"scale={POSTER_WIDTH}:-2", "-q:v", "4", target,
        ),
        timeout_s=60,
    )  # fmt: skip
    return at


def _fetch_image(client: httpx.Client, urls: Sequence[str], target: Path) -> bool:
    """Save the first of `urls` that answers with an image; False when none does."""
    for url in urls:
        try:
            response = client.get(url, timeout=30)
        except httpx.HTTPError:
            continue
        if response.status_code == 200 and response.headers.get("content-type", "").startswith(
            "image/"
        ):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(response.content)
            return True
    return False


def _relative(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


# Transcribes a finished MP4's audio: its text, for the second captions screen.
type Transcribe = Callable[[Path, float], str]


def whisper_transcriber() -> Transcribe:
    """Transcribe a final MP4 with the configured faster-whisper model (the captions extra)."""
    from autoclipper.config import get_settings
    from autoclipper.export.captions import caption_lines_for, transcriber_for
    from autoclipper.export.cut import Interval

    class _Never:
        def get_clip_words(self, start_s: float, end_s: float) -> None:
            del start_s, end_s

    def transcribe(path: Path, duration_s: float) -> str:
        transcriber = transcriber_for(get_settings().whisper_model)
        with tempfile.TemporaryDirectory(prefix="autoclipper-sample-asr-") as temp:
            lines = caption_lines_for(
                path,
                Interval(0.0, max(duration_s, 1.0)),
                transcriber,
                Path(temp),
                transcript_cache=_Never(),
            )
        return " ".join(line.text for line in lines)

    return transcribe


@dataclass
class Review:
    """The local review log: every clip's full transcripts and what happened to it."""

    lines: list[str] = field(default_factory=list)

    def add(self, line: str) -> None:
        """Log one line."""
        self.lines.append(line)

    def write(self, path: Path) -> None:
        """Write the log (outside the set; never published)."""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(self.lines) + "\n", encoding="utf-8")


def export_job(
    api: Api,
    job_id: str,
    out: Path,
    work: Path,
    *,
    renders: Mapping[str, str],
    unrendered: Sequence[str] = (),
    top: int,
    drops: set[tuple[str, str]],
    images: httpx.Client,
    report: Callable[[str], None],
    review: Review,
    transcribe: Transcribe | None,
    tour: str | None = None,
    clip_options: Sequence[str] = CLIP_ENCODE,
    source_options: Sequence[str] = SOURCE_ENCODE,
) -> tuple[dict[str, Any], list[dict[str, str]], dict[str, Any]]:
    """Write one job's JSON and media into `out`.

    `renders` names the render packaged for each candidate (`build_sandbox`); only those are
    read, never rendered. Returns the job's public summary, the clips dropped and its curation.
    """
    job = api.get(f"/jobs/{job_id}")
    if job["state"] != "done":
        raise RuntimeError(f"{job_id} isn't finished ({job['state']})")
    summary = api.summary(job_id)
    result = api.get(f"/jobs/{job_id}/result")
    media_dir = out / "media" / job_id
    dropped: list[dict[str, str]] = []
    entries: dict[str, dict[str, Any]] = {}
    lines_per_clip: dict[str, int] = {}

    def drop(cid: str, reason: str, note: str) -> None:
        dropped.append({"job_id": job_id, "candidate_id": cid, "reason": reason})
        report(f"  {cid}: dropped ({note})")
        review.add(f"  {cid}: DROPPED ({note})")

    review.add(f"== {job_id}  {summary.get('broadcaster_display_name')}: {summary.get('title')}")
    for candidate in sorted(result["candidates"], key=lambda c: c["rank"])[:top]:
        cid = candidate["candidate_id"]
        base = f"/jobs/{job_id}/candidates/{cid}"
        review.add(f"-- #{candidate['rank']} {cid} {candidate.get('title')!r}")
        if (job_id, cid) in drops:
            drop(cid, "dropped by hand", "--drop")
            continue
        render_id = renders.get(cid)
        if render_id is None:
            note = "no finished render" if cid in unrendered else "not packaged"
            drop(cid, "no render", note)
            continue
        export = api.get(f"/exports/{render_id}")
        if export["state"] != "done" or not export.get("download_url"):
            drop(cid, "no render", "its render isn't finished")
            continue
        captions = api.until(f"{base}/captions", lambda c: c["status"] in ("ready", "none"))
        if captions["status"] != "ready" or captions.get("export_id") != render_id:
            # Track unverifiable captions separately from confirmed language drops.
            drop(
                cid,
                "captions_unverified",
                f"unverified captions for {render_id} "
                f"(status={captions['status']}, export_id={captions.get('export_id')})",
            )
            continue
        text = caption_text(captions)
        review.add(f"   render {render_id} captions: {text or '(no words)'}")
        if flagged := flagged_words(text):
            drop(cid, "language", f"captions: {len(flagged)} blocked word(s)")
            continue
        media = api.until(f"{base}/media", lambda m: m["preview"]["status"] != "preparing")
        if media["preview"]["status"] != "available":
            drop(cid, "no preview", f"no preview: {media['preview'].get('reason')}")
            continue
        framing = api.until(f"{base}/framing", lambda f: f["status"] != "preparing")
        start_s, end_s = source_span(candidate, media["preview"])
        timeline = api.until(
            f"{base}/timeline",
            lambda t: t["filmstrip"]["status"] != "preparing",
            {"start_s": start_s, "end_s": end_s},
        )

        clip_path = media_dir / f"{cid}.mp4"
        source_path = media_dir / f"{cid}-source.mp4"
        raw_clip, raw_source = work / f"{job_id}-{cid}.mp4", work / f"{job_id}-{cid}-source.mp4"
        api.download(export["download_url"], raw_clip)
        api.download(media["preview"]["url"], raw_source)
        clip_s = float(export["end_s"]) - float(export["start_s"])
        _encode(raw_clip, clip_path, clip_options, span=None, duration_s=clip_s)
        offset = float(media["preview"]["media_start_s"])
        _encode(raw_source, source_path, source_options,
                span=(start_s - offset, end_s - offset), duration_s=end_s - start_s)  # fmt: skip
        raw_clip.unlink(missing_ok=True)
        raw_source.unlink(missing_ok=True)
        if transcribe is not None:
            heard = transcribe(clip_path, clip_s)
            review.add(f"   final MP4 transcript: {heard or '(no words)'}")
            if flagged := flagged_words(heard):
                for path in (clip_path, source_path):
                    path.unlink(missing_ok=True)
                drop(cid, "language", f"final MP4: {len(flagged)} blocked word(s)")
                continue

        poster_path = media_dir / f"{cid}-poster.jpg"
        poster_at = write_poster(clip_path, poster_path, clip_s, work)
        filmstrip = timeline["filmstrip"]
        if filmstrip["status"] == "ready" and filmstrip.get("url"):
            strip_path = media_dir / f"{cid}-filmstrip.jpg"
            api.download(filmstrip["url"], strip_path)
            filmstrip = {**filmstrip, "url": _relative(strip_path, out)}
        entries[cid] = public_entry(
            {
                "poster_url": _relative(poster_path, out),
                "media": {
                    **media,
                    "preview": {
                        **media["preview"],
                        "url": _relative(source_path, out),
                        "media_start_s": start_s,
                        "media_end_s": end_s,
                    },
                    "export": {**media["export"], "min_start_s": start_s, "max_end_s": end_s},
                },
                "framing": framing,
                "timeline": {**timeline, "filmstrip": filmstrip},
                "captions": captions,
                "export": {**export, "download_url": _relative(clip_path, out)},
            }
        )
        lines_per_clip[cid] = len(captions.get("lines") or [])
        report(
            f"  {cid}: kept (#{candidate['rank']}, {lines_per_clip[cid]} caption lines, "
            f"poster at {poster_at:.1f}s): "
            f"{text or '(no words)'}"
        )
        review.add("   KEPT")

    keep = list(entries)
    warnings = public_warnings([*(result.get("warnings") or ()), *(job.get("warnings") or ())])
    result = public_result(result, keep, warnings)
    thumb = media_dir / "thumbnail.jpg"
    thumb_url = summary.get("thumbnail_url")
    thumb_urls = [] if not thumb_url else [thumb_url.replace("-320x180.", "-1280x720."), thumb_url]
    if not _fetch_image(images, thumb_urls, thumb) and keep:
        # No Twitch thumbnail (an expired VOD): a frame of the first moment stands in.
        first = media_dir / f"{keep[0]}-source.mp4"
        run_command(
            ffmpeg_command("-y", "-ss", "2", "-i", first, "-frames:v", "1", "-q:v", "3", thumb),
            timeout_s=60,
        )
    avatar_url = summary.get("profile_image_url")
    avatar: str | None = None
    if avatar_url:
        raw_suffix = Path(httpx.URL(avatar_url).path).suffix.lower()
        suffix = raw_suffix if raw_suffix in _IMAGE_SUFFIXES else ".png"
        avatar_path = media_dir / f"avatar{suffix}"
        if _fetch_image(images, [avatar_url], avatar_path):
            avatar = _relative(avatar_path, out)

    rendered = [
        {
            "render_id": entries[cid]["export"]["export_id"],
            "kind": "export",
            "candidate_id": cid,
            "state": "done",
            "file_available": True,
            "download_url": entries[cid]["export"]["download_url"],
            "duration_s": round(
                float(entries[cid]["export"]["end_s"]) - float(entries[cid]["export"]["start_s"]),
                3,
            ),
            "created_at": entries[cid]["export"]["created_at"],
            "finished_at": entries[cid]["export"]["finished_at"],
            "automatic": True,
        }
        for cid in keep
    ]
    public = public_summary(
        summary,
        warning_count=len(warnings),
        renders=rendered,
        thumbnail_url=_relative(thumb, out) if thumb.is_file() else None,
        profile_image_url=avatar,
    )
    job_public = public_job(job, warnings)
    job_public["automatic_renders"] = public["automatic_renders"]
    curation = {
        "top": top,
        "hidden": len(dropped),
        "hidden_for_language": sum(1 for d in dropped if d["reason"] == "language"),
        "hidden_unverified_captions": sum(
            1 for d in dropped if d["reason"] == "captions_unverified"
        ),
        "tour_candidate_id": tour_clip(keep, lines_per_clip, tour),
    }
    doc = {"job": job_public, "result": result, "curation": curation, "candidates": entries}
    assert_public(doc, job_id)
    assert_public(public, f"{job_id} summary")
    path = out / "jobs" / f"{job_id}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return public, dropped, curation


def tour_clip(keep: Sequence[str], lines: Mapping[str, int], wanted: str | None) -> str | None:
    """Choose the clip the guided tour opens.

    Uses `wanted` when kept, else the best-ranked clip with at least `TOUR_MIN_LINES` caption
    lines, else the best-ranked kept clip.
    """
    if wanted is not None:
        if wanted not in keep:
            raise RuntimeError(f"--tour names {wanted}, which the sample doesn't keep")
        return wanted
    spoken = [cid for cid in keep if lines.get(cid, 0) >= TOUR_MIN_LINES]
    return (spoken or list(keep) or [None])[0]


_IMAGE_SUFFIXES: Final = frozenset({".jpg", ".jpeg", ".png", ".webp"})
_VIDEO_SUFFIXES: Final = frozenset({".mp4"})


@dataclass(frozen=True)
class PackagedExport:
    """One validated candidate export present in a sample set."""

    job_id: str
    candidate_id: str
    rank: int
    export_id: str
    captions_burned: bool
    start_s: float
    end_s: float
    clip_rel: str
    captions: Mapping[str, Any]


@dataclass(frozen=True)
class SampleManifest:
    """The explicit allowlisted files and validated exports in a sample folder."""

    files: tuple[str, ...]
    exports: tuple[PackagedExport, ...]


def _index_jobs(folder: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Load `folder/index.json` and return `(index, job_summaries)` with unique safe `job_id`s."""
    index_path = folder / "index.json"
    if not index_path.is_file():
        raise RuntimeError(f"{folder} has no index.json")
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"index.json isn't valid JSON: {exc}") from None
    jobs = index.get("jobs") if isinstance(index, Mapping) else None
    if not isinstance(jobs, list) or not jobs:
        raise RuntimeError("index.json lists no sample jobs")
    summaries: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in jobs:
        jid = item.get("job_id") if isinstance(item, Mapping) else None
        if not isinstance(jid, str) or not jid or "/" in jid or "\\" in jid or ".." in jid:
            raise RuntimeError(f"invalid job_id in index.json: {jid!r}")
        if jid in seen_ids:
            raise RuntimeError(f"duplicate job_id in index.json: {jid!r}")
        seen_ids.add(jid)
        summaries.append(dict(item))
    return dict(index), summaries


def _validate_media_ref(
    folder: Path,
    root_resolved: Path,
    value: object,
    *,
    where: str,
    allowed_suffixes: frozenset[str],
) -> str:
    """Validate one structured `media/...` reference and confirm its non-empty file on disk."""
    if not isinstance(value, str) or not value.startswith("media/") or "\\" in value:
        raise RuntimeError(f"invalid media reference at {where}: {value!r}")
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise RuntimeError(f"unsafe media path at {where}: {value!r}")
    target = (folder / value).resolve()
    if not target.is_relative_to(root_resolved):
        raise RuntimeError(f"unsafe media path at {where}: {value!r}")
    if target.suffix.lower() not in allowed_suffixes:
        raise RuntimeError(f"unexpected media file type at {where}: {value!r}")
    if not target.is_file():
        raise RuntimeError(f"the set names files it doesn't have: {value}")
    if target.stat().st_size <= 0:
        raise RuntimeError(f"sample media file is empty: {value}")
    return value


def build_sample_manifest(folder: Path) -> SampleManifest:
    """Build the explicit allowlisted manifest from known structured sample fields only.

    Never scans arbitrary string fields for `media/` prefixes. Validates every `index.json`
    export entry against its job's candidate exports and rejects any stray file under `folder`.
    """
    _index, summaries = _index_jobs(folder)
    root_resolved = folder.resolve()
    files: set[str] = {"index.json"}
    exports: list[PackagedExport] = []
    seen_export_ids: set[str] = set()

    for summary in summaries:
        jid = str(summary["job_id"])
        job_rel = f"jobs/{jid}.json"
        job_path = folder / job_rel
        if not job_path.is_file():
            raise RuntimeError(f"missing {job_rel}")
        files.add(job_rel)
        try:
            doc = json.loads(job_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"{job_rel} isn't valid JSON: {exc}") from None
        if not isinstance(doc, Mapping):
            raise RuntimeError(f"{job_rel} must contain a JSON object")

        for artwork_field in ("thumbnail_url", "profile_image_url"):
            art = summary.get(artwork_field)
            if art is not None:
                files.add(
                    _validate_media_ref(
                        folder,
                        root_resolved,
                        art,
                        where=f"index.jobs[{jid}].{artwork_field}",
                        allowed_suffixes=_IMAGE_SUFFIXES,
                    )
                )

        raw_highlights = summary.get("highlights")
        if raw_highlights not in (None, []):
            raise RuntimeError(f"index.json highlights aren't supported in sample sets ({jid})")

        ranks = {
            str(c["candidate_id"]): int(c["rank"])
            for c in (doc.get("result") or {}).get("candidates") or ()
            if isinstance(c, Mapping) and "candidate_id" in c and "rank" in c
        }
        raw_candidates = doc.get("candidates")
        if not isinstance(raw_candidates, Mapping):
            raise RuntimeError(f"{job_rel} has no 'candidates' mapping")

        by_cid: dict[str, PackagedExport] = {}
        for cid, entry in sorted(raw_candidates.items()):
            if not isinstance(cid, str) or not isinstance(entry, Mapping):
                raise RuntimeError(f"invalid candidate entry {cid!r} in {job_rel}")
            export = entry.get("export")
            if not isinstance(export, Mapping):
                raise RuntimeError(f"{job_rel}.candidates[{cid}] has no 'export' object")
            eid = export.get("export_id")
            if not isinstance(eid, str) or not eid:
                raise RuntimeError(f"{job_rel}.candidates[{cid}].export has no export_id")
            if eid in seen_export_ids:
                raise RuntimeError(f"duplicate export_id in sample set: {eid!r}")
            seen_export_ids.add(eid)
            clip_rel = _validate_media_ref(
                folder,
                root_resolved,
                export.get("download_url"),
                where=f"{job_rel}.candidates[{cid}].export.download_url",
                allowed_suffixes=_VIDEO_SUFFIXES,
            )
            files.add(clip_rel)

            media_obj = entry.get("media")
            if isinstance(media_obj, Mapping):
                preview = media_obj.get("preview")
                if isinstance(preview, Mapping) and preview.get("url") is not None:
                    files.add(
                        _validate_media_ref(
                            folder,
                            root_resolved,
                            preview.get("url"),
                            where=f"{job_rel}.candidates[{cid}].media.preview.url",
                            allowed_suffixes=_VIDEO_SUFFIXES,
                        )
                    )
            timeline_obj = entry.get("timeline")
            if isinstance(timeline_obj, Mapping):
                filmstrip = timeline_obj.get("filmstrip")
                if isinstance(filmstrip, Mapping) and filmstrip.get("url") is not None:
                    files.add(
                        _validate_media_ref(
                            folder,
                            root_resolved,
                            filmstrip.get("url"),
                            where=f"{job_rel}.candidates[{cid}].timeline.filmstrip.url",
                            allowed_suffixes=_IMAGE_SUFFIXES,
                        )
                    )
            if entry.get("poster_url") is not None:
                files.add(
                    _validate_media_ref(
                        folder,
                        root_resolved,
                        entry.get("poster_url"),
                        where=f"{job_rel}.candidates[{cid}].poster_url",
                        allowed_suffixes=_IMAGE_SUFFIXES,
                    )
                )

            captions_obj = entry.get("captions")
            packaged = PackagedExport(
                job_id=jid,
                candidate_id=cid,
                rank=ranks.get(cid, 0),
                export_id=eid,
                captions_burned=export.get("captions") is not False,
                start_s=float(export.get("start_s", 0.0)),
                end_s=float(export.get("end_s", 0.0)),
                clip_rel=clip_rel,
                captions=captions_obj if isinstance(captions_obj, Mapping) else {},
            )
            by_cid[cid] = packaged
            exports.append(packaged)

        index_exports = summary.get("exports")
        if index_exports is not None:
            if not isinstance(index_exports, list):
                raise RuntimeError(f"index.jobs[{jid}].exports must be a list")
            for idx_item in index_exports:
                if not isinstance(idx_item, Mapping):
                    raise RuntimeError(f"invalid export entry in index.jobs[{jid}].exports")
                idx_cid = idx_item.get("candidate_id")
                idx_rid = idx_item.get("render_id")
                idx_dl = idx_item.get("download_url")
                matched = by_cid.get(idx_cid) if isinstance(idx_cid, str) else None
                if matched is None or idx_rid != matched.export_id or idx_dl != matched.clip_rel:
                    raise RuntimeError(
                        f"index.json export entry for {jid}:{idx_cid!r} ({idx_rid!r}, {idx_dl!r}) "
                        "doesn't match a validated candidate export"
                    )

    actual = {p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()}
    unexpected = sorted(actual - (files | {OUT_MARKER}))
    if unexpected:
        raise RuntimeError(
            f"unexpected file(s) in {folder} (refusing to package stray files): "
            + ", ".join(unexpected[:5])
        )
    return SampleManifest(files=tuple(sorted(files)), exports=tuple(exports))


def missing_walkthrough_fields(folder: Path) -> list[str]:
    """Return descriptions of any index-listed jobs lacking #360 walkthrough fields.

    Requires BOTH `window_scores` AND `viewer_moments` (with `n_viewer_clips_total` present).
    """
    _, summaries = _index_jobs(folder)
    missing: list[str] = []
    for summary in summaries:
        jid = str(summary["job_id"])
        doc = json.loads((folder / "jobs" / f"{jid}.json").read_text(encoding="utf-8"))
        result = doc.get("result") or {}
        absent: list[str] = []
        ws = result.get("window_scores")
        if not (
            isinstance(ws, Mapping)
            and isinstance(ws.get("scores"), list)
            and len(ws["scores"]) > 0
            and isinstance(ws.get("smoothed"), list)
            and isinstance(ws.get("candidate_peaks"), list)
        ):
            absent.append("window_scores")
        if result.get("n_viewer_clips_total") is None or not isinstance(
            result.get("viewer_moments"), list
        ):
            absent.append("viewer_moments (viewer clips were unavailable; retry collection)")
        if absent:
            missing.append(f"{jid}: {', '.join(absent)}")
    return missing


def check_set(folder: Path, *, require_walkthrough: bool = False) -> list[str]:
    """Validate `folder` (structured manifest, no stray files; optional #360 fields)."""
    manifest = build_sample_manifest(folder)
    if require_walkthrough:
        absent = missing_walkthrough_fields(folder)
        if absent:
            raise RuntimeError(
                "missing #360 walkthrough fields ("
                + "; ".join(absent)
                + "); re-analyze with the #360 backend (and retry collection if viewer clips "
                "were unavailable) or pass --allow-legacy-results"
            )
    return list(manifest.files)


# --- Visual caption review (real-frame multi-page contact sheets + per-export approval gate) ---

CAPTION_REVIEW_FORMAT: Final = 3
CAPTION_REVIEW_FILENAME: Final = "caption-review.json"
SHEET_PAGE_FRAMES: Final = 24
SHEET_COLUMNS: Final = 4
_CUE_END_MARGIN_S: Final = 0.001


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def video_frame_timestamps(video: Path) -> list[float]:
    """Return decoded video frame presentation timestamps (seconds) via `ffprobe`."""
    command = ffprobe_command(
        "-v", "error", "-select_streams", "v:0",
        "-show_entries", "frame=best_effort_timestamp_time",
        "-of", "csv=p=0", video,
    )  # fmt: skip
    try:
        result = run_command(command, timeout_s=60.0)
    except Exception:
        return []
    timestamps: list[float] = []
    for raw in result.stdout.decode("utf-8", errors="replace").splitlines():
        token = raw.strip().rstrip(",")
        if not token or token == "N/A":
            continue
        try:
            timestamps.append(float(token))
        except ValueError:
            continue
    return timestamps


def _even_frame_indices(frame_times: Sequence[float]) -> list[int]:
    """Up to 6 evenly spaced real frame indices across `frame_times` (for silent/fallback clips)."""
    n = len(frame_times)
    if n == 0:
        return []
    duration_s = max(frame_times[-1] - frame_times[0], 0.0)
    count = min(6, n, max(1, math.ceil(duration_s / 6.0)))
    if count == 1:
        return [n // 2]
    return sorted({round(i * (n - 1) / (count - 1)) for i in range(count)})


@dataclass(frozen=True)
class CueFramePlan:
    """Real video frames selected to visually cover every caption cue."""

    frame_indices: tuple[int, ...]
    frame_times_s: tuple[float, ...]
    cue_count: int
    covered_cue_count: int
    uncovered_cue_count: int

    @property
    def fully_covered(self) -> bool:
        """True when every cue has a real video frame strictly inside its rendered interval."""
        return self.uncovered_cue_count == 0 and (
            self.cue_count == 0 or len(self.frame_indices) > 0
        )


def select_cue_frames(
    cues: Sequence[Mapping[str, Any]],
    frame_times: Sequence[float],
    *,
    offset_s: float = 0.0,
) -> CueFramePlan:
    """Pick a real decoded frame strictly inside each cue's rendered ASS interval.

    Matches `captions.py`'s centisecond ASS rounding (`round(s * 100) / 100`). Any cue with
    no frame inside `[ass_start, ass_end - 1 ms)` is counted as uncovered so the caller marks
    the export `needs_full_playback`.
    """
    if not frame_times:
        return CueFramePlan(
            frame_indices=(),
            frame_times_s=(),
            cue_count=len(cues),
            covered_cue_count=0,
            uncovered_cue_count=max(len(cues), 1),
        )
    if not cues:
        chosen = _even_frame_indices(frame_times)
        return CueFramePlan(
            frame_indices=tuple(chosen),
            frame_times_s=tuple(round(frame_times[i], 6) for i in chosen),
            cue_count=0,
            covered_cue_count=0,
            uncovered_cue_count=0,
        )

    monotonic = all(frame_times[i] <= frame_times[i + 1] for i in range(len(frame_times) - 1))
    selected: list[int] = []
    seen: set[int] = set()
    covered = 0
    uncovered = 0
    for line in cues:
        try:
            raw_start = float(line["start_s"]) - offset_s
            raw_end = float(line["end_s"]) - offset_s
        except (KeyError, TypeError, ValueError):
            uncovered += 1
            continue
        ass_start = max(0, round(raw_start * 100)) / 100.0
        ass_end = max(0, round(raw_end * 100)) / 100.0
        upper = ass_end - _CUE_END_MARGIN_S
        if upper < ass_start:
            uncovered += 1
            continue
        if monotonic:
            lo = bisect.bisect_left(frame_times, ass_start)
            hi = bisect.bisect_left(frame_times, upper)
            candidates = range(lo, hi)
        else:
            candidates = [i for i, t in enumerate(frame_times) if ass_start <= t < upper]
        if not candidates:
            uncovered += 1
            continue
        mid = (ass_start + ass_end) / 2.0
        best = min(candidates, key=lambda idx: abs(frame_times[idx] - mid))
        covered += 1
        if best not in seen:
            seen.add(best)
            selected.append(best)

    return CueFramePlan(
        frame_indices=tuple(selected),
        frame_times_s=tuple(round(frame_times[i], 6) for i in selected),
        cue_count=len(cues),
        covered_cue_count=covered,
        uncovered_cue_count=uncovered,
    )


def _build_contact_sheet(video: Path, frame_indices: Sequence[int], target: Path) -> int:
    """Render one tiled contact-sheet page of `video` at exact decoded `frame_indices`."""
    indices = sorted(set(frame_indices)) or [0]
    target.parent.mkdir(parents=True, exist_ok=True)
    cols = min(SHEET_COLUMNS, len(indices))
    rows = math.ceil(len(indices) / cols)
    select_expr = "+".join(f"eq(n\\,{idx})" for idx in indices)
    if len(indices) == 1:
        vf = f"select={select_expr},scale=270:480:flags=lanczos"
    else:
        vf = (
            f"select={select_expr},scale=270:480:flags=lanczos,"
            f"tile={cols}x{rows}:margin=4:padding=4"
        )
    command = ffmpeg_command(
        "-y", "-i", video, "-vf", vf, "-fps_mode", "passthrough", "-frames:v", "1",
        "-q:v", "3", target,
    )  # fmt: skip
    run_command(command, timeout_s=max(60.0, len(indices) * 3.0))
    return len(indices)


def _build_contact_sheets(
    video: Path,
    frame_indices: Sequence[int],
    sheet_base: Path,
    *,
    page_size: int = SHEET_PAGE_FRAMES,
    build_page: Callable[[Path, Sequence[int], Path], int] = _build_contact_sheet,
) -> tuple[list[Path], int]:
    """Split `frame_indices` across pages of `page_size` frames; never drop a cue."""
    indices = list(frame_indices) or [0]
    pages: list[Path] = []
    total_frames = 0
    for page_index, start in enumerate(range(0, len(indices), page_size), start=1):
        chunk = indices[start : start + page_size]
        page_path = sheet_base.with_name(f"{sheet_base.stem}-p{page_index:02d}{sheet_base.suffix}")
        total_frames += build_page(video, chunk, page_path)
        pages.append(page_path)
    return pages, total_frames


def write_caption_review(
    folder: Path,
    review_dir: Path,
    *,
    rendered_cues: Mapping[str, Sequence[Mapping[str, Any]]] | None = None,
    previous: Path | None = None,
    probe_frames: Callable[[Path], Sequence[float]] = video_frame_timestamps,
    build_page: Callable[[Path, Sequence[int], Path], int] = _build_contact_sheet,
) -> Path:
    """Build multi-page real-frame cue contact sheets for every shipped MP4 + review record.

    Exports with render-tied cue sidecars (`rendered_cues`) select a real decoded frame strictly
    inside every cue's rendered interval (no frame cap, no skipping close cues). If any cue has
    no frame inside its interval, or the export lacks a verified render-tied sidecar, the export
    is marked `needs_full_playback: true` and requires `full_playback: true` before packing.
    """
    refuse_overlap(review_dir, (folder,), "--review-dir", label="the sample output folder")
    manifest = build_sample_manifest(folder)
    prior: dict[str, Any] = {}
    if previous is not None and previous.is_file():
        try:
            loaded = json.loads(previous.read_text(encoding="utf-8"))
            # Approvals carry over only from a record of this format: an older one was made
            # from sheets that could miss cues, so its clips need a fresh look.
            if (
                isinstance(loaded, Mapping)
                and loaded.get("format") == CAPTION_REVIEW_FORMAT
                and isinstance(loaded.get("exports"), Mapping)
            ):
                prior = dict(loaded["exports"])
        except (OSError, json.JSONDecodeError):
            prior = {}

    review_dir.mkdir(parents=True, exist_ok=True)
    exports_record: dict[str, Any] = {}
    for item in manifest.exports:
        eid = item.export_id
        clip_path = folder / item.clip_rel
        clip_sha = _file_sha256(clip_path)
        frame_times = list(probe_frames(clip_path))

        has_rendered_cues = rendered_cues is not None and eid in rendered_cues
        if has_rendered_cues:
            assert rendered_cues is not None
            cues = [dict(c) for c in rendered_cues[eid]]
            plan = select_cue_frames(cues, frame_times, offset_s=0.0)
            cue_source = "rendered"
            needs_full_playback = not plan.fully_covered
        else:
            cues = [
                dict(line)
                for line in (item.captions.get("lines") or ())
                if isinstance(line, Mapping)
            ]
            plan = select_cue_frames(cues, frame_times, offset_s=item.start_s)
            cue_source = "legacy"
            needs_full_playback = True

        sheet_indices = list(plan.frame_indices) or _even_frame_indices(frame_times) or [0]
        sheet_base = review_dir / "sheets" / item.job_id / f"{item.candidate_id}-{eid}.jpg"
        sheet_paths, frame_count = _build_contact_sheets(
            clip_path, sheet_indices, sheet_base, build_page=build_page
        )
        sheet_rels = [p.relative_to(review_dir).as_posix() for p in sheet_paths]

        old = prior.get(eid)
        same_clip = (
            isinstance(old, Mapping)
            and old.get("clip_sha256") == clip_sha
            and old.get("cue_source") == cue_source
            and old.get("needs_full_playback") == needs_full_playback
        )
        carry_approved = same_clip and isinstance(old, Mapping) and old.get("approved") is True
        carry_full_playback = (
            same_clip and isinstance(old, Mapping) and old.get("full_playback") is True
        )
        entry_record: dict[str, Any] = {
            "job_id": item.job_id,
            "candidate_id": item.candidate_id,
            "rank": item.rank,
            "clip_file": item.clip_rel,
            "clip_sha256": clip_sha,
            "cue_source": cue_source,
            "needs_full_playback": needs_full_playback,
            "contact_sheet": sheet_rels[0],
            "contact_sheets": sheet_rels,
            "cue_count": plan.cue_count,
            "covered_cue_count": plan.covered_cue_count,
            "uncovered_cue_count": plan.uncovered_cue_count,
            "frame_count": frame_count,
            "frame_times_s": list(plan.frame_times_s),
            "approved": bool(carry_approved),
            "reviewed_by": (
                old.get("reviewed_by") if carry_approved and isinstance(old, Mapping) else None
            ),
            "notes": (
                str(old.get("notes", "")) if carry_approved and isinstance(old, Mapping) else ""
            ),
        }
        if needs_full_playback:
            entry_record["full_playback"] = bool(carry_full_playback)
        exports_record[eid] = entry_record

    record = {
        "format": CAPTION_REVIEW_FORMAT,
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "exports": exports_record,
    }
    record_path = review_dir / CAPTION_REVIEW_FILENAME
    record_path.write_text(
        json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    _write_marker(review_dir, REVIEW_MARKER)
    return record_path


def verify_caption_approval(folder: Path, approval_path: Path) -> None:
    """Raise RuntimeError unless every packaged captioned clip in `folder` is approved."""
    manifest = build_sample_manifest(folder)
    if not approval_path.is_file():
        raise RuntimeError(f"caption approval record not found: {approval_path}")
    try:
        record = json.loads(approval_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"caption approval record isn't valid JSON: {exc}") from None
    exports = record.get("exports") if isinstance(record, Mapping) else None
    if not isinstance(exports, Mapping):
        raise RuntimeError(f"caption approval record {approval_path} has no 'exports' map")
    review_format = record.get("format") if isinstance(record, Mapping) else None
    if review_format != CAPTION_REVIEW_FORMAT:
        raise RuntimeError(
            f"caption approval record {approval_path} is format {review_format!r}, not "
            f"{CAPTION_REVIEW_FORMAT}: rebuild the review (run without --zip) and approve the "
            "new contact sheets"
        )

    problems: list[str] = []
    for item in manifest.exports:
        if not item.captions_burned:
            continue
        eid = item.export_id
        entry = exports.get(eid)
        if not isinstance(entry, Mapping):
            problems.append(f"{eid} ({item.job_id}:{item.candidate_id}): missing")
            continue
        if entry.get("approved") is not True:
            problems.append(f"{eid} ({item.job_id}:{item.candidate_id}): not approved")
            continue
        actual_sha = _file_sha256(folder / item.clip_rel)
        if entry.get("clip_sha256") != actual_sha:
            problems.append(f"{eid} ({item.job_id}:{item.candidate_id}): shipped MP4 hash changed")
            continue
        needs_playback = entry.get("needs_full_playback") is True or (
            entry.get("cue_source") != "rendered"
        )
        if needs_playback:
            if entry.get("full_playback") is not True:
                problems.append(
                    f"{eid} ({item.job_id}:{item.candidate_id}): requires "
                    "full_playback=true confirmation"
                )
            continue
        cue_count = int(entry.get("cue_count") or 0)
        covered_cues = int(entry.get("covered_cue_count", entry.get("frame_count") or 0))
        uncovered_cues = int(entry.get("uncovered_cue_count") or 0)
        frame_count = int(entry.get("frame_count") or 0)
        if uncovered_cues > 0 or covered_cues < cue_count or (cue_count > 0 and frame_count <= 0):
            problems.append(
                f"{eid} ({item.job_id}:{item.candidate_id}): contact sheets cover "
                f"{covered_cues}/{cue_count} cues"
            )
    if problems:
        raise RuntimeError(
            "visual caption approval required before building the ZIP "
            f"(inspect contact sheets and update {approval_path}): " + "; ".join(problems)
        )


def _unique_backup_path(target: Path) -> Path:
    """Return a non-existing sibling path beside `target` for transactional backups."""
    for _ in range(32):
        candidate = target.parent / f".{target.name}.backup-{os.getpid()}-{secrets.token_hex(6)}"
        if not candidate.exists():
            return candidate
    raise RuntimeError(f"couldn't pick a unique backup path beside {target}")


class RestoreIncompleteError(RuntimeError):
    """A failed swap whose rollback couldn't put every previous target back."""


def commit_staged_paths(swaps: Sequence[tuple[Path, Path]]) -> None:
    """Atomically swap every `(staged, target)` pair; restore ALL prior targets on any failure.

    Keeps every backup until every swap finishes, so a failed later move (such as a locked
    `--review-dir` or `--review-log`) rolls back earlier swaps and restores the prior state.
    Every move waits out a brief Windows lock. When the rollback itself can't restore a target,
    `RestoreIncompleteError` names it and the backup holding its previous contents (kept).
    """
    backups: list[tuple[Path, Path]] = []
    placed: list[tuple[Path, Path]] = []
    try:
        for _staged, target in swaps:
            if target.exists():
                backup = _unique_backup_path(target)
                replace_with_retry(target, backup)
                backups.append((backup, target))
        for staged, target in swaps:
            replace_with_retry(staged, target)
            placed.append((staged, target))
    except BaseException as exc:
        unrestored: list[str] = []
        for staged, target in reversed(placed):
            if target.exists() and not staged.exists():
                try:
                    replace_with_retry(target, staged)
                except OSError:
                    unrestored.append(f"{target} still holds the new files")
        for backup, target in reversed(backups):
            if backup.exists() and not target.exists():
                try:
                    replace_with_retry(backup, target)
                except OSError:
                    unrestored.append(f"{target} is missing; its previous files are in {backup}")
            elif backup.exists():
                unrestored.append(f"{target} wasn't restored; its previous files are in {backup}")
        if unrestored and isinstance(exc, Exception):
            raise RestoreIncompleteError(
                f"{exc}; rolling back failed too, restore by hand: " + "; ".join(unrestored)
            ) from exc
        raise
    for backup, _target in backups:
        if backup.is_dir():
            shutil.rmtree(backup, ignore_errors=True)
        else:
            backup.unlink(missing_ok=True)


def replace_folder(staged: Path, out: Path) -> None:
    """Move `staged` into `out` transactionally, restoring any previous `out` on error."""
    commit_staged_paths([(staged, out)])


@app.command()
def main(
    job: Annotated[
        list[str] | None, typer.Option(help="A finished job to export (repeat for more).")
    ] = None,
    source_artifacts: Annotated[
        Path | None, typer.Option(help="The library's artifacts folder (read only).")
    ] = None,
    source_data: Annotated[
        Path | None, typer.Option(help="The library's data folder (read only).")
    ] = None,
    out: Annotated[Path, typer.Option(help="The sample folder to write (replaced).")] = Path(
        "web/public/sample"
    ),
    drop: Annotated[
        list[str] | None, typer.Option(help="job_id:candidate_id to leave out (repeat).")
    ] = None,
    tour: Annotated[
        list[str] | None, typer.Option(help="job_id:candidate_id the guided tour opens.")
    ] = None,
    top: Annotated[int, typer.Option(min=1, max=50, help="Clips per job, before drops.")] = 10,
    min_clips: Annotated[
        int, typer.Option(min=1, help="Fail when a job keeps fewer clips than this.")
    ] = 6,
    zip_path: Annotated[
        Path | None,
        typer.Option("--zip", help="Pack the approved folder into this zip (requires approval)."),
    ] = None,
    review_dir: Annotated[
        Path | None,
        typer.Option(
            help="Where visual caption contact sheets and caption-review.json go (outside --out)."
        ),
    ] = None,
    review_log: Annotated[
        Path | None,
        typer.Option(help="Where the full transcripts go (outside --out; default in review dir)."),
    ] = None,
    approve_captions: Annotated[
        Path | None,
        typer.Option(
            help="Path to the reviewed caption-review.json with every export_id approved=true."
        ),
    ] = None,
    pack_only: Annotated[
        bool,
        typer.Option(help="Skip exporting; verify --out and --approve-captions, then write --zip."),
    ] = False,
    allow_legacy_results: Annotated[
        bool,
        typer.Option(
            help="Allow results without #360 window_scores/viewer_moments (warns instead)."
        ),
    ] = False,
    work_dir: Annotated[
        Path | None, typer.Option(help="Keep the sandbox here (default: a temporary folder).")
    ] = None,
    allow_download: Annotated[
        bool, typer.Option(help="Download VOD segments the source lacks (into the sandbox).")
    ] = False,
    screen_final: Annotated[
        bool, typer.Option(help="Transcribe each final MP4 and screen it again.")
    ] = True,
    clip_bitrate: Annotated[
        str, typer.Option(help="Peak video bitrate of the 720x1280 clips (3M, 2500k, ...).")
    ] = DEFAULT_CLIP_BITRATE,
    source_bitrate: Annotated[
        str, typer.Option(help="Peak video bitrate of the 16:9 video around each moment.")
    ] = DEFAULT_SOURCE_BITRATE,
    source_height: Annotated[
        int, typer.Option(help="Height of the 16:9 video around each moment (360-1080).")
    ] = DEFAULT_SOURCE_HEIGHT,
) -> None:
    """Export `job`s from a library into a static sample set, with visual caption review."""
    if pack_only:
        if zip_path is None:
            raise typer.BadParameter("--pack-only requires --zip")
        if approve_captions is None:
            raise typer.BadParameter(
                "--pack-only requires --approve-captions <caption-review.json>"
            )
        if not (out / "index.json").is_file():
            raise typer.BadParameter(f"--out ({out}) has no index.json to pack")
        source_roots = tuple(p.resolve() for p in (source_artifacts, source_data) if p is not None)
        validate_zip_target(zip_path, out=out, source_roots=source_roots)
        refuse_overlap(
            approve_captions, (out,), "--approve-captions", label="the sample output folder"
        )
        try:
            check_set(out, require_walkthrough=not allow_legacy_results)
            if allow_legacy_results and (missing := missing_walkthrough_fields(out)):
                typer.echo(
                    f"Warning: missing #360 walkthrough fields ({'; '.join(missing)})",
                    err=True,
                )
            verify_caption_approval(out, approve_captions)
            size = write_zip(out, zip_path, source_roots=source_roots)
        except (RuntimeError, ValueError, OSError) as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(1) from None
        typer.echo(f"wrote {zip_path} ({size / 1e6:.1f} MB)")
        return

    if not job or source_artifacts is None or source_data is None:
        raise typer.BadParameter("--job, --source-artifacts and --source-data are required")
    try:
        clip_options = clip_encode(clip_bitrate)
        source_options = source_encode(source_height, source_bitrate)
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from None
    source = Source(source_artifacts.resolve(), source_data.resolve())
    if not source.library.is_file():
        raise typer.BadParameter(f"no library at {source.library}")
    roots = (source.artifacts, source.data)
    validate_out(out, roots)

    resolved_review_dir = review_dir or (
        zip_path.with_suffix(".review")
        if zip_path is not None
        else Path(tempfile.gettempdir()) / f"autoclipper-sample-review-{os.getpid()}"
    )
    validate_review_dir(resolved_review_dir, roots, out)
    log_path = review_log or (resolved_review_dir / "transcripts.txt")
    if log_path.exists() and log_path.is_dir():
        raise typer.BadParameter(f"--review-log ({log_path}) is a folder, not a file")
    log_inside_review = (
        log_path.resolve().is_relative_to(resolved_review_dir.resolve())
        and log_path.resolve() != resolved_review_dir.resolve()
    )
    separate_log = not log_inside_review
    if separate_log:
        refuse_overlap(log_path, (resolved_review_dir,), "--review-log", label="--review-dir")

    if zip_path is not None:
        validate_zip_target(
            zip_path,
            out=out,
            source_roots=roots,
            extra_forbidden=[(resolved_review_dir, "--review-dir")],
        )
        if approve_captions is None:
            raise typer.BadParameter(
                "--zip requires --approve-captions <caption-review.json> after inspecting the "
                "contact sheets (omit --zip first to build the set and review sheets, or use "
                "--pack-only)"
            )

    # Never allow non-public artifacts (review log, sandbox) to overlap either the source library
    # or the public `--out` tree (`--review-dir` was already checked by `validate_review_dir`).
    for what, path in (
        ("--review-log", log_path),
        ("--work-dir", work_dir),
    ):
        if path is not None:
            refuse_overlap(path, roots, what)
            refuse_overlap(path, (out,), what, label="the sample output folder")
    if approve_captions is not None:
        refuse_overlap(
            approve_captions, (out,), "--approve-captions", label="the sample output folder"
        )

    drops = parse_drops(drop or [])
    tours = dict(parse_pairs(tour or [], "--tour"))
    out.parent.mkdir(parents=True, exist_ok=True)
    resolved_review_dir.parent.mkdir(parents=True, exist_ok=True)
    staged = Path(tempfile.mkdtemp(prefix=f".{out.name}.staging-", dir=out.parent))
    staged_review_dir = Path(
        tempfile.mkdtemp(
            prefix=f".{resolved_review_dir.name}.staging-", dir=resolved_review_dir.parent
        )
    )
    staged_log: Path | None = None
    review = Review()
    summaries: list[dict[str, Any]] = []
    curation: dict[str, Any] = {}
    all_dropped: list[dict[str, str]] = []
    try:
        with ExitStack() as stack:
            if work_dir is None:
                root = Path(
                    stack.enter_context(tempfile.TemporaryDirectory(prefix="autoclipper-sample-"))
                )
            else:
                root = work_dir
                root.mkdir(parents=True, exist_ok=True)
            downloads = Path(
                stack.enter_context(tempfile.TemporaryDirectory(prefix="autoclipper-sample-dl-"))
            )
            typer.echo(f"sandbox: {root}")
            sandbox = build_sandbox(source, job, root, top=top)
            client = stack.enter_context(
                sandbox_api(source, sandbox, allow_download=allow_download)
            )
            images = stack.enter_context(
                httpx.Client(
                    follow_redirects=True, headers={"User-Agent": "autoclipper-sample-export"}
                )
            )
            transcribe = whisper_transcriber() if screen_final else None
            for job_id in job:
                typer.echo(f"{job_id}:")
                summary, dropped, curated = export_job(
                    Api(client),
                    job_id,
                    staged,
                    downloads,
                    renders=sandbox.renders[job_id],
                    unrendered=sandbox.unrendered[job_id],
                    top=top,
                    drops=drops,
                    images=images,
                    report=typer.echo,
                    review=review,
                    transcribe=transcribe,
                    tour=tours.get(job_id),
                    clip_options=clip_options,
                    source_options=source_options,
                )
                if summary["candidate_count"] < min_clips:
                    raise RuntimeError(
                        f"{job_id} keeps {summary['candidate_count']} clips (< {min_clips})"
                    )
                summaries.append(summary)
                curation[job_id] = curated
                all_dropped.extend(dropped)
        summaries.sort(key=lambda s: s.get("finished_at") or s["created_at"], reverse=True)
        index = {
            "format": SAMPLE_FORMAT,
            "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "jobs": summaries,
            "curation": curation,
            "dropped": all_dropped,
        }
        assert_public(index, "index")
        (staged / "index.json").write_text(
            json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        _write_marker(staged, OUT_MARKER)
        check_set(staged, require_walkthrough=not allow_legacy_results)
        if allow_legacy_results and (missing := missing_walkthrough_fields(staged)):
            typer.echo(
                f"Warning: missing #360 walkthrough fields ({'; '.join(missing)})",
                err=True,
            )
        # Build contact sheets and review record against STAGING so any write or swap error keeps
        # the previous set at `out` and previous review dir completely intact.
        write_caption_review(
            staged,
            staged_review_dir,
            rendered_cues=sandbox.rendered_cues,
            previous=approve_captions or (resolved_review_dir / CAPTION_REVIEW_FILENAME),
        )
        if separate_log:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            staged_log = log_path.with_name(
                f".{log_path.name}.part-{os.getpid()}-{secrets.token_hex(6)}"
            )
            review.write(staged_log)
        else:
            rel_log = log_path.resolve().relative_to(resolved_review_dir.resolve())
            review.write(staged_review_dir / rel_log)
        if zip_path is not None:
            assert approve_captions is not None
            verify_caption_approval(staged, approve_captions)

        swaps: list[tuple[Path, Path]] = [
            (staged, out),
            (staged_review_dir, resolved_review_dir),
        ]
        if staged_log is not None:
            swaps.append((staged_log, log_path))
        commit_staged_paths(swaps)
    except (RuntimeError, ValueError, OSError, httpx.HTTPError) as exc:
        shutil.rmtree(staged, ignore_errors=True)
        shutil.rmtree(staged_review_dir, ignore_errors=True)
        if staged_log is not None:
            staged_log.unlink(missing_ok=True)
        if isinstance(exc, RestoreIncompleteError):
            typer.echo(f"Error: {exc}", err=True)
        else:
            typer.echo(f"Error: {exc} (the previous set at {out} is unchanged)", err=True)
        raise typer.Exit(1) from None
    except BaseException:
        shutil.rmtree(staged, ignore_errors=True)
        shutil.rmtree(staged_review_dir, ignore_errors=True)
        if staged_log is not None:
            staged_log.unlink(missing_ok=True)
        raise

    review_record = resolved_review_dir / CAPTION_REVIEW_FILENAME
    total = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    typer.echo(f"wrote {out} ({total / 1e6:.1f} MB, {len(all_dropped)} clip(s) dropped)")
    typer.echo(f"review transcripts (do not publish): {log_path}")
    typer.echo(f"visual caption review sheets + record: {review_record}")
    if zip_path is not None:
        size = write_zip(out, zip_path, source_roots=roots)
        typer.echo(f"wrote {zip_path} ({size / 1e6:.1f} MB)")


if __name__ == "__main__":
    app()
