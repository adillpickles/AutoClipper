# exp-009: Final held-out test

- **Issue** [#49](https://github.com/adillpickles/AutoClipper/issues/49)
- **Question** How often does the released LightGBM ensemble recover the biggest
  viewer-clip moments on the one streamer held out from training and model selection?
- **Dataset and split** Frozen dataset v1, `splits/v1.json`, fold 0 test.
- **Comparison** The published `lightgbm-v1` bundle and four standard baselines
  (random, chat spike, loudness, chat + loudness), plus the app's chat + loudness
  fallback with ranking rules. Each scorer uses the same windows and candidate budget.
  The release averages the raw scores of the LightGBM models trained with seeds 0–4.
  The random baseline averages each VOD's metrics over seeds 0–99.
- **Primary metric and criterion** Top-clip recall@10, with a paired difference
  between the release and the fallback. A 95% VOD-bootstrap interval wholly
  above zero favors the release on this test set. An interval wholly below zero
  favors the fallback. An interval containing zero leaves the comparison
  inconclusive. Hit rate@10 and NDCG@10 are secondary. Bootstrap seed 0.
- **Protocol** Use the fixed settings in [config.yaml](config.yaml) and the
  [evaluation protocol](../../docs/ml/evaluation.md). Generate candidates from
  chat and audio with no viewer-clip information or pause snapping. Join the
  frozen clip snapshots and moments only for evaluation. The final run leaves
  the release model, ranking settings, and candidate settings fixed.

## Reproduce the run

The reported run used Git commit `9360a74b1d90a25c2387c42f56bbe37c6bb78aad`, Python 3.12.15
and locked dependencies on macOS ARM64. The run ID is `exp-009-held-out-test`.
Use that checkout to reproduce the Git SHA in the output.

Extract the frozen dataset bundle from the [dataset handoff](../../docs/data/dataset-v1-acceptance.md#artifacts-and-access).
Download `lightgbm-v1.zip` from the [model-lightgbm-v1 release](https://github.com/adillpickles/AutoClipper/releases/tag/model-lightgbm-v1).
The evaluator checks both the frozen dataset and the model archive against their pinned hashes.

```bash
uv sync --locked
uv run --locked python scripts/evaluate_test_split.py \
  --config experiments/exp-009-held-out-test/config.yaml \
  --data-dir "/path/to/extracted/dataset-v1" \
  --model-archive "/path/to/lightgbm-v1.zip" \
  --out artifacts/reports/exp-009-held-out-test/metrics.json
```

## Results

The fallback recovered more of the most-viewed viewer-clip moments on the
reserved streamer. It also had a higher hit rate on observed moments. The
paired NDCG@10 comparison was inconclusive. Earlier validation favored the
LightGBM approach on top-clip recall@10. [Validation experiment](../exp-008-lightgbm-5-seed/README.md)

The full comparison contains a row for every scorer, paired and unpaired
95% VOD-bootstrap intervals, coverage, exclusions, and data and model
provenance. The command above writes it to the git-ignored
`artifacts/reports/exp-009-held-out-test/metrics.json`. Use the team's
frozen dataset handoff to reproduce it. Keep dataset v1 counts and rates
in the private evaluation records. [Data handling](../../docs/data/data-governance.md#1-where-data-lives)

### Limitations

- Viewer clips provide noisy labels. A highlight can go unclipped, and a
  popular clip can reflect audience habits or exposure. Timing can be noisy
  even when Twitch supplies an offset. [Clip timing audit](../exp-003-clip-end-confirmation/README.md)
- The pilot has five large English-speaking channels, and the final split
  represents one of them. The intervals resample VODs from that one channel. Performance on small channels, other audiences, and other languages
  is still unknown. [Dataset v1](../../docs/data/dataset-v1.md)
- Clip coverage is limited to the viewer clips Twitch returned in the frozen
  snapshots. This benchmark measures independent discovery from chat and audio.
  Live analysis can also add viewer clips to its shortlist and snap clip edges
  to pauses. [Evaluation protocol](../../docs/ml/evaluation.md#6-held-out-clips-and-the-small-streamer-simulation)
