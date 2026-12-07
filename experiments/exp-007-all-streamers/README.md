# exp-007: Every scorer on all four non-test streamers

- **Issue** [#346](https://github.com/adillpickles/AutoClipper/issues/346)
- **Question** Does any trained model find the big moments better than what the app ships
  (chat + loudness with the #192 ranking rules), across streamers and not just on one?
- **Why** exp-004 to exp-006 all scored one validation streamer with 5 VODs. Every model
  comparison there was inconclusive, and hit rate@10 barely separates scorers (random already
  reaches 80.6%).
- **Status** The plan below was committed before the run (`d7929ffd`, after rebasing the
  branch); results added after.
- **Code** Git commit `1bcac1ee30eb40849cc683a0ea34c5ead0a17e5d` on Windows 11 x64 (AMD, 16
  logical cores, run with `POLARS_MAX_THREADS=14 OMP_NUM_THREADS=14`), with the locked
  dependencies. About 50 seconds per run; two runs wrote byte-identical
  [`metrics.json`](metrics.json).
- **Data** The team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`), extracted unchanged:
  manifest `780857d8…`, the same as exp-004 to exp-006. See [Data provenance](#data-provenance).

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

Extract the team's frozen `dataset-v1.zip` so the data root directly contains `splits/v1.json`
and `processed/datasets/v1/`. From the checkout root:

```bash
uv run --locked python scripts/evaluate_rotation.py \
    --config experiments/exp-007-all-streamers/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-007-all-streamers/metrics.json
cmp artifacts/reports/exp-007-all-streamers/metrics.json experiments/exp-007-all-streamers/metrics.json
```

The run trains 36 models (4 rotations × 3 models × 3 seeds) into
`artifacts/models/exp-007-all-streamers-r<N>-<model>-seed<N>/`, replacing earlier runs of the
same IDs.

**What the run reads of the test streamer.** The dataset manifest (`splits/v1.json`, the same
bytes as `manifest.json`) is shared by all streamers and read whole: the VOD and streamer lists,
the folds, clip coverage, quality counts and the tables' checksums. Before any row is read, every
table's SHA-256 is checked against it; that reads each file's bytes as opaque bytes and parses
nothing. Then the two ID columns of `vods.parquet` (`video_id`, `broadcaster_id`) are read for
every VOD, the dataset's only VOD-to-streamer map, to pick the non-test streamers' VODs. Every
other table is read with a filter on those VODs pushed into the Parquet reader, and collected
before any other filter applies: the reader decodes the key column (`video_id`, or `window_id`,
whose prefix is the VOD) of every row to build the filter, and the other columns for the kept
rows only. Later filters, such as keeping `train_eligible` labels, run in memory on the kept
rows. So the test streamer's bytes are hashed, its manifest entries read and its key column
decoded, nothing more: none of its windows, labels, features, moments or clips is materialized,
trained on or scored. Training does the same with its rotation's streamers
(`autoclipper.labels.allowed`). A test checks the actual rows each model is fitted and
validated on, and that every Parquet reader predicate in the run holds only the VOD key.

Logistic regression's training and window average precision can differ in the 6th to 8th
decimal with the CPU and thread count (its solver); every other value, and all of its top-10
metrics, reproduce exactly.

### Data provenance

- **This run used the frozen bundle itself.** `verify_dataset.py --data-dir <frozen>` passes
  (7 tables verified; 25 VODs, 5 streamers, 37,240 windows, 19,514 positive, 7,119 confident
  negative, 2,255 moments, 12,777 clips). `metrics.json` records manifest `780857d8…`.
  Rotation 0's baseline window average precision equals exp-005's and exp-006's to all 12
  decimals; logistic regression's differs in the 6th (its solver on this CPU).
- **The first results came from a rebuild** of v1 from the pilot source copy, with manifest
  `249bfaea…`. `verify_dataset.py --compare-data-dir <frozen>` does **not** pass against the
  frozen bundle: it stops at `outputs`, the tables' file hashes. Every field it checks before
  that matches (input hashes, VOD IDs, exclusions, seed, folds, label and weight versions,
  parameters, feature versions, clip coverage, quality counts). Compared table by table:
  `vods`, `windows`, `moments` and `clips` are byte-identical; `window_labels`,
  `features_chat` and `features_audio` have the same rows, IDs and every non-float value, and
  differ only in float rounding: 1–2 units in the last place in the z-scored chat and loudness
  columns and their leads and lags (at most 8.9e-16) and in 15 sample weights (2.2e-16), and up
  to 1.2e-7 relative in `audio_spectral_centroid_mean`. The team's acceptance rebuild (#40, on
  macOS arm64) passed this same comparison, so the rounding belongs to this rebuild: Windows x64,
  Python 3.12.10 (the frozen build used 3.12.15) and a later code commit. Which of these causes
  it was not isolated.
- **The numbers did not move.** On the frozen bundle, every top-10 metric, paired difference,
  streamer count, verdict and sensitivity value equals the rebuild's to all 12 decimals. The
  only other differences are the manifest hash and logistic regression's training and window
  average precision (6th to 7th decimal).

## Results

20 VODs from 4 streamers, 30,112 windows, 2,099 observed moments; every VOD counts for every
metric. 95% VOD-bootstrap intervals; trained models are averaged per VOD over seeds 0–2.

**What the "shipped rules" row is.** The plan calls it "the app": chat + loudness with the #192
ranking rules, the default scorer of `autoclipper analyze`. Here it is scored like every other
row, in the independent-discovery benchmark: no viewer clips and no audio pause snapping. Live
analysis adds both (viewer-clip moments join the candidates, and clip edges snap to pauses), so
this row is the shipped scoring rules, not the whole app.

| Scorer | Top-clip recall@10 | Hit rate@10 | NDCG@10 |
|---|---:|---:|---:|
| Random (mean of 100 seeds) | 19.4% (14.9–24.8) | 83.1% (80.2–85.8) | 10.8% (8.0–14.4) |
| Chat spike | 31.8% (21.5–44.8) | 75.5% (70.0–81.0) | 13.6% (7.4–21.2) |
| Loudness | 20.6% (12.6–29.3) | 82.0% (74.5–88.0) | 13.5% (5.8–24.1) |
| Chat + loudness | 24.6% (13.2–38.2) | 78.0% (71.5–84.0) | 16.0% (7.6–24.9) |
| **Shipped scoring rules (chat + loudness + ranking rules)** | **25.8% (13.9–39.5)** | **79.0% (73.0–84.5)** | **16.8% (8.6–25.5)** |
| Logistic regression | 36.2% (25.4–49.8) | 85.5% (80.0–90.5) | 19.8% (12.9–28.3) |
| LightGBM, untuned | **39.1% (31.4–49.5)** | 86.8% (82.3–90.7) | **22.9% (15.2–32.0)** |
| LightGBM, tuned | 38.2% (27.6–50.8) | **87.0% (81.3–91.3)** | 22.0% (13.7–33.0) |

**Against the shipped scoring rules** (scorer minus chat + loudness + ranking rules, per VOD;
streamers better / worse out of 4, by each streamer's mean difference):

| Scorer | Top-clip recall@10 | Hit rate@10 | NDCG@10 | Verdict (§ 3a) |
|---|---:|---:|---:|---|
| Logistic regression | **+10.4 pts (+0.4 to +20.8); 3 / 0** | **+6.5 (+1.0 to +11.5); 4 / 0** | +3.0 (−4.7 to +10.4); 3 / 1 | **Beats** |
| LightGBM, untuned | **+13.2 pts (+1.2 to +24.3); 3 / 1** | **+7.8 (+3.0 to +12.2); 4 / 0** | +6.1 (−1.8 to +13.7); 3 / 1 | **Beats** |
| LightGBM, tuned | +12.4 pts (−1.1 to +24.9); 3 / 1 | **+8.0 (+2.2 to +13.8); 4 / 0** | +5.2 (−5.1 to +14.9); 3 / 1 | No clear difference |
| Chat + loudness (no rules) | −1.2 pts (−3.8 to 0.0); 0 / 1 | −1.0 (−2.5 to 0.0); 0 / 2 | −0.8 (−2.3 to 0.0); 0 / 4 | |
| Chat spike | +6.0 pts (−3.3 to +15.1); 2 / 2 | −3.5 (−10.5 to +4.0); 1 / 3 | −3.2 (−11.3 to +4.9); 2 / 2 | |
| Loudness | −5.2 pts (−15.2 to +3.8); 1 / 2 | +3.0 (−2.5 to +9.0); 4 / 0 | −3.4 (−10.4 to +3.2); 1 / 3 | |
| Random | −6.4 pts (−18.8 to +3.9); 1 / 3 | +4.1 (−1.3 to +10.4); 2 / 2 | −6.0 (−14.3 to +0.9); 2 / 2 | |

Against plain chat + loudness (`pooled.paired.chat_loudness` in `metrics.json`) every model's
gain is about 1 point larger, and all three lower bounds are above zero: logistic regression
+1.1 (3 / 0), untuned LightGBM +3.1 (3 / 1), tuned LightGBM +0.2 (3 / 1). So by the same rule
tuned LightGBM would beat plain chat + loudness, though not the shipped rules. The pre-set
verdicts are against the shipped rules.

**Sensitivity checks (added after the run, beside the verdicts, not replacing them).** The VOD
bootstrap treats 20 VODs as independent, but they come from 4 streamers, and three models were
compared. These checks use the streamer as the unit (top-clip recall@10, model minus shipped
rules, points; `sensitivity` in `metrics.json`):

| Model | Verdict (§ 3a) | Streamer bootstrap | t interval over 4 streamer means | Bonferroni (3 models) | Gain without the top streamer | Streamer gains (A, B, C, D) |
|---|---|---:|---:|---:|---:|---|
| Logistic regression | Beats | +2.8 to +17.7 | −2.6 to +23.4 | −1.7 to +23.1 | +7.2 | +11.0, +20.0, +10.7, 0.0 |
| LightGBM, untuned | Beats | +1.1 to +25.4 | −10.5 to +37.0 | −1.6 to +26.9 | +7.4 | +4.7, +30.7, +20.1, −2.4 |
| LightGBM, tuned | No clear difference | 0.0 to +26.3 | −13.7 to +38.5 | −4.7 to +28.1 | +5.1 | +1.7, +34.4, +15.2, −1.7 |

- **Streamer bootstrap:** every way of drawing 4 streamers with replacement (256), each streamer's
  VODs kept together. **t interval:** 95% Student t over the 4 streamer means (3 degrees of
  freedom). **Bonferroni:** the VOD bootstrap at 98.3% (0.05 / 3 per model). **Without the top
  streamer:** the pooled mean difference with the streamer of the largest gain removed.
- At the streamer level, the t interval over the 4 streamer means includes zero for every
  model, while the streamer bootstrap stays above zero for logistic regression and untuned
  LightGBM (tuned LightGBM's touches zero).
- At the VOD level, the Bonferroni-adjusted bootstrap (98.3%, for 3 models) also includes zero
  for every model.
- The pre-set verdicts hold as stated, but they are fragile: either stricter reading of the
  same numbers finds no clear difference.
- **Seed spread** (pooled top-clip recall@10 per training seed 0, 1, 2): untuned LightGBM 35.8%,
  36.9%, 44.6%; tuned LightGBM 38.2% each; logistic regression 36.2% each.

**Per streamer, top-clip recall@10** (5 VODs each; streamer A is fold 0's validation streamer
of exp-004 to exp-006, whose numbers its baseline and model rows reproduce):

| Scorer | A | B | C | D |
|---|---:|---:|---:|---:|
| Shipped scoring rules | 25.0% | 0.0% | 31.7% | 46.7% |
| Logistic regression | 36.0% | 20.0% | 42.3% | 46.7% |
| LightGBM, untuned | 29.7% | 30.7% | 51.8% | 44.2% |
| LightGBM, tuned | 26.7% | 34.4% | 46.9% | 45.0% |
| Random | 13.4% | 10.8% | 27.1% | 26.4% |

- **Seeds matter for untuned LightGBM.** Its three seeds score 35.8%, 36.9% and 44.6% pooled
  top-clip recall (tuned: 38.2% each; logistic regression is deterministic, 36.2%). Every seed is
  still above the shipped rules' 25.8%.
- **Window average precision** is higher for both LightGBM models than for any rule on every
  streamer, and for logistic regression on A, B and C (on D it scores 0.954 against loudness's
  0.960). All values are in `metrics.json`.
- **Hit rate@10 is still near its ceiling.** Random reaches 83.1%; the shipped rules 79.0%, below
  random. Top-clip recall is the metric that separates scorers.
- **The ranking rules never hurt here.** They lift chat + loudness by 1.2 points of top-clip
  recall (one VOD better, none worse) and NDCG on 8 VODs.

## Conclusion

**Yes, narrowly: by the rule fixed before the run, logistic regression and untuned LightGBM both
beat the shipped scoring rules on top-clip recall@10.** They find about 10–13 points more of
each VOD's biggest moments (36–39% against 26%), with pooled intervals above zero and better on
3 of 4 streamers. Hit rate@10 points the same way: every model's pooled interval is above zero
and its mean is higher on all 4 streamers, but each streamer's own interval clears zero on only
1, 3 and 2 of the 4 streamers (logistic regression, untuned and tuned
LightGBM). Tuned LightGBM is as good on average, but its interval crosses zero (−1.1 to +24.9
points), so it doesn't pass the rule. The sensitivity checks above show how fragile the verdicts
are, in two separate ways: the t intervals over the four streamer means include zero for every
model, and so does the Bonferroni-adjusted VOD bootstrap.

**For #47:** by § 3a, untuned LightGBM is the pick (39.1% against logistic regression's 36.2%).
The gap between the two passing models is 2.8 points, and this experiment did not test that
comparison. #47 still has to weigh the product risks below.

## Notes and caveats

- **Close to the line.** Logistic regression's lower bound is +0.4 points, LightGBM's +1.2. The
  sensitivity table shows the wider intervals a streamer-level or multiple-comparison reading
  gives. "Better on 3 of 4 streamers" is a consistency check, not a test.
- **One streamer carries much of the gap.** On streamer B the shipped rules found none of the
  biggest moments (0%, all 5 VODs) and the models found 20–34%; without each model's top
  streamer its gain falls to 5–7 points. On D logistic regression ties (46.7% each) and both
  LightGBM models trail, untuned by 2.4 points and tuned by 1.7.
- **Untuned LightGBM varies by seed** (35.8–44.6%). The app would ship one trained model, not a
  seed average.
- **What live analysis adds is not measured here.** Viewer-clip moments and pause snapping are
  in the app for every scorer but in no row of this benchmark.
- **Product risks, unmeasured here.** With a model the app's ranking rules switch off, a VOD
  missing chat or audio fails instead of degrading, and the model must ship with the app. All
  five pilot streamers are very large channels; behaviour on small channels is unknown.
- **Logistic regression is slightly platform-dependent** (its coefficients differ in the 3rd
  decimal between machines; its top-10 results didn't change). LightGBM and the rules are exact.
- **Not the test streamer.** It stays held out for the final write-up (#49).

### For the How it works page

Twenty streams from four streamers; "Biggest clips found" = top-clip recall@10. The LightGBM
row is the untuned model (pooled means from `metrics.json`, rounded). Every row ranks moments
from chat and audio alone, without the viewer clips live analysis also uses. Caption idea:
"Twenty streams, four streamers: ranking from chat and audio alone, the trained models find more
of the biggest moments."

| | Biggest clips found | Top-10 picks viewers also clipped |
|---|---:|---:|
| Random | 19% | 83% |
| Shipped scoring rules (chat + loudness + rules) | 26% | 79% |
| Logistic regression | 36% | 86% |
| LightGBM | 39% | 87% |
