# exp-004: Dataset v1 baselines

- **Issue** [#41](https://github.com/adillpickles/AutoClipper/issues/41)
- **Question** How often do the four baselines recover viewer-clip moments on the
  fold 0 validation streamer with viewer-clip information hidden during discovery?
- **Hypothesis** Chat plus loudness will have a higher mean hit rate@10 than
  random, chat spike and loudness individually on this validation split.
- **Primary metric and criterion** Macro-average hit rate@10 over VODs. The
  hypothesis is supported descriptively if the combined baseline has a strictly
  higher mean than each comparison. The result is a reference for later models
  regardless of which scorer leads. Report top-clip recall@10 as a secondary
  metric and 95% VOD-bootstrap intervals for both metrics.
- **Dataset and split** Frozen dataset `v1`, saved `splits/v1.json`, fold 0
  validation. Every saved window of the validation streamer can be scored.
- **Seeds** 0–99 for the random scorer and 0 for the 1,000 VOD bootstrap
  resamples. Average the random scorer's metrics within each VOD before
  resampling VODs.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` so the data root directly contains
`splits/v1.json` and `processed/datasets/v1/`. See the
[dataset handoff](../../docs/data/dataset-v1-acceptance.md#artifacts-and-access).
With locked dependencies, run from the checkout root:

```bash
uv run --locked python scripts/evaluate_baselines.py \
    --config experiments/exp-004-baselines/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-004-baselines/metrics.json
```

The baselines use the saved z-scores on their original windows, with the
standard candidate generator and its configured padding. Discovery has no
viewer moments, app ranking penalties or WAV-based pause snapping. Ground
truth comes from the frozen moments and each validation VOD's pinned clip
snapshot after candidate generation. The test split is reserved for the final
write-up.

## Results

TBD. This protocol was written before the real-data run.
