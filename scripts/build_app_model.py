"""Build the app's model bundle: exp-012's chosen ranker, as a release asset.

Trains the model exp-012 scored on its sealed streamers, with the same code
(`evaluate_better_ranking.fit_model`) on the same development streamers, then writes:

```text
<out>/view-ranker-v1/
  scorer.json, features.json, model-<n>.txt   the saved `ViewRankScorer`, one file per seed
  app.json           how the app uses it: name, model ID, ranking rules, the 0-100 scale
  build.json         data, commit, settings, library and feature versions
  MODEL_CARD.md      what it is, how it did, its known limits
<out>/view-ranker-v1.zip    the release asset; its SHA-256 is printed and goes in
                            `autoclipper.models.app_model.APP_MODEL_SHA256`
```

**Deterministic.** LightGBM trains single-threaded with fixed seeds, every text file is written
with LF line endings, nothing records a time, and the ZIP lists its entries in sorted order with a
fixed timestamp and permissions. Two builds from the same commit, data and environment give
byte-identical archives. The build refuses a checkout with uncommitted changes to tracked files,
so the bundle never claims a commit it wasn't built from.

The data is private (experiments/exp-012-better-ranking/README.md): `--bundle` is the folder its
``prepare`` step wrote. Only the development side is read. From the checkout root:

```bash
uv run --locked python scripts/build_app_model.py --bundle "/path/to/exp-012-bundle"
```

``lightgbm-v1``, the model before it, was built by this script's version at commit 9eb8b1fe.
"""

import argparse
import hashlib
import json
import shutil
import zipfile
from collections.abc import Sequence
from importlib.metadata import version
from pathlib import Path
from typing import Any, Final

import evaluate_better_ranking as experiment
import polars as pl
import yaml

from autoclipper.eval.harness import current_git_sha
from autoclipper.features.audio import AUDIO_FEATURE_VERSION
from autoclipper.features.chat import load_lexicon
from autoclipper.features.reactions import reaction_feature_version
from autoclipper.models.app_model import load_app_model
from autoclipper.models.ranker import ViewRankScorer

ROOT: Final = Path(__file__).resolve().parents[1]
EXPERIMENT: Final = ROOT / "experiments" / "exp-012-better-ranking"
MODEL_ID: Final = "view-ranker-v1"
NAME: Final = "view_ranker"
"""``ScorerInfo.name`` of the app's results."""
DISPLAY_LOW_QUANTILE: Final = 0.9
"""The 0-100 number's zero point (docs/ml/scores-and-grades.md § 3a)."""
ZIP_TIME: Final = (1980, 1, 1, 0, 0, 0)


def _lf(path: Path, text: str) -> None:
    """Write `text` with LF line endings on every OS."""
    path.write_bytes(text.replace("\r\n", "\n").encode("utf-8"))


def _json(path: Path, data: object) -> None:
    _lf(path, json.dumps(data, indent=2, sort_keys=True, allow_nan=False) + "\n")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _data_sha256(folder: Path) -> str:
    """One checksum over every table of a bundle side."""
    lines = [f"{_sha256(p)}  {p.name}\n" for p in sorted(folder.glob("*.parquet"))]
    if not lines:
        raise ValueError(f"no tables in {folder}")
    return hashlib.sha256("".join(lines).encode()).hexdigest()


def build(bundle_dir: Path, out_dir: Path, *, allow_dirty: bool = False) -> Path:
    """Train the chosen ranker, write the bundle and its ZIP; returns the ZIP's path.

    Raises:
        ValueError: The checkout has uncommitted changes, the data isn't there, or the chosen
            model isn't a plain ranker.
    """
    commit = current_git_sha(ROOT)
    if commit.endswith("-dirty") and not allow_dirty:
        raise ValueError("commit your changes first: the bundle records the commit")
    config = yaml.safe_load((EXPERIMENT / "config.yaml").read_text("utf-8"))
    metrics_path = EXPERIMENT / "metrics.json"
    metrics = json.loads(metrics_path.read_text("utf-8"))
    row = metrics["choose"]["model"]
    if config["models"].get(row, {}).get("kind") != "ranker":
        raise ValueError(f"the chosen model {row!r} isn't a plain ranker")
    dev = bundle_dir / "dev"
    data_sha256 = _data_sha256(dev)
    tables = experiment.load(dev)
    streamers = sorted(tables["vods"]["broadcaster_id"].unique())
    (scorer,) = experiment.fit_model(tables, streamers, config["models"][row], config)

    bundle = out_dir / MODEL_ID
    archive = out_dir / f"{MODEL_ID}.zip"
    if bundle.exists():
        shutil.rmtree(bundle)
    archive.unlink(missing_ok=True)
    bundle.mkdir(parents=True)
    scorer.save(bundle)
    for path in bundle.iterdir():
        _lf(path, path.read_bytes().decode("utf-8"))
    _json(
        bundle / "app.json",
        {
            "name": NAME,
            "model_id": MODEL_ID,
            "ranking_rules": False,
            "display_low_quantile": DISPLAY_LOW_QUANTILE,
        },
    )
    lexicon = load_lexicon(ROOT / "configs" / "lexicon.yaml")
    training = {
        "streamers": len(streamers),
        "vods": tables["vods"].height,
        "vods_with_audio": int(tables["vods"].select(pl.col("has_audio").sum()).item()),
    }
    _json(
        bundle / "build.json",
        {
            "model_id": MODEL_ID,
            "name": NAME,
            "git_commit": commit,
            "experiment": {
                "id": config["experiment_id"],
                "row": row,
                "metrics_sha256": _sha256(metrics_path),
            },
            "data": {**training, "tables_sha256": data_sha256, "sealed_streamers_read": False},
            "settings": {**config["models"][row], "params": scorer.params()},
            "features": list(scorer.required_features),
            "feature_importances": scorer.importances(),
            "versions": {
                "feature_versions": {
                    "features_chat": [lexicon.feature_version],
                    "features_audio": [AUDIO_FEATURE_VERSION],
                    "features_reactions": [reaction_feature_version(lexicon)],
                },
                "libraries": {name: version(name) for name in ("lightgbm", "numpy", "polars")},
            },
        },
    )
    _lf(bundle / "MODEL_CARD.md", _model_card(metrics, training, scorer, commit))
    load_app_model(bundle)  # the app must be able to load what is shipped

    files = sorted(p for p in bundle.rglob("*") if p.is_file())
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as bundle_zip:
        for path in files:
            info = zipfile.ZipInfo(
                f"{MODEL_ID}/{path.relative_to(bundle).as_posix()}", date_time=ZIP_TIME
            )
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            bundle_zip.writestr(info, path.read_bytes(), compresslevel=9)
    return archive


def _pct(value: float) -> str:
    return f"{100 * value:.1f}%"


def _row(metrics: dict[str, Any]) -> str:
    """The headline at each chat level, then the two guards at full chat."""
    full = metrics["100"]
    cells = [metrics[str(v)][experiment.HEADLINE]["mean"] for v in experiment.LEVELS]
    return " | ".join(_pct(v) for v in [*cells, *(full[m]["mean"] for m in experiment.METRICS[1:])])


def _model_card(
    metrics: dict[str, Any], training: dict[str, int], scorer: ViewRankScorer, commit: str
) -> str:
    sealed = metrics["blind"]["models"]
    population = metrics["blind"]["population"]
    gain = sealed["pick"]["100"]["gain"][experiment.HEADLINE]
    return f"""# AutoClipper model card: {MODEL_ID}

The model AutoClipper ranks stream moments with. Built by `scripts/build_app_model.py` at commit
`{commit}`.

## What it is

- **Model:** LightGBM LambdaRank, {scorer.n_seeds} copies averaged (settings in `build.json`). It
  learns to put a stream's most-viewed moments above its other 10 s windows.
- **Inputs:** {len(scorer.required_features)} chat, chat-reaction and audio features per window. It
  never sees viewer clips: the app adds those afterwards.
- **Score:** the share of the stream's windows a window ranks above, 0 to 1.

## Training data

{training["vods"]} VODs from {training["streamers"]} Twitch streamers, big and small.
{training["vods_with_audio"]} of them have audio. The model also saw each VOD once with only 20, 5
or 0% of its chatters. The data is private.

## How it did

Scored once, on {population["vods"]} VODs from {population["streamers"]} streamers drawn at random
and never used before. The first four columns are top-clip recall@10 (how many of a
VOD's 5 most-viewed clips the top 10 found) with all, 20%, 5% and none of the chatters. Each
streamer counts once.

| Ranking | Full chat | 20% | 5% | None | Strict recall@10 | NDCG@10 |
|---|---:|---:|---:|---:|---:|---:|
| Chat + loudness + rules | {_row(sealed["rules"])} |
| lightgbm-v1 (the model before) | {_row(sealed["shipped_model"])} |
| **{MODEL_ID}** | {_row(sealed["pick"])} |

Against the rules: {100 * gain["mean"]:+.1f} points (95% interval {100 * gain["low"]:+.1f} to
{100 * gain["high"]:+.1f}), better on {gain["better"]} streamers, worse on {gain["worse"]}.

## Known limits

- **Ten streamers is a small test.** The 95% interval includes zero.
- **It needs chat.** With no chat left it did worse than the rules. The app uses the rules when a
  VOD has no chat replay or no audio.
- **Mid-size channels.** It found fewer top clips than the rules on the three mid-size channels.
- **English chat.** The laugh, hype and shock features use an English word list.
- **Clips stand in for "good moments".** A great moment nobody clipped counts as a miss.
"""


def main(argv: Sequence[str] | None = None) -> None:
    """Build the bundle and print the archive's path and SHA-256."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", required=True, type=Path)
    parser.add_argument("--out-dir", type=Path, default=Path("artifacts/app-model"))
    parser.add_argument(
        "--allow-dirty", action="store_true", help="Build from uncommitted changes (testing)."
    )
    args = parser.parse_args(argv)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    try:
        archive = build(args.bundle, args.out_dir, allow_dirty=args.allow_dirty)
    except (OSError, ValueError, KeyError) as exc:
        parser.exit(1, f"{exc}\n")
    print(archive)
    print(f"sha256 {_sha256(archive)}")


if __name__ == "__main__":
    main()
