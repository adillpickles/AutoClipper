# exp-008: LightGBM averaged over 5 seeds, with and without the ranking rules

- **Issue** [#47](https://github.com/adillpickles/AutoClipper/issues/47)
- **Question** Does the scorer #47 is about to ship (untuned LightGBM, 5 seeds averaged into one
  model) beat what the app ships today (chat + loudness with the #192 ranking rules), and do the
  ranking rules still help once they sit on top of the model?
- **Why** exp-007 averaged three seeds' *metrics*; the app ships one model, so a single seed's
  luck matters (exp-007: 35.8–44.6% top-clip recall@10 by seed). The owner's decision on #47
  (Dec 6) is to average 5 seeds' *scores* into one model; a probe put it near 45%. This run
  measures exactly that model, the `EnsembleScorer` the app loads.
- **Status** Plan committed and pushed before the run (`8ed9599`); results added after.
- **Code** Git commit `8ed9599eda1d024887f599da1f200d51a108c814` on Windows 11 x64 (8 logical
  cores, 7 GB RAM, run with `POLARS_MAX_THREADS=4 OMP_NUM_THREADS=4`), locked dependencies.
  131 seconds; a second run wrote a byte-identical [`metrics.json`](metrics.json).
- **Data** The team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`), extracted unchanged:
  `verify_dataset.py` passes (7 tables; 25 VODs, 5 streamers, 37,240 windows) and the manifest is
  `780857d8…`, as in exp-004 to exp-007. The same machine reproduced exp-007's `metrics.json`
  except logistic regression's training and window average precision (6th–7th decimal, the
  solver's known CPU and thread dependence); every top-10 metric matched.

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

20 VODs from 4 streamers, 30,112 windows, 2,099 observed moments; every VOD counts for every
metric. 95% VOD-bootstrap intervals.

| Scorer | Top-clip recall@10 | Hit rate@10 | NDCG@10 |
|---|---:|---:|---:|
| Random (mean of 100 seeds) | 19.4% (14.9–24.8) | 83.1% (80.2–85.8) | 10.8% (8.0–14.4) |
| Chat + loudness | 24.6% (13.2–38.2) | 78.0% (71.5–84.0) | 16.0% (7.6–24.9) |
| **Shipped scoring rules (chat + loudness + ranking rules)** | **25.8% (13.9–39.5)** | **79.0% (73.0–84.5)** | **16.8% (8.6–25.5)** |
| **LightGBM, 5 seeds averaged** (`lightgbm_5seed`) | **44.6% (35.5–55.5)** | **87.0% (82.5–91.0)** | **25.9% (16.3–36.8)** |
| LightGBM, 5 seeds averaged + ranking rules | 41.9% (33.6–51.2) | 87.0% (81.5–91.5) | 23.5% (13.7–34.6) |

**Against the shipped scoring rules** (paired per VOD; streamers better / worse out of 4):

| Row | Top-clip recall@10 | Hit rate@10 | NDCG@10 | Verdict (rule 1) |
|---|---:|---:|---:|---|
| `lightgbm_5seed` | **+18.8 pts (+4.8 to +31.8); 4 / 0** | +8.0 (+2.0 to +13.5); 4 / 0 | +9.1 (+0.9 to +18.3); 4 / 0 | **Beats** |
| `lightgbm_5seed_rules` | +16.1 pts (+2.3 to +28.5); 4 / 0 | +8.0 (+1.5 to +14.0); 4 / 0 | +6.6 (−0.9 to +15.3); 4 / 0 | Beats |

Against plain chat + loudness: +20.0 pts (+6.2 to +32.3) and +17.3 pts (+3.6 to +29.6), 4 / 0
each.

**Rule 2, the ranking rules on the model:** with them 41.9%, without 44.6%: they **lower** pooled
top-clip recall@10 by 2.7 points (−6.7 to 0.0; 2 VODs worse, none better, worse on 2
streamers). **The rules come off for the model.** They stay on the `chat_loudness` fallback,
where they help (exp-007: +1.2 points).

**Rule 3, what #47 ships:** `lightgbm_5seed`, which beats the shipped rules. The app switches.

**Rule 4, the owner's probe (~45%):** confirmed, 44.6%.

**Per streamer, top-clip recall@10** (5 VODs each, the same streamers A–D as exp-007):

| Scorer | A | B | C | D |
|---|---:|---:|---:|---:|
| Shipped scoring rules | 25.0% | 0.0% | 31.7% | 46.7% |
| `lightgbm_5seed` | 26.0% | 38.3% | 60.7% | 53.3% |
| `lightgbm_5seed_rules` | 26.0% | 34.3% | 54.0% | 53.3% |
| Random | 13.4% | 10.8% | 27.1% | 26.4% |

**Sensitivity checks** (beside the verdicts; top-clip recall@10, model minus shipped rules):

| Row | Streamer bootstrap | t interval over 4 streamer means | Bonferroni (2 rows) | Without the top streamer |
|---|---:|---:|---:|---:|
| `lightgbm_5seed` | +3.8 to +33.7 | −9.6 to +47.1 | +2.2 to +34.5 | +12.2 |
| `lightgbm_5seed_rules` | +3.8 to +28.3 | −8.0 to +40.2 | +0.5 to +30.5 | +10.0 |

- **Seed spread:** single seeds score 35.8%, 36.9%, 44.6%, 39.6% and 42.3% (seeds 0–4); the
  5-seed average (44.6%) matches the best seed without having to pick it. Seeds 0–2 equal
  exp-007's untuned LightGBM seeds exactly.
- **Window average precision** (per streamer, A–D): model 0.937, 0.895, 0.980, 0.965 against
  the shipped rules' 0.915, 0.879, 0.952, 0.957 (chance 0.848, 0.857, 0.914, 0.935).
- **Leakage checks (`checks`):** 39 features, every one a `chat_*` or `audio_*` column, none a
  label, moment or clip column; in every rotation all 5 runs share one split with 3 training
  and 1 validation streamer, disjoint, and the test streamer in neither.

### The 0–100 number (`display`, decided after the run, nothing above depends on it)

The app shows a 0–100 number per clip, and #47 makes it follow the rank. Measured on
`lightgbm_5seed`'s 200 validation top-10 picks:

- **Raw sigmoid of the score bunches:** every pick reads 94–99 (6 distinct values); #1 and #10
  of a VOD differ by 1.5 points (median).
- **A calibrated probability doesn't separate the top 10:** the share matching a moment is flat
  by score (92, 82, 88, 78, 95% by quintile); the top-clip share rises from 10% to 28% on 35
  positives, too few to fit a curve that means much.
- **One fixed scale across streams** (where a pick's score falls among all validation picks,
  out of sample by rotation) spreads well, but the model's score level shifts by streamer: the
  median #1 pick reads 23 on one streamer and 81–98 on the others, so the number would mostly
  say which streamer it is.
- **Chosen: a within-VOD scale.** 0 = the VOD's 90th-percentile window score, 100 = its top
  window score, linear between and clamped. Per rank, the median reads 100, 94, 88, 84, 79,
  74, 69, 65, 64, 62 (#10 ranges 39–77; #1 minus #10 median 38 points). Alternatives with the
  median or 75th percentile as 0 bunched more (#10 medians 81 and 74).

## Conclusion

**Yes: the 5-seed LightGBM average beats the shipped scoring rules, on all four streamers,**
finding 44.6% of each VOD's biggest clips against 25.8% (+18.8 points, interval +4.8 to +31.8),
and the owner's ~45% probe holds. The ranking rules make it slightly worse (−2.7 points), so the
app ships it without them. Caveats: the streamer-level t interval still crosses zero (four
streamers is a small sample), and one streamer (B) carries much of the gain. Without it the gain
is +12.2 points.

## Notes and caveats

- **Added after the held-out test ([exp-009](../exp-009-held-out-test/README.md)), wording only:** these 20 VODs are the ones exp-007 used
  to choose this model, so this run measures the choice and does not confirm it independently.
  The one-time test on the reserved streamer did not repeat the gain: the fallback rules found
  more of the biggest clips there.
- **What live analysis adds is not measured here** (viewer-clip moments, pause snapping), as in
  exp-007.
- **The shipped model trains on all 4 non-test streamers**; every validation model here trained
  on 3. Its numbers are these rotations', not its own (it has no held-out streamer left besides
  the test one, which stays reserved for #49).
- **All five pilot streamers are very large channels**; small channels are unmeasured.
