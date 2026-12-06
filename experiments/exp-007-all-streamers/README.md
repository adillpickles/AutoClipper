# exp-007: Every scorer on all four non-test streamers

- **Issue** [#346](https://github.com/adillpickles/AutoClipper/issues/346)
- **Question** Does any trained model find the big moments better than what the app ships
  (chat + loudness with the #192 ranking rules), across streamers and not just on one?
- **Why** exp-004 to exp-006 all scored one validation streamer with 5 VODs. Every model
  comparison there was inconclusive, and hit rate@10 barely separates scorers (random already
  reaches 80.6%).
- **Status** Written before the run. Results: TBD.

## Plan (fixed before the run)

**Population.** Frozen dataset `v1`, saved `splits/v1.json`. Fold 0's test streamer is held out
and never read. Validation rotates over the other four streamers: rotation *r* validates on
saved fold *r*'s validation streamer (*r* = 0–3) and trains on the remaining three. Rotation 0
is exactly fold 0, so it reproduces exp-005 and exp-006. About 20 validation VODs in total.

**Scorers.** All scored in the same run, with exp-004's candidate generator and no viewer clips
during discovery:

| Row | What it is |
|---|---|
| Random | Mean of seeds 0–99 |
| Chat spike, Loudness, Chat + loudness | The plain baselines (evaluation.md § 2) |
| **Chat + loudness + ranking rules** | **What the app ships**: chat + loudness, then the #192 ranking rules from `configs/ranking.yaml` |
| Logistic regression | Defaults (exp-005) |
| LightGBM, untuned | The scorer's defaults (exp-006 trial 0) |
| LightGBM, tuned | exp-006's chosen settings |

Each model is trained per rotation with seeds 0, 1 and 2 and averaged per VOD over the seeds.
No new tuning. The tuned LightGBM settings were chosen on fold 0's validation streamer, so its
rotation 0 result is optimistic; it is reported anyway.

**Headline metric: top-clip recall@10.** Of the moments holding a VOD's 5 most-viewed clips, how
many the top 10 found. Pooled = the mean over every validation VOD. Hit rate@10 (for
continuity), NDCG@10 (new) and window average precision are secondary.

**Comparison.** Paired per-VOD difference, scorer minus the app's ranking, with a 95%
VOD-bootstrap interval (1,000 resamples, seed 0). Also reported against plain chat + loudness,
and per streamer with "better on k of 4".

**Decision rule.** For each trained model against chat + loudness + ranking rules, on pooled
top-clip recall@10:

- **Beats** if the paired interval's lower bound is above zero **and** its mean difference is
  above zero on at least 3 of the 4 streamers.
- **Worse** if the interval's upper bound is below zero and it is worse on at least 3 of 4.
- Otherwise **no clear difference**.

**What #47 should do.** If one or more models beat the app's ranking, #47 can switch to the one
with the highest pooled top-clip recall@10, after weighing its product risks (the ranking rules
switch off for a model, no fallback for a missing signal, packaging). If none does, the app
keeps chat + loudness + ranking rules.

## Reproduce the run

Build dataset v1 as [the build breakdown](../../docs/data/dataset-v1-build-breakdown.md) says,
so the data root contains `splits/v1.json` and `processed/datasets/v1/`. From the checkout root:

```bash
uv run --locked python scripts/evaluate_rotation.py \
    --config experiments/exp-007-all-streamers/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-007-all-streamers/metrics.json
cmp artifacts/reports/exp-007-all-streamers/metrics.json experiments/exp-007-all-streamers/metrics.json
```

## Results

TBD.
