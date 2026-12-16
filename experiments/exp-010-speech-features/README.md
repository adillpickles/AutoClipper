# exp-010: do the shortlist speech features help the app's scorer?

- **Issue** [#64](https://github.com/adillpickles/AutoClipper/issues/64)
- **Question** The speech features (#64: Whisper on each VOD's top-50 shortlist, then words per
  second, exclamations, questions, reaction keywords, share of speech, and whether the loudest
  moment is speech) exist per candidate, so all they can do is reorder the shortlist. Does
  reordering it with them find more of a VOD's biggest moments than the app's scorer does alone?
- **Status** Plan committed and pushed before the run; results TBD.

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
`--jobs N` transcribes N VODs at once (one process each; `OMP_NUM_THREADS` sets Whisper's
threads per process). The work dir holds transcripts of the private pilot
audio: keep it out of git and don't share it.

## Results

TBD (the run follows this commit).

## Conclusion

TBD.
