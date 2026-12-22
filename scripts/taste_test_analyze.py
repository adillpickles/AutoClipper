"""Analyze a blind 1-5 rating test (#69): mean rating per method and the paired difference.

Reads the test's private ``key.json`` and the answer files raters sent back (the JSON or CSV
the rating page downloads; folders are searched for both) and writes to ``--out`` (default
``experiments/exp-011-taste-test``):

- ``summary.json``: every number, with 95% bootstrap intervals that resample raters and clips,
  the verdict of the rule in the experiment's ``config.yaml`` and the key's SHA-256.
- ``summary.md``: the tables for the README.
- ``ratings.csv``: one row per rating (``rater_N``, clip, method, rating), no codes or comments,
  so the README's numbers can be recomputed from it.

Comments go to ``comments.md`` next to the key, which stays in the git-ignored artifacts. With
no ratings it stops with an error: results are never made up.

Usage::

    uv run python scripts/taste_test_analyze.py --key artifacts/taste-tests/<test_id>/key.json \
        --answers artifacts/taste-tests/<test_id>/answers
"""

import sys
from pathlib import Path
from typing import Annotated

import typer

from autoclipper.cli import ExitCode
from autoclipper.eval import taste_test as tt
from autoclipper.eval import taste_test_ratings as ttr
from autoclipper.eval.harness import current_git_sha
from autoclipper.logging import configure_logging

app = typer.Typer(add_completion=False, help=__doc__.split("\n\n")[0] if __doc__ else None)

DEFAULT_OUT = Path("experiments/exp-011-taste-test")


@app.command()
def main(
    key: Annotated[Path, typer.Option(help="The test's key.json.")],
    answers: Annotated[
        list[Path], typer.Option(help="Answer files or folders of them; repeatable.")
    ],
    out: Annotated[Path, typer.Option(help="Where to write the results.")] = DEFAULT_OUT,
    seed: Annotated[int, typer.Option(help="Bootstrap seed.")] = 0,
    n_resamples: Annotated[
        int, typer.Option(min=100, help="Bootstrap resamples.")
    ] = ttr.N_RESAMPLES,
    min_raters: Annotated[
        int, typer.Option(min=1, help="Raters the verdict needs.")
    ] = ttr.MIN_RATERS,
) -> None:
    """Report each method's mean rating and the paired difference with 95% intervals."""
    configure_logging()
    try:
        done = ttr.analyze_ratings(
            key,
            answers,
            out,
            seed=seed,
            n_resamples=n_resamples,
            min_raters=min_raters,
            git_sha=current_git_sha(),
        )
    except tt.TasteTestError as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(ExitCode.USER_ERROR) from None
    for dropped, kept in done.replaced:
        typer.echo(f"Note: {kept.name} replaces {dropped.name} (same rater code)", err=True)
    typer.echo(ttr.rating_markdown(done.summary))
    typer.echo(f"Wrote {done.summary_path}, {done.markdown_path.name}, {done.ratings_path.name}")
    if done.comments_path is not None:
        typer.echo(f"Rater comments (keep private): {done.comments_path}")


if __name__ == "__main__":
    sys.exit(app())
