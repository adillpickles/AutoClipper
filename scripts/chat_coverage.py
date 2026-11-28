"""Print how much of each VOD its saved chat replay covers (#240). Reads only; writes nothing.

Run from the repository root (where ``.env`` sets ``AUTOCLIPPER_DATA_DIR``)::

    uv run python scripts/chat_coverage.py                    # every interim/chat/*.parquet
    uv run python scripts/chat_coverage.py --data-dir data/   # another data directory

One line per VOD: its length (Helix, from ``processed/vods.parquet``; the last message's offset,
marked ``~``, when the VOD has no row), the message count, messages per hour, the five-minute
stretches with any chat, and the gaps of 15 minutes or more. ``PARTLY MISSING`` marks a busy
replay with such a gap (`autoclipper.ingest.chat_coverage`): delete its file and ingest the VOD
again to download the chat again. Only counts are printed, never chat text or user hashes.

Exits 1 when any replay is partly missing, so the check can gate a dataset build.
"""

from pathlib import Path
from typing import Annotated

import polars as pl
import typer

from autoclipper.cli import ExitCode
from autoclipper.config import ConfigError, get_settings
from autoclipper.ingest.chat_coverage import ChatCoverage, chat_coverage

app = typer.Typer(add_completion=False)


def vod_durations(data_dir: Path) -> dict[str, float]:
    """Helix durations by ``video_id`` from ``processed/vods.parquet`` (empty if it's missing)."""
    path = data_dir / "processed" / "vods.parquet"
    if not path.is_file():
        return {}
    frame = pl.read_parquet(path, columns=["video_id", "duration_s"])
    return {str(row[0]): float(row[1]) for row in frame.iter_rows() if row[1] is not None}


def coverage_rows(data_dir: Path) -> list[tuple[str, ChatCoverage, bool]]:
    """``(video_id, coverage, duration_is_estimated)`` for every saved chat file, by video ID."""
    durations = vod_durations(data_dir)
    rows: list[tuple[str, ChatCoverage, bool]] = []
    for path in sorted((data_dir / "interim" / "chat").glob("*.parquet")):
        video_id = path.stem
        offsets = pl.read_parquet(path, columns=["offset_s"])["offset_s"].drop_nulls().to_list()
        duration = durations.get(video_id)
        estimated = duration is None or duration <= 0
        if estimated:
            duration = max(offsets, default=0.0)
        if duration is None or duration <= 0:
            continue  # an empty replay of a VOD we know nothing about: nothing to measure
        rows.append((video_id, chat_coverage(offsets, duration), estimated))
    return rows


def format_row(video_id: str, coverage: ChatCoverage, estimated: bool) -> str:
    """One report line: counts only."""
    hours = coverage.duration_s / 3600
    per_hour = coverage.n_messages / hours
    flag = "PARTLY MISSING" if coverage.partly_missing else "ok"
    gaps = coverage.describe_gaps() if coverage.gaps else "-"
    return (
        f"{video_id:<12} {'~' if estimated else ' '}{hours:5.2f} h {coverage.n_messages:>8,} "
        f"{per_hour:>8,.0f}/h {coverage.n_covered:>4}/{coverage.n_stretches:<4} "
        f"{coverage.share_covered:6.1%}  {flag:<14} {gaps}"
    )


@app.command()
def main(
    data_dir: Annotated[
        Path | None, typer.Option(help="Data directory. Default: AUTOCLIPPER_DATA_DIR.")
    ] = None,
) -> None:
    """Print each saved chat replay's coverage of its VOD."""
    if data_dir is None:
        try:
            data_dir = get_settings().data_dir
        except ConfigError as exc:
            typer.echo(f"Error: {exc}", err=True)
            raise typer.Exit(ExitCode.USER_ERROR) from None
    rows = coverage_rows(data_dir)
    if not rows:
        typer.echo(f"No chat files under {data_dir / 'interim' / 'chat'}.")
        return
    typer.echo(
        f"{'video_id':<12} {'length':>8} {'messages':>8} {'rate':>10} {'stretches':<9} "
        f"{'share':>6}  {'status':<14} gaps"
    )
    for row in rows:
        typer.echo(format_row(*row))
    n_missing = sum(1 for _, coverage, _ in rows if coverage.partly_missing)
    typer.echo(f"{len(rows)} replays, {n_missing} partly missing.")
    if n_missing:
        raise typer.Exit(1)


if __name__ == "__main__":
    app()
