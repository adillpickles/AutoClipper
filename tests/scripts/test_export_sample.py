"""scripts/export_sample.py (#347) against a fake API: what it keeps, drops and writes."""

import json
import shutil
import zipfile
from pathlib import Path
from typing import Any

import export_sample as es
import httpx
import pytest
import typer

JOB_ID = "job_x"
T = "2026-12-01T00:00:00Z"
CLEAN = "What a play, chat is going crazy"
# A caption the screen blocks (heavy profanity), spelled out only here.
PROFANE = "oh " + "sh" + "it that was close"


def _candidate(cid: str, rank: int, start: float) -> dict[str, Any]:
    return {"candidate_id": cid, "rank": rank, "start_s": start, "end_s": start + 30, "title": cid}


CANDIDATES = [
    _candidate("c001", 1, 100.0),
    _candidate("c002", 2, 300.0),
    _candidate("c003", 3, 500.0),
]
CAPTIONS = {"c001": CLEAN, "c002": PROFANE, "c003": ""}


def _api_handler(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    job = {
        "job_id": JOB_ID,
        "state": "done",
        "options": {"layout": "stacked", "captions": True, "caption_style": "classic"},
    }
    if path == f"/api/v1/jobs/{JOB_ID}":
        return httpx.Response(200, json=job)
    if path == "/api/v1/jobs/status":
        summary = {
            "job_id": JOB_ID,
            "created_at": T,
            "finished_at": T,
            "thumbnail_url": "https://cdn.example/thumb0-320x180.jpg",
            "profile_image_url": "https://cdn.example/avatar.png",
            "exports": [],
        }
        return httpx.Response(200, json=[summary])
    if path == f"/api/v1/jobs/{JOB_ID}/result":
        return httpx.Response(200, json={"candidates": CANDIDATES, "activity": {"step_s": 1}})
    if path == "/api/v1/exports" and request.method == "POST":
        body = json.loads(request.content)
        assert body["layout"] == "stacked"
        assert body["caption_style"] == "classic"
        return httpx.Response(200, json=_export(body["candidate_id"]))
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
        text = CAPTIONS[cid]
        lines = [{"text": text, "start_s": 0, "end_s": 1, "words": []}] if text else []
        return httpx.Response(200, json={"status": "ready", "lines": lines})
    if what == "media":
        preview = {
            "status": "available",
            "url": f"/api/v1/media/med_{cid}",
            "media_start_s": candidate["start_s"] - 30,
            "media_end_s": candidate["end_s"] + 30,
        }
        export = {"status": "available", "min_start_s": 0, "max_end_s": 9999}
        return httpx.Response(200, json={"preview": preview, "export": export})
    if what == "framing":
        return httpx.Response(200, json={"status": "ready"})
    if what == "timeline":
        assert float(request.url.params["start_s"]) == candidate["start_s"] - es.SOURCE_PAD_S
        filmstrip = {"status": "ready", "url": f"/api/v1/media/fs_{cid}"}
        return httpx.Response(200, json={"status": "ready", "filmstrip": filmstrip})
    return httpx.Response(404, json={"error": {"code": "not_found"}})


def _export(cid: str) -> dict[str, Any]:
    return {
        "export_id": f"exp_{cid}",
        "candidate_id": cid,
        "state": "done",
        "download_url": f"/api/v1/exports/exp_{cid}/file",
    }


def _images(request: httpx.Request) -> httpx.Response:
    if "1280x720" in str(request.url) or request.url.path.endswith("avatar.png"):
        return httpx.Response(200, content=b"img", headers={"content-type": "image/jpeg"})
    return httpx.Response(404)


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
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        calls.append((target.name, span))

    monkeypatch.setattr(es, "_encode", encode)
    return calls


def test_export_job_keeps_clean_clips_ranks_them_again_and_points_at_local_media(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    out, work = tmp_path / "sample", tmp_path / "work"
    work.mkdir()
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(_api_handler)),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    lines: list[str] = []
    summary, dropped = es.export_job(
        api, JOB_ID, out, work, top=10, drops=set(), images=images, report=lines.append
    )

    assert dropped == [{"job_id": JOB_ID, "candidate_id": "c002", "reason": "captions"}]
    doc = json.loads((out / "jobs" / f"{JOB_ID}.json").read_text(encoding="utf-8"))
    ranks = [(c["candidate_id"], c["rank"]) for c in doc["result"]["candidates"]]
    assert ranks == [("c001", 1), ("c003", 2)]
    assert set(doc["candidates"]) == {"c001", "c003"}
    entry = doc["candidates"]["c001"]
    assert entry["export"]["download_url"] == f"media/{JOB_ID}/c001.mp4"
    assert entry["media"]["preview"]["url"] == f"media/{JOB_ID}/c001-source.mp4"
    # The source keeps the moment plus the pad, inside what the preview covers.
    assert entry["media"]["preview"]["media_start_s"] == 100 - es.SOURCE_PAD_S
    assert entry["media"]["export"]["max_end_s"] == 130 + es.SOURCE_PAD_S
    assert entry["timeline"]["filmstrip"]["url"] == f"media/{JOB_ID}/c001-filmstrip.jpg"
    # The source cut is in the preview's own time (it starts 30 s before the moment).
    assert ("c001-source.mp4", (30 - es.SOURCE_PAD_S, 60 + es.SOURCE_PAD_S)) in fake_encode
    assert summary["thumbnail_url"] == f"media/{JOB_ID}/thumbnail.jpg"
    assert summary["profile_image_url"] == f"media/{JOB_ID}/avatar.png"
    assert summary["candidate_count"] == 2
    assert [r["download_url"] for r in summary["exports"]] == [
        f"media/{JOB_ID}/c001.mp4",
        f"media/{JOB_ID}/c003.mp4",
    ]
    assert (out / "media" / JOB_ID / "c003.mp4").read_bytes() == b"clip-bytes"
    # The downloads before encoding are cleaned up; nothing refers to the API any more.
    assert list(work.iterdir()) == []
    assert "/api/v1" not in json.dumps(doc) + json.dumps(summary)
    # The report never repeats a blocked word.
    assert not any(es.flagged_words(line) for line in lines)


def test_export_job_leaves_out_clips_dropped_by_hand(
    tmp_path: Path, fake_encode: list[tuple[str, tuple[float, float] | None]]
) -> None:
    api = es.Api(
        httpx.Client(base_url="http://api.test", transport=httpx.MockTransport(_api_handler)),
        sleep=lambda _s: None,
    )
    images = httpx.Client(transport=httpx.MockTransport(_images))
    (tmp_path / "work").mkdir()
    summary, dropped = es.export_job(
        api,
        JOB_ID,
        tmp_path / "sample",
        tmp_path / "work",
        top=1,
        drops={(JOB_ID, "c001")},
        images=images,
        report=lambda _line: None,
    )
    assert dropped == [{"job_id": JOB_ID, "candidate_id": "c001", "reason": "dropped by hand"}]
    assert summary["candidate_count"] == 0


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


def test_parse_drops() -> None:
    assert es.parse_drops(["job_a:c001", "job_b:c002"]) == {("job_a", "c001"), ("job_b", "c002")}
    with pytest.raises(typer.BadParameter):
        es.parse_drops(["job_a"])


def test_source_span_stays_inside_the_preview() -> None:
    candidate = {"candidate_id": "c1", "start_s": 10.0, "end_s": 40.0}
    preview = {"media_start_s": 8.0, "media_end_s": 100.0}
    assert es.source_span(candidate, preview) == (8.0, 40.0 + es.SOURCE_PAD_S)
    with pytest.raises(ValueError, match="doesn't cover"):
        es.source_span(candidate, {"media_start_s": 50.0, "media_end_s": 60.0})


def test_automatic_export_request_follows_the_job_options() -> None:
    job = {
        "job_id": "j",
        "options": {
            "layout": "stacked",
            "captions": True,
            "caption_style": "bold",
            "caption_options": {"text_color": "#FFD400"},
        },
    }
    request = es.automatic_export_request(job, {"candidate_id": "c1", "start_s": 1, "end_s": 2})
    assert request["layout"] == "stacked"
    assert request["caption_style"] == "bold"
    assert request["caption_options"] == {"text_color": "#FFD400"}
    bare = es.automatic_export_request(
        {"job_id": "j"}, {"candidate_id": "c1", "start_s": 1, "end_s": 2}
    )
    assert bare["layout"] == "center_crop"
    assert "caption_options" not in bare


def test_write_zip_stores_media_and_deflates_json(tmp_path: Path) -> None:
    folder = tmp_path / "sample"
    (folder / "media").mkdir(parents=True)
    (folder / "index.json").write_text('{"format": 1}', encoding="utf-8")
    (folder / "media" / "a.mp4").write_bytes(b"x" * 100)
    target = tmp_path / "out" / "sample.zip"
    size = es.write_zip(folder, target)
    assert size == target.stat().st_size
    with zipfile.ZipFile(target) as archive:
        infos = {info.filename: info for info in archive.infolist()}
        assert set(infos) == {"index.json", "media/a.mp4"}
        assert infos["media/a.mp4"].compress_type == zipfile.ZIP_STORED
        assert infos["index.json"].compress_type == zipfile.ZIP_DEFLATED
