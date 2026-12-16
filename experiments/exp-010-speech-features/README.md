# exp-010: do the shortlist speech features help the app's scorer?

- **Issue** [#64](https://github.com/adillpickles/AutoClipper/issues/64)
- **Question** The speech features (#64: Whisper on each VOD's top-50 shortlist, then words per
  second, exclamations, questions, reaction keywords, share of speech, and whether the loudest
  moment is speech) exist per candidate, so all they can do is reorder the shortlist. Does
  reordering it with them find more of a VOD's biggest moments than the app's scorer does alone?
- **Status** Plan committed and pushed before the run (`8af8edb2`, amended twice before any
  speech feature was looked at: `c281ddf3`, `a99ab1f1`); results added after.
- **Answer** No clear difference: 46.7% against 44.6% top-clip recall@10 (+2.1 points, −4.9 to
  +9.3). The speech features stay an opt-in extra that doesn't change the ranking.

## Plan (fixed before the run)

**Population and rotation.** As exp-007 and exp-008: frozen dataset `v1`, fold 0's test streamer
held out and never read (rows or audio). Validation rotates over the other four streamers,
about 20 VODs.

**Base scorer.** exp-008's `lightgbm_5seed`, what the app ships: untuned LightGBM, seeds 0–4,
one model scoring each window with the mean of the five log-odds, exp-004's candidate settings,
no ranking rules. Its top 50 per VOD are the shortlist. Its own order is the **reference** row
and must reproduce exp-008's `lightgbm_5seed` numbers exactly.

**Speech features.** `autoclipper.features.speech.extract_speech_features`, the code
`autoclipper analyze --speech-features` runs, with the app's defaults: Whisper `base` (int8,
CPU), top 50, 2 s padding, `configs/speech_keywords.yaml` version 1 (`speech-v1+keywords-v1`).
Only shortlisted audio is transcribed, never a whole VOD.

*Amended after the shortlists were built and before anything was transcribed (no label or
speech feature had been looked at):* a VOD's four shortlists overlap, 4,000 candidates holding
32 hours of audio in 2,378 distinct spans. Their intervals are merged where they overlap
(1,536 spans, 25 hours with the padding) and each merged span is transcribed once into the
VOD's transcript cache; every candidate's features are then computed from the cached words by
the same function. This keeps the transcription light on a shared machine and gives a
candidate one transcript whichever shortlist it is in. The app transcribes each candidate by
itself unless its span is already cached, so a merged span's transcript can differ slightly at
its edges from the app's.

**Reranking.** Per rotation, logistic regressions (the project's `logreg` scorer: standardized
features, L2 with C = 1, classes balanced, a missing value counts as the mean) are fitted on the
three training streamers' shortlist candidates; the validation streamer's shortlists are
rescored and the top 10 by the new score evaluated like any scorer's.

- **Target:** the candidate matches (±15 s) a moment holding one of its VOD's 5 most-viewed
  clips, the headline metric's own definition of a big moment.
- **The blend (the decision row).** A candidate's score is the base score's z-score over its
  shortlist plus *w* times the z-score of a speech-only model's output. *w* comes from the grid
  0, 0.1, 0.25, 0.5, 1, where 0 is the base order itself, and is chosen per rotation on the
  three training streamers alone: each is held out in turn, the speech model is fitted on the
  other two, and the weight with the best top-clip recall@10 over those 15 VODs wins (the
  smaller on a tie). Speech that doesn't improve the order there gets weight 0 and changes
  nothing.
- **No leakage through the base score.** A model must learn from base scores that are out
  of sample, like the ones it will see, and that never saw the validation streamer. So the
  training candidates of streamer *t* in the rotation validating on *v* come from a nested base
  scorer trained on the two streamers that are neither *t* nor *v*. Every VOD has four
  shortlists: one it is evaluated on, three that train other rotations' rerankers. The
  validation streamer's labels touch nothing before the final evaluation.

**Rows.**

| Row | What it is | Role |
|---|---|---|
| `lightgbm_5seed` | the base scorer's own order | Reference |
| `speech_blend` | the blend, speech features as z-scores over their shortlist | **The decision row** |
| `speech_blend_raw` | the blend, speech values as extracted | Sensitivity |
| `speech_rerank` | one logistic regression on the base score + the six speech z-scores, free to weigh the base score | Recorded (the first plan's decision row) |
| `speech_rerank_raw` | the same with the speech values as extracted | Recorded |
| `base_rerank` | the same fit with the base score alone | Control for the two rows above |
| `speech_only` | the six speech z-scores without the base score | Diagnostic |
| `shortlist_random` | the shortlist in random order, mean of seeds 0–99 | The floor `speech_only` is read against |

The z-score over the shortlist says how a candidate compares with the same stream's other
candidates, so a streamer who always talks fast doesn't look excited throughout
([features § Normalization](../../docs/ml/features.md#normalization)).

*Amended before any speech feature was looked at (transcription was still running).* The
first plan's decision row was `speech_rerank`. A check of the pipeline with every speech
feature set to zero showed two things. The reference reproduces exp-008's `lightgbm_5seed`
exactly (44.6%, 87.0%, 25.9%). And a logistic regression given only the base score
(`base_rerank`) scored 38.3% top-clip recall@10, 6.3 points under the reference: inside a
top-50 shortlist the base score says little about which candidates hold a top clip, the
fitted weight came out negative in one rotation, and that rotation's order was reversed. So
`speech_rerank` would start 6 points down for a reason that has nothing to do with speech, and
comparing it with the reference would be unfair to the speech features. The blend keeps the
base order as it is and lets speech only adjust it; with weight 0 it is the reference exactly.
`speech_rerank` and its control are still recorded.

**Headline metric.** Top-clip recall@10, pooled over every validation VOD; hit rate@10 and
NDCG@10 secondary. 95% VOD-bootstrap intervals (1,000 resamples, seed 0).

**Decision rule.** [Evaluation § 3a](../../docs/ml/evaluation.md#3a-choosing-the-apps-scorer-346-47)'s
verdict for `speech_blend` against `lightgbm_5seed`, paired per VOD: **beats** if the interval's
lower bound is above zero and it is better on at least 3 of 4 streamers; **worse** if the upper
bound is below zero and it is worse on at least 3 of 4; otherwise **no clear difference**.

- **Beats:** the speech features help; a follow-up issue proposes speech reranking for the app.
- **Anything else:** they stay what they are today, an opt-in extra that describes candidates
  and never changes the ranking.

Nothing in the app's ranking changes with this experiment either way.

**Recorded, deciding nothing.**

- Every other row, with the same paired comparisons.
- exp-007's sensitivity checks (streamer bootstrap, t interval over streamer means, Bonferroni
  for the 6 model rows, without the top streamer).
- `diagnostics`: per feature, the mean over VODs of its AUC among the shortlist for the two
  candidate labels (matches a top-clip moment; matches any moment); the models' coefficients;
  the chosen blend weights with each weight's result on the training streamers; a summary of
  what the transcription returned.

**Known limits, stated in advance.**

- 15 training VODs per rotation with about 90 to 140 top-clip candidates among 750: the models
  learn from few positives, and 20 VODs from 4 streamers give wide intervals. "No clear difference" is the
  likely verdict for a small effect either way.
- The nested base scorers train on two streamers, the evaluated one on three, so the
  models' training candidates are a little noisier than the ones they are applied to.
- Whisper's decoding is not guaranteed to be byte-identical between runs or machines. The
  shortlists and the evaluation are deterministic; `metrics.json` records the hash of the
  speech features it used.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`) so the data root directly
contains `splits/v1.json` and `processed/datasets/v1/`. `--audio-dir` holds the normalized
16 kHz WAVs the dataset was built from (`interim/audio/<video_id>.wav` of the pilot data);
each is checked against the SHA-256 the manifest pins. From the checkout root:

```bash
uv sync --locked --extra captions
uv run --locked --extra captions python scripts/evaluate_speech.py \
    --config experiments/exp-010-speech-features/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --audio-dir "/path/to/pilot-data/interim/audio" \
    --work-dir artifacts/reports/exp-010-speech-features \
    --out artifacts/reports/exp-010-speech-features/metrics.json
```

The three stages (`--stage shortlists`, `transcribe`, `evaluate`; all by default) save their
outputs in the work dir, and a rerun skips VODs already transcribed from the same inputs.
Transcription runs in one process; `OMP_NUM_THREADS` sets Whisper's threads. The work dir
holds transcripts of the private pilot audio: keep it out of git and don't share it.

`metrics.json` reproduces byte for byte from the same speech features (`--stage evaluate`). A
fresh transcription can differ slightly (see the known limits), so compare
`inputs.speech_features_sha256` first.

## Results

20 validation VODs from 4 streamers, 2,099 moments, 1,000 shortlist candidates (all with speech
features; 21 had no words). The reference reproduces exp-008's `lightgbm_5seed` exactly.

**Top 10 after reordering the shortlist** (95% VOD-bootstrap intervals):

| Row | Top-clip recall@10 | Hit rate@10 | NDCG@10 |
|---|---:|---:|---:|
| `lightgbm_5seed` (reference) | 44.6% (35.5–55.5) | 87.0% (82.5–91.0) | 25.9% (16.3–36.8) |
| **`speech_blend`** | **46.7% (38.9–57.3)** | 87.0% (82.0–91.5) | 24.2% (15.5–34.3) |
| `speech_blend_raw` | 44.4% (33.7–58.3) | 82.5% (76.5–88.0) | 21.1% (14.0–29.9) |
| `speech_rerank` | 32.5% (24.6–41.1) | 82.0% (77.0–87.0) | 16.8% (9.5–24.1) |
| `speech_rerank_raw` | 35.2% (24.5–46.9) | 81.5% (74.0–87.5) | 18.0% (11.3–24.9) |
| `base_rerank` | 38.3% (29.3–48.0) | 86.5% (82.0–90.5) | 19.6% (11.3–29.9) |
| `speech_only` | 36.8% (26.0–49.2) | 81.0% (75.0–86.5) | 18.6% (10.9–27.7) |
| `shortlist_random` | 31.7% (25.2–40.1) | 87.2% (83.8–90.4) | 16.9% (12.2–22.8) |

**Against the reference** (points, paired per VOD; better / worse counts are for top-clip
recall@10):

| Row | Top-clip recall@10 | VODs | Streamers | Hit rate@10 | NDCG@10 |
|---|---:|---:|---:|---:|---:|
| **`speech_blend`** | **+2.1 (−4.9 to +9.3)** | 5 / 3 | 1 / 1 | 0.0 (−2.0 to +2.0) | −1.7 (−6.9 to +2.7) |
| `speech_blend_raw` | −0.2 (−8.3 to +8.4) | 5 / 5 | 2 / 2 | −4.5 (−9.5 to −1.0) | −4.8 (−12.8 to +2.2) |
| `speech_rerank` | −12.1 (−23.3 to −1.8) | 3 / 8 | 1 / 3 | −5.0 (−10.0 to 0.0) | −9.1 (−19.9 to +0.6) |
| `speech_rerank_raw` | −9.4 (−22.5 to +2.8) | 4 / 7 | 1 / 3 | −5.5 (−13.5 to +1.0) | −7.9 (−20.9 to +2.5) |
| `base_rerank` | −6.2 (−14.2 to 0.0) | 0 / 3 | 0 / 1 | −0.5 (−4.0 to +3.5) | −6.3 (−13.5 to −1.0) |
| `speech_only` | −7.8 (−19.3 to +4.3) | 6 / 8 | 1 / 3 | −6.0 (−11.5 to −0.5) | −7.3 (−21.0 to +4.9) |
| `shortlist_random` | −12.9 (−19.6 to −6.3) | 5 / 15 | 0 / 4 | +0.2 (−3.4 to +4.0) | −9.0 (−19.7 to −0.9) |

**Verdict for `speech_blend`: no clear difference.** The interval crosses zero and it is better
on one streamer, worse on one and identical on two.

**Per streamer, top-clip recall@10** (5 VODs each, the same streamers A–D as exp-007 and
exp-008), with the blend weight chosen on the other three:

| Row | A | B | C | D |
|---|---:|---:|---:|---:|
| `lightgbm_5seed` | 26.0% | 38.3% | 60.7% | 53.3% |
| `speech_blend` | 36.0% | 38.3% | 59.0% | 53.3% |
| Chosen weight | 1 | 0 | 1 | 0 |
| `speech_blend_raw` | 31.0% | 34.3% | 65.7% | 46.7% |
| `speech_only` | 32.0% | 23.7% | 52.3% | 39.3% |
| `shortlist_random` | 23.6% | 23.0% | 43.3% | 37.0% |

- **The whole gain is streamer A** (+10 points). Two rotations chose weight 0, so their order is
  the reference's. Without the top streamer the difference is −0.6 points.
- **The weight choice is noisy.** On the training streamers the grid's results differ by 1.6 to
  8 points (15 VODs), and the standardized and raw variants picked different weights in three
  of four rotations.
- **Sensitivity checks for `speech_blend`** (beside the verdict): streamer bootstrap −1.2 to
  +7.5, t interval over the 4 streamer means −6.4 to +10.6, Bonferroni (6 rows) −7.4 to +11.0.
- **Speech alone carries a little signal, not enough to tell.** `speech_only` is above the
  random shortlist order on all four streamers, +5.1 points (−3.3 to +13.0), and below the
  reference.
- **The first plan's row.** `speech_rerank` reads **worse** by the same rule (−12.1 points,
  worse on 3 of 4 streamers). Its control `base_rerank` is 6.2 points down without any speech
  feature, so about half of that is the refit of the base score, the reason for the amendment.

**How well one feature orders a shortlist** (`diagnostics.feature_auc`: mean per-VOD AUC, 0.5 =
no information; 20 VODs for top-clip moments, 15 for any moment):

| Feature | Top-clip moment | Any moment |
|---|---:|---:|
| Base score | 0.576 (0.527–0.628) | 0.633 (0.574–0.688) |
| `speech_frac` | 0.581 (0.496–0.669) | 0.522 (0.409–0.639) |
| `speech_word_rate` | 0.552 (0.473–0.631) | 0.535 (0.421–0.654) |
| `speech_keyword_rate` | 0.545 (0.473–0.608) | 0.544 (0.441–0.648) |
| `speech_peak_loudness_align` | 0.529 (0.490–0.567) | 0.547 (0.450–0.645) |
| `speech_exclaim_density` | 0.520 (0.487–0.555) | 0.479 (0.412–0.534) |
| `speech_question_density` | 0.510 (0.449–0.572) | 0.479 (0.375–0.583) |

- Every speech feature's interval includes 0.5. The share of the candidate that is speech
  (`speech_frac`) is the strongest and has the largest model weight in three of four rotations.
- Inside a shortlist the base score is weak too (0.576): the top 50 are already the model's
  picks, and 94% of them match some moment, so there is little left to separate.
- What the transcripts hold: 45% of a candidate is speech on average, 1.7 words per second and
  about one reaction keyword per 30 s on average. Whisper `base` almost never writes an exclamation mark
  (`speech_exclaim_density` is 0 for at least three quarters of candidates), so that feature is
  close to empty.

**Run record.**

- **Code** The evaluate stage ran at Git commit `90377829`, locked dependencies with the
  `captions` extra (faster-whisper 1.2.1), Windows 11 x64, 16 logical cores, run with
  `OMP_NUM_THREADS=4`. A second evaluate run wrote a byte-identical [`metrics.json`](metrics.json).
- **Shortlists** 80 shortlists, 4,000 candidates (`inputs.shortlists_sha256`).
  Rebuilt from scratch at the same commit, the table came out identical.
- **Transcription** 1,536 merged spans, 25 hours of audio, Whisper `base` in one process on a
  shared machine: about 2.5 hours in two sittings on Dec 15 and 16 (the first stopped at a
  2-hour job limit and the second resumed from the saved VODs). Every WAV matched the SHA-256
  the dataset manifest pins. Whisper was not run a second time, so how much a fresh
  transcription moves the numbers is not measured.
- **Data** The team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`), manifest `780857d8…`,
  as in exp-004 to exp-008. The test streamer's rows and audio were never read.

## Conclusion

**The speech features don't clearly help.** Blending them into the app's order moved top-clip
recall@10 from 44.6% to 46.7%, +2.1 points with an interval of −4.9 to +9.3, all of it from one
streamer. By the rule set before the run that is no clear difference, so nothing changes: the
speech features stay an opt-in extra that describes candidates and never reorders them.

- **Don't let a model refit the order from them.** The free rerankers lost 9 to 12 points.
- **This run can't see a small effect.** 20 VODs from 4 streamers give intervals about 14
  points wide; by a rough count a real gain of 2 points would need about ten times as many VODs to show.
- **Same VODs as the model's own validation.** These are the 20 VODs the app's model was
  chosen on, and the reserved streamer's test ([exp-009](../exp-009-held-out-test/README.md))
  did not repeat that model's lead, so a small difference here says little about new streamers.
- **If someone tries again:** `speech_frac` is the one feature worth a look, the exclamation
  feature needs a model that punctuates, and more streamers matter more than a better
  reranker.
