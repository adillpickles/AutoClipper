"""The ``autoclipper`` command-line interface.

The CLI is a thin layer over the library (docs/development/conventions.md §7): a subcommand
parses its arguments, calls one library function and turns failures into an `ExitCode`.
Subcommands are verbs (``ingest``, ``export``, ...) registered on `app` with ``@app.command()``.

Each command imports the library it calls inside its function, so ``--help``, the server and
every other command start without loading Polars, NumPy or the training code.
"""

import json
import logging
import math
import re
import sys
import threading
from enum import IntEnum, StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Final, cast

import typer

# Typer vendors Click as a private module and doesn't re-export UsageError, the base class of
# every bad-input error (unknown command/option, invalid value, missing argument). It's the only
# way to tell those apart from errors a command raises on purpose, so the import is kept here,
# in one place; tests/test_cli.py fails if a Typer upgrade moves it.
from typer._click.exceptions import UsageError
from typer.core import TyperGroup

from autoclipper.clip_count import MAX_CLIP_COUNT, MIN_CLIP_COUNT
from autoclipper.config import ConfigError, get_settings
from autoclipper.ffmpeg import FFmpegError
from autoclipper.fsutil import replace_with_retry
from autoclipper.logging import configure_logging

if TYPE_CHECKING:
    # Only needed to match the signatures overridden in _RootGroup.
    from typer._click import Context

    from autoclipper.config import Settings
    from autoclipper.export.captions import CaptionOptions
    from autoclipper.models.app_model import AppModelResolver
    from autoclipper.schemas import ClipLength
    from autoclipper.tools.manifest import ToolGroup


# Report folder names: one path segment, safe on every OS.
RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")


class ExitCode(IntEnum):
    """Process exit codes, as defined in docs/development/conventions.md §7."""

    SUCCESS = 0
    # Bad command-line input: unknown command or option, invalid value, missing argument.
    USER_ERROR = 1
    # A network call or external tool (Twitch API, FFmpeg, TwitchDownloaderCLI) failed.
    EXTERNAL_FAILURE = 2
    # A bug (api-contract.md § 4.6): unexpected exceptions from the analyze pipeline.
    INTERNAL_ERROR = 3


class _RootGroup(TyperGroup):
    """Root command group that reports command-line usage errors as `ExitCode.USER_ERROR`.

    Typer exits with status 2 on usage errors, but the conventions reserve 2 for external
    failures. Every error Typer raises for bad input subclasses `UsageError`, both while parsing
    the root options (`make_context`) and while resolving and parsing a subcommand (`invoke`), so
    both entry points remap it before Typer prints the error and exits. Other exceptions,
    including Click exceptions a command raises with its own `exit_code`, pass through unchanged.
    """

    def make_context(
        self,
        info_name: str | None,
        args: list[str],
        parent: "Context | None" = None,
        **extra: Any,  # noqa: ANN401 - forwarded unchanged to Typer's own signature.
    ) -> "Context":
        try:
            return super().make_context(info_name, args, parent, **extra)
        except UsageError as exc:
            exc.exit_code = ExitCode.USER_ERROR
            raise

    def invoke(self, ctx: "Context") -> Any:  # noqa: ANN401 - returns whatever the command returns.
        try:
            return super().invoke(ctx)
        except UsageError as exc:
            exc.exit_code = ExitCode.USER_ERROR
            raise


app = typer.Typer(
    name="autoclipper",
    cls=_RootGroup,
    # Show the help instead of an error when run without a command (exit code USER_ERROR).
    no_args_is_help=True,
    # Shell-completion install options only clutter the help of a `uv run` tool.
    add_completion=False,
    # Local variables in tracebacks may hold tokens or chat data (conventions §6).
    pretty_exceptions_show_locals=False,
)


def _show_version(value: bool) -> None:
    if value:
        from autoclipper import __version__

        typer.echo(f"autoclipper {__version__}")
        raise typer.Exit(ExitCode.SUCCESS)


# A callback keeps `app` a command group even while it has zero or one subcommands, so adding
# subcommands never changes how existing invocations are parsed.
@app.callback()
def root(
    # Unused here: `_show_version` handles the flag before any command runs.
    version: Annotated[
        bool,
        typer.Option(
            "--version",
            callback=_show_version,
            is_eager=True,
            help="Show the version and exit.",
        ),
    ] = False,
) -> None:
    """Find, rank and export the highlights of a long Twitch VOD."""
    if sys.platform in ("win32", "darwin"):
        # Trust what the PC trusts: school and work networks that inspect traffic install their
        # own certificate there, and httpx and yt-dlp only know a fixed public list.
        import truststore

        truststore.inject_into_ssl()
    # Runs before every subcommand (not for --help or --version), so all commands log the same
    # way. Invalid settings are a user error: report them without a traceback.
    try:
        configure_logging()
    except ConfigError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None


@app.command()
def synth(
    out: Annotated[
        Path | None,
        typer.Option(
            help="Directory to create. Default: <data dir>/synthetic/seed-<seed>.",
            show_default=False,
        ),
    ] = None,
    seed: Annotated[int, typer.Option(min=0, help="The same seed gives the same data.")] = 0,
    pilot: Annotated[
        bool, typer.Option(help="Generate six VODs from five fake streamers for dataset builds.")
    ] = False,
    video: Annotated[
        bool, typer.Option(help="Generate a test-pattern video per VOD (needs FFmpeg).")
    ] = True,
    video_duration: Annotated[
        float | None,
        typer.Option(min=0.1, help="Video length in seconds. Default: each VOD's duration."),
    ] = None,
    force: Annotated[
        bool, typer.Option(help="Replace a synthetic dataset already in the directory.")
    ] = False,
) -> None:
    """Generate a deterministic synthetic dataset of fake VODs, clips, chat, audio and video."""
    from autoclipper.synthetic import (
        OutputDirError,
        VideoOptions,
        default_output_dir,
        generate_dataset,
    )

    default = default_output_dir(get_settings().data_dir, seed)
    if pilot:
        default = default.with_name(f"pilot-seed-{seed}")
    out_dir = out if out is not None else default
    options = VideoOptions(duration_s=video_duration) if video else None
    try:
        dataset = generate_dataset(out_dir, seed=seed, pilot=pilot, video=options, force=force)
    except OutputDirError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except FFmpegError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None
    typer.echo(f"Wrote {len(dataset.files)} files to {dataset.out_dir}")


@app.command()
def build_dataset(
    data_dir: Annotated[Path | None, typer.Option(help="Ingest/synth data root.")] = None,
    vods: Annotated[
        Path | None,
        typer.Option(help="Pin the active VOD list (one Twitch VOD link or ID per line)."),
    ] = None,
    dataset_version: Annotated[str, typer.Option(help="New immutable dataset version.")] = "v0",
    seed: Annotated[
        int, typer.Option(min=0, help="Seed for streamer folds and review samples.")
    ] = 0,
    lexicon: Annotated[Path, typer.Option(help="Versioned chat lexicon.")] = Path(
        "configs/lexicon.yaml"
    ),
    snapshot: Annotated[
        list[str] | None, typer.Option(help="Pinned snapshot ID; repeat to select several.")
    ] = None,
    label_rules_version: Annotated[
        str | None,
        typer.Option(
            help="Label rules: v1 (the default) reads viewer-clip positions as clip ends, "
            "v0 as clip starts.",
            show_default=False,
        ),
    ] = None,
) -> None:
    """Label windows, extract features and freeze five 3/1/1 streamer folds."""
    from autoclipper.labels.annotations import LABEL_RULES_VERSION
    from autoclipper.labels.dataset import build_dataset as build_labeled_dataset

    root = data_dir if data_dir is not None else get_settings().data_dir
    try:
        path = build_labeled_dataset(
            root,
            version=dataset_version,
            seed=seed,
            lexicon_path=lexicon,
            snapshot_ids=snapshot,
            label_rules_version=(
                LABEL_RULES_VERSION if label_rules_version is None else label_rules_version
            ),
            vod_list_path=vods,
        )
    except (ValueError, OSError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    manifest = json.loads(path.read_text(encoding="utf-8"))
    typer.echo(json.dumps(manifest["quality"], indent=2, sort_keys=True))
    typer.echo(
        f"Label rules {manifest['label_rules_version']}: "
        f"viewer-clip positions read as clip {manifest['clip_position']}s"
    )
    if manifest["quality"]["null_offset_alert"]:
        typer.echo("ALERT: more than 20% of clips lack a VOD offset", err=True)
    typer.echo(f"Saved dataset and frozen splits: {path}")


@app.command()
def evaluate(
    candidates: Annotated[
        Path, typer.Option(help="Parquet: video_id, candidate_id, start_s, end_s, score.")
    ],
    moments: Annotated[Path, typer.Option(help="Parquet: the moments table of the snapshot.")],
    clips: Annotated[Path, typer.Option(help="Parquet: the clips table of the same snapshot.")],
    dataset_version: Annotated[str, typer.Option(help="Dataset version, e.g. v1.")],
    scorer: Annotated[str, typer.Option(help="Scorer name, e.g. chat_spike.")],
    seed: Annotated[int, typer.Option(min=0, help="Seed for the bootstrap.")] = 0,
    run_id: Annotated[
        str | None,
        typer.Option(
            help="Report folder name. Default: eval-<scorer>-<UTC time>.", show_default=False
        ),
    ] = None,
    vods: Annotated[
        Path | None,
        typer.Option(
            help="Text file with the VOD IDs to evaluate (the split's test VODs), one per line. "
            "Default: every VOD with candidates.",
            show_default=False,
        ),
    ] = None,
    flagged: Annotated[
        Path | None,
        typer.Option(
            help="Text file with VOD IDs whose clip snapshot is flagged (left out of "
            "top-clip recall), one per line.",
            show_default=False,
        ),
    ] = None,
    split: Annotated[
        str | None,
        typer.Option(help="Split file and fold, recorded in the report.", show_default=False),
    ] = None,
    force: Annotated[bool, typer.Option(help="Replace an existing report.")] = False,
) -> None:
    """Score candidates against viewer-clip moments: hit rate@10 and top-clip recall@10."""
    from autoclipper.eval.harness import (
        ReportExistsError,
        current_git_sha,
        default_run_id,
        evaluate_files,
    )

    if not RUN_ID.fullmatch(scorer) or _is_reserved_name(scorer):
        typer.echo("Error: --scorer must be a short name such as chat_spike", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    name = run_id or default_run_id(scorer)
    if not RUN_ID.fullmatch(name) or _is_reserved_name(name):
        typer.echo(
            "Error: --run-id must start with a letter or digit and use only letters, digits, "
            "'.', '_' and '-'",
            err=True,
        )
        raise typer.Exit(ExitCode.USER_ERROR)
    out_dir = get_settings().artifacts_dir / "reports" / name
    try:
        video_ids = None if vods is None else _read_ids(vods)
        flagged_ids = () if flagged is None else _read_ids(flagged)
        result, metrics_path, _ = evaluate_files(
            candidates,
            moments,
            clips,
            out_dir=out_dir,
            run_id=name,
            dataset_version=dataset_version,
            scorer=scorer,
            seed=seed,
            git_sha=current_git_sha(),
            split=split,
            video_ids=video_ids,
            flagged_video_ids=flagged_ids,
            force=force,
        )
    except (OSError, ReportExistsError, ValueError, UnicodeDecodeError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    for metric, interval in result.summary.items():
        shown = (
            "n/a"
            if interval is None
            else (f"{interval.mean:.3f} (95% CI {interval.low:.3f} to {interval.high:.3f})")
        )
        typer.echo(f"{metric}: {shown}")
    typer.echo(f"Wrote {metrics_path}")


@app.command()
def train(
    config: Annotated[Path, typer.Option(help="YAML training config (dataset, fold, model).")],
    run_id: Annotated[
        str | None,
        typer.Option(
            help="Model folder name. Default: train-<model>-<UTC time>.", show_default=False
        ),
    ] = None,
    force: Annotated[bool, typer.Option(help="Replace an existing run.")] = False,
) -> None:
    """Train logistic regression or LightGBM on a built dataset and save the run."""
    from autoclipper.eval.harness import default_run_id
    from autoclipper.models.train import RunExistsError, load_config
    from autoclipper.models.train import train as train_model

    try:
        settings = load_config(config)
        name = run_id or f"train-{settings.model}-{default_run_id('x').rsplit('-', 1)[1]}"
        if not RUN_ID.fullmatch(name) or _is_reserved_name(name):
            typer.echo(
                "Error: --run-id must start with a letter or digit and use only letters, "
                "digits, '.', '_' and '-'",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR)
        runtime = get_settings()
        out = train_model(
            settings,
            data_dir=runtime.data_dir,
            artifacts_dir=runtime.artifacts_dir,
            run_id=name,
            force=force,
        )
    except (ValueError, OSError, RunExistsError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    run = json.loads((out / "run.json").read_text(encoding="utf-8"))
    for split, metrics in run["metrics"].items():
        ap, rate = metrics["average_precision"], metrics["positive_rate"]
        shown = (
            "n/a (needs positive and negative windows)"
            if ap is None
            else f"{ap:.3f} (chance {rate:.3f})"
        )
        typer.echo(f"{split} average precision: {shown}")
    typer.echo(f"Saved model run: {out}")


# Device names Windows refuses as file or folder names, with or without an extension.
_RESERVED_NAMES = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{i}" for i in range(1, 10)),
        *(f"lpt{i}" for i in range(1, 10)),
    }
)


def _is_reserved_name(name: str) -> bool:
    return name.split(".")[0].lower() in _RESERVED_NAMES


def _read_ids(path: Path) -> list[str]:
    """Non-blank lines of a UTF-8 text file, stripped; '#' starts a comment line."""
    if not path.is_file():
        raise FileNotFoundError(f"input not found: {path}")
    lines = (line.strip() for line in path.read_text(encoding="utf-8").splitlines())
    return [line for line in lines if line and not line.startswith("#")]


class ExportLayout(StrEnum):
    """The export layouts of docs/architecture/api-contract.md § 6.1."""

    CENTER_CROP = "center_crop"
    CONFIGURED_REGION = "configured_region"
    STACKED = "stacked"
    FIT = "fit"
    SCREENSHARE = "screenshare"


class CaptionStyleOption(StrEnum):
    """The caption styles of docs/architecture/api-contract.md (`CaptionStyle`, #261)."""

    CLASSIC = "classic"
    BOLD = "bold"
    KARAOKE = "karaoke"
    BOXED = "boxed"
    MINIMAL = "minimal"


_CAPTION_STYLE_HELP = (
    "Caption look: classic (default), bold, karaoke, boxed or minimal. Implies --captions."
)


class CaptionPlacementOption(StrEnum):
    """Where captions sit (api-contract.md § 6.6a `placement`, #305).

    ``bottom`` was dropped in #353 (four of the five styles already sit there); it's still
    accepted, with a notice, and means the style's own place.
    """

    TOP = "top"
    CENTER = "center"
    BOTTOM = "bottom"


_BOTTOM_PLACEMENT_NOTICE = (
    "Note: --caption-placement bottom is deprecated and uses the style's own placement; "
    "leave it out (or pass top or center)."
)


_CAPTION_COLOR_HELP = "as #RRGGBB (the style's own when omitted). Implies --captions."


def _caption_options(
    text_color: str | None,
    stroke_color: str | None,
    highlight_color: str | None,
    placement: CaptionPlacementOption | None,
) -> "CaptionOptions | None":
    """The `--caption-*` flags as `CaptionOptions` (#313), or None when none is given.

    ``--caption-placement bottom`` prints a deprecation notice and keeps the style's own
    placement; like any caption option, it still turns captions on.
    Exits with a usage error naming the flag when a colour isn't ``#RRGGBB``.
    """
    from autoclipper.export.captions import CaptionOptions, InvalidCaptionOptionError

    if (text_color, stroke_color, highlight_color, placement) == (None, None, None, None):
        return None
    if placement is CaptionPlacementOption.BOTTOM:
        typer.echo(_BOTTOM_PLACEMENT_NOTICE, err=True)
        placement = None
    try:
        return CaptionOptions(
            text_color=text_color,
            stroke_color=stroke_color,
            highlight_color=highlight_color,
            placement=None if placement is None else placement.value,
        )
    except InvalidCaptionOptionError as exc:
        flag = f"--caption-{exc.field.replace('_', '-')}"
        typer.echo(f"Error: invalid {flag}: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None


def _parse_region_option(value: str) -> tuple[float, float, float, float]:
    """Parse ``x,y,width,height`` normalized coordinates from a CLI flag."""
    parts = value.split(",")
    try:
        x, y, width, height = (float(part) for part in parts)
    except ValueError:
        raise ValueError(
            "expected four numbers x,y,width,height (fractions 0-1), e.g. 0.02,0.04,0.22,0.28"
        ) from None
    return (x, y, width, height)


@app.command()
def export(
    video: Annotated[
        Path, typer.Argument(help="The video file; it must start at the VOD's start.")
    ],
    start: Annotated[float, typer.Option(min=0.0, help="Start, seconds from the VOD start.")],
    end: Annotated[float, typer.Option(min=0.0, help="End (exclusive), seconds from the start.")],
    layout: Annotated[
        ExportLayout,
        typer.Option(
            help="center_crop, configured_region (AUTOCLIPPER_EXPORT_REGION), stacked "
            "(facecam over gameplay), fit (the whole frame over a blurred fill), or "
            "screenshare (the whole frame over the facecam)."
        ),
    ] = ExportLayout.CENTER_CROP,
    crop: Annotated[
        str | None,
        typer.Option(
            help="Source area x,y,width,height (fractions 0-1) of the main pane for --layout "
            "center_crop or configured_region, the gameplay pane for stacked, or the top pane "
            "for screenshare; trimmed to the pane's shape around its center and moved inside "
            "the frame. fit ignores it.",
            show_default=False,
        ),
    ] = None,
    facecam_crop: Annotated[
        str | None,
        typer.Option(
            help="Source area x,y,width,height (fractions 0-1) of the facecam pane for --layout "
            "stacked or screenshare; used instead of detection, the env region and --channel.",
            show_default=False,
        ),
    ] = None,
    facecam_region: Annotated[
        str | None,
        typer.Option(
            help="Facecam x,y,width,height fractions (0-1) for --layout stacked or screenshare; "
            "overrides detection, AUTOCLIPPER_EXPORT_FACECAM_REGION and --channel.",
            show_default=False,
        ),
    ] = None,
    channel: Annotated[
        str | None,
        typer.Option(
            help="The streamer's channel login: its remembered facecam is a starting point "
            "for a new VOD, and its stacked_layout preset in --channels (default "
            "configs/channels.yaml), if any, is used for --layout stacked or screenshare when "
            "no facecam is detected.",
            show_default=False,
        ),
    ] = None,
    channels: Annotated[
        Path,
        typer.Option(help="Channels YAML file with per-channel stacked_layout presets."),
    ] = Path("configs/channels.yaml"),
    detect_facecam: Annotated[
        bool,
        typer.Option(
            help="For --layout stacked or screenshare without a region, find the facecam in "
            "the clip; results are cached in <artifacts dir>/cache/facecam, and the facecam is "
            "remembered for the VOD and --channel in <artifacts dir>/facecam."
        ),
    ] = True,
    video_id: Annotated[
        str | None,
        typer.Option(
            help="The Twitch VOD the video is from, so a facecam found in one clip is used for "
            "the VOD's other clips; read from a downloaded segment's path "
            "(data/raw/video/<video_id>/segment-*.mp4) when omitted.",
            show_default=False,
        ),
    ] = None,
    captions: Annotated[
        bool,
        typer.Option(help="Burn in captions of the speech (needs `uv sync --extra captions`)."),
    ] = False,
    caption_style: Annotated[
        CaptionStyleOption | None,
        typer.Option(help=_CAPTION_STYLE_HELP, show_default=False),
    ] = None,
    caption_text_color: Annotated[
        str | None,
        typer.Option(help=f"Caption text colour {_CAPTION_COLOR_HELP}", show_default=False),
    ] = None,
    caption_stroke_color: Annotated[
        str | None,
        typer.Option(help=f"Caption outline colour {_CAPTION_COLOR_HELP}", show_default=False),
    ] = None,
    caption_highlight_color: Annotated[
        str | None,
        typer.Option(
            help=f"Colour of the word being spoken {_CAPTION_COLOR_HELP}", show_default=False
        ),
    ] = None,
    caption_placement: Annotated[
        CaptionPlacementOption | None,
        typer.Option(
            help="Where captions sit: top or center (the style's own when omitted); on a split "
            "layout they keep clear of the seam. bottom is deprecated and keeps the style's "
            "own. Implies --captions.",
            show_default=False,
        ),
    ] = None,
    output: Annotated[
        Path | None,
        typer.Option(
            help="Where to write the MP4. Default: <artifacts dir>/exports/"
            "<video>_<start>-<end>.mp4.",
            show_default=False,
        ),
    ] = None,
    overwrite: Annotated[bool, typer.Option(help="Replace an existing output file.")] = False,
) -> None:
    """Cut an exact interval of a video into a vertical 1080x1920 clip, optionally captioned."""
    import yaml

    from autoclipper.disk_space import InsufficientDiskSpaceError
    from autoclipper.export.captions import CaptioningError
    from autoclipper.export.clip import ClipSpec, render_clip
    from autoclipper.export.cut import Interval
    from autoclipper.export.errors import ExportError
    from autoclipper.export.facecam import FacecamCache
    from autoclipper.export.framing import ClipFraming, describe
    from autoclipper.export.reframe import (
        LayoutPart,
        ScreenShareLayout,
        StackedLayout,
        TimedLayout,
        crop_override,
        stacked_layout_for_channel,
        stacked_layout_from_region,
    )

    if not (math.isfinite(start) and math.isfinite(end)):
        typer.echo("Error: --start and --end must be finite numbers", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if end <= start:
        typer.echo("Error: --end must be after --start", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    caption_options = _caption_options(
        caption_text_color, caption_stroke_color, caption_highlight_color, caption_placement
    )
    if facecam_crop is not None and facecam_region is not None:
        typer.echo("Error: pass --facecam-crop or --facecam-region, not both", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    crops: dict[str, tuple[float, float, float, float] | None] = {
        "--crop": None,
        "--facecam-crop": None,
    }
    for flag, value in (("--crop", crop), ("--facecam-crop", facecam_crop)):
        if value is None:
            continue
        try:
            rect = _parse_region_option(value)
            crop_override(rect, what=flag)  # checked before any work; render_clip takes numbers
        except (ValueError, ExportError) as exc:
            typer.echo(f"Error: invalid {flag}: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
        crops[flag] = rect
    settings = get_settings()
    stacked = None
    preset = None
    if facecam_region is not None:
        try:
            stacked = stacked_layout_from_region(_parse_region_option(facecam_region))
        except (ValueError, ExportError) as exc:
            typer.echo(f"Error: invalid --facecam-region: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
    elif channel is not None:
        try:
            preset = stacked_layout_for_channel(channel, channels_path=channels)
        except (ExportError, OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
        if preset is None and layout.value in ("stacked", "screenshare"):
            typer.echo(
                f"Note: no stacked_layout preset found for channel {channel!r} in {channels}; "
                "using its remembered facecam only",
                err=True,
            )
    target = output or settings.artifacts_dir / "exports" / _export_name(video, start, end)
    spec = ClipSpec(
        source=video,
        interval=Interval(start, end),
        output=target,
        layout=layout.value,
        captions=captions or caption_style is not None or caption_options is not None,
        caption_style=(caption_style or CaptionStyleOption.CLASSIC).value,
        overwrite=overwrite,
        stacked_layout=stacked,
        stacked_fallback=preset,
        detect_facecam=detect_facecam,
        crop=crops["--crop"],
        facecam_crop=crops["--facecam-crop"],
        video_id=video_id,
        channel=channel,
        caption_options=caption_options,
    )
    cache = FacecamCache(settings.artifacts_dir / "cache" / "facecam")
    framings: list[ClipFraming] = []
    try:
        result = render_clip(
            spec,
            region=settings.export_region,
            facecam_region=settings.export_facecam_region,
            facecam_cache=cache,
            on_warning=lambda warning: typer.echo(f"Warning: {warning.message}", err=True),
            on_framing=framings.append,
        )
    except CaptioningError as exc:  # a missing install or a failing model: an external tool
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None
    except InsufficientDiskSpaceError as exc:
        typer.echo(f"Error: {exc.message}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except FileExistsError:
        typer.echo(f"Error: {target} exists; pass --overwrite to replace it", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except ExportError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except FFmpegError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None
    # The facecam a part shows, if any part shows one.
    shown = result.layout.parts if isinstance(result.layout, TimedLayout) else (result.layout,)
    facecam = None
    for each in shown:
        pane = each.layout if isinstance(each, LayoutPart) else each
        if isinstance(pane, StackedLayout | ScreenShareLayout):
            facecam = pane.facecam
            break
    if facecam is not None:
        cam = facecam
        typer.echo(f"Facecam region: {cam.x:.4g},{cam.y:.4g},{cam.width:.4g},{cam.height:.4g}")
    if framings:
        remembered = framings[0].remembered
        where = "" if remembered is None else f" (facecam remembered from the {remembered})"
        typer.echo(f"Framing: {describe(framings[0])}{where}")
    typer.echo(f"Wrote {result.output} ({result.duration_s:.2f} s, {result.width}x{result.height})")


class HighlightsOrder(StrEnum):
    """The highlights video's segment orders (api-contract.md § 7.1)."""

    CHRONOLOGICAL = "chronological"
    RANK = "rank"
    CUSTOM = "custom"


@app.command()
def highlights(
    result: Annotated[
        Path, typer.Argument(help="A saved AnalysisResult JSON (autoclipper analyze's output).")
    ],
    video: Annotated[
        Path,
        typer.Option(
            help="The VOD's video file; it must start at the VOD's start.",
            show_default=False,
        ),
    ],
    count: Annotated[
        int | None,
        typer.Option(
            min=MIN_CLIP_COUNT,
            max=MAX_CLIP_COUNT,
            help="Top candidates to include (default: the result's clip count, or 10 for "
            "results saved before it existed).",
            show_default=False,
        ),
    ] = None,
    order: Annotated[
        HighlightsOrder,
        typer.Option(
            help="chronological (stream order), rank (best first) or custom (the order the "
            "given segments are in)."
        ),
    ] = HighlightsOrder.CHRONOLOGICAL,
    captions: Annotated[
        bool, typer.Option(help="Burn in captions of each segment's speech.")
    ] = False,
    caption_style: Annotated[
        CaptionStyleOption | None,
        typer.Option(help=_CAPTION_STYLE_HELP, show_default=False),
    ] = None,
    caption_text_color: Annotated[
        str | None,
        typer.Option(help=f"Caption text colour {_CAPTION_COLOR_HELP}", show_default=False),
    ] = None,
    caption_stroke_color: Annotated[
        str | None,
        typer.Option(help=f"Caption outline colour {_CAPTION_COLOR_HELP}", show_default=False),
    ] = None,
    caption_highlight_color: Annotated[
        str | None,
        typer.Option(
            help=f"Colour of the word being spoken {_CAPTION_COLOR_HELP}", show_default=False
        ),
    ] = None,
    caption_placement: Annotated[
        CaptionPlacementOption | None,
        typer.Option(
            help="Where captions sit: top or center (the style's own when omitted). bottom is "
            "deprecated and keeps the style's own. Implies --captions.",
            show_default=False,
        ),
    ] = None,
    segments: Annotated[
        Path | None,
        typer.Option(
            help="A JSON file with a 'segments' list (candidate_id, start_s, end_s) instead of "
            "the result's own bounds.",
            show_default=False,
        ),
    ] = None,
    out: Annotated[
        Path | None,
        typer.Option(
            help="Where to write the MP4. Default: <artifacts dir>/highlights/"
            "autoclipper_<video_id>_highlights.mp4.",
            show_default=False,
        ),
    ] = None,
    overwrite: Annotated[bool, typer.Option(help="Replace an existing output file.")] = False,
) -> None:
    """Join an analysis result's top moments into one 16:9 highlights video."""
    import json

    from pydantic import ValidationError

    from autoclipper.analysis import AnalysisResult
    from autoclipper.disk_space import InsufficientDiskSpaceError
    from autoclipper.export.captions import CaptioningError
    from autoclipper.export.errors import ExportError
    from autoclipper.export.highlights import (
        MAX_HIGHLIGHTS_SEGMENTS,
        HighlightsRequest,
        InvalidHighlightsBoundsError,
        Segment,
        render_highlights,
        resolve_segments,
    )
    from autoclipper.ingest.media import InvalidVideoIdError, video_path_key

    caption_options = _caption_options(
        caption_text_color, caption_stroke_color, caption_highlight_color, caption_placement
    )
    if not result.is_file():
        typer.echo(f"Error: analysis result not found: {result}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if not video.is_file():
        typer.echo(f"Error: video file not found: {video}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    try:
        analysis = AnalysisResult.model_validate_json(result.read_text(encoding="utf-8"))
    except ValidationError as exc:
        typer.echo(f"Error: {result} is not a valid analysis result: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except (OSError, UnicodeDecodeError) as exc:
        typer.echo(f"Error: can't read analysis result {result}: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    explicit: list[Segment] | None = None
    if segments is not None:
        try:
            loaded: object = json.loads(segments.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            typer.echo(f"Error: can't read {segments}: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
        rows = loaded.get("segments") if isinstance(loaded, dict) else None
        if not isinstance(rows, list):
            typer.echo(f"Error: {segments} has no 'segments' list", err=True)
            raise typer.Exit(ExitCode.USER_ERROR)
        try:
            explicit = [
                Segment(str(row["candidate_id"]), float(row["start_s"]), float(row["end_s"]))
                for row in rows
            ]
        except (KeyError, TypeError, ValueError) as exc:
            typer.echo(
                f"Error: {segments} has a segment without candidate_id, start_s and end_s: {exc}",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR) from None
        if not 1 <= len(explicit) <= MAX_HIGHLIGHTS_SEGMENTS:  # section 7.1's 1-20 items
            typer.echo(
                f"Error: {segments} has {len(explicit)} segments; a highlights video needs "
                f"1-{MAX_HIGHLIGHTS_SEGMENTS}",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR)
    settings = get_settings()
    video_id = analysis.vod.video_id
    try:
        name = f"autoclipper_{video_path_key(video_id)}_highlights.mp4"  # case-safe (#376)
    except InvalidVideoIdError as exc:
        typer.echo(f"Error: {result} has an invalid video_id: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    target = out or settings.artifacts_dir / "highlights" / name
    try:
        chosen = resolve_segments(
            analysis,
            count=count,
            segments=explicit,
            order=order.value,  # type: ignore[arg-type]
        )
        from autoclipper.export.timeline import corrected_duration_s
        from autoclipper.ffmpeg import probe

        try:
            # The same video_mismatch check as the API's job worker (api-contract.md § 3.1).
            # ffprobe's container duration spans the first to the last raw timestamp, so a
            # source whose timestamps restart reports only its first span; a disagreement is
            # re-measured on the analysis timeline before the file is rejected.
            duration_s = probe(video).duration_s
            if abs(duration_s - analysis.vod.duration_s) > 2.0:
                duration_s = corrected_duration_s(video)
        except FFmpegError as exc:
            typer.echo(
                f"Error: invalid_video_path: {video} is not a readable video file: {exc}", err=True
            )
            raise typer.Exit(ExitCode.USER_ERROR) from None
        if abs(duration_s - analysis.vod.duration_s) > 2.0:
            typer.echo(
                f"Error: video_mismatch: {video} is {duration_s:.1f} s long but the VOD is "
                f"{analysis.vod.duration_s:.1f} s; pass a file of the whole VOD, starting at "
                "its start",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR) from None
        request = HighlightsRequest(
            source=video,
            segments=chosen,
            output=target,
            order=order.value,  # type: ignore[arg-type]
            captions=captions or caption_style is not None or caption_options is not None,
            overwrite=overwrite,
            caption_style=(caption_style or CaptionStyleOption.CLASSIC).value,
            caption_options=caption_options,
        )
        rendered = render_highlights(request)
    except InvalidHighlightsBoundsError as exc:
        typer.echo(f"Error: invalid_highlights_bounds: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except ValueError as exc:  # a segment naming a candidate that isn't in the result
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except CaptioningError as exc:  # § 4.6's exit-1 codes
        typer.echo(f"Error: captioning_failed: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except InsufficientDiskSpaceError as exc:
        typer.echo(f"Error: insufficient_disk_space: {exc.message}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except FileExistsError:
        typer.echo(f"Error: {target} exists; pass --overwrite to replace it", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except ExportError as exc:
        typer.echo(f"Error: render_failed: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except FFmpegError as exc:
        typer.echo(f"Error: render_failed: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except typer.Exit:
        raise  # a deliberate exit from one of the checks above, not a bug
    except Exception as exc:  # a bug: details to the log, message generic (§ 4.6)
        logging.getLogger(__name__).exception(
            "highlights failed unexpectedly result=%s", result, exc_info=exc
        )
        typer.echo(
            "Error: internal_error: something went wrong that shouldn't have; "
            "the log has the details",
            err=True,
        )
        raise typer.Exit(ExitCode.INTERNAL_ERROR) from None
    typer.echo(
        f"Wrote {rendered.output} ({rendered.duration_s:.2f} s, "
        f"{len(rendered.segments)} segments, {rendered.width}x{rendered.height})"
    )


def _export_name(video: Path, start: float, end: float) -> str:
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", video.stem).strip("._") or "clip"
    # The floats as given (like the API's download name), never rounded: two trims of a long
    # VOD that differ by a fraction of a second get different names.
    return f"{stem}_{start}-{end}.mp4"


@app.command()
def ingest(
    vod: Annotated[
        str,
        typer.Argument(help="A Twitch VOD link or numeric video ID, or a YouTube video link."),
    ],
    media: Annotated[
        Path | None,
        typer.Option(
            help="A video or audio file of this VOD you already have; its audio is used instead "
            "of downloading. It must start at the VOD's start.",
            show_default=False,
        ),
    ] = None,
) -> None:
    """Download everything one VOD needs: metadata, viewer clips, chat and audio.

    For a YouTube video: its details, "Most replayed" curve, live chat replay when it has one,
    audio and video (YouTube has no viewer clips).
    """
    from autoclipper.config import MissingSettingError
    from autoclipper.disk_space import InsufficientDiskSpaceError
    from autoclipper.ingest.media import InvalidVideoIdError
    from autoclipper.ingest.twitch_api import HelixClient
    from autoclipper.ingest.vod import IngestTools, ingest_vod
    from autoclipper.schemas import invalid_vod_message, parse_vod

    video_id = parse_vod(vod)
    if video_id is None:
        typer.echo(f"Error: {invalid_vod_message(vod)}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if media is not None and not media.is_file():
        typer.echo(f"Error: media file not found: {media}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    settings = get_settings()
    options: dict[str, Any] = {}
    try:
        options["salt"] = settings.require_chat_hash_salt()
    except MissingSettingError as exc:
        options["missing_salt"] = str(exc)
    helix: HelixClient | None = None
    try:
        helix = HelixClient(settings.require_twitch_credentials())
    except MissingSettingError as exc:
        options["missing_helix"] = str(exc)
    try:
        report = ingest_vod(
            video_id,
            data_dir=settings.data_dir,
            tools=IngestTools(helix=helix, **options),
            media_file=media,
        )
    except InsufficientDiskSpaceError as exc:
        typer.echo(f"Error: {exc.message}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except InvalidVideoIdError:
        typer.echo(f"Error: {invalid_vod_message(vod)}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    finally:
        if helix is not None:
            helix.close()
    for step in report.steps:
        typer.echo(f"{step.step:>9}: {step.outcome} - {step.detail}")
    if report.failed:
        typer.echo("Some steps failed; run the same command again to retry them.", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE)


class ClipLengthOption(StrEnum):
    """``autoclipper analyze --clip-length``: the candidates' length bounds (#265)."""

    AUTO = "auto"
    SHORT = "short"
    MEDIUM = "medium"
    LONG = "long"


def parse_time_s(text: str) -> float:
    """Seconds from ``90``, ``90.5``, ``1:30`` (m:ss) or ``1:02:03`` (h:mm:ss).

    Raises:
        ValueError: `text` is none of those, or a minutes/seconds field after the first is 60
            or more.
    """
    parts = text.strip().split(":")
    if not 1 <= len(parts) <= 3 or not all(parts):
        raise ValueError(f"{text!r} isn't a time (use seconds or h:mm:ss)")
    *whole, last = parts
    if not all(p.isdigit() for p in whole) or not re.fullmatch(r"\d+(?:\.\d+)?", last):
        raise ValueError(f"{text!r} isn't a time (use seconds or h:mm:ss)")
    fields = [int(p) for p in whole] + [float(last)]
    if any(value >= 60 for value in fields[1:]):
        raise ValueError(f"{text!r} isn't a time: minutes and seconds go up to 59")
    seconds = 0.0
    try:
        for value in fields:
            seconds = seconds * 60 + value
    except OverflowError:
        raise ValueError(f"{text!r} isn't a time: it's too large") from None
    if not math.isfinite(seconds):
        raise ValueError(f"{text!r} isn't a time: it's too large")
    return seconds


def app_model_resolver(settings: "Settings") -> "AppModelResolver":
    """The app's model as the settings choose it (#47): a bundle on disk, or the shipped one."""
    from autoclipper.models.app_model import AppModelResolver

    return AppModelResolver(
        cache_dir=settings.artifacts_dir / "cache" / "models",
        model_dir=settings.model_dir,
        download=settings.model_download,
    )


def parse_range(text: str) -> tuple[float | None, float | None]:
    """``START-END`` as seconds; either side may be left out (``10:00-`` is "from 10:00 on").

    Raises:
        ValueError: Not ``START-END`` with times `parse_time_s` reads, both sides left out, or
            the end isn't after the start.
    """
    start_text, separator, end_text = text.strip().partition("-")
    if not separator or not (start_text.strip() or end_text.strip()):
        raise ValueError(f"{text!r} isn't a range (use START-END, e.g. 10:00-1:30:00)")
    start = parse_time_s(start_text) if start_text.strip() else None
    end = parse_time_s(end_text) if end_text.strip() else None
    if end is not None and end <= (start or 0.0):
        raise ValueError("the range must end after it starts")
    return start, end


@app.command()
def analyze(
    vod: Annotated[
        str,
        typer.Argument(help="A Twitch VOD link or numeric video ID, or a YouTube video link."),
    ],
    video: Annotated[
        Path | None,
        typer.Option(
            help="A video file of this VOD you already have; its audio is used instead of "
            "downloading, and it is checked against the VOD's length.",
            show_default=False,
        ),
    ] = None,
    scorer: Annotated[
        str | None,
        typer.Option(
            help="Baseline scorer instead of the app's default ranking (AUTOCLIPPER_SCORER: "
            "the trained model, falling back to chat_loudness). The default ranking degrades to "
            "whichever signal arrived; a named scorer (chat_loudness, chat_spike, loudness, "
            "random) fails without its signal.",
            show_default=False,
        ),
    ] = None,
    model: Annotated[
        Path | None,
        typer.Option(
            help="A trained model run or bundle (artifacts/models/<run_id>) to score with; "
            "overrides --scorer. Fails if it can't run (no fallback).",
            show_default=False,
        ),
    ] = None,
    lexicon: Annotated[Path, typer.Option(help="Versioned chat lexicon.")] = Path(
        "configs/lexicon.yaml"
    ),
    ranking_rules: Annotated[
        Path | None,
        typer.Option(
            help="Ranking rules of the default scorer: how much the stream's start and end, "
            "silent audio, greeting waves (and answer spam, off by default) are down-weighted. "
            "Default: "
            "configs/ranking.yaml, or the identical built-in rules when it isn't there.",
            show_default=False,
        ),
    ] = None,
    speech_features: Annotated[
        bool,
        typer.Option(
            "--speech-features/--no-speech-features",
            help="Transcribe top shortlisted candidates with faster-whisper and attach speech "
            "features (opt-in; requires the captions extra).",
        ),
    ] = False,
    speech_top_n: Annotated[
        int | None,
        typer.Option(
            min=1,
            help="Maximum shortlisted candidates to transcribe when --speech-features is set "
            "(default: AUTOCLIPPER_SPEECH_TOP_N, 50).",
            show_default=False,
        ),
    ] = None,
    speech_keywords: Annotated[
        Path,
        typer.Option(help="Versioned spoken reaction keyword list used with --speech-features."),
    ] = Path("configs/speech_keywords.yaml"),
    range_: Annotated[
        str | None,
        typer.Option(
            "--range",
            help="Rank only this part of the VOD, START-END in seconds or h:mm:ss (e.g. "
            "10:00-2:30:00; 10:00- runs to the end). At least 60 s; an end past the VOD's is "
            "its end. Ingest still covers the whole VOD.",
            show_default=False,
        ),
    ] = None,
    clip_length: Annotated[
        ClipLengthOption,
        typer.Option(
            help="Clip length: auto (20-45 s), short (15-30 s), medium (30-60 s) or long "
            "(60-90 s).",
            case_sensitive=False,
        ),
    ] = ClipLengthOption.AUTO,
    clip_count: Annotated[
        int | None,
        typer.Option(
            "--clip-count",
            min=MIN_CLIP_COUNT,
            max=MAX_CLIP_COUNT,
            help="How many clips to show and render (1-20). Omit for automatic: scales with "
            "the analyzed length, 5-20 clips.",
            show_default=False,
        ),
    ] = None,
    out: Annotated[
        Path | None,
        typer.Option(help="Where to write the result JSON.", show_default=False),
    ] = None,
) -> None:
    """Analyze one VOD: ingest it, score its windows and write the ranked candidates."""
    from autoclipper.analyze import AnalyzeError, analyze_vod, result_path
    from autoclipper.config import MissingSettingError
    from autoclipper.features.chat import LexiconError, load_lexicon
    from autoclipper.features.speech import (
        SpeechKeywords,
        SpeechKeywordsError,
        load_speech_keywords,
    )
    from autoclipper.ingest.twitch_api import HelixClient
    from autoclipper.ingest.vod import IngestTools
    from autoclipper.models.base import ScorerError
    from autoclipper.models.ranking_rules import RankingRulesError, resolve_ranking_rules
    from autoclipper.models.title_polish import title_polisher_config
    from autoclipper.schemas import MIN_RANGE_S, CreateJobRequest, invalid_vod_message, parse_vod

    video_id = parse_vod(vod)
    if video_id is None:
        typer.echo(f"Error: invalid_vod_link: {invalid_vod_message(vod)}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if speech_top_n is not None and not speech_features:
        typer.echo("Error: --speech-top-n requires --speech-features", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    range_start_s: float | None = None
    range_end_s: float | None = None
    if range_ is not None:
        try:
            range_start_s, range_end_s = parse_range(range_)
        except ValueError as exc:
            typer.echo(f"Error: invalid_range: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
    # The API's normalization (api-contract.md § 4.6): the range in milliseconds, and a start
    # of 0 is no start.
    job = CreateJobRequest(
        vod=video_id,
        range_start_s=range_start_s,
        range_end_s=range_end_s,
        clip_length=cast("ClipLength", clip_length.value),
        clip_count=clip_count,
    ).options()
    if job.range_end_s is not None and job.range_end_s - (job.range_start_s or 0.0) < MIN_RANGE_S:
        typer.echo(
            f"Error: invalid_range: the range must be at least {MIN_RANGE_S:.0f} s long", err=True
        )
        raise typer.Exit(ExitCode.USER_ERROR)
    if video is not None and not video.is_file():
        typer.echo(f"Error: invalid_video_path: video file not found: {video}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if model is not None and not model.is_dir():
        typer.echo(f"Error: no trained model run at {model}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    settings = get_settings()
    try:
        lexicon_loaded = load_lexicon(lexicon)
        rules_loaded = resolve_ranking_rules(ranking_rules)
    except (LexiconError, RankingRulesError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    loaded_speech_keywords: SpeechKeywords | None = None
    if speech_features:
        try:
            loaded_speech_keywords = load_speech_keywords(speech_keywords)
        except SpeechKeywordsError as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
    options: dict[str, Any] = {}
    try:
        options["salt"] = settings.require_chat_hash_salt()
    except MissingSettingError as exc:
        options["missing_salt"] = str(exc)
    helix: HelixClient | None = None
    try:
        helix = HelixClient(settings.require_twitch_credentials())
    except MissingSettingError as exc:
        options["missing_helix"] = str(exc)
    # The default ranking uses the app's model unless a scorer or model was named (#47).
    app_model = (
        app_model_resolver(settings)
        if scorer is None and model is None and settings.scorer == "model"
        else None
    )
    try:
        result = analyze_vod(
            video_id,
            data_dir=settings.data_dir,
            artifacts_dir=settings.artifacts_dir,
            tools=IngestTools(helix=helix, **options),
            lexicon=lexicon_loaded,
            video_file=video.resolve() if video is not None else None,
            baseline=scorer,
            model_dir=model,
            app_model=app_model,
            out_path=out,
            include_speech_features=speech_features,
            speech_top_n=speech_top_n if speech_top_n is not None else settings.speech_top_n,
            speech_model=settings.whisper_model,
            speech_keywords=loaded_speech_keywords,
            title_polisher=title_polisher_config(settings),
            ranking_rules=rules_loaded,
            range_start_s=job.range_start_s,
            range_end_s=job.range_end_s,
            clip_length=job.clip_length,
            clip_count=job.clip_count,
        )
    except AnalyzeError as exc:
        typer.echo(f"Error: {exc}", err=True)
        code = (
            ExitCode.EXTERNAL_FAILURE if exc.code == "upstream_unavailable" else ExitCode.USER_ERROR
        )
        raise typer.Exit(code) from None
    except ScorerError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except Exception as exc:  # a bug: details to the log, message generic (§ 4.6)
        log = logging.getLogger(__name__)
        log.exception("analyze failed unexpectedly video_id=%s", video_id, exc_info=exc)
        typer.echo(
            "Error: internal_error: something went wrong that shouldn't have; "
            "the log has the details",
            err=True,
        )
        raise typer.Exit(ExitCode.INTERNAL_ERROR) from None
    finally:
        if helix is not None:
            helix.close()
    for warning in result.warnings:
        typer.echo(f"Warning: {warning.code}: {warning.message}", err=True)
    top = result.candidates[0] if result.candidates else None
    best = f", best at {top.start_s:.0f}-{top.end_s:.0f} s" if top is not None else ""
    span = result.analysis_range
    part = f" in {span.start_s:.0f}-{span.end_s:.0f} s" if span is not None else ""
    typer.echo(
        f"Analyzed {video_id}{part} with {result.scorer.name}: "
        f"{len(result.candidates)} candidates{best}"
    )
    typer.echo(f"Wrote {result_path(settings.artifacts_dir, video_id, out)}")


class JobRunner(StrEnum):
    """Who runs analysis jobs (api-contract.md § 9.5)."""

    MOCK = "mock"
    PIPELINE = "pipeline"


class SetupToolOption(StrEnum):
    """Tool names accepted by ``autoclipper setup-tools --tool``."""

    FFMPEG = "ffmpeg"
    TWITCH_DOWNLOADER = "twitch-downloader"
    DENO = "deno"


_SETUP_TOOL_GROUPS: Final[dict[SetupToolOption, "ToolGroup"]] = {
    SetupToolOption.FFMPEG: "ffmpeg",
    SetupToolOption.TWITCH_DOWNLOADER: "twitch_downloader",
    SetupToolOption.DENO: "deno",
}


def _format_mb(n_bytes: int) -> str:
    return f"{n_bytes / (1024 * 1024):.1f} MB"


@app.command(name="setup-tools")
def setup_tools(
    tool: Annotated[
        list[SetupToolOption] | None,
        typer.Option(
            "--tool",
            help="Install only specific tool(s) (repeat to select several). Default: all.",
            show_default=False,
        ),
    ] = None,
    force: Annotated[
        bool,
        typer.Option(help="Re-download and reinstall even if pinned tools are already installed."),
    ] = False,
    from_dir: Annotated[
        Path | None,
        typer.Option(
            help="Install offline from pre-downloaded archives in this directory "
            "(SHA-256 verified).",
            show_default=False,
        ),
    ] = None,
    tools_dir: Annotated[
        Path | None,
        typer.Option(
            help="Target managed tools directory. Default: AUTOCLIPPER_TOOLS_DIR or "
            "per-user folder.",
            show_default=False,
        ),
    ] = None,
    show_urls: Annotated[
        bool,
        typer.Option(
            "--show-urls",
            help="Print pinned release URLs, expected filenames, SHA-256 checksums, and licenses "
            "for this platform without downloading.",
        ),
    ] = False,
) -> None:
    """Download and verify pinned FFmpeg/FFprobe, TwitchDownloaderCLI and Deno builds.

    Deno is the JavaScript runtime yt-dlp needs to read YouTube links.
    """
    from autoclipper.disk_space import InsufficientDiskSpaceError
    from autoclipper.tools.discovery import effective_tools_dir
    from autoclipper.tools.installer import InstallProgress, ToolInstallError, install_tools
    from autoclipper.tools.manifest import (
        ALL_TOOL_GROUPS,
        ToolGroup,
        UnsupportedPlatformError,
        detect_platform,
        get_tool_spec,
    )

    selected: tuple[ToolGroup, ...] = (
        ALL_TOOL_GROUPS if not tool else tuple(_SETUP_TOOL_GROUPS[t] for t in tool)
    )

    if show_urls:
        try:
            plat = detect_platform()
            specs = [get_tool_spec(name, plat) for name in selected]
        except UnsupportedPlatformError as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
        typer.echo(f"Pinned tool downloads for {plat.key}:")
        for spec in specs:
            typer.echo(f"  {spec.label} {spec.version} ({spec.license}) - {spec.source_name}")
            for artifact in spec.artifacts:
                typer.echo(f"    file:   {artifact.filename}")
                typer.echo(f"    url:    {artifact.url}")
                typer.echo(f"    sha256: {artifact.sha256}")
        return

    if from_dir is not None and not from_dir.is_dir():
        typer.echo(f"Error: offline archive directory not found: {from_dir}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)

    settings = get_settings()
    try:
        target_dir = (
            tools_dir.expanduser().absolute()
            if tools_dir is not None
            else effective_tools_dir(settings)
        )
    except RuntimeError as exc:
        typer.echo(
            f"Error: could not determine default tools directory ({exc}); pass --tools-dir or set "
            "AUTOCLIPPER_TOOLS_DIR.",
            err=True,
        )
        raise typer.Exit(ExitCode.USER_ERROR) from None
    if target_dir.exists() and not target_dir.is_dir():
        typer.echo(
            f"Error: --tools-dir must be a directory path, not an existing file: {target_dir}",
            err=True,
        )
        raise typer.Exit(ExitCode.USER_ERROR)

    last_stage_key: tuple[str, str] | None = None
    last_pct = -1

    def _on_progress(event: InstallProgress) -> None:
        nonlocal last_stage_key, last_pct
        key = (event.tool, event.stage)
        if event.stage == "downloading" and event.bytes_downloaded is not None:
            if event.fraction is not None:
                pct = int(event.fraction * 100)
                if key == last_stage_key and pct < 100 and pct - last_pct < 10:
                    return
                last_stage_key = key
                last_pct = pct
                total_text = _format_mb(event.bytes_total) if event.bytes_total else "?"
                typer.echo(
                    f"  [{event.label}] {event.message} "
                    f"{_format_mb(event.bytes_downloaded)} / {total_text} ({pct}%)"
                )
            elif key != last_stage_key:
                last_stage_key = key
                typer.echo(f"  [{event.label}] {event.message}")
            return
        if key != last_stage_key:
            last_stage_key = key
            last_pct = -1
            typer.echo(f"  [{event.label}] {event.message}")

    typer.echo(f"Setting up managed tools in {target_dir}...")
    try:
        outcomes = install_tools(
            selected,
            tools_dir=target_dir,
            force=force,
            archive_dir=from_dir,
            on_progress=_on_progress,
        )
    except UnsupportedPlatformError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except InsufficientDiskSpaceError as exc:
        typer.echo(f"Error: {exc.message}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except ToolInstallError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None

    typer.echo("Managed tools summary:")
    for outcome in outcomes:
        state_text = "installed" if outcome.status == "installed" else "already installed"
        typer.echo(
            f"  [OK] {outcome.label} {outcome.version} ({state_text}, {outcome.license}, "
            f"{outcome.source_name})"
        )
        for binary in outcome.binaries:
            typer.echo(f"       -> {binary}")


@app.command()
def doctor(
    jobs: Annotated[
        JobRunner,
        typer.Option(
            help="Check readiness for pipeline (real VODs) or mock (built-in scenarios) jobs."
        ),
    ] = JobRunner.PIPELINE,
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Print the preflight report as JSON."),
    ] = False,
) -> None:
    """Check local tools, optional extras and credentials before running AutoClipper."""
    from autoclipper.preflight import (
        format_preflight_summary,
        format_tool_locations,
        run_preflight,
    )

    settings = get_settings()
    report = run_preflight(settings, job_runner=jobs.value)
    if json_output:
        typer.echo(report.model_dump_json(indent=2))
    else:
        typer.echo(format_preflight_summary(report))
        typer.echo(format_tool_locations(settings))
    if report.status == "fail":
        raise typer.Exit(ExitCode.USER_ERROR)


@app.command()
def serve(
    host: Annotated[str, typer.Option(help="Address to listen on.")] = "127.0.0.1",
    port: Annotated[int, typer.Option(min=1, max=65535, help="Port to listen on.")] = 8000,
    step_s: Annotated[
        float, typer.Option(min=0.0, help="Seconds each mock job or render stage takes.")
    ] = 0.5,
    jobs: Annotated[
        JobRunner,
        typer.Option(
            help="mock runs the built-in scenarios (frontend work, no credentials); "
            "pipeline runs the real analysis per job."
        ),
    ] = JobRunner.PIPELINE,
    lexicon: Annotated[Path, typer.Option(help="Versioned chat lexicon (pipeline jobs).")] = Path(
        "configs/lexicon.yaml"
    ),
    ranking_rules: Annotated[
        Path | None,
        typer.Option(
            help="Ranking rules of the default scorer (pipeline jobs). Default: "
            "configs/ranking.yaml, or the identical built-in rules when it isn't there.",
            show_default=False,
        ),
    ] = None,
    channels: Annotated[
        Path,
        typer.Option(help="Channels YAML file with per-channel stacked_layout presets."),
    ] = Path("configs/channels.yaml"),
    allowed_hosts: Annotated[
        str,
        typer.Option(
            help="Comma-separated host:port values the server answers (others get 421). "
            "Empty answers any Host header.",
        ),
    ] = "",
    instance_id: Annotated[
        str,
        typer.Option(
            help="Marker echoed in an X-AutoClipper-Instance header, so a launcher can tell "
            "its own server from another program on the port.",
        ),
    ] = "",
    desktop: Annotated[
        bool,
        typer.Option(
            "--desktop",
            help="Started by the installed app: setup help names the app's settings file and "
            "buttons instead of developer commands.",
        ),
    ] = False,
) -> None:
    """Run the backend API (open /docs for the endpoints)."""
    import uvicorn  # Deferred: only this command needs the web server.
    import yaml  # Deferred: only needed if the channels file can't be read.

    from autoclipper.export.captions import ffmpeg_supports_subtitles

    # The app's first `/health` needs FFmpeg's answer, so ask while the rest loads.
    threading.Thread(target=ffmpeg_supports_subtitles, daemon=True).start()
    from autoclipper.api.app import create_app
    from autoclipper.api.service import MockService, SampleMedia, ensure_sample_media
    from autoclipper.api.twitch_keys import TwitchKeyStore
    from autoclipper.preflight import format_preflight_summary, run_preflight

    settings = get_settings()
    if settings.desktop_session_token is not None and host not in {"127.0.0.1", "localhost", "::1"}:
        typer.echo("Error: desktop session authentication requires a loopback address.", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    # The Twitch keys can be saved from the app while it runs (#355); everything that needs
    # them asks this store instead of `settings`.
    twitch_keys = TwitchKeyStore(lambda: settings)
    mock_media_dir = settings.artifacts_dir / "mock-media"
    if jobs == JobRunner.PIPELINE:
        # Real jobs don't need the sample video: it's made on first use (an old mock record), so
        # startup never waits on FFmpeg and the preflight UI can report a missing one (#70).
        samples = SampleMedia(mock_media_dir / "preview.mp4")
    else:
        typer.echo("Preparing the mock sample videos (first run takes a few seconds)...")
        try:
            samples = ensure_sample_media(mock_media_dir)
        except FFmpegError as exc:
            typer.echo(f"Error: can't generate the sample videos: {exc}", err=True)
            raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None
    from autoclipper.api.service import default_render_workers

    options: dict[str, Any] = {
        "job_runner": jobs.value,
        "step_s": step_s,
        "render_workers": settings.render_workers or default_render_workers(),
        "analysis_workers": settings.analysis_workers,
        # Both runners see the real folders so Settings → Storage works in --jobs mock too.
        "data_dir": settings.data_dir,
        "artifacts_dir": settings.artifacts_dir,
    }
    if jobs == JobRunner.PIPELINE:
        from autoclipper.config import MissingSettingError
        from autoclipper.features.chat import LexiconError, load_lexicon
        from autoclipper.ingest.twitch_api import HelixClient
        from autoclipper.ingest.vod import IngestTools
        from autoclipper.models.ranking_rules import RankingRulesError, resolve_ranking_rules

        try:
            options["lexicon"] = load_lexicon(lexicon)
            rules = resolve_ranking_rules(ranking_rules)
        except (LexiconError, RankingRulesError) as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None

        def tools_for() -> IngestTools:
            # One client per job: the worker closes it when the job ends.
            built: dict[str, Any] = {}
            try:
                built["salt"] = settings.require_chat_hash_salt()
            except MissingSettingError as exc:
                built["missing_salt"] = str(exc)
            helix: HelixClient | None = None
            try:
                helix = HelixClient(twitch_keys.credentials())
            except MissingSettingError as exc:
                built["missing_helix"] = str(exc)
            # AUTOCLIPPER_CHAT_PROGRESS=0 runs the chat tool without reading its progress (#333).
            return IngestTools(helix=helix, chat_progress=settings.chat_progress, **built)

        from autoclipper.ingest.media import VideoSegment, download_video_segment, raw_video_dir

        segments = raw_video_dir(settings.data_dir)
        # Set when the server stops (`MockService.close`): a failed segment download waiting
        # to be tried again stops instead.
        download_stop = threading.Event()

        def fetch_segment(video_id: str, begin_s: float, end_s: float, /) -> VideoSegment:
            # The fetcher's own cache (by video and range) makes repeat requests cheap (#46).
            return download_video_segment(
                video_id,
                begin_s=begin_s,
                end_s=end_s,
                output_dir=segments / video_id,
                stop=download_stop,
            )

        options.update(
            tools_for=tools_for,
            segment_fetcher=fetch_segment,
            download_stop=download_stop,
        )
        from autoclipper.models.ranking_rules import RankingRules
        from autoclipper.models.title_polish import title_polisher_config

        polisher = title_polisher_config(settings)
        # analyze_vod's own defaults are the built-in rules (equal to configs/ranking.yaml), so
        # only a polisher, edited rules or the app's model need passing.
        keywords: dict[str, Any] = {}
        if polisher is not None:
            keywords["title_polisher"] = polisher
        if rules != RankingRules():
            keywords["ranking_rules"] = rules
        if settings.scorer == "model":
            # Found, downloaded and loaded once in the background, so the first job doesn't
            # wait on it; every job shares it (#47).
            resolver = app_model_resolver(settings)
            resolver.warm_in_background()
            keywords["app_model"] = resolver
        if keywords:
            import functools

            from autoclipper.analyze import analyze_vod

            options["analyze"] = functools.partial(analyze_vod, **keywords)
    from autoclipper.export.errors import ExportError
    from autoclipper.export.facecam import keep_detections_on_disk
    from autoclipper.export.reframe import load_channel_stacked_layouts

    try:
        channel_layouts = load_channel_stacked_layouts(channels)
    except (ExportError, OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    # Facecam detections outlive a restart (#356), in the folder `autoclipper export` uses.
    keep_detections_on_disk(settings.artifacts_dir / "cache" / "facecam")
    service = MockService(
        samples=samples,
        output_dir=settings.artifacts_dir,
        export_region=settings.export_region,
        export_facecam_region=settings.export_facecam_region,
        channel_layouts=channel_layouts,
        record_rendered_captions=settings.record_rendered_captions,
        **options,
    )
    api = create_app(
        service,
        cors_origins=settings.cors_origins,
        preflight=lambda: run_preflight(
            twitch_keys.settings(), job_runner=jobs.value, desktop=desktop
        ),
        allowed_hosts=[part for part in allowed_hosts.split(",") if part.strip()],
        instance_id=instance_id.strip() or None,
        desktop_session_token=settings.desktop_session_token,
        twitch_keys=twitch_keys,
    )
    from autoclipper.api.server_logging import quiet_connection_resets

    # A browser closing a connection isn't an error (Windows logs it as one, WinError 10054).
    quiet_connection_resets()
    typer.echo(f"AutoClipper API ({jobs.value} jobs) on http://{host}:{port} (docs at /docs)")

    def check_setup() -> None:
        report = run_preflight(settings, job_runner=jobs.value, desktop=desktop)
        typer.echo(format_preflight_summary(report))

    # Next to the server, not before it: loading the captions library to check it takes a while.
    setup_check = threading.Thread(target=check_setup, daemon=True)
    setup_check.start()
    uvicorn.run(api, host=host, port=port, log_level="warning")
    setup_check.join(timeout=10)


@app.command(name="audio-events")
def audio_events(
    wav: Annotated[
        Path,
        typer.Argument(help="Normalized 16 kHz mono 16-bit WAV for one VOD."),
    ],
    windows: Annotated[
        Path,
        typer.Option(help="Parquet file with the VOD's windows table.", show_default=False),
    ],
    scores: Annotated[
        Path | None,
        typer.Option(
            help="Optional Parquet file with window_id and score columns to score only the top "
            "windows.",
            show_default=False,
        ),
    ] = None,
    top_k: Annotated[
        int | None,
        typer.Option(
            min=1,
            help="Number of top-scoring windows to run when --scores is given "
            "(default: AUTOCLIPPER_AUDIO_EVENTS_TOP_K, 100).",
            show_default=False,
        ),
    ] = None,
    out: Annotated[
        Path | None,
        typer.Option(
            help="Where to write the Parquet table. Default: <artifacts dir>/features/"
            "<video_id>_audio_events.parquet.",
            show_default=False,
        ),
    ] = None,
    cache_dir: Annotated[
        Path | None,
        typer.Option(
            help="Directory for cached YAMNet ONNX weights. Default: <artifacts dir>/cache/"
            "audio_events.",
            show_default=False,
        ),
    ] = None,
    force: Annotated[bool, typer.Option(help="Replace an existing output Parquet file.")] = False,
) -> None:
    """Extract opt-in YAMNet audio-event probabilities (audio_evt_*) per window."""
    import tempfile

    import polars as pl

    from autoclipper.features.audio import AudioFormatError
    from autoclipper.features.audio_events import (
        AUDIO_EVENTS_FEATURE_VERSION,
        AudioEventsError,
        extract_audio_event_features,
    )

    if top_k is not None and scores is None:
        typer.echo("Error: --top-k requires --scores", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if not wav.is_file():
        typer.echo(f"Error: WAV file not found: {wav}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if not windows.is_file():
        typer.echo(f"Error: windows Parquet not found: {windows}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    if scores is not None and not scores.is_file():
        typer.echo(f"Error: scores Parquet not found: {scores}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)

    settings = get_settings()
    try:
        windows_df = pl.read_parquet(windows)
        scores_df = pl.read_parquet(scores) if scores is not None else None
    except Exception as exc:
        typer.echo(f"Error: can't read input Parquet: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None

    if out is not None:
        target = out
    else:
        video_id = (
            str(windows_df["video_id"][0])
            if "video_id" in windows_df.columns and windows_df.height > 0
            else wav.stem
        )
        if not RUN_ID.fullmatch(video_id) or _is_reserved_name(video_id):
            typer.echo(
                f"Error: unsafe video_id {video_id!r} for default output filename; pass --out",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR)
        target = settings.artifacts_dir / "features" / f"{video_id}_audio_events.parquet"
    if target.exists() and not force:
        typer.echo(f"Error: {target} exists; pass --force to replace it", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)

    effective_top_k = (
        (top_k if top_k is not None else settings.audio_events_top_k)
        if scores_df is not None
        else None
    )
    resolved_cache = (
        cache_dir if cache_dir is not None else settings.artifacts_dir / "cache" / "audio_events"
    )
    total_hint = (
        min(windows_df.height, effective_top_k)
        if effective_top_k is not None
        else windows_df.height
    )
    try:
        with typer.progressbar(length=max(total_hint, 1), label="Scoring audio events") as bar:
            last_done = 0

            def _advance(done: int, total: int) -> None:
                nonlocal last_done
                bar.length = max(total, 1)
                step = max(0, done - last_done)
                if step:
                    bar.update(step)
                    last_done = done

            extraction = extract_audio_event_features(
                windows_df,
                wav,
                scores=scores_df,
                top_k=effective_top_k,
                cache_dir=resolved_cache,
                on_progress=_advance,
            )
    except (ValueError, AudioFormatError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    except AudioEventsError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.EXTERNAL_FAILURE) from None

    tmp_path: Path | None = None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            dir=target.parent, prefix=f".{target.name}.", suffix=".tmp", delete=False
        ) as tmp:
            tmp_path = Path(tmp.name)
        extraction.features.write_parquet(tmp_path)
        replace_with_retry(tmp_path, target)
        tmp_path = None
    except OSError as exc:
        typer.echo(f"Error: can't write {target}: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)

    empty_note = (
        f", {extraction.empty_audio_windows} past audio end"
        if extraction.empty_audio_windows
        else ""
    )
    typer.echo(
        f"Wrote {target} ({extraction.scored_windows} of {extraction.features.height} windows "
        f"scored{empty_note}, feature_version={AUDIO_EVENTS_FEATURE_VERSION})"
    )


@app.command(name="speech-features")
def speech_features(
    result: Annotated[
        Path,
        typer.Argument(help="Saved AnalysisResult JSON (autoclipper analyze's output)."),
    ],
    wav: Annotated[
        Path | None,
        typer.Option(
            help="Normalized 16 kHz mono 16-bit WAV for the VOD. Default: "
            "<data dir>/interim/audio/<video_id>.wav.",
            show_default=False,
        ),
    ] = None,
    top_n: Annotated[
        int | None,
        typer.Option(
            min=1,
            help="Maximum top-ranked shortlisted candidates to transcribe "
            "(default: AUTOCLIPPER_SPEECH_TOP_N, 50).",
            show_default=False,
        ),
    ] = None,
    pad: Annotated[
        float,
        typer.Option(
            min=0.0,
            help="Seconds of audio padding on each side of each candidate when transcribing.",
        ),
    ] = 2.0,
    model: Annotated[
        str | None,
        typer.Option(
            help="faster-whisper model name (default: AUTOCLIPPER_WHISPER_MODEL, base).",
            show_default=False,
        ),
    ] = None,
    keywords: Annotated[
        Path,
        typer.Option(help="Versioned spoken reaction keyword list."),
    ] = Path("configs/speech_keywords.yaml"),
    out: Annotated[
        Path | None,
        typer.Option(
            help="Where to write the Parquet table. Default: <artifacts dir>/features/"
            "<video_id>_speech.parquet.",
            show_default=False,
        ),
    ] = None,
    update_result: Annotated[
        bool,
        typer.Option(
            help="Also attach computed speech_features onto candidates in the AnalysisResult JSON."
        ),
    ] = False,
    force: Annotated[bool, typer.Option(help="Replace an existing output Parquet file.")] = False,
) -> None:
    """Extract opt-in Whisper speech features for the top shortlisted candidates (#64)."""
    import tempfile

    from pydantic import ValidationError

    from autoclipper.analysis import AnalysisResult
    from autoclipper.features.audio import AudioFormatError
    from autoclipper.features.speech import (
        SpeechKeywordsError,
        attach_speech_features,
        extract_speech_features,
        load_speech_keywords,
    )
    from autoclipper.ingest.media import normalized_audio_path

    if not result.is_file():
        typer.echo(f"Error: analysis result not found: {result}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)
    try:
        analysis = AnalysisResult.model_validate_json(result.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValidationError) as exc:
        typer.echo(f"Error: can't read analysis result {result}: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None

    settings = get_settings()
    video_id = analysis.vod.video_id
    try:
        wav_path = wav if wav is not None else normalized_audio_path(settings.data_dir, video_id)
    except ValueError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    if not wav_path.is_file():
        typer.echo(f"Error: WAV file not found: {wav_path}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)

    try:
        loaded_keywords = load_speech_keywords(keywords)
    except SpeechKeywordsError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None

    if out is not None:
        target = out
    else:
        if not RUN_ID.fullmatch(video_id) or _is_reserved_name(video_id):
            typer.echo(
                f"Error: unsafe video_id {video_id!r} for default output filename; pass --out",
                err=True,
            )
            raise typer.Exit(ExitCode.USER_ERROR)
        target = settings.artifacts_dir / "features" / f"{video_id}_speech.parquet"
    if target.exists() and not force:
        typer.echo(f"Error: {target} exists; pass --force to replace it", err=True)
        raise typer.Exit(ExitCode.USER_ERROR)

    effective_top_n = top_n if top_n is not None else settings.speech_top_n
    effective_model = model if model is not None else settings.whisper_model
    total_hint = min(len(analysis.candidates), effective_top_n)

    try:
        with typer.progressbar(
            length=max(total_hint, 1), label="Extracting speech features"
        ) as bar:
            last_done = 0

            def _advance(done: int, total: int) -> None:
                nonlocal last_done
                bar.length = max(total, 1)
                step = max(0, done - last_done)
                if step:
                    bar.update(step)
                    last_done = done

            extraction = extract_speech_features(
                analysis.candidates,
                wav_path,
                video_id=video_id,
                vod_duration_s=analysis.vod.duration_s,
                top_n=effective_top_n,
                pad_s=pad,
                model_name=effective_model,
                keywords=loaded_keywords,
                data_dir=settings.data_dir,
                on_progress=_advance,
            )
    except (ValueError, AudioFormatError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None

    if extraction.warning is not None:
        typer.echo(f"Warning: {extraction.warning}", err=True)
    if extraction.skipped_unavailable and not extraction.by_candidate_id:
        return

    tmp_path: Path | None = None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            dir=target.parent, prefix=f".{target.name}.", suffix=".tmp", delete=False
        ) as tmp:
            tmp_path = Path(tmp.name)
        extraction.features.write_parquet(tmp_path)
        replace_with_retry(tmp_path, target)
        tmp_path = None
    except OSError as exc:
        typer.echo(f"Error: can't write {target}: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)

    if update_result and extraction.by_candidate_id:
        enriched = attach_speech_features(analysis, extraction.by_candidate_id)
        part = result.with_name(f".{result.name}.part")
        try:
            part.write_text(
                enriched.model_dump_json(indent=2) + "\n", encoding="utf-8", newline="\n"
            )
            replace_with_retry(part, result)
        except OSError as exc:
            part.unlink(missing_ok=True)
            typer.echo(f"Error: can't update {result}: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None

    details = [
        f"{extraction.transcribed_candidates} transcribed",
        f"{extraction.cached_candidates} cached",
    ]
    if extraction.empty_audio_candidates:
        details.append(f"{extraction.empty_audio_candidates} past audio end")
    updated_note = f"; updated {result}" if (update_result and extraction.by_candidate_id) else ""
    typer.echo(
        f"Wrote {target} ({len(extraction.by_candidate_id)} of {len(analysis.candidates)} "
        f"candidates scored: {', '.join(details)}, feature_version={extraction.feature_version})"
        f"{updated_note}"
    )
