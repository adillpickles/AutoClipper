"""Measure how often clips are framed right around the facecam, on labelled real clips (#301).

The labels are local and never committed (they describe real streams): by default
``data/facecam_check/labels.json``, git-ignored with the rest of ``data/``::

    {
      "vods": {"<video_id>": {"facecam": [x, y, width, height]}},
      "clips": [
        {"source": "<video file>", "video_id": "<video_id>", "start_s": 30.0, "end_s": 75.0,
         "states": "FFFFCC--"}
      ]
    }

``facecam`` is the streamer's webcam overlay as fractions of the frame, one per VOD (null when
the VOD has none); a clip whose overlay sits elsewhere gives its own ``facecam``. ``states`` has
one letter per labelled time, the clip's interval cut into equal shares and each share's middle
(`label_times`):
``F`` the facecam overlay is on screen, ``C`` the streamer's camera fills the frame, ``-``
neither (gameplay, a hand-held camera). Times are seconds of the file.

A labelled time is a hit when the framing shows it right. ``F`` needs the facecam pane, and the
part of the frame that pane actually shows (the stacked layout's top crop, `plan_reframe`) must
lie almost all inside the labelled overlay (`MIN_INSIDE`: no band of the gameplay or the page
around the webcam) and cover most of the largest pane-shaped area that fits in it
(`MIN_COVER`: not a narrow piece of the room). ``C`` needs the frame centered on the camera (a
full-camera part); ``-`` needs neither (a gameplay part).

Commands::

    # Contact sheets and a labels template from local analyses and downloaded segments:
    uv run python scripts/facecam_check.py sheets --analysis-dir A --video-dir V --vod ID ...
    # Fill in data/facecam_check/labels.json from the template, then:
    uv run python scripts/facecam_check.py run --method after

``--method after`` frames each clip as a ``stacked`` render does now (`frame_clip`, part by part,
with a fresh facecam memory, clips in the labels' order as the app renders a VOD's top clips).
``--method before`` runs the whole-clip detection only (`detect_facecam` and `choose_facecam`);
run it with the code from before #301 on the path to get the old rate, e.g. from a worktree of
``origin/main``: ``PYTHONPATH=<that checkout>/src uv run python scripts/facecam_check.py run
--method before``. The report has counts and rates only, no names, IDs or frames.
"""

import json
import statistics
import sys
import tempfile
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Final, Literal, Protocol

import typer

app = typer.Typer(add_completion=False, help="A labelled check of the facecam framing (#301).")

DEFAULT_DIR: Final = Path("data/facecam_check")
# An ``F`` time counts when the predicted facecam box overlaps the labelled overlay at least
# this much (intersection over union).
MIN_INSIDE: Final = 0.95
MIN_COVER: Final = 0.8
# The stacked layout's facecam pane, 1080x672 at the default split.
PANE_ASPECT: Final = 1080 / 672
STATES: Final = frozenset("FC-")

type Region = tuple[float, float, float, float]
type State = Literal["F", "C", "-"]


@dataclass(frozen=True, slots=True)
class LabelledClip:
    """One labelled clip (module docs)."""

    source: Path
    video_id: str
    start_s: float
    end_s: float
    states: str
    facecam: "Region | None" = None


@dataclass(frozen=True, slots=True)
class Labels:
    """Every labelled clip and each VOD's facecam overlay."""

    clips: tuple[LabelledClip, ...]
    facecams: dict[str, Region | None]


@dataclass(frozen=True, slots=True)
class Prediction:
    """What a method framed at one labelled time: the state and the facecam region shown."""

    state: State
    region: Region | None = None
    frame_aspect: float = 16 / 9


def label_times(start_s: float, end_s: float, count: int) -> list[float]:
    """`count` times across ``start_s``-``end_s``, each in the middle of its share."""
    return [start_s + (end_s - start_s) * (i + 0.5) / count for i in range(count)]


def _box(value: object, where: str) -> Region | None:
    if value is None:
        return None
    if not isinstance(value, list) or len(value) != 4 or not all(0 <= float(v) <= 1 for v in value):
        raise ValueError(f"{where} must be 4 fractions, got {value!r}")
    return (float(value[0]), float(value[1]), float(value[2]), float(value[3]))


def read_labels(path: Path) -> Labels:
    """Read and check a labels file; raises ValueError naming what's wrong."""
    data = json.loads(path.read_text(encoding="utf-8"))
    facecams: dict[str, Region | None] = {
        str(video_id): _box(vod.get("facecam"), f"vods.{video_id}.facecam")
        for video_id, vod in data.get("vods", {}).items()
    }
    clips: list[LabelledClip] = []
    for index, clip in enumerate(data.get("clips", [])):
        states = str(clip["states"])
        if not states or set(states) - STATES:
            raise ValueError(f"clips[{index}].states must use only F, C and -, got {states!r}")
        video_id = str(clip["video_id"])
        own = _box(clip.get("facecam"), f"clips[{index}].facecam")
        if "F" in states and own is None and facecams.get(video_id) is None:
            raise ValueError(f"clips[{index}] has F labels but no facecam box")
        start_s, end_s = float(clip["start_s"]), float(clip["end_s"])
        if not 0 <= start_s < end_s:
            raise ValueError(f"clips[{index}] needs 0 <= start_s < end_s")
        clips.append(LabelledClip(Path(clip["source"]), video_id, start_s, end_s, states, own))
    return Labels(tuple(clips), facecams)


def iou(a: Region, b: Region) -> float:
    """Intersection over union of two regions."""
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    inter = max(0.0, w) * max(0.0, h)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def inside_share(region: Region, box: Region) -> float:
    """How much of `region`'s area lies inside `box`."""
    w = min(region[0] + region[2], box[0] + box[2]) - max(region[0], box[0])
    h = min(region[1] + region[3], box[1] + box[3]) - max(region[1], box[1])
    area = region[2] * region[3]
    return max(0.0, w) * max(0.0, h) / area if area > 0 else 0.0


def is_hit(label: str, predicted: Prediction, facecam: Region | None) -> bool:
    """Whether `predicted` frames a time labelled `label` right (module docs)."""
    if label != predicted.state:
        return False
    if label != "F":
        return True
    if predicted.region is None or facecam is None:
        return False
    crop = predicted.region
    shown = inside_share(crop, facecam)
    w, h = facecam[2], facecam[3]
    # The largest pane-shaped area inside the overlay, in fractions of the frame.
    if w * predicted.frame_aspect / h > PANE_ASPECT:
        best = (h * PANE_ASPECT / predicted.frame_aspect) * h
    else:
        best = w * (w * predicted.frame_aspect / PANE_ASPECT)
    covered = shown * crop[2] * crop[3]
    return shown >= MIN_INSIDE and covered >= MIN_COVER * best


@dataclass(frozen=True, slots=True)
class Report:
    """Counts and rates only."""

    method: str
    clips: int
    samples: int
    hits: int
    by_label: dict[str, tuple[int, int]]  # label -> (hits, samples)
    seconds_per_clip: list[float]

    @property
    def rate(self) -> float:
        """Hits per labelled time."""
        return self.hits / self.samples if self.samples else 0.0

    def to_json(self) -> dict[str, object]:
        """A JSON-ready summary."""
        return {
            "method": self.method,
            "clips": self.clips,
            "samples": self.samples,
            "hits": self.hits,
            "hit_rate": round(self.rate, 4),
            "by_label": {
                label: {"samples": n, "hits": h, "hit_rate": round(h / n, 4) if n else None}
                for label, (h, n) in sorted(self.by_label.items())
            },
            "seconds_per_clip": {
                "median": round(statistics.median(self.seconds_per_clip), 2)
                if self.seconds_per_clip
                else None,
                "max": round(max(self.seconds_per_clip), 2) if self.seconds_per_clip else None,
            },
        }


type Framer = Callable[[LabelledClip, list[float]], list[Prediction]]


def check(
    labels: Labels,
    framer: Framer,
    *,
    method: str,
    on_clip: Callable[[int, str, str, float], None] | None = None,
) -> Report:
    """Frame every labelled clip with `framer`, in order, and count the hits.

    `on_clip` gets each clip's index, labels, predicted states and seconds (``--details``).
    """
    hits = 0
    total = 0
    by_label: dict[str, list[int]] = {}
    seconds: list[float] = []
    for clip in labels.clips:
        times = label_times(clip.start_s, clip.end_s, len(clip.states))
        started = time.perf_counter()
        predictions = framer(clip, times)
        seconds.append(time.perf_counter() - started)
        if len(predictions) != len(times):
            raise ValueError(f"the framer gave {len(predictions)} predictions for {len(times)}")
        if on_clip is not None:
            shown = "".join(p.state for p in predictions)
            on_clip(len(seconds) - 1, clip.states, shown, seconds[-1])
        for label, predicted in zip(clip.states, predictions, strict=True):
            facecam = clip.facecam or labels.facecams.get(clip.video_id)
            hit = is_hit(label, predicted, facecam)
            counts = by_label.setdefault(label, [0, 0])
            counts[0] += int(hit)
            counts[1] += 1
            hits += int(hit)
            total += 1
    return Report(
        method=method,
        clips=len(labels.clips),
        samples=total,
        hits=hits,
        by_label={label: (h, n) for label, (h, n) in by_label.items()},
        seconds_per_clip=seconds,
    )


class _Rect(Protocol):
    """A pixel rectangle, as `autoclipper.export.reframe.PixelRect`."""

    @property
    def x(self) -> int: ...
    @property
    def y(self) -> int: ...
    @property
    def width(self) -> int: ...
    @property
    def height(self) -> int: ...


def _pane(crop: _Rect, size: tuple[int, int]) -> Region:
    """A pixel crop (`PixelRect`) as fractions of the frame."""
    return (crop.x / size[0], crop.y / size[1], crop.width / size[0], crop.height / size[1])


def _frame_size(source: Path) -> tuple[int, int] | None:
    from autoclipper.ffmpeg import probe

    video = probe(source).video_streams[0]
    return video.width, video.height


def before_framer() -> Framer:
    """Whole-clip detection: every time gets the clip's one framing (the #191 behaviour)."""
    from autoclipper.export.clip import choose_facecam
    from autoclipper.export.cut import Interval
    from autoclipper.export.facecam import FacecamCache, detect_facecam
    from autoclipper.export.reframe import plan_reframe

    def frame(clip: LabelledClip, times: list[float]) -> list[Prediction]:
        source = clip.source
        detection = detect_facecam(source, Interval(clip.start_s, clip.end_s), cache=FacecamCache())
        facecam, _ = choose_facecam(detection, None, frame_size=lambda: _frame_size(source))
        if facecam is not None:
            size = _frame_size(source) or (1920, 1080)
            pane = _pane(plan_reframe(facecam, *size).top.crop, size)
            return [Prediction("F", pane, size[0] / size[1]) for _ in times]
        state: State = "C" if detection.status == "full_camera" else "-"
        return [Prediction(state) for _ in times]

    return frame


def after_framer(memory_dir: Path) -> Framer:
    """Part-by-part framing with a fresh facecam memory (what a ``stacked`` render does now)."""
    from autoclipper.export.clip import frame_clip
    from autoclipper.export.cut import Interval
    from autoclipper.export.facecam import FacecamCache
    from autoclipper.export.facecam_memory import FacecamMemory
    from autoclipper.export.reframe import StackedLayout, plan_reframe

    memory = FacecamMemory(memory_dir)
    cache = FacecamCache()
    sizes: dict[Path, tuple[int, int]] = {}

    def frame(clip: LabelledClip, times: list[float]) -> list[Prediction]:
        source = clip.source
        framing = frame_clip(
            source,
            Interval(clip.start_s, clip.end_s),
            video_id=clip.video_id,
            frame_size=lambda: _frame_size(source),
            cache=cache,
            memory=memory,
        )
        predictions: list[Prediction] = []
        for t in times:
            part = next((p for p in framing.parts if p.start_s <= t < p.end_s), framing.parts[-1])
            if part.kind == "facecam" and isinstance(part.layout, StackedLayout):
                size = sizes.setdefault(source, _frame_size(source) or (1920, 1080))
                pane = _pane(plan_reframe(part.layout, *size).top.crop, size)
                predictions.append(Prediction("F", pane, size[0] / size[1]))
            else:
                predictions.append(Prediction("C" if part.kind == "full_camera" else "-"))
        return predictions

    return frame


def format_report(report: Report) -> str:
    """The report as a few lines of text (counts and rates only)."""
    lines = [
        f"method: {report.method}",
        f"clips: {report.clips}, labelled times: {report.samples}",
        f"hit rate: {report.rate:.1%} ({report.hits}/{report.samples})",
    ]
    names = {"F": "facecam on screen", "C": "camera fills the frame", "-": "neither"}
    for label, (hits, n) in sorted(report.by_label.items()):
        lines.append(f"  {names[label]}: {hits}/{n} ({hits / n:.1%})")
    if report.seconds_per_clip:
        lines.append(
            f"seconds per clip: median {statistics.median(report.seconds_per_clip):.2f}, "
            f"max {max(report.seconds_per_clip):.2f}"
        )
    return "\n".join(lines)


@app.command()
def run(
    method: Annotated[str, typer.Option(help="before (whole clip, #191) or after (#301).")],
    labels: Annotated[Path, typer.Option(help="The labels file.")] = DEFAULT_DIR / "labels.json",
    summary: Annotated[
        Path | None, typer.Option(help="Also write the summary (counts only) as JSON here.")
    ] = None,
    details: Annotated[
        bool, typer.Option(help="Print each clip's labels and framing (by index), for tuning.")
    ] = False,
) -> None:
    """Frame every labelled clip and print the hit rate."""
    if method not in ("before", "after"):
        raise typer.BadParameter("method must be before or after")
    parsed = read_labels(labels)
    with tempfile.TemporaryDirectory(prefix="facecam-check-") as memory_dir:
        framer = before_framer() if method == "before" else after_framer(Path(memory_dir))
        report = check(
            parsed,
            framer,
            method=method,
            on_clip=(
                (
                    lambda i, want, got, s: typer.echo(
                        f"clip {i:3d} labels {want} got {got} {s:5.1f}s"
                    )
                )
                if details
                else None
            ),
        )
    typer.echo(format_report(report))
    if summary is not None:
        summary.parent.mkdir(parents=True, exist_ok=True)
        summary.write_text(json.dumps(report.to_json(), indent=2) + "\n", encoding="utf-8")


def _segment_for(video_dir: Path, start_s: float, end_s: float) -> tuple[Path, float] | None:
    """The downloaded segment covering ``start_s``-``end_s`` (VOD times) and its start."""
    for path in sorted(video_dir.glob("segment-*.*")):
        parts = path.stem.split("-")
        if len(parts) != 3 or path.name.count(".") != 1:
            continue
        begin, end = float(parts[1]), float(parts[2])
        if begin <= start_s and end_s <= end + 1:
            return path, begin
    return None


@app.command()
def sheets(
    analysis_dir: Annotated[Path, typer.Option(help="Folder of saved analysis results.")],
    video_dir: Annotated[Path, typer.Option(help="Folder of downloaded segments, per VOD.")],
    vod: Annotated[list[str], typer.Option(help="A VOD to label (repeat for more).")],
    top: Annotated[int, typer.Option(help="How many of each VOD's top clips.")] = 10,
    samples: Annotated[int, typer.Option(help="Labelled times per clip.")] = 6,
    out: Annotated[Path, typer.Option(help="Where the sheets and template go.")] = DEFAULT_DIR,
) -> None:
    """Contact sheets (one row of frames per clip, with a 10 % grid) and a labels template."""
    import cv2
    import numpy as np

    from autoclipper.export.facecam import read_frame

    sheet_dir = out / "sheets"
    sheet_dir.mkdir(parents=True, exist_ok=True)
    template: dict[str, object] = {"vods": {}, "clips": []}
    clips: list[dict[str, object]] = []
    for video_id in vod:
        result = json.loads((analysis_dir / f"{video_id}.json").read_text(encoding="utf-8"))
        template["vods"][video_id] = {"facecam": None}  # type: ignore[index]
        for candidate in result["candidates"][:top]:
            found = _segment_for(video_dir / video_id, candidate["start_s"], candidate["end_s"])
            if found is None:
                continue
            path, begin = found
            start_s = round(candidate["start_s"] - begin, 3)
            end_s = round(candidate["end_s"] - begin, 3)
            tiles = []
            for index, t in enumerate(label_times(start_s, end_s, samples)):
                frame = read_frame(path, t, width=480)
                blank = np.zeros((270, 480, 3), np.uint8)
                tile = blank if frame is None else frame.copy()
                for k in range(1, 10):
                    x, y = round(k * tile.shape[1] / 10), round(k * tile.shape[0] / 10)
                    cv2.line(tile, (x, 0), (x, tile.shape[0]), (0, 255, 255), 1)
                    cv2.line(tile, (0, y), (tile.shape[1], y), (0, 255, 255), 1)
                font = cv2.FONT_HERSHEY_SIMPLEX
                cv2.putText(tile, str(index), (6, 24), font, 0.8, (0, 0, 255), 2)
                tiles.append(tile)
            name = f"{video_id}-{candidate['rank']:02d}.jpg"
            cv2.imwrite(str(sheet_dir / name), np.hstack(tiles))
            clips.append(
                {
                    "source": str(path),
                    "video_id": video_id,
                    "start_s": start_s,
                    "end_s": end_s,
                    "states": "?" * samples,
                    "sheet": name,
                }
            )
    template["clips"] = clips
    target = out / "labels.template.json"
    target.write_text(json.dumps(template, indent=2) + "\n", encoding="utf-8")
    typer.echo(f"wrote {len(clips)} sheets to {sheet_dir} and a template to {target}")


def main(argv: Sequence[str] | None = None) -> None:
    """Entry point."""
    app(args=list(argv) if argv is not None else sys.argv[1:])


if __name__ == "__main__":
    main()
