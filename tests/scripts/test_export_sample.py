"""Tests for `scripts/export_sample.py` (#347): sandbox safety, projections, screening, staging."""

import hashlib
import json
import math
import shutil
import zipfile
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import export_sample as es
import httpx
import pytest
import typer
from typer.testing import CliRunner

from autoclipper import fsutil
from autoclipper.analysis import (
    AnalysisResult,
    AnalysisWarning,
    Candidate,
    CandidateGrades,
    ScorerInfo,
    SignalGrade,
    VodSummary,
)
from autoclipper.api.store import JobStore, StoredJobRecord, StoredRenderRecord, write_result_json
from autoclipper.export.captions import Word
from autoclipper.schemas import CreateExportRequest, HighlightsSegment, JobOptions

JOB_ID = "job_x"
VIDEO_ID = "9000000001"
T = "2026-12-01T00:00:00Z"
T_DT = datetime(2026, 12, 1, 0, 0, 0, tzinfo=UTC)
CLEAN = "What a play, chat is going crazy"
LONG_CLEAN = " ".join(f"word{i}" for i in range(60))  # well over 110 characters
# A caption the screen blocks (heavy profanity), spelled out only here.
PROFANE = "oh " + "sh" + "it that was close"


def _candidate(cid: str, rank: int, start: float, *, score: int = 80) -> dict[str, Any]:
    return {
        "candidate_id": cid,
        "rank": rank,
        "score": float(score) / 20.0,
        "display_score": score,
        "start_s": start,
        "end_s": start + 30.0,
        "source": "discovered",
        "n_viewer_clips": 0,
        "top_signals": ["chat_rate"],
        "title": f"Moment {cid}",
        "reason": "Chat jumped.",
        "signal_details": [],
        "grades": {
            "chat": {"grade": "A", "note": "Busy chat"},
            "audio": {"grade": "B", "note": "Loud"},
            "viewer_clips": {"grade": "C", "note": "Some clips"},
        },
    }


CANDIDATES = [
    _candidate("c001", 1, 100.0, score=90),
    _candidate("c002", 2, 300.0, score=73),
    _candidate("c003", 3, 500.0, score=85),
    _candidate("c004", 4, 700.0, score=65),
]
RENDERS = {c["candidate_id"]: f"exp_{c['candidate_id']}" for c in CANDIDATES}
CAPTIONS: dict[str, list[dict[str, Any]]] = {
    "c001": [{"text": PROFANE, "start_s": 101.0, "end_s": 103.0, "words": []}],
    "c002": [],
    "c003": [{"text": CLEAN, "start_s": 501.0, "end_s": 503.0, "words": []}],
    "c004": [
        {"text": f"{LONG_CLEAN} line {n}", "start_s": 700.0 + n, "end_s": 701.0 + n, "words": []}
        for n in range(es.TOUR_MIN_LINES)
    ],
}


def _export(cid: str) -> dict[str, Any]:
    cand = next(c for c in CANDIDATES if c["candidate_id"] == cid)
    return {
        "export_id": f"exp_{cid}",
        "job_id": JOB_ID,
        "candidate_id": cid,
        "video_id": VIDEO_ID,
        "start_s": cand["start_s"],
        "end_s": cand["end_s"],
        "layout": "stacked",
        "captions": True,
        "state": "done",
        "progress": {"stage": "done", "message": "internal path C:/tmp/render.mp4"},
        "error": {"code": "none", "message": "should be cleared"},
        "download_url": f"/api/v1/exports/exp_{cid}/file",
        "filename": f"clip_{cid}.mp4",
        "layout_note": "Free-form host path C:/Users/secret/file.mp4",
        "layout_note_kind": None,
        "caption_style": "classic",
        "caption_options": None,
        "created_at": T,
        "started_at": T,
        "updated_at": T,
        "finished_at": T,
        "private_extra": "should not leak",
    }


def _make_handler(
    *,
    caption_export_ids: dict[str, str | None] | None = None,
    caption_statuses: dict[str, str] | None = None,
    video_path: str | None = None,
    warnings: list[dict[str, Any]] | None = None,
    window_scores: dict[str, Any] | None = None,
) -> Callable[[httpx.Request], httpx.Response]:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/exports" and request.method == "POST":
            raise AssertionError("export_sample must never POST /exports")
        job_warnings = warnings if warnings is not None else []
        job = {
            "job_id": JOB_ID,
            "video_id": VIDEO_ID,
            "video_path": video_path,
            "video_source": "file" if video_path else "download",
            "state": "done",
            "created_at": T,
            "started_at": T,
            "updated_at": T,
            "finished_at": T,
            "warnings": job_warnings,
            "error": {"code": "internal", "message": "C:/secret/err.log"},
            "progress": {"stage": "ranking", "message": "C:/secret/tmp"},
            "options": {"layout": "stacked", "captions": True, "caption_style": "classic"},
            "private_token": "never-ship",
        }
        if path == f"/api/v1/jobs/{JOB_ID}":
            return httpx.Response(200, json=job)
        if path == "/api/v1/jobs/status":
            summary = {
                "job_id": JOB_ID,
                "video_id": VIDEO_ID,
                "video_path": video_path,
                "video_source": "file" if video_path else "download",
                "state": "done",
                "title": "Synthetic Stream",
                "broadcaster_id": "42",
                "broadcaster_display_name": "Streamer",
                "broadcaster_login": "streamer",
                "duration_s": 3600.0,
                "created_at": T,
                "started_at": T,
                "updated_at": T,
                "finished_at": T,
                "result_available": True,
                "thumbnail_url": "https://cdn.example/thumb0-320x180.jpg",
                "profile_image_url": "https://cdn.example/avatar.png",
                "options": {"layout": "stacked", "captions": True, "caption_style": "classic"},
                "exports": [],
                "private_field": "C:/Users/secret/path",
            }
            return httpx.Response(200, json=[summary])
        if path == f"/api/v1/jobs/{JOB_ID}/result":
            payload: dict[str, Any] = {
                "schema_version": "1.1",
                "generated_at": T,
                "vod": {
                    "video_id": VIDEO_ID,
                    "title": "Synthetic Stream",
                    "broadcaster_id": "42",
                    "broadcaster_display_name": "Streamer",
                    "duration_s": 3600.0,
                    "created_at": T,
                },
                "scorer": {"kind": "heuristic", "name": "chat_loudness", "run_id": None},
                "n_viewer_clips_total": 12,
                "warnings": job_warnings,
                "candidates": CANDIDATES,
                "activity": {"step_s": 10.0, "chat": [1.0, 2.0], "loudness": [-25.0, -20.0]},
                "private_chat_dump": "secret-username: hello",
            }
            if window_scores is not None:
                payload["window_scores"] = window_scores
            return httpx.Response(200, json=payload)
        if path.startswith("/api/v1/exports/") and path.endswith("/file"):
            return httpx.Response(200, content=b"clip-bytes")
        if path.startswith("/api/v1/exports/"):
            return httpx.Response(200, json=_export(path.split("_")[-1]))
        if path.startswith("/api/v1/media/"):
            return httpx.Response(200, content=b"media-bytes")
        parts = path.split("/")  # /api/v1/jobs/job_x/candidates/<cid>/<what>
        cid, what = parts[-2], parts[-1]
        candidate = next(c for c in CANDIDATES if c["candidate_id"] == cid)
        if what == "captions":
            status = (caption_statuses or {}).get(cid, "ready")
            exp_id = (caption_export_ids or {}).get(cid, f"exp_{cid}")
            return httpx.Response(
                200,
                json={
                    "status": status,
                    "export_id": exp_id,
                    "start_s": candidate["start_s"],
                    "end_s": candidate["end_s"],
                    "lines": CAPTIONS[cid],
                },
            )
        if what == "media":
            preview = {
                "status": "available",
                "kind": "video_file",
                "url": f"/api/v1/media/med_{cid}",
                "media_start_s": candidate["start_s"] - 30.0,
                "media_end_s": candidate["end_s"] + 30.0,
                "reason": None,
                "message": "C:/Users/secret/preview.mp4",
            }
            export = {
                "status": "available",
                "min_start_s": 0.0,
                "max_end_s": 9999.0,
                "max_duration_s": 90.0,
                "layouts": ["center_crop", "stacked"],
                "reason": None,
                "message": "internal note",
            }
            return httpx.Response(
                200,
                json={
                    "job_id": JOB_ID,
                    "candidate_id": cid,
                    "video_id": VIDEO_ID,
                    "preview": preview,
                    "export": export,
                },
            )
        if what == "framing":
            return httpx.Response(
                200,
                json={
                    "status": "ready",
                    "source_width": 1920,
                    "source_height": 1080,
                    "facecam": None,
                    "facecam_source": None,
                    "default_layout": "center_crop",
                    "stacked_facecam_fraction": 0.35,
                    "message": "C:/Users/secret/frame.jpg",
                },
            )
        if what == "timeline":
            assert float(request.url.params["start_s"]) == candidate["start_s"] - es.SOURCE_PAD_S
            filmstrip = {
                "status": "ready",
                "url": f"/api/v1/media/fs_{cid}",
                "frame_count": 4,
                "frame_times_s": [candidate["start_s"]],
                "tile_width": 160,
                "tile_height": 90,
            }
            return httpx.Response(
                200,
                json={
                    "status": "ready",
                    "message": "C:/secret/timeline",
                    "start_s": candidate["start_s"] - es.SOURCE_PAD_S,
                    "end_s": candidate["end_s"] + es.SOURCE_PAD_S,
                    "step_s": 0.1,
                    "waveform": [0.5],
                    "chat": [1.0],
                    "filmstrip": filmstrip,
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    return handler


def _images(request: httpx.Request) -> httpx.Response:
    if "1280x720" in str(request.url) or request.url.path.endswith("avatar.png"):
        return httpx.Response(200, content=b"img", headers={"content-type": "image/jpeg"})
    return httpx.Response(404)


def _tree_snapshot(root: Path) -> dict[str, tuple[int, str, int]]:
    """Every file under `root`: relative path -> (size, sha256, mtime_ns)."""
    snap: dict[str, tuple[int, str, int]] = {}
    if not root.exists():
        return snap
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_file():
            stat = path.stat()
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            snap[rel] = (stat.st_size, digest, stat.st_mtime_ns)
        elif path.is_dir():
            snap[rel + "/"] = (0, "dir", 0)
    return snap


@pytest.fixture
def fake_encode(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, tuple[float, float] | None]]:
    """No FFmpeg: an encode copies its input and records the cut."""
    calls: list[tuple[str, tuple[float, float] | None]] = []

    def encode(
        source: Path,
        target: Path,
        encode: object,
        *,
        span: tuple[float, float] | None,
        duration_s: float,
    ) -> None:
        del encode, duration_s
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        calls.append((target.name, span))

    def poster(clip: Path, target: Path, duration_s: float, work: Path) -> float:
        del clip, duration_s, work
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"\xff\xd8poster")
        return 1.5

    monkeypatch.setattr(es, "_encode", encode)
    monkeypatch.setattr(es, "write_poster", poster)
    return calls


def test_export_job_renumbers_kept_ranks_screens_captions_and_reports_full_text(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    out, work = tmp_path / "sample", tmp_path / "work"
    work.mkdir()
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(_make_handler())),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    lines: list[str] = []
    review = es.Review()
    summary, dropped, curation = es.export_job(
        api,
        JOB_ID,
        out,
        work,
        renders=RENDERS,
        top=10,
        drops=set(),
        images=images,
        report=lines.append,
        review=review,
        transcribe=lambda _path, _dur: LONG_CLEAN,
    )

    assert dropped == [{"job_id": JOB_ID, "candidate_id": "c001", "reason": "language"}]
    doc = json.loads((out / "jobs" / f"{JOB_ID}.json").read_text(encoding="utf-8"))
    # The kept clips keep their order and scores, numbered 1..N with no gap for c001.
    assert [
        (c["candidate_id"], c["rank"], c["display_score"]) for c in doc["result"]["candidates"]
    ] == [
        ("c002", 1, 73),
        ("c003", 2, 85),
        ("c004", 3, 65),
    ]
    assert curation == {
        "top": 10,
        "hidden": 1,
        "hidden_for_language": 1,
        "hidden_unverified_captions": 0,
        # c002 has 0 lines, c003 has 1 line (< TOUR_MIN_LINES), c004 has TOUR_MIN_LINES.
        "tour_candidate_id": "c004",
    }
    assert set(doc["candidates"]) == {"c002", "c003", "c004"}
    entry = doc["candidates"]["c004"]
    assert entry["export"]["download_url"] == f"media/{JOB_ID}/c004.mp4"
    assert entry["media"]["preview"]["url"] == f"media/{JOB_ID}/c004-source.mp4"
    assert entry["media"]["preview"]["media_start_s"] == 700.0 - es.SOURCE_PAD_S
    assert entry["media"]["export"]["max_end_s"] == 730.0 + es.SOURCE_PAD_S
    assert entry["timeline"]["filmstrip"]["url"] == f"media/{JOB_ID}/c004-filmstrip.jpg"
    assert entry["poster_url"] == f"media/{JOB_ID}/c004-poster.jpg"
    assert (out / "media" / JOB_ID / "c004-poster.jpg").is_file()
    assert ("c004-source.mp4", (30.0 - es.SOURCE_PAD_S, 60.0 + es.SOURCE_PAD_S)) in fake_encode
    assert summary["thumbnail_url"] == f"media/{JOB_ID}/thumbnail.jpg"
    assert summary["profile_image_url"] == f"media/{JOB_ID}/avatar.png"
    assert summary["candidate_count"] == 3
    assert list(work.iterdir()) == []
    assert "/api/v1" not in json.dumps(doc) + json.dumps(summary)
    # Full transcripts (> 110 chars) are kept in the review log and kept-clip reports.
    review_text = "\n".join(review.lines)
    assert LONG_CLEAN in review_text
    assert any(LONG_CLEAN in line for line in lines)
    # Stdout report never repeats a blocked word.
    assert not any(es.flagged_words(line) for line in lines)


def test_export_job_allowlists_public_fields_clears_video_path_and_sanitizes_warnings(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    del fake_encode
    out, work = tmp_path / "sample", tmp_path / "work"
    work.mkdir()
    secret_path = "C:/Users/owner/private-vod.mp4"
    free_form_warnings = [
        {
            "code": "audio_partly_silent",
            "message": f"Host WORKSTATION-9 failed reading {secret_path}",
            "reason": "custom_private_reason",
        },
        {
            "code": "chat_partly_missing",
            "message": "Free-form text with username @secretuser",
            "reason": "download_failed",
        },
        {
            "code": "internal_debug_warning",
            "message": "Never publish unknown warning codes",
        },
    ]
    ws = {
        "start_s": 0.0,
        "window_s": 10.0,
        "stride_s": 10.0,
        "scores": [0.1, 0.9],
        "smoothed": [0.3, 0.7],
        "smooth_windows": 3,
        "min_gap_s": 60.0,
        "rules_applied": False,
        "peak_indices": [1],
        "kept_peak_indices": [1],
        "candidate_peaks": [{"candidate_id": "c002", "window_index": 1}],
    }
    handler = _make_handler(
        video_path=secret_path,
        warnings=free_form_warnings,
        window_scores=ws,
    )
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(handler)),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    summary, _dropped, _curation = es.export_job(
        api,
        JOB_ID,
        out,
        work,
        renders=RENDERS,
        top=10,
        drops=set(),
        images=images,
        report=lambda _line: None,
        review=es.Review(),
        transcribe=None,
    )
    doc = json.loads((out / "jobs" / f"{JOB_ID}.json").read_text(encoding="utf-8"))
    serialized = json.dumps(doc) + json.dumps(summary)
    assert doc["job"]["video_path"] is None
    assert doc["job"]["video_source"] == "download"
    assert summary["video_path"] is None
    assert summary["video_source"] == "download"
    assert secret_path not in serialized
    assert "WORKSTATION-9" not in serialized
    assert "@secretuser" not in serialized
    assert "never-ship" not in serialized
    assert "should not leak" not in serialized
    assert "private_chat_dump" not in serialized
    assert "internal_debug_warning" not in serialized
    assert doc["job"]["warnings"] == [
        {"code": "audio_partly_silent", "message": es.PUBLIC_WARNINGS["audio_partly_silent"]},
        {
            "code": "chat_partly_missing",
            "message": es.PUBLIC_WARNINGS["chat_partly_missing"],
            "reason": "download_failed",
        },
    ]
    assert doc["result"]["warnings"] == doc["job"]["warnings"]
    assert summary["warning_count"] == 2
    # Forward-compatible with PR #360's window_scores.
    assert doc["result"]["window_scores"] == ws


def test_export_job_drops_mismatched_caption_export_id_and_final_mp4_profanity(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    del fake_encode
    out, work = tmp_path / "sample", tmp_path / "work"
    work.mkdir()
    handler = _make_handler(
        caption_export_ids={"c002": "exp_DIFFERENT"},
        caption_statuses={"c003": "none"},
    )
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(handler)),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    review = es.Review()
    # Final MP4 transcript catches profanity on c004 that wasn't in the render's JSON captions.
    summary, dropped, curation = es.export_job(
        api,
        JOB_ID,
        out,
        work,
        renders=RENDERS,
        top=10,
        drops=set(),
        images=images,
        report=lambda _line: None,
        review=review,
        transcribe=lambda path, _dur: PROFANE if path.name == "c004.mp4" else CLEAN,
    )
    assert summary["candidate_count"] == 0
    assert [(d["candidate_id"], d["reason"]) for d in dropped] == [
        ("c001", "language"),
        ("c002", "captions_unverified"),
        ("c003", "captions_unverified"),
        ("c004", "language"),
    ]
    # Only confirmed language drops count in hidden_for_language; unverifiable captions separate.
    assert curation["hidden"] == 4
    assert curation["hidden_for_language"] == 2
    assert curation["hidden_unverified_captions"] == 2
    assert not (out / "media" / JOB_ID / "c004.mp4").exists()
    assert not (out / "media" / JOB_ID / "c004-source.mp4").exists()
    assert "final MP4 transcript:" in "\n".join(review.lines)


def test_export_job_leaves_out_clips_dropped_by_hand(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    del fake_encode
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(_make_handler())),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    (tmp_path / "work").mkdir()
    summary, dropped, _curation = es.export_job(
        api,
        JOB_ID,
        tmp_path / "sample",
        tmp_path / "work",
        renders=RENDERS,
        top=1,
        drops={(JOB_ID, "c001")},
        images=images,
        report=lambda _line: None,
        review=es.Review(),
        transcribe=None,
    )
    assert dropped == [{"job_id": JOB_ID, "candidate_id": "c001", "reason": "dropped by hand"}]
    assert summary["candidate_count"] == 0


def test_sandbox_cold_cache_never_writes_to_source_library(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    """End-to-end sandbox over a WAL JobStore with cold caches leaves source untouched."""
    src_artifacts = tmp_path / "src_artifacts"
    src_data = tmp_path / "src_data"
    src_artifacts.mkdir()
    src_data.mkdir()

    # Create tiny real MP4s: one finished clip export and one VOD video segment (no caches exist!).
    clip_file = make_test_media(
        name="src_artifacts/exports/exp_c001.mp4",
        duration_s=3.0,
        video_size=(180, 320),
        frame_rate=10,
        tone_hz=None,
    )
    # Local video attached to the job (exercises video_path clearing + cold preview prep).
    local_video = make_test_media(
        name="src_data/local_vod.mp4",
        duration_s=15.0,
        video_size=(320, 180),
        frame_rate=10,
        tone_hz=None,
    )
    result_path = src_artifacts / "analysis" / f"{JOB_ID}.json"
    result = AnalysisResult(
        generated_at=T_DT,
        vod=VodSummary(
            video_id=VIDEO_ID,
            title="Cold Cache VOD",
            broadcaster_id="42",
            broadcaster_display_name="Streamer",
            duration_s=15.0,
            created_at=T_DT,
        ),
        scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
        n_viewer_clips_total=0,
        warnings=(
            AnalysisWarning(
                code="audio_partly_silent",
                message=f"Private failure on {local_video}",
            ),
        ),
        candidates=(
            Candidate(
                candidate_id="c001",
                rank=1,
                score=2.5,
                start_s=3.0,
                end_s=6.0,
                source="discovered",
                n_viewer_clips=0,
                top_signals=("chat_rate",),
                title="Cold cache moment",
                reason="Chat spiked.",
                display_score=84,
                grades=CandidateGrades(
                    chat=SignalGrade(grade="A", note="Busy chat"),
                    audio=SignalGrade(grade="B", note="Loud"),
                    viewer_clips=SignalGrade(grade=None, note="No viewer clips"),
                ),
            ),
        ),
    )
    write_result_json(result_path, result)

    store = JobStore(src_artifacts / "library.db")
    try:
        store.upsert_job(
            StoredJobRecord(
                job_id=JOB_ID,
                seq=1,
                runner="pipeline",
                video_id=VIDEO_ID,
                video_path=str(local_video),
                state="done",
                title="Cold Cache VOD",
                broadcaster_id="42",
                broadcaster_display_name="Streamer",
                broadcaster_login="streamer",
                duration_s=15.0,
                thumbnail_url=None,
                candidate_count=1,
                result_path=result_path,
                progress=None,
                warnings=result.warnings,
                error=None,
                created_at=T_DT,
                started_at=T_DT,
                updated_at=T_DT,
                finished_at=T_DT,
                options=JobOptions(),
            )
        )
        store.upsert_render(
            StoredRenderRecord(
                render_id="exp_c001",
                job_id=JOB_ID,
                kind="export",
                video_id=VIDEO_ID,
                captions=True,
                request=CreateExportRequest(
                    job_id=JOB_ID,
                    candidate_id="c001",
                    start_s=3.0,
                    end_s=6.0,
                    layout="center_crop",
                    captions=True,
                ),
                segments=(HighlightsSegment(candidate_id="c001", start_s=3.0, end_s=6.0),),
                order="chronological",
                state="done",
                progress=None,
                error=None,
                file=clip_file,
                filename="streamer_clip.mp4",
                duration_s=3.0,
                created_at=T_DT,
                started_at=T_DT,
                updated_at=T_DT,
                finished_at=T_DT,
                automatic=True,
            )
        )
    finally:
        store.close()

    # Confirm caches are completely cold/absent in the source library.
    assert not (src_artifacts / "cache").exists()
    assert not (src_artifacts / "media").exists()

    before_artifacts = _tree_snapshot(src_artifacts)
    before_data = _tree_snapshot(src_data)

    def fake_transcriber(wav: Path, /) -> list[Word]:
        assert wav.is_file()
        return [
            Word(text="Clean", start_s=0.2, end_s=0.6),
            Word(text="moment", start_s=0.7, end_s=1.1),
        ]

    source = es.Source(src_artifacts, src_data)
    sandbox_root = tmp_path / "sandbox"
    out = tmp_path / "out"
    downloads = tmp_path / "downloads"
    downloads.mkdir()

    sandbox = es.build_sandbox(source, [JOB_ID], sandbox_root, top=10)
    with es.sandbox_api(
        source, sandbox, allow_download=False, transcriber=fake_transcriber
    ) as client:
        images = httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(404)))
        summary, dropped, curation = es.export_job(
            es.Api(client),
            JOB_ID,
            out,
            downloads,
            renders=sandbox.renders[JOB_ID],
            unrendered=sandbox.unrendered[JOB_ID],
            top=10,
            drops=set(),
            images=images,
            report=lambda _line: None,
            review=es.Review(),
            transcribe=lambda _p, _d: "Clean moment",
        )

    assert dropped == []
    assert summary["candidate_count"] == 1
    assert summary["video_path"] is None
    assert curation["tour_candidate_id"] == "c001"
    # Cold caches WERE built inside the sandbox (proving preview, filmstrip and captions ran).
    assert (sandbox.artifacts / "cache" / "captions" / "exp_c001.json").is_file()
    assert (out / "media" / JOB_ID / "c001.mp4").is_file()
    assert (out / "media" / JOB_ID / "c001-source.mp4").is_file()
    assert (out / "media" / JOB_ID / "c001-filmstrip.jpg").is_file()
    # The source artifacts and data directories are 100% untouched.
    assert _tree_snapshot(src_artifacts) == before_artifacts
    assert _tree_snapshot(src_data) == before_data


def test_failed_rerun_preserves_existing_out_and_cleans_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Medium 1: a failed rerun leaves the previous sample set untouched and removes staging."""
    src_artifacts = tmp_path / "src_artifacts"
    src_data = tmp_path / "src_data"
    src_artifacts.mkdir()
    src_data.mkdir()
    JobStore(src_artifacts / "library.db").close()

    out = tmp_path / "sample_out"
    out.mkdir()
    es._write_marker(out, es.OUT_MARKER)
    (out / "index.json").write_text('{"format": 2, "jobs": []}', encoding="utf-8")
    (out / "marker.txt").write_text("previous-good-set", encoding="utf-8")
    review_log = tmp_path / "review.txt"

    def fail_build(*_args: object, **_kwargs: object) -> es.Sandbox:
        raise RuntimeError("simulated mid-run failure")

    monkeypatch.setattr(es, "build_sandbox", fail_build)
    runner = CliRunner()
    result = runner.invoke(
        es.app,
        [
            "--job",
            JOB_ID,
            "--source-artifacts",
            str(src_artifacts),
            "--source-data",
            str(src_data),
            "--out",
            str(out),
            "--review-log",
            str(review_log),
            "--no-screen-final",
        ],
    )
    assert result.exit_code == 1
    assert (out / "marker.txt").read_text(encoding="utf-8") == "previous-good-set"
    assert not list(tmp_path.glob(".sample_out.staging-*"))


def test_validate_out_rejects_bidirectional_overlaps_and_replace_keeps_sibling_intact(
    tmp_path: Path,
) -> None:
    """Blocker: reject --out overlapping source in EITHER direction; unique backup on swap."""
    parent = tmp_path / "workspace"
    src_artifacts = parent / "artifacts"
    src_data = parent / "data"
    src_artifacts.mkdir(parents=True)
    src_data.mkdir(parents=True)
    (src_artifacts / "sentinel.txt").write_text("keep-artifacts", encoding="utf-8")
    (src_data / "sentinel.txt").write_text("keep-data", encoding="utf-8")
    roots = (src_artifacts, src_data)

    # Direction 1: --out inside source.
    with pytest.raises(typer.BadParameter, match="overlaps the source library"):
        es.validate_out(src_artifacts / "sample", roots)
    with pytest.raises(typer.BadParameter, match="overlaps the source library"):
        es.validate_out(src_data / "sample", roots)

    # Direction 2: source inside --out (even if --out has an index.json!).
    (parent / "index.json").write_text('{"format": 2, "jobs": []}', encoding="utf-8")
    with pytest.raises(typer.BadParameter, match="overlaps the source library"):
        es.validate_out(parent, roots)

    # Unrelated regular file or non-empty folder without the exporter ownership marker.
    file_path = tmp_path / "not_a_dir"
    file_path.write_text("x", encoding="utf-8")
    with pytest.raises(typer.BadParameter, match="isn't a folder"):
        es.validate_out(file_path, roots)
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    (unrelated / "index.json").write_text('{"format": 2, "jobs": []}', encoding="utf-8")
    (unrelated / "important.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(typer.BadParameter, match=r"\.autoclipper-sample-out"):
        es.validate_out(unrelated, roots)

    # Non-empty --review-dir without its ownership marker is also refused (never wiped!).
    unrelated_review = tmp_path / "unrelated_review"
    unrelated_review.mkdir()
    (unrelated_review / "keep-me.txt").write_text("user-file", encoding="utf-8")
    with pytest.raises(typer.BadParameter, match=r"\.autoclipper-sample-review"):
        es.validate_review_dir(unrelated_review, roots, tmp_path / "fresh_out")
    assert (unrelated_review / "keep-me.txt").read_text(encoding="utf-8") == "user-file"
    # Once it carries the verified exporter marker, reuse is allowed.
    es._write_marker(unrelated_review, es.REVIEW_MARKER)
    es.validate_review_dir(unrelated_review, roots, tmp_path / "fresh_out")

    # Predictable `.sample.old` sibling (e.g. an unrelated or source folder) is NEVER deleted.
    out = tmp_path / "sample"
    out.mkdir()
    es._write_marker(out, es.OUT_MARKER)
    (out / "index.json").write_text('{"format": 2, "jobs": []}', encoding="utf-8")
    predictable_sibling = tmp_path / ".sample.old"
    predictable_sibling.mkdir()
    (predictable_sibling / "important.txt").write_text("do-not-delete", encoding="utf-8")
    staged = tmp_path / ".sample.staging-test"
    staged.mkdir()
    es._write_marker(staged, es.OUT_MARKER)
    (staged / "index.json").write_text('{"format": 2, "jobs": [], "v": 2}', encoding="utf-8")

    es.replace_folder(staged, out)
    assert (predictable_sibling / "important.txt").read_text(encoding="utf-8") == "do-not-delete"
    assert json.loads((out / "index.json").read_text(encoding="utf-8"))["v"] == 2
    assert (src_artifacts / "sentinel.txt").read_text(encoding="utf-8") == "keep-artifacts"
    assert (src_data / "sentinel.txt").read_text(encoding="utf-8") == "keep-data"


def test_review_log_review_dir_and_zip_rejected_inside_out_and_excluded_from_zip(
    tmp_path: Path,
) -> None:
    """High: reject non-public outputs inside --out and never pack transcripts into the ZIP."""
    src_artifacts = tmp_path / "src_artifacts"
    src_data = tmp_path / "src_data"
    src_artifacts.mkdir()
    src_data.mkdir()
    JobStore(src_artifacts / "library.db").close()
    out = tmp_path / "sample_out"
    out.mkdir()
    runner = CliRunner()

    def invoke(*extra: str) -> int:
        return runner.invoke(
            es.app,
            [
                "--job",
                JOB_ID,
                "--source-artifacts",
                str(src_artifacts),
                "--source-data",
                str(src_data),
                "--out",
                str(out),
                "--no-screen-final",
                *extra,
            ],
        ).exit_code

    assert invoke("--review-log", str(out / "review.txt")) != 0
    assert invoke("--review-dir", str(out / "review")) != 0
    assert invoke("--zip", str(out / "sample.zip")) != 0
    # Valid sample tree with one job and one structured candidate export (plus OUT_MARKER).
    clip = out / "media" / JOB_ID / "c004.mp4"
    clip.parent.mkdir(parents=True)
    clip.write_bytes(b"mp4")
    _write_minimal_sample_tree(out, clip)
    es._write_marker(out, es.OUT_MARKER)
    with pytest.raises(typer.BadParameter, match="overlaps the sample output folder"):
        es.write_zip(out, out / "nested.zip")

    # Stray transcript or stray MP4 under --out MUST be rejected (never archived).
    stray_transcript = out / "media" / "transcripts.txt"
    stray_transcript.write_text(PROFANE, encoding="utf-8")
    with pytest.raises(RuntimeError, match="unexpected file"):
        es.write_zip(out, tmp_path / "clean.zip")
    stray_transcript.unlink()

    stray_mp4 = out / "media" / "unreferenced.mp4"
    stray_mp4.write_bytes(b"stray-mp4")
    with pytest.raises(RuntimeError, match="unexpected file"):
        es.write_zip(out, tmp_path / "clean.zip")
    stray_mp4.unlink()

    # A neighboring sentinel at the old fixed `.zip.part` path MUST survive write_zip untouched.
    clean_zip = tmp_path / "clean.zip"
    part_sentinel = tmp_path / "clean.zip.part"
    part_sentinel.write_bytes(b"KEEP-PART-SENTINEL")
    es.write_zip(out, clean_zip)
    assert part_sentinel.read_bytes() == b"KEEP-PART-SENTINEL"
    with zipfile.ZipFile(clean_zip) as archive:
        names = set(archive.namelist())
        assert es.OUT_MARKER not in names
        assert names == {"index.json", f"jobs/{JOB_ID}.json", f"media/{JOB_ID}/c004.mp4"}


def test_public_result_projects_pr_360_window_scores_and_viewer_moments() -> None:
    """High: preserve #360's full window_scores and viewer_moments schema, filtering dropped IDs."""
    fixture_path = es.REPO_ROOT / "tests" / "fixtures" / "result-example-360.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))

    # Curate away c002 (keeping c001 and c003).
    projected = es.public_result(fixture, keep=["c001", "c003"], warnings=[])

    assert [c["candidate_id"] for c in projected["candidates"]] == ["c001", "c003"]
    ws = projected["window_scores"]
    orig_ws = fixture["window_scores"]
    for field_name in (
        "start_s",
        "window_s",
        "stride_s",
        "scores",
        "smoothed",
        "smooth_windows",
        "min_gap_s",
        "rules_applied",
        "peak_indices",
        "kept_peak_indices",
    ):
        assert ws[field_name] == orig_ws[field_name]
    assert ws["candidate_peaks"] == [
        {"candidate_id": "c001", "window_index": 13},
        {"candidate_id": "c003", "window_index": 5},
    ]
    assert projected["viewer_moments"] == fixture["viewer_moments"]
    es.assert_public(projected, "pr360")


def test_public_result_keeps_whether_the_number_is_a_model_rating() -> None:
    """#47: the sample shows a model's rating as one, and a grade-based score as before."""
    fixture_path = es.REPO_ROOT / "tests" / "fixtures" / "result-example-360.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert "display_score_is_model_rating" not in es.public_result(
        fixture, keep=["c001"], warnings=[]
    )
    rated = es.public_result(
        {**fixture, "display_score_is_model_rating": True}, keep=["c001"], warnings=[]
    )
    assert rated["display_score_is_model_rating"] is True
    es.assert_public(rated, "rated")


def test_public_options_and_result_carry_clip_count_when_present() -> None:
    assert es.public_options({"clip_count": 12, "clip_length": "auto"}) == {
        "clip_count": 12,
        "clip_length": "auto",
    }
    assert es.public_options({"clip_count": None, "clip_length": "auto"}) == {
        "clip_count": None,
        "clip_length": "auto",
    }
    fixture_path = es.REPO_ROOT / "tests" / "fixtures" / "result-example-360.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert "clip_count" not in es.public_result(fixture, keep=["c001"], warnings=[])
    counted = es.public_result({**fixture, "clip_count": 5}, keep=["c001"], warnings=[])
    assert counted["clip_count"] == 5
    es.assert_public(counted, "counted")


def test_public_result_keeps_what_each_window_score_is_made_from() -> None:
    """#360's score trace (base scores, rules, chat and loudness) ships; unknown keys don't."""
    fixture_path = es.REPO_ROOT / "tests" / "fixtures" / "result-example-360.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    ws = fixture["window_scores"]
    n = len(ws["scores"])
    signals = {
        "chat_rate": [0.5] * n,
        "chat_z": [None] + [0.25] * (n - 1),
        "chat_mean": 0.4,
        "chat_std": 0.2,
        "loudness": [0.1] * n,
        "loudness_z": [1.5] * n,
        "loudness_mean": 0.05,
        "loudness_std": 0.03,
    }
    fixture["window_scores"] = {
        **ws,
        "base_scores": [s + 0.1 for s in ws["scores"]],
        "rules_median": 0.3,
        "clip_points": [0.25] * n,
        "rule_adjustments": [
            {"window_index": 2, "flags": ["chat_only"], "factor": 0.5, "debug": "private"}
        ],
        "signals": {**signals, "raw_path": "C:/private/chat.parquet"},
    }

    projected = es.public_result(fixture, keep=["c001", "c003"], warnings=[])["window_scores"]

    assert projected["base_scores"] == fixture["window_scores"]["base_scores"]
    assert projected["rules_median"] == 0.3
    assert projected["clip_points"] == [0.25] * n
    assert projected["rule_adjustments"] == [
        {"window_index": 2, "flags": ["chat_only"], "factor": 0.5}
    ]
    assert projected["signals"] == signals
    es.assert_public(projected, "trace")

    # A result saved before the trace ships without it.
    older = es.public_result(
        json.loads(fixture_path.read_text(encoding="utf-8")), keep=["c001"], warnings=[]
    )["window_scores"]
    assert not {"base_scores", "rules_median", "rule_adjustments", "signals"} & set(older)


def _write_minimal_sample_tree(
    sample_dir: Path,
    clip_path: Path,
    *,
    include_walkthrough: bool = True,
) -> Path:
    """Create a valid sample folder referencing `clip_path` under `sample_dir`."""
    (sample_dir / "jobs").mkdir(parents=True, exist_ok=True)
    rel_clip = clip_path.relative_to(sample_dir).as_posix()
    result_doc: dict[str, Any] = {
        "candidates": [{"candidate_id": "c004", "rank": 4}],
        "n_viewer_clips_total": 1,
    }
    if include_walkthrough:
        result_doc["window_scores"] = {
            "start_s": 0.0,
            "window_s": 10.0,
            "stride_s": 10.0,
            "scores": [1.0, 2.0],
            "smoothed": [1.2, 1.8],
            "smooth_windows": 3,
            "min_gap_s": 60.0,
            "rules_applied": False,
            "peak_indices": [1],
            "kept_peak_indices": [1],
            "candidate_peaks": [{"candidate_id": "c004", "window_index": 1}],
        }
        result_doc["viewer_moments"] = [{"start_s": 100.0, "end_s": 104.0, "n_clips": 1}]
    job_doc = {
        "job": {"job_id": JOB_ID},
        "result": result_doc,
        "candidates": {
            "c004": {
                "captions": {
                    "status": "ready",
                    "export_id": "exp_c004",
                    "start_s": 100.0,
                    "end_s": 104.0,
                    "lines": [
                        {"text": "First cue", "start_s": 100.5, "end_s": 101.5, "words": []},
                        {"text": "Second cue", "start_s": 102.0, "end_s": 103.5, "words": []},
                    ],
                },
                "export": {
                    "export_id": "exp_c004",
                    "captions": True,
                    "start_s": 100.0,
                    "end_s": 104.0,
                    "download_url": rel_clip,
                },
            }
        },
    }
    (sample_dir / "jobs" / f"{JOB_ID}.json").write_text(json.dumps(job_doc), encoding="utf-8")
    (sample_dir / "index.json").write_text(
        json.dumps({"format": 2, "jobs": [{"job_id": JOB_ID}]}), encoding="utf-8"
    )
    return sample_dir


def test_visual_caption_contact_sheets_multi_page_38_cues_and_legacy_full_playback(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    """Split 37+ renderer cues across pages with no skips; legacy requires full_playback."""
    sample_dir = tmp_path / "sample"
    review_dir = tmp_path / "review"
    zip_path = tmp_path / "sample-data-v2.zip"
    clip_path = make_test_media(
        name="sample/media/job_x/c004.mp4",
        duration_s=4.0,
        video_size=(180, 320),
        frame_rate=10,
        tone_hz=None,
    )
    _write_minimal_sample_tree(sample_dir, clip_path)

    # Part 1: Recorded renderer cues with 38 cues (including cues only 0.1 s apart!).
    cues_38 = [
        {"text": f"Cue {i}", "start_s": round(i * 0.1, 2), "end_s": round(i * 0.1 + 0.08, 2)}
        for i in range(38)
    ]
    rendered_pages: list[int] = []

    def count_page(video: Path, frame_indices: Sequence[int], target: Path) -> int:
        assert video == clip_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"jpg-page")
        rendered_pages.append(len(frame_indices))
        return len(frame_indices)

    record_path = es.write_caption_review(
        sample_dir,
        review_dir,
        rendered_cues={"exp_c004": cues_38},
        build_page=count_page,
    )
    assert es._has_marker(review_dir, es.REVIEW_MARKER)
    record = json.loads(record_path.read_text(encoding="utf-8"))
    entry = record["exports"]["exp_c004"]
    assert entry["cue_source"] == "rendered"
    assert entry["needs_full_playback"] is False
    assert entry["cue_count"] == 38
    assert entry["covered_cue_count"] == 38
    assert entry["uncovered_cue_count"] == 0
    assert entry["frame_count"] == 38
    assert rendered_pages == [24, 14]
    assert len(entry["contact_sheets"]) == 2
    for sheet_rel in entry["contact_sheets"]:
        assert (review_dir / sheet_rel).is_file()

    # Also test real FFmpeg multi-page contact sheet rendering on the clip.
    ffmpeg_review = tmp_path / "ffmpeg_review"
    real_record_path = es.write_caption_review(
        sample_dir,
        ffmpeg_review,
        rendered_cues={"exp_c004": cues_38[:2]},
    )
    real_entry = json.loads(real_record_path.read_text(encoding="utf-8"))["exports"]["exp_c004"]
    real_sheet = ffmpeg_review / real_entry["contact_sheets"][0]
    assert real_sheet.is_file()
    assert real_sheet.stat().st_size > 1000

    # Approve rendered export -> --pack-only succeeds.
    record["exports"]["exp_c004"]["approved"] = True
    record["exports"]["exp_c004"]["reviewed_by"] = "owner"
    record_path.write_text(json.dumps(record, indent=2), encoding="utf-8")

    runner = CliRunner()
    ok = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(zip_path),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert ok.exit_code == 0, ok.output
    assert zip_path.is_file()

    # Part 2: Legacy render (no recorded renderer cue timings) -> needs_full_playback=True.
    legacy_review = tmp_path / "legacy_review"
    legacy_record_path = es.write_caption_review(
        sample_dir,
        legacy_review,
        rendered_cues={},  # exp_c004 missing -> legacy render
        build_page=count_page,
    )
    legacy_record = json.loads(legacy_record_path.read_text(encoding="utf-8"))
    legacy_entry = legacy_record["exports"]["exp_c004"]
    assert legacy_entry["cue_source"] == "legacy"
    assert legacy_entry["needs_full_playback"] is True
    assert legacy_entry["full_playback"] is False

    # approved=True WITHOUT full_playback=True MUST be refused!
    legacy_record["exports"]["exp_c004"]["approved"] = True
    legacy_record_path.write_text(json.dumps(legacy_record, indent=2), encoding="utf-8")
    with pytest.raises(RuntimeError, match="full_playback=true"):
        es.verify_caption_approval(sample_dir, legacy_record_path)

    blocked = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(tmp_path / "legacy.zip"),
            "--approve-captions",
            str(legacy_record_path),
        ],
    )
    assert blocked.exit_code == 1
    assert not (tmp_path / "legacy.zip").exists()

    # Setting full_playback=True unlocks packing.
    legacy_record["exports"]["exp_c004"]["full_playback"] = True
    legacy_record_path.write_text(json.dumps(legacy_record, indent=2), encoding="utf-8")
    es.verify_caption_approval(sample_dir, legacy_record_path)
    legacy_ok = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(tmp_path / "legacy.zip"),
            "--approve-captions",
            str(legacy_record_path),
        ],
    )
    assert legacy_ok.exit_code == 0, legacy_ok.output

    # Mutating the shipped MP4 invalidates approval (clip_sha256 mismatch).
    clip_path.write_bytes(clip_path.read_bytes() + b"tampered")
    with pytest.raises(RuntimeError, match="hash changed"):
        es.verify_caption_approval(sample_dir, record_path)


def test_short_cue_0_to_005s_on_real_30fps_render_and_uncovered_cue_requires_full_playback(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    """Real 30 fps 0-0.05 s cue selects an in-interval frame; uncovered cues force full playback."""
    from autoclipper.export.captions import CaptionLine, ffmpeg_supports_subtitles
    from autoclipper.export.clip import ClipSpec, render_clip
    from autoclipper.export.cut import Interval
    from autoclipper.ffmpeg import ffmpeg_command, run_command

    if not ffmpeg_supports_subtitles():
        pytest.skip("FFmpeg built without libass subtitles filter")

    src = make_test_media(
        name="src30.mp4",
        duration_s=1.0,
        video_size=(320, 180),
        frame_rate=30,
        tone_hz=440.0,
    )
    sample_dir = tmp_path / "sample"
    clip_path = sample_dir / "media" / JOB_ID / "c004.mp4"
    clip_path.parent.mkdir(parents=True)

    words = [
        Word("A", 0.0, 0.01),
        Word("B", 0.01, 0.02),
        Word("C", 0.02, 0.03),
        Word("D", 0.03, 0.04),
        Word("E", 0.04, 0.05),
        Word("SECOND", 0.05, 0.50),
    ]
    burned: list[CaptionLine] = []
    render_clip(
        ClipSpec(
            source=src,
            interval=Interval(0.0, 1.0),
            output=clip_path,
            layout="center_crop",
            captions=True,
        ),
        transcriber=lambda _wav: words,
        on_caption_lines=burned.extend,
    )
    assert [(line.start_s, line.end_s) for line in burned] == [(0.0, 0.05), (0.05, 0.5)]

    frame_times = es.video_frame_timestamps(clip_path)
    assert len(frame_times) >= 25
    assert frame_times[0] == pytest.approx(0.0, abs=1e-4)
    assert frame_times[1] == pytest.approx(1 / 30, abs=1e-3)
    assert frame_times[2] == pytest.approx(2 / 30, abs=1e-3)

    cues = [{"text": ln.text, "start_s": ln.start_s, "end_s": ln.end_s} for ln in burned]
    plan = es.select_cue_frames(cues, frame_times)
    assert plan.fully_covered is True
    assert plan.covered_cue_count == 2
    assert plan.uncovered_cue_count == 0
    # Cue 0 (0..0.05 s) MUST pick a frame strictly < 0.05 s (index 0 or 1, NOT frame 2!).
    assert plan.frame_indices[0] in (0, 1)
    assert 0.0 <= plan.frame_times_s[0] < 0.05
    # Cue 1 (0.05..0.50 s) MUST pick a frame strictly inside [0.05, 0.50).
    assert 0.05 <= plan.frame_times_s[1] < 0.50
    assert plan.frame_indices[0] != plan.frame_indices[1]

    # Verify the two extracted frames actually render different pixels (Cue 0 vs Cue 1).
    frames_bytes: list[bytes] = []
    for i, idx in enumerate(plan.frame_indices):
        ppm = tmp_path / f"frame_{i}.ppm"
        run_command(
            ffmpeg_command(
                "-y",
                "-i",
                clip_path,
                "-vf",
                f"select=eq(n\\,{idx})",
                "-fps_mode",
                "passthrough",
                "-frames:v",
                "1",
                ppm,
            ),
            timeout_s=30.0,
        )
        frames_bytes.append(ppm.read_bytes())
    assert frames_bytes[0] != frames_bytes[1]

    # End-to-end contact sheet review succeeds with needs_full_playback=False.
    _write_minimal_sample_tree(sample_dir, clip_path)
    review_ok = es.write_caption_review(
        sample_dir, tmp_path / "review_ok", rendered_cues={"exp_c004": cues}
    )
    ok_entry = json.loads(review_ok.read_text(encoding="utf-8"))["exports"]["exp_c004"]
    assert ok_entry["needs_full_playback"] is False
    assert ok_entry["covered_cue_count"] == 2
    assert ok_entry["uncovered_cue_count"] == 0
    assert (tmp_path / "review_ok" / ok_entry["contact_sheets"][0]).stat().st_size > 1000

    # A cue with NO 30 fps frame inside its interval (0.01..0.03 s falls between 0.0 and 0.0333 s)
    # MUST mark the export needs_full_playback=True and block approval without full_playback=True.
    uncovered_cues = [
        {"text": "Missed", "start_s": 0.01, "end_s": 0.03},
        {"text": "Shown", "start_s": 0.05, "end_s": 0.50},
    ]
    uncovered_plan = es.select_cue_frames(uncovered_cues, frame_times)
    assert uncovered_plan.fully_covered is False
    assert uncovered_plan.covered_cue_count == 1
    assert uncovered_plan.uncovered_cue_count == 1

    review_uncov = es.write_caption_review(
        sample_dir, tmp_path / "review_uncov", rendered_cues={"exp_c004": uncovered_cues}
    )
    rec = json.loads(review_uncov.read_text(encoding="utf-8"))
    uncov_entry = rec["exports"]["exp_c004"]
    assert uncov_entry["cue_source"] == "rendered"
    assert uncov_entry["needs_full_playback"] is True
    assert uncov_entry["uncovered_cue_count"] == 1
    assert uncov_entry["full_playback"] is False
    rec["exports"]["exp_c004"]["approved"] = True
    review_uncov.write_text(json.dumps(rec, indent=2), encoding="utf-8")
    with pytest.raises(RuntimeError, match="full_playback=true"):
        es.verify_caption_approval(sample_dir, review_uncov)
    rec["exports"]["exp_c004"]["full_playback"] = True
    review_uncov.write_text(json.dumps(rec, indent=2), encoding="utf-8")
    es.verify_caption_approval(sample_dir, review_uncov)


def test_pack_only_guards_source_roots_non_zip_targets_stray_files_and_walkthrough_fields(
    tmp_path: Path,
) -> None:
    """Enforce source guards, .zip target, structured manifest and #360 check in --pack-only."""
    src_artifacts = tmp_path / "src_artifacts"
    src_data = tmp_path / "src_data"
    src_artifacts.mkdir()
    src_data.mkdir()
    db_sentinel = src_artifacts / "library.db"
    db_sentinel.write_bytes(b"SQLITE-SENTINEL-DO-NOT-TOUCH")

    sample_dir = tmp_path / "sample"
    clip_path = sample_dir / "media" / JOB_ID / "c004.mp4"
    clip_path.parent.mkdir(parents=True)
    clip_path.write_bytes(b"real-clip-bytes")
    _write_minimal_sample_tree(sample_dir, clip_path, include_walkthrough=True)

    review_dir = tmp_path / "review"
    record_path = es.write_caption_review(
        sample_dir,
        review_dir,
        rendered_cues={"exp_c004": [{"text": "Hi", "start_s": 0.5, "end_s": 1.0}]},
        probe_frames=lambda _p: [0.0, 0.5, 0.75, 1.0],
        build_page=lambda _v, t, p: (
            p.parent.mkdir(parents=True, exist_ok=True),
            p.write_bytes(b"j"),
            len(t),
        )[2],
    )
    record = json.loads(record_path.read_text(encoding="utf-8"))
    record["exports"]["exp_c004"]["approved"] = True
    record_path.write_text(json.dumps(record, indent=2), encoding="utf-8")

    runner = CliRunner()

    # 1. --zip pointing at <source-artifacts>/library.db MUST be refused & file untouched!
    res_db = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--source-artifacts",
            str(src_artifacts),
            "--source-data",
            str(src_data),
            "--out",
            str(sample_dir),
            "--zip",
            str(db_sentinel),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_db.exit_code != 0
    assert db_sentinel.read_bytes() == b"SQLITE-SENTINEL-DO-NOT-TOUCH"

    # 2. --zip with .zip extension inside source-artifacts MUST also be refused.
    res_inside_src = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--source-artifacts",
            str(src_artifacts),
            "--source-data",
            str(src_data),
            "--out",
            str(sample_dir),
            "--zip",
            str(src_artifacts / "sample.zip"),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_inside_src.exit_code != 0
    assert not (src_artifacts / "sample.zip").exists()

    # 3. Existing file with .zip extension (even non-archive) MUST NOT be overwritten.
    fake_zip = tmp_path / "not_really_a_zip.zip"
    fake_zip.write_bytes(b"NOT-A-ZIP-SENTINEL")
    res_non_archive = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(fake_zip),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_non_archive.exit_code != 0
    assert fake_zip.read_bytes() == b"NOT-A-ZIP-SENTINEL"

    # 4. Stray MP4 and stray transcript under --out MUST be rejected by --pack-only.
    out_zip = tmp_path / "good.zip"
    stray_mp4 = sample_dir / "media" / JOB_ID / "stray.mp4"
    stray_mp4.write_bytes(b"unreferenced-video")
    res_stray_mp4 = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(out_zip),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_stray_mp4.exit_code == 1
    assert not out_zip.exists()
    stray_mp4.unlink()

    stray_txt = sample_dir / "media" / "transcripts.txt"
    stray_txt.write_text("dropped profanity", encoding="utf-8")
    res_stray_txt = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(out_zip),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_stray_txt.exit_code == 1
    assert not out_zip.exists()
    stray_txt.unlink()

    # 5. Structured manifest: a title pointing at a private transcript MUST NOT allow it in.
    index_path = sample_dir / "index.json"
    orig_index = index_path.read_text(encoding="utf-8")
    private_txt = sample_dir / "media" / "private_transcript.txt"
    private_txt.write_text("private notes", encoding="utf-8")
    poisoned_index = json.loads(orig_index)
    poisoned_index["jobs"][0]["title"] = "media/private_transcript.txt"
    index_path.write_text(json.dumps(poisoned_index), encoding="utf-8")
    res_title_ref = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(out_zip),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_title_ref.exit_code == 1
    assert not out_zip.exists()
    private_txt.unlink()
    index_path.write_text(orig_index, encoding="utf-8")

    # 6. Structured manifest: index export pointing at an unapproved MP4 MUST be rejected.
    rogue_mp4 = sample_dir / "media" / JOB_ID / "rogue.mp4"
    rogue_mp4.write_bytes(b"unapproved-burned-captions")
    poisoned_exports = json.loads(orig_index)
    poisoned_exports["jobs"][0]["exports"] = [
        {
            "render_id": "exp_rogue",
            "candidate_id": "c999",
            "download_url": f"media/{JOB_ID}/rogue.mp4",
        }
    ]
    index_path.write_text(json.dumps(poisoned_exports), encoding="utf-8")
    res_rogue_exp = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(sample_dir),
            "--zip",
            str(out_zip),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_rogue_exp.exit_code == 1
    assert "doesn't match a validated candidate export" in res_rogue_exp.output
    assert not out_zip.exists()
    rogue_mp4.unlink()
    index_path.write_text(orig_index, encoding="utf-8")

    # 7. Missing #360 walkthrough fields fail by default — INCLUDING when window_scores exists
    #    but viewer_moments is absent with n_viewer_clips_total=None (tells operator to retry).
    legacy_sample = tmp_path / "legacy_sample"
    legacy_clip = legacy_sample / "media" / JOB_ID / "c004.mp4"
    legacy_clip.parent.mkdir(parents=True)
    legacy_clip.write_bytes(b"real-clip-bytes")
    _write_minimal_sample_tree(legacy_sample, legacy_clip, include_walkthrough=True)
    legacy_job_path = legacy_sample / "jobs" / f"{JOB_ID}.json"
    legacy_job = json.loads(legacy_job_path.read_text(encoding="utf-8"))
    legacy_job["result"]["n_viewer_clips_total"] = None
    legacy_job["result"].pop("viewer_moments", None)
    legacy_job_path.write_text(json.dumps(legacy_job), encoding="utf-8")

    res_missing_vm = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--out",
            str(legacy_sample),
            "--zip",
            str(tmp_path / "legacy_out.zip"),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_missing_vm.exit_code == 1
    assert "retry collection" in res_missing_vm.output
    assert not (tmp_path / "legacy_out.zip").exists()

    res_allowed_legacy = runner.invoke(
        es.app,
        [
            "--pack-only",
            "--allow-legacy-results",
            "--out",
            str(legacy_sample),
            "--zip",
            str(tmp_path / "legacy_out.zip"),
            "--approve-captions",
            str(record_path),
        ],
    )
    assert res_allowed_legacy.exit_code == 0, res_allowed_legacy.output
    assert (tmp_path / "legacy_out.zip").is_file()


def test_forced_sheet_write_error_keeps_previous_set_and_review_dir_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review sheets stage first so a sheet-write error preserves previous --out and review dir."""
    src_artifacts = tmp_path / "src_artifacts"
    src_data = tmp_path / "src_data"
    src_artifacts.mkdir()
    src_data.mkdir()
    JobStore(src_artifacts / "library.db").close()

    out = tmp_path / "sample_out"
    out.mkdir()
    es._write_marker(out, es.OUT_MARKER)
    (out / "index.json").write_text('{"format": 2, "jobs": [], "v": "old"}', encoding="utf-8")
    (out / "marker.txt").write_text("previous-good-set", encoding="utf-8")
    review_dir = tmp_path / "review_out"
    review_dir.mkdir()
    es._write_marker(review_dir, es.REVIEW_MARKER)
    (review_dir / "caption-review.json").write_text('{"old": true}', encoding="utf-8")

    # Stub sandbox & export_job to succeed into staging, then fail during contact-sheet creation!
    monkeypatch.setattr(
        es,
        "build_sandbox",
        lambda _s, _j, root, *, top: es.Sandbox(
            root=root,
            renders={JOB_ID: {"c004": "exp_c004"}},
            unrendered={JOB_ID: []},
            rendered_cues={"exp_c004": [{"text": "Hi", "start_s": 0.5, "end_s": 1.0}]},
        ),
    )

    from contextlib import contextmanager

    @contextmanager
    def _dummy_api(*_args: object, **_kwargs: object) -> Iterator[httpx.Client]:
        yield httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(200)))

    def _fake_export(
        _api: object,
        job_id: str,
        staged: Path,
        *_args: object,
        **_kwargs: object,
    ) -> tuple[dict[str, Any], list[dict[str, str]], dict[str, Any]]:
        clip = staged / "media" / job_id / "c004.mp4"
        clip.parent.mkdir(parents=True, exist_ok=True)
        clip.write_bytes(b"new-clip-bytes")
        _write_minimal_sample_tree(staged, clip, include_walkthrough=True)
        return (
            {"job_id": job_id, "candidate_count": 1, "created_at": T, "finished_at": T},
            [],
            {"top": 1, "hidden": 0, "hidden_for_language": 0, "tour_candidate_id": "c004"},
        )

    def _fail_sheets(*_args: object, **_kwargs: object) -> Path:
        raise OSError("simulated disk full while writing contact sheets")

    monkeypatch.setattr(es, "sandbox_api", _dummy_api)
    monkeypatch.setattr(es, "export_job", _fake_export)
    monkeypatch.setattr(es, "write_caption_review", _fail_sheets)

    runner = CliRunner()
    result = runner.invoke(
        es.app,
        [
            "--job",
            JOB_ID,
            "--source-artifacts",
            str(src_artifacts),
            "--source-data",
            str(src_data),
            "--out",
            str(out),
            "--review-dir",
            str(review_dir),
            "--min-clips",
            "1",
            "--no-screen-final",
        ],
    )
    assert result.exit_code == 1
    # Both previous --out and previous --review-dir stay completely intact; staging cleaned up.
    assert (out / "marker.txt").read_text(encoding="utf-8") == "previous-good-set"
    assert json.loads((out / "index.json").read_text(encoding="utf-8"))["v"] == "old"
    assert json.loads((review_dir / "caption-review.json").read_text(encoding="utf-8")) == {
        "old": True
    }
    assert not list(tmp_path.glob(".sample_out.staging-*"))
    assert not list(tmp_path.glob(".review_out.staging-*"))


def test_failed_review_swap_rolls_back_sample_and_restores_both_folders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed swap on review_dir or log restores ALL prior folders and leaves no backups."""
    old_out = tmp_path / "sample_out"
    old_out.mkdir()
    es._write_marker(old_out, es.OUT_MARKER)
    (old_out / "state.txt").write_text("old-sample", encoding="utf-8")

    old_review = tmp_path / "review_out"
    old_review.mkdir()
    es._write_marker(old_review, es.REVIEW_MARKER)
    (old_review / "state.txt").write_text("old-review", encoding="utf-8")

    old_log = tmp_path / "review.txt"
    old_log.write_text("old-log", encoding="utf-8")

    staged_out = tmp_path / ".sample_out.staging-1"
    staged_out.mkdir()
    (staged_out / "state.txt").write_text("new-sample", encoding="utf-8")

    staged_review = tmp_path / ".review_out.staging-1"
    staged_review.mkdir()
    (staged_review / "state.txt").write_text("new-review", encoding="utf-8")

    staged_log = tmp_path / ".review.txt.part-1"
    staged_log.write_text("new-log", encoding="utf-8")

    real_replace = Path.replace

    # Case 1: review_dir locked during Phase 1 backup (after old_out already moved to backup).
    def fail_on_review_backup(self: Path, target: Path) -> Path:
        if self == old_review:
            raise PermissionError("simulated Windows lock on review_dir")
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", fail_on_review_backup)
    with pytest.raises(PermissionError, match="Windows lock"):
        es.commit_staged_paths(
            [(staged_out, old_out), (staged_review, old_review), (staged_log, old_log)]
        )
    monkeypatch.setattr(Path, "replace", real_replace)
    assert (old_out / "state.txt").read_text(encoding="utf-8") == "old-sample"
    assert (old_review / "state.txt").read_text(encoding="utf-8") == "old-review"
    assert old_log.read_text(encoding="utf-8") == "old-log"
    assert staged_out.is_dir()
    assert staged_review.is_dir()
    assert staged_log.is_file()
    assert not list(tmp_path.glob(".*.backup-*"))

    # Case 2: staged_log move fails during Phase 2 (after BOTH staged_out & staged_review placed).
    def fail_on_log_place(self: Path, target: Path) -> Path:
        if self == staged_log and target == old_log:
            raise PermissionError("simulated lock on review log")
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", fail_on_log_place)
    with pytest.raises(PermissionError, match="lock on review log"):
        es.commit_staged_paths(
            [(staged_out, old_out), (staged_review, old_review), (staged_log, old_log)]
        )
    monkeypatch.setattr(Path, "replace", real_replace)
    assert (old_out / "state.txt").read_text(encoding="utf-8") == "old-sample"
    assert (old_review / "state.txt").read_text(encoding="utf-8") == "old-review"
    assert old_log.read_text(encoding="utf-8") == "old-log"
    assert staged_out.is_dir()
    assert staged_review.is_dir()
    assert staged_log.is_file()
    assert not list(tmp_path.glob(".*.backup-*"))


def test_failed_rollback_names_the_target_and_the_kept_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second lock during the rollback is reported with the backup path, never hidden."""
    monkeypatch.setattr(fsutil, "_RETRIES_LOCKS", False)
    old_out = tmp_path / "sample_out"
    old_out.mkdir()
    (old_out / "state.txt").write_text("old-sample", encoding="utf-8")
    old_review = tmp_path / "review_out"
    old_review.mkdir()
    (old_review / "state.txt").write_text("old-review", encoding="utf-8")
    staged_out = tmp_path / ".sample_out.staging-1"
    staged_out.mkdir()
    staged_review = tmp_path / ".review_out.staging-1"
    staged_review.mkdir()

    real_replace = Path.replace

    def locked(self: Path, target: Path) -> Path:
        # Placing the new review fails, and so does moving the new sample back out of the way.
        if self == staged_review or (self == old_out and target == staged_out):
            raise PermissionError("simulated Windows lock")
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", locked)
    with pytest.raises(es.RestoreIncompleteError) as raised:
        es.commit_staged_paths([(staged_out, old_out), (staged_review, old_review)])
    monkeypatch.setattr(Path, "replace", real_replace)
    message = str(raised.value)
    backups = list(tmp_path.glob(".sample_out.backup-*"))
    assert len(backups) == 1
    assert (backups[0] / "state.txt").read_text(encoding="utf-8") == "old-sample"
    assert str(backups[0]) in message
    assert str(old_out) in message
    # The review folder, which nothing held, is back as it was.
    assert (old_review / "state.txt").read_text(encoding="utf-8") == "old-review"


def test_older_review_formats_never_carry_or_pass_approval(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    """A format 2 approval (from sheets that could miss cues) needs a fresh review."""
    sample_dir = tmp_path / "sample"
    clip_path = make_test_media(
        name="sample/media/job_x/c004.mp4",
        duration_s=2.0,
        video_size=(180, 320),
        frame_rate=10,
        tone_hz=None,
    )
    _write_minimal_sample_tree(sample_dir, clip_path)

    def page(_video: Path, frame_indices: Sequence[int], target: Path) -> int:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"jpg")
        return len(frame_indices)

    cues = {"exp_c004": [{"text": "Hi", "start_s": 0.5, "end_s": 1.5}]}
    record_path = es.write_caption_review(
        sample_dir, tmp_path / "review", rendered_cues=cues, build_page=page
    )
    record = json.loads(record_path.read_text(encoding="utf-8"))
    record["exports"]["exp_c004"]["approved"] = True
    old = dict(record, format=2)
    old_path = tmp_path / "old-review.json"
    old_path.write_text(json.dumps(old), encoding="utf-8")

    with pytest.raises(RuntimeError, match="format 2"):
        es.verify_caption_approval(sample_dir, old_path)
    fresh = es.write_caption_review(
        sample_dir, tmp_path / "review2", rendered_cues=cues, previous=old_path, build_page=page
    )
    assert json.loads(fresh.read_text(encoding="utf-8"))["exports"]["exp_c004"]["approved"] is False

    # The same record at the current format carries over and packs.
    record_path.write_text(json.dumps(record), encoding="utf-8")
    es.verify_caption_approval(sample_dir, record_path)
    carried = es.write_caption_review(
        sample_dir, tmp_path / "review3", rendered_cues=cues, previous=record_path, build_page=page
    )
    carried_entry = json.loads(carried.read_text(encoding="utf-8"))["exports"]["exp_c004"]
    assert carried_entry["approved"] is True


def test_encode_settings_default_near_3_mbps_and_refuse_bad_values() -> None:
    clip = es.clip_encode()
    assert clip[clip.index("-maxrate") + 1] == "3000k"
    assert "scale=720:1280:flags=lanczos" in clip
    source = es.source_encode()
    assert "scale=-2:720:flags=lanczos" in source
    assert source[source.index("-maxrate") + 1] == "3000k"
    assert es.clip_encode("2500k")[clip.index("-maxrate") + 1] == "2500k"
    for bad in ("3", "fast", "50k", "40M"):
        with pytest.raises(ValueError, match="bitrate"):
            es.clip_encode(bad)
    with pytest.raises(ValueError, match="source height"):
        es.source_encode(height=700)


def test_read_rendered_cues_requires_render_tied_sidecar_and_ignores_ass_or_mismatches(
    tmp_path: Path,
) -> None:
    """Accept only `<render>.captions.json` matching render_id + mp4_sha256; reject .ass/legacy."""
    exports_dir = tmp_path / "artifacts" / "exports"
    cache_dir = tmp_path / "artifacts" / "cache" / "captions"
    exports_dir.mkdir(parents=True)
    cache_dir.mkdir(parents=True)
    clip_file = exports_dir / "exp_1.mp4"
    clip_file.write_bytes(b"mp4-content")
    clip_sha = es._file_sha256(clip_file)
    stat = clip_file.stat()
    render = StoredRenderRecord(
        render_id="exp_1",
        job_id=JOB_ID,
        kind="export",
        video_id=VIDEO_ID,
        captions=True,
        request=CreateExportRequest(
            job_id=JOB_ID,
            candidate_id="c001",
            start_s=10.0,
            end_s=20.0,
            layout="center_crop",
            captions=True,
        ),
        segments=(HighlightsSegment(candidate_id="c001", start_s=10.0, end_s=20.0),),
        order="chronological",
        state="done",
        progress=None,
        error=None,
        file=clip_file,
        filename="clip.mp4",
        duration_s=10.0,
        created_at=T_DT,
        started_at=T_DT,
        updated_at=T_DT,
        finished_at=T_DT,
        automatic=True,
    )

    # 1. Legacy cache under cache/captions and adjacent .ass sidecar MUST both return None.
    (cache_dir / "exp_1.json").write_text(
        json.dumps(
            {
                "version": 1,
                "source": "rendered",
                "file": {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns},
                "lines": [{"text": "old cache", "start_s": 0.5, "end_s": 1.0, "words": []}],
            }
        ),
        encoding="utf-8",
    )
    (exports_dir / "exp_1.ass").write_text(
        "[Events]\nDialogue: 0,0:00:01.50,0:00:02.25,Default,,0,0,0,,Hello\n",
        encoding="utf-8",
    )
    assert es._read_rendered_cues(render) is None

    # 2. Sidecar with wrong mp4_sha256 or wrong render_id MUST return None.
    sidecar = clip_file.with_suffix(".captions.json")
    sidecar.write_text(
        json.dumps(
            {
                "version": 1,
                "source": "rendered",
                "render_id": "exp_1",
                "mp4_sha256": "0" * 64,
                "lines": [{"text": "stale", "start_s": 0.4, "end_s": 1.2, "words": []}],
            }
        ),
        encoding="utf-8",
    )
    assert es._read_rendered_cues(render) is None

    sidecar.write_text(
        json.dumps(
            {
                "version": 1,
                "source": "rendered",
                "render_id": "exp_other",
                "mp4_sha256": clip_sha,
                "lines": [{"text": "wrong id", "start_s": 0.4, "end_s": 1.2, "words": []}],
            }
        ),
        encoding="utf-8",
    )
    assert es._read_rendered_cues(render) is None

    # 3. Exact render_id + mp4_sha256 match returns exact cues.
    sidecar.write_text(
        json.dumps(
            {
                "version": 1,
                "source": "rendered",
                "render_id": "exp_1",
                "mp4_sha256": clip_sha,
                "lines": [{"text": "burned in", "start_s": 0.4, "end_s": 1.2, "words": []}],
            }
        ),
        encoding="utf-8",
    )
    assert es._read_rendered_cues(render) == [{"text": "burned in", "start_s": 0.4, "end_s": 1.2}]


def test_service_render_sidecar_is_opt_in_and_write_failure_does_not_fail_render(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    make_test_media: Callable[..., Path],
) -> None:
    """Saved caption lines name the render and its MP4 only when opted in; a failed save is fine."""
    from autoclipper.api.service import MockService, ensure_sample_media
    from autoclipper.export.captions import ffmpeg_supports_subtitles

    if not ffmpeg_supports_subtitles():
        pytest.skip("FFmpeg built without libass subtitles filter")

    source_video = make_test_media(
        name="vod.mp4",
        duration_s=5.0,
        video_size=(320, 180),
        frame_rate=10,
        tone_hz=440.0,
    )

    def _run_one_export(out_dir: Path, *, env_value: str | None) -> tuple[Path, str]:
        from autoclipper.config import get_settings

        if env_value is None:
            monkeypatch.delenv("AUTOCLIPPER_RECORD_RENDERED_CAPTIONS", raising=False)
        else:
            monkeypatch.setenv("AUTOCLIPPER_RECORD_RENDERED_CAPTIONS", env_value)
        get_settings.cache_clear()
        settings = get_settings()
        assert settings.record_rendered_captions is (env_value == "1")
        result_path = out_dir / "analysis" / f"{VIDEO_ID}.json"
        result = AnalysisResult(
            generated_at=T_DT,
            vod=VodSummary(
                video_id=VIDEO_ID,
                title="Sidecar Test VOD",
                broadcaster_id="42",
                broadcaster_display_name="Streamer",
                duration_s=5.0,
                created_at=T_DT,
            ),
            scorer=ScorerInfo(kind="heuristic", name="chat_loudness"),
            n_viewer_clips_total=0,
            candidates=(
                Candidate(
                    candidate_id="c001",
                    rank=1,
                    score=1.0,
                    start_s=0.0,
                    end_s=3.0,
                    source="discovered",
                    n_viewer_clips=0,
                    top_signals=("chat_rate",),
                    title="Clip",
                    reason="Chat spiked.",
                    display_score=80,
                ),
            ),
        )
        write_result_json(result_path, result)
        store = JobStore(out_dir / "library.db")
        store.upsert_job(
            StoredJobRecord(
                job_id=JOB_ID,
                seq=1,
                runner="pipeline",
                video_id=VIDEO_ID,
                video_path=str(source_video),
                state="done",
                title="Sidecar Test VOD",
                broadcaster_id="42",
                broadcaster_display_name="Streamer",
                broadcaster_login="streamer",
                duration_s=5.0,
                thumbnail_url=None,
                candidate_count=1,
                result_path=result_path,
                progress=None,
                warnings=(),
                error=None,
                created_at=T_DT,
                started_at=T_DT,
                updated_at=T_DT,
                finished_at=T_DT,
                options=JobOptions(),
                renders_settled=True,
                renders_tracked=True,
            )
        )
        store.close()
        service = MockService(
            samples=ensure_sample_media(out_dir / "mock-media"),
            output_dir=out_dir,
            store_path=out_dir / "library.db",
            synchronous=True,
            transcriber=lambda _wav: [Word("Hello", 0.3, 0.8), Word("there", 0.9, 1.5)],
            record_rendered_captions=settings.record_rendered_captions,
            auto_export_top=0,
        )
        try:
            created, _reused = service.create_export(
                CreateExportRequest(
                    job_id=JOB_ID,
                    candidate_id="c001",
                    start_s=0.0,
                    end_s=3.0,
                    layout="center_crop",
                    captions=True,
                )
            )
            status = service.get_export(created.export_id)
            assert status.state == "done", status.error
            mp4 = out_dir / "exports" / f"{created.export_id}.mp4"
            assert mp4.is_file()
            return mp4, created.export_id
        finally:
            service.close()
            get_settings.cache_clear()

    # 1. Default app use (env unset): the lines are saved (#349) but tie to no render.
    default_dir = tmp_path / "default_app"
    mp4_default, _ = _run_one_export(default_dir, env_value=None)
    saved = json.loads(mp4_default.with_suffix(".captions.json").read_text(encoding="utf-8"))
    assert [line["text"] for line in saved["lines"]] == ["Hello there"]
    assert "render_id" not in saved
    assert "mp4_sha256" not in saved

    # 2. Opt-in (AUTOCLIPPER_RECORD_RENDERED_CAPTIONS=1): the same file names the render and MP4.
    optin_dir = tmp_path / "optin_app"
    mp4_optin, eid_optin = _run_one_export(optin_dir, env_value="1")
    sidecar = mp4_optin.with_suffix(".captions.json")
    assert sidecar.is_file()
    payload = json.loads(sidecar.read_text(encoding="utf-8"))
    assert payload["source"] == "rendered"
    assert payload["render_id"] == eid_optin
    assert payload["mp4_sha256"] == es._file_sha256(mp4_optin)
    assert [line["text"] for line in payload["lines"]] == ["Hello there"]
    # The app's own reader still uses it.
    assert payload["file"] == {
        "size": mp4_optin.stat().st_size,
        "mtime_ns": mp4_optin.stat().st_mtime_ns,
    }

    # 3. Failure to write the lines doesn't fail the render.
    from autoclipper.api import service as service_mod

    real_replace = service_mod.replace_with_retry

    def fail_sidecar_replace(src: Path, dst: Path) -> None:
        if dst.name.endswith(".captions.json"):
            raise OSError("simulated sidecar write error")
        real_replace(src, dst)

    monkeypatch.setattr(service_mod, "replace_with_retry", fail_sidecar_replace)
    fail_dir = tmp_path / "sidecar_fail_app"
    mp4_fail, _ = _run_one_export(fail_dir, env_value="1")
    assert mp4_fail.is_file()
    assert not mp4_fail.with_suffix(".captions.json").exists()


def test_render_clip_records_burned_in_captions_for_export_review(
    tmp_path: Path, make_test_media: Callable[..., Path]
) -> None:
    """`render_clip` emits its exact burned-in cues via `on_caption_lines` for review."""
    from autoclipper.export.captions import CaptionLine, ffmpeg_supports_subtitles
    from autoclipper.export.clip import ClipSpec, render_clip
    from autoclipper.export.cut import Interval

    if not ffmpeg_supports_subtitles():
        pytest.skip("FFmpeg built without libass subtitles filter")

    source_video = make_test_media(
        name="source.mp4",
        duration_s=3.0,
        video_size=(320, 180),
        frame_rate=10,
        tone_hz=440.0,
    )
    output_mp4 = tmp_path / "rendered.mp4"
    recorded: list[list[CaptionLine]] = []

    def fake_transcriber(wav: Path, /) -> list[Word]:
        assert wav.is_file()
        return [
            Word(text="Burned", start_s=0.3, end_s=0.8),
            Word(text="caption", start_s=0.9, end_s=1.5),
        ]

    render_clip(
        ClipSpec(
            source=source_video,
            interval=Interval(0.0, 2.5),
            output=output_mp4,
            layout="center_crop",
            captions=True,
        ),
        transcriber=fake_transcriber,
        on_caption_lines=lambda lines: recorded.append(list(lines)),
    )
    assert output_mp4.is_file()
    assert len(recorded) == 1
    assert [line.text for line in recorded[0]] == ["Burned caption"]
    assert recorded[0][0].start_s == pytest.approx(0.3)
    assert recorded[0][0].end_s == pytest.approx(1.5)


@pytest.mark.parametrize(
    ("text", "flagged"),
    [
        (CLEAN, []),
        (PROFANE, ["sh" + "it"]),
        ("Spicy chicken and a cocktail at Dickens", []),
        ("WHAT THE " + "FU" + "CK", ["fu" + "ck"]),
    ],
)
def test_flagged_words_finds_whole_words_only(text: str, flagged: list[str]) -> None:
    assert es.flagged_words(text) == flagged


def test_parse_drops_and_assert_public() -> None:
    assert es.parse_drops(["job_a:c001", "job_b:c002"]) == {("job_a", "c001"), ("job_b", "c002")}
    with pytest.raises(typer.BadParameter):
        es.parse_drops(["job_a"])
    with pytest.raises(ValueError, match="isn't public"):
        es.assert_public({"x": "C:/Users/me/file.mp4"})
    with pytest.raises(ValueError, match="isn't public"):
        es.assert_public({"x": "/api/v1/exports/1"})
    es.assert_public({"url": "media/job_a/c001.mp4", "title": "Clean"})


def test_source_span_stays_inside_the_preview() -> None:
    candidate = {"candidate_id": "c1", "start_s": 10.0, "end_s": 40.0}
    preview = {"media_start_s": 8.0, "media_end_s": 100.0}
    assert es.source_span(candidate, preview) == (8.0, 40.0 + es.SOURCE_PAD_S)
    with pytest.raises(ValueError, match="doesn't cover"):
        es.source_span(candidate, {"media_start_s": 50.0, "media_end_s": 60.0})


def test_write_zip_stores_media_and_deflates_json(tmp_path: Path) -> None:
    folder = tmp_path / "sample"
    clip = folder / "media" / JOB_ID / "c004.mp4"
    clip.parent.mkdir(parents=True)
    clip.write_bytes(b"x" * 100)
    _write_minimal_sample_tree(folder, clip)
    es._write_marker(folder, es.OUT_MARKER)
    target = tmp_path / "out" / "sample.zip"
    size = es.write_zip(folder, target)
    assert size == target.stat().st_size
    with zipfile.ZipFile(target) as archive:
        infos = {info.filename: info for info in archive.infolist()}
        assert set(infos) == {"index.json", f"jobs/{JOB_ID}.json", f"media/{JOB_ID}/c004.mp4"}
        assert infos[f"media/{JOB_ID}/c004.mp4"].compress_type == zipfile.ZIP_STORED
        assert infos["index.json"].compress_type == zipfile.ZIP_DEFLATED


def test_poster_rule_matches_the_web_app() -> None:
    # Same tries as `posterTries(duration, posterTime(duration))` in web/src/lib/clip-poster.ts.
    assert es.poster_tries(45) == [1.5, 3.0, 4.5, 6.0, 8.0, 10.0, 12.0]
    assert es.poster_tries(10) == [1.5, 3.0, 4.5]
    assert es.poster_tries(2) == pytest.approx([0.6])
    assert es.poster_tries(0) == [0.0]
    assert es.poster_tries(math.nan) == [0.0]
    black, grey = bytes([5, 5, 5]), bytes([140, 140, 140])
    assert es.dark_share(black * 70 + grey * 30) == pytest.approx(0.7)
    assert es.dark_share(b"") == 0.0
    # Kai's #1 opens on a dark cutscene: the first tries are dark, a later one isn't.
    assert es.pick_poster([0.72, 0.7], 7) is None
    assert es.pick_poster([0.72, 0.7, 0.37], 7) == 2
    assert es.pick_poster([0.2], 7) == 0
    # Every try dark: the least dark, the earliest of equals.
    assert es.pick_poster([0.7, 0.68, 0.68], 3) == 1


def test_write_poster_skips_a_dark_opening_on_a_real_mp4(tmp_path: Path) -> None:
    if shutil.which("ffmpeg") is None:
        pytest.skip("needs FFmpeg")
    from autoclipper.ffmpeg import ffmpeg_command, run_command

    clip = tmp_path / "clip.mp4"
    # 20 s of grey, black for its first 4 s.
    run_command(
        ffmpeg_command(
            "-y", "-f", "lavfi", "-i", "color=c=gray:s=180x320:d=20:r=10",
            "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='lt(t,4)'",
            "-pix_fmt", "yuv420p", clip,
        ),
        timeout_s=120,
    )  # fmt: skip
    before = clip.read_bytes()
    target = tmp_path / "media" / "c001-poster.jpg"
    work = tmp_path / "work"
    work.mkdir()

    assert es.write_poster(clip, target, 20.0, work) == pytest.approx(4.5)
    assert target.read_bytes()[:2] == b"\xff\xd8"
    assert clip.read_bytes() == before
    assert list(work.iterdir()) == []
