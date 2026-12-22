"""Build a blind 1-5 rating test: our scorer's clips against the chat-spike baseline's (#69).

Give each VOD's two analysis results (``--ours`` from the app's scorer, ``--baseline`` from
``autoclipper analyze --scorer chat_spike``) and its video, once per VOD in the same order. The
script picks N clips of each method (default 10 + 10) from the top 10 of each VOD, leaving out
moments both methods picked and clips a simple profanity check flags (spoken words from the
transcript cache, chat from the ingested chat table, when they exist), renders them like
``autoclipper export``, shuffles them with the seed under neutral IDs and writes
``<artifacts>/taste-tests/<test_id>/``:

- ``page/``: the offline rating page (``index.html``) and the clips (``media/clip-NN.mp4``).
  Zip and send this folder; raters open ``index.html`` in a browser and send back the file it
  downloads.
- ``key.json``: which method made each clip, plus what was left out and why. Private: never
  send it to raters.

Everything under ``artifacts/`` is git-ignored. Analyze with ``scripts/taste_test_analyze.py``.

Usage::

    uv run python scripts/taste_test_build.py --ours artifacts/analysis/<id>.json \
        --baseline artifacts/analysis/<id>-chat_spike.json --video <vod.mp4> --seed 11
"""

import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated

import typer
from pydantic import ValidationError

from autoclipper.analysis import AnalysisResult
from autoclipper.cli import ExitCode
from autoclipper.config import ConfigError, get_settings
from autoclipper.eval import taste_test as tt
from autoclipper.eval import taste_test_ratings as ttr
from autoclipper.eval.harness import current_git_sha
from autoclipper.logging import configure_logging

app = typer.Typer(add_completion=False, help=__doc__.split("\n\n")[0] if __doc__ else None)

_TEST_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_SKIP = re.compile(r"^([^:]+):(\d+(?:\.\d+)?)$")


def _fail(message: str) -> typer.Exit:
    typer.echo(f"Error: {message}", err=True)
    return typer.Exit(ExitCode.USER_ERROR)


def _read_result(path: Path) -> AnalysisResult:
    try:
        return AnalysisResult.model_validate_json(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise _fail(f"can't read {path}: {exc}") from None
    except ValidationError as exc:
        raise _fail(f"{path} isn't an analysis result: {exc}") from None


def _skip_times(values: list[str]) -> list[tuple[str, float]]:
    out: list[tuple[str, float]] = []
    for value in values:
        match = _SKIP.match(value.strip())
        if match is None:
            raise _fail(f"--skip {value!r} must look like VIDEO_ID:SECONDS")
        out.append((match.group(1), float(match.group(2))))
    return out


@app.command()
def main(
    ours: Annotated[
        list[Path], typer.Option(help="Analysis result of the app's scorer; once per VOD.")
    ],
    baseline: Annotated[
        list[Path],
        typer.Option(help="The chat-spike baseline's result of the same VOD, in --ours' order."),
    ],
    video: Annotated[
        list[Path] | None,
        typer.Option(
            help="Each VOD's video file, in --ours' order. Leave out only when every clip is "
            "already in the clip cache.",
            show_default=False,
        ),
    ] = None,
    test_id: Annotated[
        str | None,
        typer.Option(
            help="Name shown to raters; don't hint at the methods. Default: rt-<date>-<seed>.",
            show_default=False,
        ),
    ] = None,
    seed: Annotated[int, typer.Option(help="Seeds the VOD order and the clips' order.")] = 0,
    clips: Annotated[
        int, typer.Option(min=1, help="Clips of each method.")
    ] = ttr.DEFAULT_CLIPS_PER_METHOD,
    max_rank: Annotated[
        int, typer.Option(min=1, help="Only each VOD's candidates ranked this high or better.")
    ] = ttr.DEFAULT_MAX_RANK,
    shared_iou: Annotated[
        float,
        typer.Option(min=0.0, max=1.0, help="IoU at which two candidates are the same moment."),
    ] = tt.SHARED_IOU,
    allow_fewer: Annotated[
        bool, typer.Option(help="Build with fewer clips per method when not enough are left.")
    ] = False,
    skip: Annotated[
        list[str] | None,
        typer.Option(
            help="VIDEO_ID:SECONDS: leave out any clip containing that moment (repeatable).",
            show_default=False,
        ),
    ] = None,
    profanity_words: Annotated[
        Path | None,
        typer.Option(
            help="Extra words for the profanity check, one per line (a trailing * makes a "
            "stem; # starts a comment).",
            show_default=False,
        ),
    ] = None,
    layout: Annotated[
        str, typer.Option(help="center_crop, configured_region or stacked (as export).")
    ] = "center_crop",
    captions: Annotated[bool, typer.Option(help="Burn in captions on every clip.")] = False,
    clip_cache: Annotated[
        Path | None,
        typer.Option(
            help="Render cache. Default: <artifacts>/taste-tests/clips (shared by tests).",
            show_default=False,
        ),
    ] = None,
    out: Annotated[
        Path | None,
        typer.Option(
            help="The test's folder. Default: <artifacts>/taste-tests/<test_id>.",
            show_default=False,
        ),
    ] = None,
) -> None:
    """Pick, render and anonymize both methods' clips; write the rating page and the key."""
    configure_logging()
    if len(ours) != len(baseline):
        raise _fail("give one --baseline per --ours")
    videos = video or []
    if videos and len(videos) != len(ours):
        raise _fail("give one --video per --ours, or none")
    if layout not in ("center_crop", "configured_region", "stacked"):
        raise _fail(f"unknown layout {layout!r}")
    name = test_id or f"rt-{datetime.now(UTC):%Y%m%d}-{seed}"
    if not _TEST_ID.match(name):
        raise _fail("--test-id may use letters, digits, '-' and '_' (at most 64)")
    try:
        settings = get_settings()
    except ConfigError as exc:
        raise _fail(str(exc)) from None
    check = ttr.ProfanityCheck()
    if profanity_words is not None:
        try:
            check = check.with_words(profanity_words.read_text(encoding="utf-8").splitlines())
        except OSError as exc:
            raise _fail(f"can't read {profanity_words}: {exc}") from None
    root = settings.artifacts_dir / "taste-tests"
    inputs = [
        tt.MethodPair(
            ours=_read_result(o),
            baseline=_read_result(b),
            video=videos[i] if videos else None,
            ours_path=tt.portable_path(o),
            baseline_path=tt.portable_path(b),
        )
        for i, (o, b) in enumerate(zip(ours, baseline, strict=True))
    ]
    options = ttr.RatingBuildOptions(
        test_id=name,
        seed=seed,
        n_per_method=clips,
        max_rank=max_rank,
        shared_iou=shared_iou,
        layout=layout,
        captions=captions,
        # The same render settings as scripts/taste_test.py, so both tests share renders.
        render_settings={
            "region": settings.export_region,
            "facecam_region": settings.export_facecam_region,
            "detect_facecam": True,
            **({"whisper_model": settings.whisper_model} if captions else {}),
        },
    )
    try:
        selection = ttr.select_clips(
            inputs,
            n_per_method=clips,
            max_rank=max_rank,
            seed=seed,
            shared_iou=shared_iou,
            profanity=check,
            text_source=ttr.data_text_source(settings.data_dir),
            skip_times=_skip_times(skip or []),
            allow_fewer=allow_fewer,
        )
        built = ttr.build_rating_test(
            selection,
            out or root / name,
            options,
            renderer=ttr.export_renderer(layout, captions) if videos else None,
            clip_cache=clip_cache or root / "clips",
            profanity=check,
            git_sha=current_git_sha(),
        )
    except tt.TasteTestError as exc:
        raise _fail(str(exc)) from None
    unchecked = sum(
        c.profanity.spoken_hits is None and c.profanity.chat_messages is None
        for c in selection.clips
    )
    typer.echo(
        f"{built.n_clips} clips ({built.n_per_method} per method; {built.n_shared} shared "
        f"moments and {built.n_skipped} flagged or skipped clips left out; {built.n_rendered} "
        f"rendered, {built.n_reused} reused)"
    )
    if unchecked:
        typer.echo(
            f"Note: {unchecked} clips had no transcript or chat to check for profanity; watch "
            "them before sending (--skip VIDEO_ID:SECONDS leaves one out).",
            err=True,
        )
    typer.echo(f"Rating page: {built.page}  (send the whole {built.page.parent.name}/ folder)")
    typer.echo(f"Private key: {built.key}  (don't send this)")


if __name__ == "__main__":
    sys.exit(app())
