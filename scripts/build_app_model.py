"""Build the app's model bundle (#47): untuned LightGBM, 5 seeds averaged, as a release asset.

Trains exp-008's ``lightgbm_5seed`` row once per seed on every non-test streamer of the frozen
dataset (``train_on_validation``: fold 0's training and validation streamers; the test streamer
is never read, it stays reserved for #49), then writes:

```text
<out>/lightgbm-v1/
  scorer.json            the `EnsembleScorer` over the members
  members/seed<N>/       each seed's saved run (scorer.json, features.json, model.txt,
                         config.json, run.json without its creation time)
  app.json               how the app uses it: name, model ID, ranking rules (exp-008's
                         decision), the within-VOD 0-100 scale
  build.json             dataset, commit, seeds, settings, training windows, library versions
  MODEL_CARD.md          what it is, how it did on validation, its known limits
<out>/lightgbm-v1.zip    the release asset; its SHA-256 is printed and goes in
                         `autoclipper.models.app_model.APP_MODEL_SHA256`
```

**Deterministic.** LightGBM trains single-threaded with a fixed seed (`LightGBMScorer`), every
text file is written with LF line endings, nothing records a time, and the ZIP lists its entries
in sorted order with a fixed timestamp and permissions. Two builds from the same commit, data
and environment give byte-identical archives. The build refuses a checkout with uncommitted
changes to tracked files, so the bundle never claims a commit it wasn't built from.

From the checkout root:

```bash
uv run --locked python scripts/build_app_model.py --data-dir "/path/to/frozen-data-root"
```
"""

import argparse
import hashlib
import json
import shutil
import tempfile
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Final

import yaml

from autoclipper.eval.harness import current_git_sha
from autoclipper.models.app_model import (
    APP_MODEL_ID,
    DISPLAY_LOW_QUANTILE,
    load_app_model,
)
from autoclipper.models.ensemble import EnsembleScorer
from autoclipper.models.train import TrainConfig, train

ROOT: Final = Path(__file__).resolve().parents[1]
EXP007: Final = ROOT / "experiments" / "exp-007-all-streamers"
EXP008: Final = ROOT / "experiments" / "exp-008-lightgbm-5-seed"
NAME: Final = "lightgbm_5seed"
"""``ScorerInfo.name`` of the app's results."""
DATASET_MANIFEST_SHA256: Final = "780857d889c9ce48a88d6f1ce17d048b023843d89e645af2228ec47a8ad0e0ec"
"""The frozen dataset v1's ``splits/v1.json`` (docs/data/dataset-v1.md)."""
DATASET_ZIP_SHA256: Final = "79f1e8fce28d10bcb0e00f1b05720cdcdf2ccb41144580a724414f506291478b"
"""The team's ``dataset-v1.zip`` it is extracted from (docs/data/dataset-v1-acceptance.md)."""
ZIP_TIME: Final = (1980, 1, 1, 0, 0, 0)
MEMBER_FILES: Final = ("scorer.json", "features.json", "model.txt", "config.json")


def _lf(path: Path, text: str) -> None:
    """Write `text` with LF line endings on every OS."""
    path.write_bytes(text.replace("\r\n", "\n").encode("utf-8"))


def _json(path: Path, data: object) -> None:
    _lf(path, json.dumps(data, indent=2, sort_keys=True, allow_nan=False) + "\n")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _pct(value: object) -> str:
    assert isinstance(value, float | int)
    return f"{100 * value:.1f}%"


def _interval(metric: dict[str, Any]) -> str:
    return f"{_pct(metric['mean'])} ({_pct(metric['ci_low'])}-{_pct(metric['ci_high'])})"


def _points(paired: dict[str, Any]) -> str:
    return (
        f"{100 * paired['mean']:+.1f} pts ({100 * paired['ci_low']:+.1f} to "
        f"{100 * paired['ci_high']:+.1f}); better on {paired['streamers_better']} of 4 streamers"
    )


def build(data_dir: Path, out_dir: Path, *, allow_dirty: bool = False) -> Path:
    """Train the members, write the bundle and its ZIP; returns the ZIP's path.

    Raises:
        ValueError: The checkout has uncommitted changes, the dataset isn't the frozen v1, or
            exp-008's results aren't there.
    """
    commit = current_git_sha(ROOT)
    if commit.endswith("-dirty") and not allow_dirty:
        raise ValueError("commit or stash your changes first: the bundle records the commit")
    data_dir = data_dir.resolve()
    manifest = data_dir / "splits" / "v1.json"
    if _sha256(manifest) != DATASET_MANIFEST_SHA256:
        raise ValueError(f"{manifest} isn't the frozen dataset v1's manifest")
    config = yaml.safe_load((EXP008 / "config.yaml").read_text("utf-8"))
    metrics_path = EXP008 / "metrics.json"
    metrics = json.loads(metrics_path.read_text("utf-8"))
    exp007 = json.loads((EXP007 / "metrics.json").read_text("utf-8"))
    rules_decision = metrics["decision"]["ranking_rules"]
    keep_rules = bool(rules_decision["keep"])
    # The row exp-008's pre-registered rules decision picks: with or without the ranking rules.
    row = rules_decision["with_rules"] if keep_rules else rules_decision["without_rules"]
    spec = config["models"][row]
    seeds = list(config["training_seeds"])

    bundle = out_dir / APP_MODEL_ID
    archive = out_dir / f"{APP_MODEL_ID}.zip"
    if bundle.exists():
        shutil.rmtree(bundle)
    archive.unlink(missing_ok=True)
    (bundle / "members").mkdir(parents=True)
    runs: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix=".build-", dir=out_dir) as work:
        for seed in seeds:
            run_dir = train(
                TrainConfig(
                    dataset_version="v1",
                    model=spec["model"],
                    params=dict(spec["params"]),
                    fold=config["fold"],
                    seed=seed,
                    feature_families=config["feature_families"],
                    exclude_features=config["exclude_features"],
                    train_on_validation=True,
                ),
                data_dir=data_dir,
                artifacts_dir=Path(work),
                run_id=f"seed{seed}",
            )
            member = bundle / "members" / f"seed{seed}"
            member.mkdir()
            for name in MEMBER_FILES:
                _lf(member / name, (run_dir / name).read_bytes().decode("utf-8"))
            run = json.loads((run_dir / "run.json").read_text("utf-8"))
            run.pop("created_at")  # the only value that changes between identical builds
            _json(member / "run.json", run)
            runs.append(run)
    members = [f"members/seed{seed}" for seed in seeds]
    EnsembleScorer(members).save(bundle)
    _lf(bundle / "scorer.json", (bundle / "scorer.json").read_bytes().decode("utf-8"))
    _json(
        bundle / "app.json",
        {
            "name": NAME,
            "model_id": APP_MODEL_ID,
            "ranking_rules": keep_rules,
            "display_low_quantile": DISPLAY_LOW_QUANTILE,
        },
    )
    features = json.loads((bundle / members[0] / "features.json").read_text("utf-8"))
    first = runs[0]
    _json(
        bundle / "build.json",
        {
            "model_id": APP_MODEL_ID,
            "name": NAME,
            "git_commit": commit,
            "dataset": {
                "version": "v1",
                "manifest_sha256": DATASET_MANIFEST_SHA256,
                "zip_sha256": DATASET_ZIP_SHA256,
                "training_streamers": len(first["streamers"]["train"]),
                "test_streamer_read": False,
            },
            "experiment": {
                "id": config["experiment_id"],
                "row": row,
                "metrics_sha256": _sha256(metrics_path),
            },
            "model": spec["model"],
            "params": spec["params"],
            "seeds": seeds,
            "average": "mean of the members' log-odds",
            "ranking_rules": keep_rules,
            "display_low_quantile": DISPLAY_LOW_QUANTILE,
            "features": features,
            "training_windows": first["windows"]["train"],
            "versions": first["versions"],
        },
    )
    _lf(bundle / "MODEL_CARD.md", _model_card(metrics, exp007, first, seeds, spec, commit, row))
    load_app_model(bundle)  # the app must be able to load what is shipped

    files = sorted(p for p in bundle.rglob("*") if p.is_file())
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as bundle_zip:
        for path in files:
            info = zipfile.ZipInfo(
                f"{APP_MODEL_ID}/{path.relative_to(bundle).as_posix()}", date_time=ZIP_TIME
            )
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            bundle_zip.writestr(info, path.read_bytes(), compresslevel=9)
    return archive


def _model_card(
    metrics: dict[str, Any],
    exp007: dict[str, Any],
    run: dict[str, Any],
    seeds: Sequence[int],
    spec: dict[str, Any],
    commit: str,
    row: str,
) -> str:
    pooled = metrics["pooled"]["scorers"]
    paired = metrics["pooled"]["paired"]["chat_loudness_rules"]
    rules = metrics["decision"]["ranking_rules"]
    sensitivity = metrics["sensitivity"]["vs"]["chat_loudness_rules"][row]
    seed_means = metrics["sensitivity"]["seed_means"][row]
    headline = "top_clip_recall_at_10"
    shipped = pooled["chat_loudness_rules"]["metrics"]
    model = pooled[row]["metrics"]
    windows = run["windows"]["train"]
    params = ", ".join(f"{k} {v}" for k, v in spec["params"].items())
    exp007_lgbm = exp007["pooled"]["scorers"]["lightgbm_defaults"]["metrics"][headline]
    old_row = " | ".join(_interval(shipped[m]) for m in (headline, "hit_rate_at_10", "ndcg_at_10"))
    new_row = " | ".join(
        f"**{_interval(model[m])}**" if m == headline else _interval(model[m])
        for m in (headline, "hit_rate_at_10", "ndcg_at_10")
    )
    return f"""# AutoClipper model card: {APP_MODEL_ID}

The scorer AutoClipper ranks stream moments with (#47). Built by `scripts/build_app_model.py`
at commit `{commit}`.

## What it is

- **Model:** untuned LightGBM (exp-007's settings: {params}), trained with seeds
  {", ".join(map(str, seeds))}. The five models' log-odds are averaged into one score per 10 s
  window (`EnsembleScorer`).
- **Inputs:** {run["n_features"]} chat and audio features per window
  (`chat-v2+lexicon-v2`, `audio-v1`). No viewer-clip, label or moment information: the model
  ranks a stream nobody clipped the same way.
- **Ranking rules (#192):** {"on" if rules["keep"] else "off"}. exp-008 measured them on top
  of this model; they lowered pooled top-clip recall@10 from {_pct(rules["without_rules_mean"])}
  to {_pct(rules["with_rules_mean"])}, so by the rule fixed before the run they stay off. The
  app's `chat_loudness` fallback keeps them.
- **The 0-100 number on a clip card:** how far the clip's score rises above the stream's own
  90th-percentile window score, against the stream's strongest moment (that one is 100). It
  follows the rank. The Chat, Audio and Viewer clips letters still describe the signals.

## Training data

- Dataset v1, frozen (`dataset-v1.zip` SHA-256 `{DATASET_ZIP_SHA256}`, manifest
  `{DATASET_MANIFEST_SHA256}`): 25 VODs from 5 large English-speaking Twitch streamers.
- Trained on the 4 streamers that aren't fold 0's test streamer: {windows["windows"]:,} confident
  windows ({windows["positives"]:,} positive, {windows["negatives"]:,} negative), weighted by
  clip views and class-balanced. The test streamer was never read; it is reserved for the final
  write-up (#49).
- Labels: a window is positive when it holds a viewer clip (label rules `v1`, clip ends).

## How it did on validation

Validation rotates over the 4 non-test streamers (train on 3, validate on 1; 20 VODs). Top-clip
recall@10 = how many of each VOD's 5 most-viewed clips the top 10 found. 95% VOD-bootstrap
intervals.

| Scorer | Top-clip recall@10 | Hit rate@10 | NDCG@10 |
|---|---:|---:|---:|
| Chat + loudness + ranking rules (the app before #47) | {old_row} |
| **This model (exp-008, 5 seeds averaged)** | {new_row} |

- Against the old ranking, paired per VOD: {_points(paired[row][headline])} (exp-008; verdict
  "{metrics["decision"]["models"][row]}" by docs/ml/evaluation.md § 3a). Bonferroni for the
  two rows compared: {100 * sensitivity["bonferroni"]["ci_low"]:+.1f} to
  {100 * sensitivity["bonferroni"]["ci_high"]:+.1f} pts.
- Single seeds score {", ".join(_pct(m) for m in seed_means)}; exp-007's three-seed average of
  the same settings was {_pct(exp007_lgbm["mean"])}.
- Each validation model was trained on 3 streamers; this one on 4.

## Known limits

- **Five big streamers only.** Every training stream comes from a very large channel; how it
  ranks small channels, other games or other languages is unmeasured.
- **English chat lexicon.** The chat keyword, laugh and hype features use an English lexicon.
- **Noisy labels.** Viewer clips stand in for "good moments": clipped moments are the
  positives, and an unclipped moment isn't proof it was dull. Most confident windows are
  positive.
- **Fragile margin.** Treating each streamer as one observation, the t interval over the 4
  streamers' gains is {100 * sensitivity["t_interval"]["ci_low"]:+.1f} to
  {100 * sensitivity["t_interval"]["ci_high"]:+.1f} pts and includes zero; one streamer carries
  much of the gain (without it, {100 * sensitivity["without_top_streamer"]:+.1f} pts).
- **Needs chat and audio.** Without either, the app ranks with chat + loudness and the rules.
- **The 0-100 number is relative to the stream**, not comparable across streams: the model's
  score level shifts between streamers.
"""


def main(argv: Sequence[str] | None = None) -> None:
    """Build the bundle and print the archive's path and SHA-256."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--out-dir", type=Path, default=Path("artifacts/app-model"))
    parser.add_argument(
        "--allow-dirty", action="store_true", help="Build from uncommitted changes (testing)."
    )
    args = parser.parse_args(argv)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    try:
        archive = build(args.data_dir, args.out_dir, allow_dirty=args.allow_dirty)
    except (OSError, ValueError, KeyError) as exc:
        parser.exit(1, f"{exc}\n")
    print(archive)
    print(f"sha256 {_sha256(archive)}")


if __name__ == "__main__":
    main()
