"""Export finished analyses into the static sample set the web app's sample mode serves (#347).

It reads everything through a running ``autoclipper serve`` (the API contract's own shapes, so the
web app reads the sample like a server's answers) and writes one folder:

    index.json                  {"format": 1, "generated_at": ..., "jobs": [JobSummary, ...]}
    jobs/<job_id>.json          {"job": Job, "result": AnalysisResult, "candidates": {
                                     "<candidate_id>": {"media", "framing", "timeline",
                                                        "captions", "export"}}}
    media/<job_id>/<id>.mp4     the 9:16 clip, re-encoded for the web
    media/<job_id>/<id>-source.mp4      the 16:9 video around the moment (editor, timeline)
    media/<job_id>/<id>-filmstrip.jpg   the editor timeline's frames
    media/<job_id>/thumbnail.jpg, avatar.<ext>

Media URLs in the JSON are relative to the folder (``media/...``); the web app resolves them
against where it serves the set (``/sample`` by default). Only each job's top clips that have a
finished automatic render are kept, minus the ones dropped (``--drop``, or captions the screen
below flags), and they are ranked again 1..N in their original order. The set holds no chat text,
usernames or local paths: the result's activity is counts, the captions are the streamer's words.

``--zip`` packs the folder for upload (a GitHub release asset; see docs/development/deploy.md).
MP4s and JPEGs are stored, JSON is deflated. Re-running overwrites the folder.

Usage::

    uv run autoclipper serve --port 8000   # the library with the finished analyses
    uv run python scripts/export_sample.py --api http://127.0.0.1:8000
        --job job_74ce1af90c5fb90c --job job_670ab22c6591e841
        --out web/public/sample --zip artifacts/sample/sample-data-v1.zip

(one command; ``--drop job_id:candidate_id`` leaves out a clip the screen didn't catch).
"""

import json
import re
import shutil
import tempfile
import time
import zipfile
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Final

import httpx
import typer

from autoclipper.ffmpeg import ffmpeg_command, run_command

app = typer.Typer(add_completion=False, help="Export analyses into the web app's sample set.")

SAMPLE_FORMAT: Final = 1
API_PREFIX: Final = "/api/v1"
# Seconds of video kept around a moment for the editor and the timeline: enough to trim a
# little either way, small enough to keep the download light.
SOURCE_PAD_S: Final = 4.0
POLL_S: Final = 1.0
POLL_TIMEOUT_S: Final = 900.0

# Web encodes (H.264 + AAC, faststart). The clip keeps 720x1280; the source preview is drawn
# small in the editor, so 640x360 is enough. Bitrates are capped so a 45 s clip stays near 4 MB.
CLIP_ENCODE: Final = (
    "-vf", "scale=720:1280:flags=lanczos", "-r", "30",
    "-c:v", "libx264", "-preset", "slow", "-crf", "33",
    "-maxrate", "800k", "-bufsize", "1600k", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k",
    "-movflags", "+faststart",
)  # fmt: skip
SOURCE_ENCODE: Final = (
    "-vf", "scale=640:360:flags=lanczos", "-r", "30", "-g", "30",
    "-c:v", "libx264", "-preset", "slow", "-crf", "32",
    "-maxrate", "500k", "-bufsize", "1000k", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "48k", "-ac", "1",
    "-movflags", "+faststart",
)  # fmt: skip

# Captions screen: slurs and heavy profanity a public sample shouldn't burn in, as whole words
# (`\w*` where every form of the word counts), matched case-insensitively. A match drops the
# clip; review the rest by hand (the report prints every kept clip's captions).
BLOCKED_WORDS: Final = (
    r"f+u+c+k\w*", r"motherf\w*", r"sh[i1]t\w*", r"bitch\w*", r"cunt\w*", r"cocks?",
    r"dicks?", r"puss(?:y|ies)", r"whores?", r"sluts?", r"cucks?", r"nigg\w*", r"f[a@]gs?",
    r"faggot\w*", r"retard(?:s|ed)?", r"trann(?:y|ies)", r"spics?", r"chinks?", r"kikes?",
    r"wetbacks?",
)  # fmt: skip
_BLOCKED: Final = re.compile(r"\b(?:" + "|".join(BLOCKED_WORDS) + r")\b", re.IGNORECASE)


def flagged_words(text: str) -> list[str]:
    """The words of `text` the captions screen blocks, lower-cased, in order of appearance."""
    return [match.group(0).lower() for match in _BLOCKED.finditer(text)]


def caption_text(captions: Mapping[str, Any]) -> str:
    """A `ClipCaptions` response's words as one line."""
    return " ".join(str(line.get("text", "")) for line in captions.get("lines") or [])


def parse_drops(values: Iterable[str]) -> set[tuple[str, str]]:
    """``job_id:candidate_id`` pairs from ``--drop``."""
    drops: set[tuple[str, str]] = set()
    for value in values:
        job_id, sep, candidate_id = value.partition(":")
        if not sep or not job_id or not candidate_id:
            raise typer.BadParameter(f"--drop takes job_id:candidate_id, got {value!r}")
        drops.add((job_id, candidate_id))
    return drops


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


def reranked(result: Mapping[str, Any], keep: Sequence[str]) -> dict[str, Any]:
    """`result` with only the `keep` candidates, ranked again 1..N in their original order."""
    wanted = set(keep)
    kept = sorted(
        (c for c in result["candidates"] if c["candidate_id"] in wanted),
        key=lambda c: c["rank"],
    )
    return {
        **result,
        "candidates": [{**c, "rank": rank} for rank, c in enumerate(kept, start=1)],
    }


def automatic_export_request(
    job: Mapping[str, Any], candidate: Mapping[str, Any]
) -> dict[str, Any]:
    """The `POST /exports` body of a candidate's automatic render (contract § 6.1a)."""
    options = job.get("options") or {}
    request: dict[str, Any] = {
        "job_id": job["job_id"],
        "candidate_id": candidate["candidate_id"],
        "start_s": candidate["start_s"],
        "end_s": candidate["end_s"],
        "layout": options.get("layout") or "center_crop",
        "captions": bool(options.get("captions", True)),
        "caption_style": options.get("caption_style"),
    }
    if options.get("caption_options"):
        request["caption_options"] = options["caption_options"]
    return request


def write_zip(folder: Path, target: Path) -> int:
    """Pack `folder`'s files into `target` (paths relative to it); returns the zip's size."""
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    with zipfile.ZipFile(partial, "w") as archive:
        for path in sorted(p for p in folder.rglob("*") if p.is_file()):
            name = path.relative_to(folder).as_posix()
            method = zipfile.ZIP_DEFLATED if path.suffix == ".json" else zipfile.ZIP_STORED
            archive.write(path, name, compress_type=method)
    partial.replace(target)
    return target.stat().st_size


@dataclass
class Api:
    """The few `autoclipper serve` calls the export needs."""

    client: httpx.Client
    sleep: Callable[[float], None] = time.sleep

    def get(self, path: str, params: Mapping[str, float] | None = None) -> dict[str, Any]:
        """`GET` an API path's JSON object."""
        response = self.client.get(API_PREFIX + path, params=dict(params or {}))
        response.raise_for_status()
        return response.json()

    def post(self, path: str, body: Mapping[str, object]) -> dict[str, Any]:
        """`POST` JSON to an API path; its JSON object back."""
        response = self.client.post(API_PREFIX + path, json=body)
        response.raise_for_status()
        return response.json()

    def summary(self, job_id: str) -> dict[str, Any]:
        """A job's `JobSummary` (`POST /jobs/status`)."""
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


def export_job(
    api: Api,
    job_id: str,
    out: Path,
    work: Path,
    *,
    top: int,
    drops: set[tuple[str, str]],
    images: httpx.Client,
    report: Callable[[str], None],
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Write one job's JSON and media into `out`; returns its summary and the clips dropped."""
    job = api.get(f"/jobs/{job_id}")
    if job["state"] != "done":
        raise RuntimeError(f"{job_id} isn't finished ({job['state']})")
    summary = api.summary(job_id)
    result = api.get(f"/jobs/{job_id}/result")
    media_dir = out / "media" / job_id
    dropped: list[dict[str, str]] = []
    entries: dict[str, dict[str, Any]] = {}
    for candidate in sorted(result["candidates"], key=lambda c: c["rank"])[:top]:
        cid = candidate["candidate_id"]
        base = f"/jobs/{job_id}/candidates/{cid}"
        if (job_id, cid) in drops:
            dropped.append({"job_id": job_id, "candidate_id": cid, "reason": "dropped by hand"})
            report(f"  {cid}: dropped (--drop)")
            continue
        # The automatic render already exists, so this returns it (200) rather than rendering.
        export = api.post("/exports", automatic_export_request(job, candidate))
        export = api.until(
            f"/exports/{export['export_id']}", lambda e: e["state"] in ("done", "failed")
        )
        if export["state"] != "done" or not export.get("download_url"):
            dropped.append({"job_id": job_id, "candidate_id": cid, "reason": "render failed"})
            report(f"  {cid}: skipped (its render failed)")
            continue
        captions = api.until(f"{base}/captions", lambda c: c["status"] in ("ready", "none"))
        text = caption_text(captions)
        flagged = flagged_words(text)
        if flagged:
            dropped.append({"job_id": job_id, "candidate_id": cid, "reason": "captions"})
            report(f"  {cid}: dropped (captions: {len(flagged)} blocked word(s))")
            continue
        media = api.until(f"{base}/media", lambda m: m["preview"]["status"] != "preparing")
        if media["preview"]["status"] != "available":
            dropped.append({"job_id": job_id, "candidate_id": cid, "reason": "no preview"})
            report(f"  {cid}: skipped (no preview: {media['preview'].get('message')})")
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
        _encode(raw_clip, clip_path, CLIP_ENCODE, span=None, duration_s=end_s - start_s)
        offset = float(media["preview"]["media_start_s"])
        _encode(raw_source, source_path, SOURCE_ENCODE,
                span=(start_s - offset, end_s - offset), duration_s=end_s - start_s)  # fmt: skip
        raw_clip.unlink(missing_ok=True)
        raw_source.unlink(missing_ok=True)

        filmstrip = timeline["filmstrip"]
        if filmstrip["status"] == "ready" and filmstrip.get("url"):
            strip_path = media_dir / f"{cid}-filmstrip.jpg"
            api.download(filmstrip["url"], strip_path)
            filmstrip = {**filmstrip, "url": _relative(strip_path, out)}
        entries[cid] = {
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
        report(f"  {cid}: kept  [{text[:110]}]")

    keep = list(entries)
    result = reranked(result, keep)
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
        suffix = Path(httpx.URL(avatar_url).path).suffix or ".png"
        avatar_path = media_dir / f"avatar{suffix}"
        if _fetch_image(images, [avatar_url], avatar_path):
            avatar = _relative(avatar_path, out)

    exports = {e["candidate_id"]: e for e in summary.get("exports", [])}
    renders = [
        {
            **exports.get(cid, {}),
            "render_id": entries[cid]["export"]["export_id"],
            "kind": "export",
            "candidate_id": cid,
            "state": "done",
            "file_available": True,
            "download_url": entries[cid]["export"]["download_url"],
            "automatic": True,
        }
        for cid in keep
    ]
    summary = {
        **summary,
        "thumbnail_url": _relative(thumb, out) if thumb.is_file() else None,
        "profile_image_url": avatar,
        "candidate_count": len(keep),
        "export_count": len(keep),
        "missing_export_count": 0,
        "highlights_count": 0,
        "missing_highlights_count": 0,
        "exports": renders,
        "highlights": [],
        "automatic_renders": {"total": len(keep), "done": len(keep), "failed": 0, "queuing": False},
    }
    job = {**job, "automatic_renders": summary["automatic_renders"]}
    doc = {"job": job, "result": result, "candidates": entries}
    path = out / "jobs" / f"{job_id}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return summary, dropped


@app.command()
def main(
    job: Annotated[list[str], typer.Option(help="A finished job to export (repeat for more).")],
    out: Annotated[Path, typer.Option(help="The sample folder to write (replaced).")] = Path(
        "web/public/sample"
    ),
    api_origin: Annotated[
        str, typer.Option("--api", help="A running `autoclipper serve`.")
    ] = "http://127.0.0.1:8000",
    drop: Annotated[
        list[str] | None, typer.Option(help="job_id:candidate_id to leave out (repeat).")
    ] = None,
    top: Annotated[int, typer.Option(min=1, max=50, help="Clips per job, before drops.")] = 10,
    min_clips: Annotated[
        int, typer.Option(min=1, help="Fail when a job keeps fewer clips than this.")
    ] = 6,
    zip_path: Annotated[
        Path | None, typer.Option("--zip", help="Also pack the folder into this zip.")
    ] = None,
) -> None:
    """Export `job`s from a running server into a static sample set for the web app."""
    drops = parse_drops(drop or [])
    if out.exists():
        shutil.rmtree(out)
    work = Path(tempfile.mkdtemp(prefix="autoclipper-sample-"))  # the downloads before encoding
    summaries: list[dict[str, Any]] = []
    all_dropped: list[dict[str, str]] = []
    with (
        httpx.Client(base_url=api_origin, timeout=600) as client,
        httpx.Client(
            follow_redirects=True, headers={"User-Agent": "autoclipper-sample-export"}
        ) as images,
    ):
        api = Api(client)
        for job_id in job:
            typer.echo(f"{job_id}:")
            summary, dropped = export_job(
                api, job_id, out, work, top=top, drops=drops, images=images, report=typer.echo
            )
            if summary["candidate_count"] < min_clips:
                typer.echo(
                    f"Error: {job_id} keeps {summary['candidate_count']} clips (< {min_clips})",
                    err=True,
                )
                raise typer.Exit(1)
            summaries.append(summary)
            all_dropped.extend(dropped)
    shutil.rmtree(work, ignore_errors=True)
    summaries.sort(key=lambda s: s.get("finished_at") or s["created_at"], reverse=True)
    index = {
        "format": SAMPLE_FORMAT,
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "jobs": summaries,
        "dropped": all_dropped,
    }
    (out / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    total = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    typer.echo(f"wrote {out} ({total / 1e6:.1f} MB, {len(all_dropped)} clip(s) dropped)")
    if zip_path is not None:
        size = write_zip(out, zip_path)
        typer.echo(f"wrote {zip_path} ({size / 1e6:.1f} MB)")


if __name__ == "__main__":
    app()
