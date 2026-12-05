"""Tests for `scripts/export_sample.py` (#347): sandbox safety, projections, screening, staging."""

import hashlib
import json
import shutil
import zipfile
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import export_sample as es
import httpx
import pytest
import typer
from typer.testing import CliRunner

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

    monkeypatch.setattr(es, "_encode", encode)
    return calls


def test_export_job_preserves_original_ranks_screens_captions_and_reports_full_text(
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

    assert dropped == [{"job_id": JOB_ID, "candidate_id": "c001", "reason": "captions"}]
    doc = json.loads((out / "jobs" / f"{JOB_ID}.json").read_text(encoding="utf-8"))
    # Original ranks and scores are preserved (not renumbered to 1..N).
    assert [
        (c["candidate_id"], c["rank"], c["display_score"]) for c in doc["result"]["candidates"]
    ] == [
        ("c002", 2, 73),
        ("c003", 3, 85),
        ("c004", 4, 65),
    ]
    assert curation == {
        "top": 10,
        "hidden": 1,
        "hidden_for_language": 1,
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
    ws = {"step_s": 10.0, "scores": [0.1, 0.9]}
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
    summary, dropped, _curation = es.export_job(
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
    assert [d["candidate_id"] for d in dropped] == ["c001", "c002", "c003", "c004"]
    assert all(d["reason"] == "captions" for d in dropped)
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


def test_validate_out_and_refuse_inside(tmp_path: Path) -> None:
    src_artifacts = tmp_path / "artifacts"
    src_data = tmp_path / "data"
    src_artifacts.mkdir()
    src_data.mkdir()
    roots = (src_artifacts, src_data)

    with pytest.raises(typer.BadParameter, match="inside the source library"):
        es.validate_out(src_artifacts / "sample", roots)
    file_path = tmp_path / "not_a_dir"
    file_path.write_text("x", encoding="utf-8")
    with pytest.raises(typer.BadParameter, match="isn't a folder"):
        es.validate_out(file_path, roots)
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    (unrelated / "important.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(typer.BadParameter, match=r"no index\.json"):
        es.validate_out(unrelated, roots)

    valid = tmp_path / "fresh_out"
    es.validate_out(valid, roots)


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
    (folder / "media").mkdir(parents=True)
    (folder / "index.json").write_text('{"format": 2}', encoding="utf-8")
    (folder / "media" / "a.mp4").write_bytes(b"x" * 100)
    target = tmp_path / "out" / "sample.zip"
    size = es.write_zip(folder, target)
    assert size == target.stat().st_size
    with zipfile.ZipFile(target) as archive:
        infos = {info.filename: info for info in archive.infolist()}
        assert set(infos) == {"index.json", "media/a.mp4"}
        assert infos["media/a.mp4"].compress_type == zipfile.ZIP_STORED
        assert infos["index.json"].compress_type == zipfile.ZIP_DEFLATED
