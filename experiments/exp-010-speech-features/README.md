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

**Reranker.** Per rotation, a logistic regression (the project's `logreg` scorer: standardized
features, L2 with C = 1, classes balanced, a missing value counts as the mean) is fitted on the
three training streamers' shortlist candidates and rescores the validation streamer's
shortlists; the top 10 by the new score are evaluated like any scorer's.

- **Target:** the candidate matches (±15 s) a moment holding one of its VOD's 5 most-viewed
  clips, the headline metric's own definition of a big moment.
- **No leakage through the base score.** A reranker must learn from base scores that are out
  of sample, like the ones it will see, and that never saw the validation streamer. So the
  training candidates of streamer *t* in the rotation validating on *v* come from a nested base
  scorer trained on the two streamers that are neither *t* nor *v*. Every VOD has four
  shortlists: one it is evaluated on, three that train other rotations' rerankers. The
  validation streamer's labels touch nothing before the final evaluation.

**Rows.**

| Row | What it is | Role |
|---|---|---|
| `lightgbm_5seed` | the base scorer's own order | Reference |
| `speech_rerank` | base score + the six speech features, each as a z-score over its shortlist | **The decision row** |
| `speech_rerank_raw` | base score + the six speech values as extracted | Sensitivity |
| `speech_only` | the six speech z-scores without the base score | Diagnostic |
| `shortlist_random` | the shortlist in random order, mean of seeds 0–99 | The floor `speech_only` is read against |

The z-score over the shortlist says how a candidate compares with the same stream's other
candidates, so a streamer who always talks fast doesn't look excited throughout
([features § Normalization](../../docs/ml/features.md#normalization)). The base score
enters as one feature, so the speech features are the only new information a reranker has: a
gain over the reference can only come from them.

**Headline metric.** Top-clip recall@10, pooled over every validation VOD; hit rate@10 and
NDCG@10 secondary. 95% VOD-bootstrap intervals (1,000 resamples, seed 0).

**Decision rule.** [Evaluation § 3a](../../docs/ml/evaluation.md#3a-choosing-the-apps-scorer-346-47)'s
verdict for `speech_rerank` against `lightgbm_5seed`, paired per VOD: **beats** if the interval's
lower bound is above zero and it is better on at least 3 of 4 streamers; **worse** if the upper
bound is below zero and it is worse on at least 3 of 4; otherwise **no clear difference**.

- **Beats:** the speech features help; a follow-up issue proposes speech reranking for the app.
- **Anything else:** they stay what they are today, an opt-in extra that describes candidates
  and never changes the ranking.

Nothing in the app's ranking changes with this experiment either way.

**Recorded, deciding nothing.**

- `speech_rerank_raw`, `speech_only` and `shortlist_random`, with the same paired comparisons.
- exp-007's sensitivity checks (streamer bootstrap, t interval over streamer means, Bonferroni
  for the 3 reranker rows, without the top streamer).
- `diagnostics`: per feature, the mean over VODs of its AUC among the shortlist for the two
  candidate labels (matches a top-clip moment; matches any moment); the rerankers'
  coefficients; a summary of what the transcription returned.

**Known limits, stated in advance.**

- About 15 training VODs and a few top-clip candidates per VOD: the reranker learns from few
  positives, and 20 VODs from 4 streamers give wide intervals. "No clear difference" is the
  likely verdict for a small effect either way.
- The nested base scorers train on two streamers, the evaluated one on three, so the
  reranker's training candidates are a little noisier than the ones it is applied to.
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
