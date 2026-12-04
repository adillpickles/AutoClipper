# exp-005: Logistic regression on dataset v1

- **Issue** [#42](https://github.com/adillpickles/AutoClipper/issues/42)
- **Question** Does logistic regression on the chat and audio features recover viewer-clip
  moments on the fold 0 validation streamer better than the four baselines of
  [exp-004](../exp-004-baselines/README.md), and which signals does it rely on?
- **Hypothesis** It beats chat plus loudness, the strongest unlearned heuristic, on hit rate@10.
- **Primary metric and criterion (set before the run)** Macro-average hit rate@10 over the
  validation VODs, with exp-004's candidate generator, matching and 95% VOD bootstrap. "Beats"
  means the paired per-VOD difference against a baseline has a 95% interval above zero.
  Top-clip recall@10 is secondary. Average precision over confident windows is a window-level
  check only.
- **Dataset and split** Frozen dataset `v1`, saved `splits/v1.json`, fold 0: trained on the three
  training streamers' `train_eligible` windows, evaluated on every window of the validation
  streamer's 5 VODs. The test streamer is never read.
- **Model** `logreg` with its defaults (`c` 1.0, `max_iter` 1000), all 39 chat and audio
  features, standardized with the training windows only, class-balanced weights. No tuning.
- **Seeds** Training seeds 0, 1 and 2. Logistic regression is deterministic, so the three runs
  are the same model; they are run anyway as the issue asks, and the report shows they match.
  Bootstrap seed 0 with 1,000 VOD resamples; random baseline over seeds 0–99.
- **Run ID and code** `exp-005-logreg-seed{0,1,2}`, Git commit
  `25c71cc4e9af0bf8a1b2a015a57c0718d42d8e5e` on Windows 11 x64, with the locked dependencies.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` so the data root directly contains `splits/v1.json`
and `processed/datasets/v1/` ([dataset handoff](../../docs/data/dataset-v1-acceptance.md#artifacts-and-access)).
From the checkout root:

```bash
uv run --locked python scripts/evaluate_models.py \
    --config experiments/exp-005-logreg/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-005-logreg/metrics.json
cmp artifacts/reports/exp-005-logreg/metrics.json experiments/exp-005-logreg/metrics.json
```

It trains the three runs with the `autoclipper train` library function (into
`artifacts/models/exp-005-logreg-seed<N>/`, replacing earlier runs of the same ID), then scores
the validation VODs. It takes about 15 seconds. Two invocations wrote byte-identical
[`metrics.json`](metrics.json). The baselines in it are recomputed in the same run and match
exp-004's `metrics.json` exactly.

## Results

5 VODs from one streamer, 7,297 scored windows, 554 observed moments; all 5 VODs count for both
metrics. Intervals are 95% VOD-bootstrap intervals.

| Scorer | Hit rate@10 (95% CI) | Top-clip recall@10 (95% CI) |
|---|---:|---:|
| Random (mean of 100 seeds) | 80.6% (77.5–83.6%) | 13.4% (10.1–16.8%) |
| Chat spike | 76.0% (66.0–86.0%) | 19.0% (4.0–38.0%) |
| Loudness | 86.0% (82.0–90.0%) | 14.0% (4.0–23.0%) |
| Chat + loudness | 84.0% (80.0–88.0%) | 20.0% (0.0–50.0%) |
| **Logistic regression** (seeds 0–2, identical) | **86.0% (72.0–96.0%)** | **36.0% (16.0–54.0%)** |

Paired difference, logistic regression minus each baseline, per VOD (95% CI; VODs better/worse
out of 5):

| Baseline | Hit rate@10 | Top-clip recall@10 |
|---|---:|---:|
| Random | +5.4 pts (−8.9 to +13.9); 4/1 | **+22.6 pts (+6.0 to +38.7); 4/1** |
| Chat spike | +10.0 pts (−12.0 to +28.0); 3/1 | +17.0 pts (0.0 to +39.0); 3/0 |
| Loudness | 0.0 pts (−16.0 to +10.0); 3/1 | +22.0 pts (−5.0 to +47.0); 4/1 |
| Chat + loudness | +2.0 pts (−8.0 to +10.0); 3/1 | +16.0 pts (−8.0 to +39.0); 3/1 |

Window-level average precision over the validation streamer's 4,727 confident windows, where
84.8% are positive (chance): logistic regression 0.930, chat + loudness 0.914, loudness 0.911,
chat spike 0.874.

### Which signals it uses

Standardized coefficients (one standard deviation of each feature, over the training windows),
largest first. All 39 are in `metrics.json` (`feature_weights`).

| Feature | Coefficient |
|---|---:|
| `chat_msg_rate_z` | −2.540 |
| `chat_unique_rate_z` | +1.733 |
| `chat_laugh_rate` | +1.437 |
| `audio_spectral_centroid_mean` | −0.602 |
| `audio_zcr_mean` | +0.499 |
| `chat_hype_rate` | +0.445 |
| `audio_rms_std` | +0.438 |
| `audio_rms_mean` | −0.378 |
| `chat_msg_rate` | +0.347 |
| `chat_keyword_rate` | −0.344 |

Read these with care:

- **The two biggest weights cancel.** `chat_msg_rate_z` and `chat_unique_rate_z` correlate at
  0.99 over the training windows (Pearson, computed from the frozen `features_chat` table), so
  the model can trade one against the other and their individual signs mean little; the pair's
  summed weight is about −0.8, with the raw `chat_msg_rate` (+0.35) and the reaction rates also
  carrying chat activity. The negative `chat_msg_rate_z` does not mean busy chat is bad.
- **What chat says matters.** Laugh and hype reaction rates have clearly positive weights, which
  matches the plan's reason for a learned model: a wave of laughs counts for more than volume.
- **Audio enters through its texture as much as its level.** Loudness spread (`audio_rms_std`)
  and noisiness (`audio_zcr_mean`) rise; the plain loudness z-score (`audio_rms_max_z`, −0.22)
  has a small weight once the other audio columns are in.
- Coefficients describe this one model on correlated inputs. They are not causal and not a
  ranking of signal importance on their own.

## Conclusion

**Inconclusive: logistic regression did not clearly beat the baselines.** It tied loudness and
edged chat plus loudness on hit rate@10 (+2 points, interval −8 to +10), so the hypothesis is not
supported. On the secondary metric it found more of the most-viewed moments, 36% against at most
20% for any baseline, but the paired interval excludes zero only against random (and touches zero
against chat spike). With five VODs from one streamer the intervals are wide; the result is
encouraging for top-clip recall and nothing more.

## Notes and caveats

- **Hit rate is near its ceiling here.** Random already reaches 80.6%: 554 moments in five VODs
  leave many to match. Top-clip recall separates scorers better on this streamer.
- **Labels are mostly positive.** 89.8% of the training streamers' confident windows and 84.8% of
  the validation streamer's are positive, the reverse of the "rare positives" the plan assumed.
  Class balancing still gives both classes equal weight; it now up-weights the negatives.
- **One validation streamer, large channel.** Generalization to other streamers and to small
  channels is unmeasured. The test streamer is kept for the final write-up (#49).
- **No tuning, so no selection on validation.** The defaults were used as they were, so this
  validation result isn't biased by model selection. LightGBM's tuning (#43) will be.
- **Not the app's ranking.** The app applies the #192 ranking rules on top of chat plus loudness;
  neither scorer here has them.
