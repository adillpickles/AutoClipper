# exp-006: LightGBM on dataset v1

- **Issue** [#43](https://github.com/adillpickles/AutoClipper/issues/43)
- **Question** Does LightGBM, tuned with a small budget on the fold 0 validation streamer,
  recover viewer-clip moments better than the four baselines of
  [exp-004](../exp-004-baselines/README.md) and logistic regression
  ([exp-005](../exp-005-logreg/README.md)), and does the tuning help?
- **Hypothesis** Trees can combine signals ("loud *and* chat laughing"), so LightGBM beats chat
  plus loudness and logistic regression on hit rate@10.
- **Primary metric and criterion (exp-005's, kept as they were)** Macro-average hit rate@10 over
  the validation VODs, exp-004's candidate generator, matching and 95% VOD bootstrap. "Beats"
  means the paired per-VOD difference has a 95% interval above zero. Top-clip recall@10 is
  secondary; average precision over confident windows is a window-level check.
- **Tuning** Random search, 30 trials including trial 0 (the scorer's defaults), search seed 0,
  every trial trained with seed 0. The objective, fixed before the search, is validation average
  precision over the validation streamer's 4,727 confident windows: a continuous score, less
  noisy than five VODs' top-10 metrics. Ties go to the earlier trial. The search space is in
  [`tuning.yaml`](tuning.yaml); every trial's parameters and scores are in
  [`tuning.json`](tuning.json).
- **Dataset and split** Frozen dataset `v1`, saved `splits/v1.json`, fold 0: trained on the three
  training streamers' `train_eligible` windows (16,373: 14,700 positive, 1,673 negative),
  evaluated on every window of the validation streamer's 5 VODs. The test streamer is never read.
- **Evaluated** The best trial's parameters ([`config.yaml`](config.yaml)) trained with seeds 0, 1
  and 2. In the same run, with the same seeds and features: logistic regression as in exp-005,
  and untuned LightGBM (trial 0), so the cost or gain of tuning is visible. Bootstrap seed 0 with
  1,000 VOD resamples; random baseline over seeds 0–99.
- **Code** Git commit `824644ffb34e9f7956e3b351e4e6680df9d4cf87` on Windows 11 x64, with the
  locked dependencies.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` so the data root directly contains `splits/v1.json`
and `processed/datasets/v1/` ([dataset handoff](../../docs/data/dataset-v1-acceptance.md#artifacts-and-access)).
From the checkout root:

```bash
uv run --locked python scripts/tune_model.py \
    --config experiments/exp-006-lightgbm/tuning.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-006-lightgbm/tuning.json
cmp artifacts/reports/exp-006-lightgbm/tuning.json experiments/exp-006-lightgbm/tuning.json

uv run --locked python scripts/evaluate_models.py \
    --config experiments/exp-006-lightgbm/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-006-lightgbm/metrics.json
cmp artifacts/reports/exp-006-lightgbm/metrics.json experiments/exp-006-lightgbm/metrics.json
```

The search takes about 40 seconds and keeps no trial models. `config.yaml`'s `params` are
`tuning.json`'s `best.params` copied as they are (a test checks they match). The evaluation
trains nine runs into `artifacts/models/exp-006-lightgbm-*` (replacing earlier runs of the same
IDs) and takes about 20 seconds. Both commands wrote byte-identical files on a second run, the
baselines match exp-004's, and the logistic regression runs reproduce exp-005's `metrics.json`
exactly when its own config is rerun with this code.

## Tuning

All 30 trials scored between 0.925 and 0.939 validation average precision. The defaults
(trial 0) scored 0.9369; the best, trial 3, scored 0.9389:

| Parameter | Defaults (trial 0) | Chosen (trial 3) |
|---|---:|---:|
| `n_estimators` | 200 | 224 |
| `learning_rate` | 0.05 | 0.01693 |
| `num_leaves` | 15 | 9 |
| `min_child_samples` | 20 | 241 |
| `subsample` | 0.8 | 0.5142 |
| `colsample_bytree` | 0.8 | 0.8108 |
| `reg_lambda` | 1.0 | 0.07806 |

The chosen trial is a slower, smaller, more heavily bagged model with large leaves. The gain
over the defaults, 0.002 average precision, is within the spread of the search.

## Results

5 VODs from one streamer, 7,297 scored windows, 554 observed moments; all 5 VODs count for both
metrics. Intervals are 95% VOD-bootstrap intervals; trained models are averaged over seeds 0–2
per VOD.

| Scorer | Hit rate@10 (95% CI) | Top-clip recall@10 (95% CI) |
|---|---:|---:|
| Random (mean of 100 seeds) | 80.6% (77.5–83.6%) | 13.4% (10.1–16.8%) |
| Chat spike | 76.0% (66.0–86.0%) | 19.0% (4.0–38.0%) |
| Loudness | 86.0% (82.0–90.0%) | 14.0% (4.0–23.0%) |
| Chat + loudness | 84.0% (80.0–88.0%) | 20.0% (0.0–50.0%) |
| Logistic regression | 86.0% (72.0–96.0%) | 36.0% (16.0–54.0%) |
| LightGBM, untuned (trial 0) | 92.0% (88.7–95.3%) | 29.7% (14.6–44.7%) |
| **LightGBM, tuned** | **88.7% (86.0–90.0%)** | **26.7% (6.7–48.3%)** |

The tuned model's seeds: hit rate@10 88.0%, 88.0% and 90.0%; top-clip recall@10 29.0%, 23.0% and
28.0%.

Paired difference, tuned LightGBM minus each other scorer, per VOD (95% CI; VODs better/worse
out of 5, the rest tied):

| Compared with | Hit rate@10 | Top-clip recall@10 |
|---|---:|---:|
| Random | **+8.0 pts (+5.8 to +10.0); 5/0** | +13.3 pts (−3.4 to +30.4); 3/2 |
| Chat spike | **+12.7 pts (+2.7 to +22.7); 3/0** | +7.7 pts (−8.0 to +21.7); 3/1 |
| Loudness | +2.7 pts (0.0 to +6.7); 2/0 | +12.7 pts (−11.7 to +36.7); 3/2 |
| Chat + loudness | +4.7 pts (−2.0 to +10.0); 3/1 | +6.7 pts (−6.7 to +20.0); 2/1 |
| Logistic regression | +2.7 pts (−6.7 to +18.0); 1/2 | −9.3 pts (−20.0 to +1.7); 1/3 |
| LightGBM, untuned | −3.3 pts (−6.7 to +0.7); 1/3 | −3.0 pts (−16.0 to +10.0); 2/2 |

Window-level average precision over the validation streamer's 4,727 confident windows, where
84.8% are positive (chance): tuned LightGBM 0.939, 0.938 and 0.939 (seeds 0–2), untuned
LightGBM 0.937, 0.937 and 0.936, logistic regression 0.930, chat + loudness 0.914, loudness
0.911, chat spike 0.874.

### Which signals it uses

Share of the total split gain, tuned model, seed 0, largest first. All 39 features and all
three seeds are in `metrics.json` (`feature_weights`); the top two are the same for every seed.

| Feature | Gain share |
|---|---:|
| `chat_laugh_rate` | 29.5% |
| `audio_rms_std` | 7.4% |
| `audio_rms_max` | 6.6% |
| `chat_mean_len` | 5.3% |
| `chat_msg_rate_lead3` | 4.8% |
| `chat_keyword_rate` | 4.4% |
| `audio_rms_max_lag2` | 3.6% |
| `chat_msg_rate_lead2` | 3.0% |
| `chat_emote_rate` | 2.2% |
| `audio_spectral_centroid_mean` | 2.1% |

- **Laughter in chat dominates.** Almost a third of the gain comes from the laugh rate, which
  logistic regression also weighted heavily. What chat says matters more than how much of it
  there is.
- **Audio spread and peaks come next,** as in exp-005: loudness that changes within the window
  rather than steady loudness.
- **Chat lag shows up.** The chat rate two and three windows later (`chat_msg_rate_lead2`,
  `_lead3`) carries gain: chat reacts after the moment.
- Gain says where the trees split, not how a feature moves the score, and correlated features
  share it. It isn't causal.

## Conclusion

**Inconclusive: tuned LightGBM did not clearly beat chat plus loudness or logistic regression.**
Its hit rate@10 is 4.7 points above chat plus loudness (interval −2 to +10) and 2.7 above
logistic regression (−6.7 to +18), so the hypothesis is not supported by the criterion. It does
clearly beat random and chat spike, and every VOD tied or beat loudness. On top-clip recall it
found fewer of the most-viewed moments than logistic regression (26.7% against 36.0%).

**Tuning did not help.** The search's objective barely moved (0.937 to 0.939 average
precision), and the chosen setting did slightly worse than the defaults on both top-10 metrics
(−3.3 and −3.0 points, intervals including zero). Window average precision doesn't track the
top-10 metrics closely enough on this data to be worth tuning on.

**Untuned LightGBM is the best scorer seen on this streamer,** with 92.0% hit rate@10 and an
interval (88.7–95.3%) above chat plus loudness's (80.0–88.0%). That observation is exploratory:
it was not the pre-specified model, it isn't a paired test, and picking it now would be choosing
on the reported metric. It is the candidate to confirm on other streamers before #47 picks the
app's scorer.

## Notes and caveats

- **Selection on validation.** The tuned model was chosen on this streamer's windows, so its
  results here are, if anything, optimistic. The untuned model and logistic regression were not
  selected on validation.
- **Hit rate is near its ceiling.** Random already reaches 80.6%; differences of a few points
  are one or two clips per VOD.
- **Labels are mostly positive.** 89.8% of the training streamers' confident windows and 84.8% of
  the validation streamer's are positive (exp-005). Class balancing up-weights the negatives.
- **One validation streamer with five VODs.** Rotating validation over the other non-test
  streamers would give about four times as many VODs without touching the test streamer, and is
  the cheapest way to settle whether any model beats chat plus loudness.
- **Not the app's ranking.** The app applies the #192 ranking rules on top of chat plus
  loudness; no scorer here has them.
