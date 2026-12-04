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
- **Run ID and code** `exp-004-baselines`, Git commit
  `e85e0cc133d8fc548a16eb25d285f8c595ddca59` on macOS ARM64, with the locked
  dependencies.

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
cmp artifacts/reports/exp-004-baselines/metrics.json experiments/exp-004-baselines/metrics.json
```

The baselines use the saved z-scores on their original windows, with the
standard candidate generator and its configured padding. Discovery has no
viewer moments, app ranking penalties or WAV-based pause snapping. Ground
truth comes from the frozen moments and each validation VOD's pinned clip
snapshot after candidate generation. The test split is reserved for the final
write-up.

## Results

The fold contains 5 VODs from one streamer, with 7,297 scored windows and
554 observed moments. All 5 VODs contributed to both metrics. No scored
window had a null or NaN scorer input or a dataset mute flag. The intervals
below are 95% VOD-bootstrap intervals. The checked-in
[`metrics.json`](metrics.json) matches two independent invocations byte for
byte and pins the frozen manifest by SHA-256.

| Baseline | Hit rate@10 (95% CI) | Top-clip recall@10 (95% CI) |
|---|---:|---:|
| Random | 80.6% (77.5–83.6%) | 13.4% (10.1–16.8%) |
| Chat spike | 76.0% (66.0–86.0%) | 19.0% (4.0–38.0%) |
| Loudness | 86.0% (82.0–90.0%) | 14.0% (4.0–23.0%) |
| Chat + loudness | 84.0% (80.0–88.0%) | 20.0% (0.0–50.0%) |

## Conclusion

The point estimates refute the prespecified ordering on this split. Loudness
led hit rate, while chat plus loudness led top-clip recall. Random exceeded
chat spike on hit rate. The intervals overlap, and resampling five VODs from
one streamer only describes variation within that sample.

## Notes and caveats

Hit rate measures overlap with any observed moment within the matching
tolerance. With 554 moments across five VODs, there are many opportunities to
match. Top-clip recall measures recovery of the most-viewed moments. Neither
metric includes a human judgment of whether the candidate is ready to post.
The validation streamer is a large pilot channel, so the run leaves
generalization to small channels unmeasured.
