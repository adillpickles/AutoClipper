# exp-008: LightGBM averaged over 5 seeds, with and without the ranking rules

- **Issue** [#47](https://github.com/adillpickles/AutoClipper/issues/47)
- **Question** Does the scorer #47 is about to ship (untuned LightGBM, 5 seeds averaged into one
  model) beat what the app ships today (chat + loudness with the #192 ranking rules), and do the
  ranking rules still help once they sit on top of the model?
- **Why** exp-007 averaged three seeds' *metrics*; the app ships one model, so a single seed's
  luck matters (exp-007: 35.8–44.6% top-clip recall@10 by seed). The owner's decision on #47
  (Dec 6) is to average 5 seeds' *scores* into one model; a probe put it near 45%. This run
  measures exactly that model, the `EnsembleScorer` the app loads.
- **Status** Plan below written, committed and pushed before the run. Results: TBD.

## Plan (fixed before the run)

**Population and rotation.** As exp-007: frozen dataset `v1` (manifest `780857d8…`), fold 0's test
streamer held out and never read (reserved for #49). Validation rotates over the other four
streamers; each rotation trains on the other three. About 20 validation VODs.

**Rows.** Every exp-007 baseline and the shipped rules (`chat_loudness_rules`), plus:

| Row | What it is |
|---|---|
| `lightgbm_5seed` | exp-007's untuned LightGBM settings, trained with seeds 0–4; one model scoring each window with the mean of the five log-odds |
| `lightgbm_5seed_rules` | the same model with the #192 ranking rules applied to its averaged scores, one VOD at a time, as analysis does |
| `lightgbm_5seed_seed<N>` | each seed alone (rules as in its row), for the seed spread |

Both rows share the same 20 trained runs (4 rotations × 5 seeds). No tuning.

**Headline metric.** Top-clip recall@10, pooled over every validation VOD; hit rate@10 and
NDCG@10 secondary. 95% VOD-bootstrap intervals (1,000 resamples, seed 0).

**Decision rules.**

1. **Verdict** (evaluation.md § 3a) for each row against `chat_loudness_rules`: **beats** if the
   paired interval's lower bound is above zero and it is better on at least 3 of 4 streamers;
   **worse** if the upper bound is below zero and it is worse on at least 3 of 4; otherwise
   **no clear difference**.
2. **Ranking rules on the model:** keep them unless `lightgbm_5seed_rules`' pooled top-clip
   recall@10 mean is lower than `lightgbm_5seed`'s.
3. **What #47 ships:** the row rule 2 picks. If that row is **worse** by rule 1, the app keeps
   chat + loudness + ranking rules. Otherwise it switches, per the owner's decision, and the
   verdict is reported as found (including "no clear difference").
4. **The ~45% probe** is reported beside the result, not tested.

**Recorded, deciding nothing.**

- `checks`: every model feature is a `chat_*` or `audio_*` column and none is a label, moment
  or clip column (from the tables' schemas); every run of a rotation has the same streamer
  split, training and validation streamers are disjoint, and the test streamer is in neither.
- `display`: per validation VOD (no IDs), each averaged row's top-10 candidate scores in rank
  order with whether each matched a moment and a top-clip moment, and quantiles of its window
  scores. It is used afterwards to choose the 0–100 number the app shows (#47); it cannot
  change rules 1–3.
- The exp-007 sensitivity checks (streamer bootstrap, t interval, Bonferroni for 2 rows,
  without the top streamer), beside the verdicts.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`) so the data root directly
contains `splits/v1.json` and `processed/datasets/v1/`. From the checkout root:

```bash
uv run --locked python scripts/evaluate_rotation.py \
    --config experiments/exp-008-lightgbm-5-seed/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-008-lightgbm-5-seed/metrics.json
cmp artifacts/reports/exp-008-lightgbm-5-seed/metrics.json experiments/exp-008-lightgbm-5-seed/metrics.json
```

The run trains 20 models into `artifacts/models/exp-008-lightgbm-5-seed-r<N>-lightgbm_5seed-seed<N>/`.
What it reads of the test streamer is exactly what exp-007 reads (its README, "What the run
reads of the test streamer"), plus the Parquet schemas (file metadata, no rows) of
`window_labels`, `moments` and `clips` for the leakage check.

## Results

TBD (after the run).
