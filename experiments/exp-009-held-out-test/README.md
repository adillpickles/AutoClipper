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
