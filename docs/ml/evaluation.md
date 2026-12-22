# Evaluation Protocol

| | |
|---|---|
| **Status** | Current. Start with § 0; the later sections are the fuller protocol to grow into. |
| **Last updated** | 2026-12-15 |

> The [dataset v1 baseline experiment](../../experiments/exp-004-baselines/README.md) records the first validation results. Report numbers from runs recorded in `experiments/`.

## 0. Start simple

**Step 1: first numbers.** For each VOD of the held-out streamer, take the scorer's top 10 candidate moments. **Hit rate@10** is the fraction that match a viewer-clip moment within ±15 seconds, one to one (§ 3). Average over VODs and compare the four baselines: random, chat spike, loudness, and chat + loudness. Also report **top-clip recall@10**: of the moments holding the VOD's 5 most-viewed clips, how many our top 10 found. Use the validation streamer for development comparisons and reserve the test streamer for final reporting. Report 95% VOD-bootstrap intervals for both metrics.

**Step 2: sharper.** Add NDCG@10 with relevance from relative clip views, rotate validation over every non-test streamer ([exp-007](../../experiments/exp-007-all-streamers/README.md), #346; the decision rule is in § 3a), and run the small-streamer simulation (§ 6).

**Step 3: people.** Blind taste test: classmates compare our clips with the chat-spike baseline's side by side, without knowing which is which, and may also rate each from 1 to 5 (§ 7).

Build step 1 first. Everything below is the fuller version.

## 1. Principles

1. **Compare honestly.** Report every model alongside the four baselines on the same population and candidate budget. Beating the baselines is a research goal, not a gate on interface or export work.
2. **One primary metric**, chosen before running: **top-clip recall@10** from #346 on (exp-007 and later). exp-004 to exp-006 used hit rate@10, which random already scores about 80% on; it stays in every table for continuity. NDCG@10 is secondary.
3. **Held-out streamers.** Splits are a leave-one-streamer-out rotation over the five pilot streamers: each fold trains on 3, validates on 1 and tests on 1 ([labeling § 8](../data/labeling.md#8-splits)). Fold 0 is the primary split. The test streamer is never seen in training.
4. **Uncertainty is part of the result.** Report 95% bootstrap confidence intervals, resampling **VODs**, not windows.
5. **The test streamer's data is for final numbers only.** Model and threshold choices use validation.
6. **Report negative results.** "Video features didn't help" is a finding.

## 2. Baselines

| Name | ID | Definition |
|---|---|---|
| Random | `random` | Uniform random window scores (mean over 100 seeds) |
| Chat spike | `chat_spike` | Window score = `chat_msg_rate_z` |
| Loudness | `loudness` | Window score = `audio_rms_max_z` |
| Chat + loudness | `chat_loudness` | Window score = `chat_msg_rate_z + audio_rms_max_z`. The app's fallback adds the [ranking rules](modeling-plan.md#3-candidate-generation) to this baseline (#192). |

The ID is the name used in configs, reports and the API's `scorer.name`. Implemented in `autoclipper.models.baselines` on the shared `Scorer` interface (`autoclipper.models.base`: `fit` / `score` / `save` / `load`, created by name with `make_scorer`). `random` hashes the seed and `window_id`, so a seed gives the same ranking whatever the row order; it is reported as the mean over seeds 0–99 (`random_scorers` plus `autoclipper.eval.harness.evaluate_mean`, which averages each VOD's metrics over the runs before the VOD bootstrap). A missing feature value counts as 0 (the VOD's average) and is logged, and so does the audio of a window flagged `audio_is_muted`, whose values are unreliable. Every baseline is a window scorer and goes through the same filtering, source-time alignment, candidate generation ([modeling plan § 3](modeling-plan.md#3-candidate-generation)), top-10 budget and matching rules as the trained models. If a signal is unavailable for a VOD (e.g. muted audio), record it and the baselines it affects.

If a learned model does not beat chat + loudness, report that outcome for the evaluated protocol and sample. The heuristic may then be the scorer the app ships; this does not prove it is universally sufficient.

## 3. Top-10 metrics

The unit is the top 10 candidates of one held-out VOD. Average per-VOD metrics
over the reported split. The app's `clip_count` (automatic 5–20 by analyzed length, or the user's 1–20) never changes this: evaluation always measures the top 10 (`TOP_K = 10`), independent of the app's clip count.

**Matching.** A candidate `[s, e)` matches an observed moment `[ms, me)` when the intervals overlap after widening the moment by `TOL_S = 15` s on each side: `s < me + 15` and `e > ms − 15`. Matching is one-to-one: process candidates in descending score (earlier start, then candidate ID breaks ties); each takes the unclaimed matching moment with the largest overlap with its widened interval `[ms − 15, me + 15)` (then earliest start, then `moment_id`). Each moment is matched at most once. Candidates are produced without ground-truth access. Candidate IDs must be unique; a duplicate candidate ID is rejected with a `ValueError`.

| Metric | Definition | Role |
|---|---|---|
| **Top-clip recall@10** | Fraction of the moments holding the VOD's 5 most-viewed clips that the top 10 match. The 5 are chosen among all of the VOD's clips (view ties to the smaller clip ID); one without a VOD offset holds no moment and isn't replaced | **Primary** (from #346): do we find the *big* moments? |
| Hit rate@10 | Fraction of the top 10 candidates per VOD that match an observed moment | Secondary, kept for continuity (primary in exp-004 to exp-006) |
| NDCG@10 | DCG = Σ rel<sub>i</sub> / log₂(i + 1) over the top 10 in rank order, where rel<sub>i</sub> is the strength of the moment candidate *i* matched (0 if none; [labeling § 6](../data/labeling.md#6-normalization-across-channels)); divided by the ideal DCG of the VOD's 10 strongest moments. Strength is a moment's most-viewed clip's views over the channel's median, and the median is one number per VOD, so the moment's most-viewed clip's views give the same value | Secondary: are the biggest moments ranked first? |
| Recall@10 | Fraction of all observed moments matched by the top 10 | Diagnostic coverage; capped by 10 / number of moments. **Planned; not implemented in `autoclipper.eval`** |

**Edge cases.** A VOD that yields fewer than 10 candidates is scored on what it returns (hit rate divides by the number returned). VODs with no observed moments are excluded from these metrics and counted in the report. VODs whose clip snapshot is flagged ([labeling § 7](../data/labeling.md#7-view-count-maturity)) are excluded from the view-weighted metrics (top-clip recall@10 and NDCG@10). A VOD whose moments all have zero strength (no listed clip views) has no ideal ranking, so it is left out of NDCG@10 with the reason "no positive moment strength for NDCG".

## 3a. Choosing the app's scorer (#346, #47)

Fixed before exp-007 ran, so #47's choice can't be made after seeing the numbers.

- **Population:** every VOD of the four streamers that aren't fold 0's test streamer. Validation rotates over them; each rotation trains on the other three. The test streamer is never read.
- **Reference:** what the app ships, chat + loudness with the #192 ranking rules (`chat_loudness_rules` in reports). Plain chat + loudness is reported too.
  - *Added after the run, wording only:* this row is the shipped scoring rules in the independent-discovery benchmark, scored like every other row, without viewer clips and without audio pause snapping. Live analysis adds both (viewer-clip moments join the candidates; clip edges snap to pauses), so the row measures the shipped scoring and ranking, not the whole app.
- **Models:** logistic regression (defaults), LightGBM with its defaults, LightGBM with exp-006's tuned settings. No tuning on these numbers.
- **Comparison:** pooled top-clip recall@10, paired per VOD (model minus reference), 95% VOD-bootstrap interval; plus the sign of each streamer's mean difference.
- **Beats** the reference: the interval's lower bound is above zero **and** the model is better on at least 3 of the 4 streamers. **Worse:** the upper bound is below zero and it is worse on at least 3 of 4. Anything else: **no clear difference**.
- **#47:** switch to the model with the highest pooled top-clip recall@10 among those that beat the reference, after weighing its product risks; if none does, keep chat + loudness + ranking rules.
- **Outcome:** exp-007 found untuned LightGBM and logistic regression beat the reference; the owner chose untuned LightGBM averaged over 5 seeds. [exp-008](../../experiments/exp-008-lightgbm-5-seed/README.md), pre-registered with this rule and a second one (keep the ranking rules on the model unless they lower pooled top-clip recall@10), measured that average: it **beats** the reference (+18.8 points, +4.8 to +31.8, 4 of 4 streamers), and the rules lower it (−2.7 points), so the app shipped it without them.
- **What that outcome does and doesn't show:** exp-007 and exp-008 score the same 20 VODs, the ones the model was chosen on, so exp-008 is not an independent confirmation. The one-time test on the reserved streamer ([exp-009](../../experiments/exp-009-held-out-test/README.md), #49) did not repeat the gain: the fallback rules found more of the biggest clips there. That model was not proven better than the rules on streamers it hadn't seen, and [exp-012](../../experiments/exp-012-better-ranking/README.md) (#371) replaced it (§ 8).

## 4. Window-level diagnostics

**Planned; not implemented in `autoclipper.eval` yet.** The table below is the diagnostic to add.

| Metric | Definition | Role |
|---|---|---|
| PR-AUC | All annotated test windows, including the training-excluded buffer windows; observed clips mark positives, other windows count as nonmatches for this diagnostic | Weak-label diagnostic, not true highlight precision |

The training negative-buffer filter does not alter this evaluation population. Report coverage, evaluated/excluded VOD counts and exclusions for missing ground truth. A filtered-subset diagnostic must be separately named with its denominator.

## 5. Ranking agreement with viewer clips (secondary)

**Planned; not implemented in `autoclipper.eval` yet.** Does the scorer order the moments viewers clipped the way their views do? Score each observed moment of a test VOD with the scorer's maximum window score over its span, then compare with moment strength. VODs with a flagged clip snapshot are excluded.

| Metric | Definition |
|---|---|
| Spearman ρ | Rank correlation between moment score and moment strength |
| Precision@5 | Fraction of the 5 highest-scored moments that are in the VOD's top 20% of moments by strength (ties at the cutoff count as top 20%) |

This measures agreement with views, not verified postability.

## 6. Held-out clips and the small-streamer simulation

### Held-out-clips test ("zero-clip mode")

Run independent discovery on test VODs while hiding all clip information through feature extraction, candidate generation, deduplication, boundary refinement and selection. Only then join observed moments for evaluation. This is the default setup for every metric above; product runs that also use viewer clips are reported separately and labeled as API-assisted.

### Small-streamer simulation

The pilot channels are all large, so the "few clips" case is simulated on held-out VODs:

- **No clips:** score each held-out VOD with its viewer clips hidden from the scorer (the zero-clip mode above). Discovery runs on chat and audio alone, so this is the product's behavior for a channel nobody clips.
- **Few clips:** for API-assisted runs, randomly keep only a fraction of the VOD's clips (e.g. 50%, 20%, 5%, with a fixed seed) before building candidates, then evaluate against the full clip snapshot. Report the metrics as a curve over the kept fraction.

This tests how much the scorer depends on viewer clips being available. It is **not** a test of small channels: the held-out VODs still have a large channel's busy chat, and a small channel's quieter chat and audience are a different input. Report that limitation with every result. If time allows, add one or two small channels' VODs as an extra, unlabeled spot check in the taste test (§ 7).

Two closer looks at small channels are in [exp-012](../../experiments/exp-012-better-ranking/README.md): real channels with 20 to 499 live viewers, and big chats with only 20%, 5% or none of their chatters left.

## 7. Blind taste test

Observed clips are incomplete and may be poor standalone highlights, so people judge too. Raters see one clip of our scorer and one of the comparison method (normally the chat-spike baseline) side by side, rendered identically, with the method hidden and the sides shuffled. They pick the better one ("would you rather watch or post this as a short?": A, B or about the same), may rate each clip from 1 to 5 and may leave a note. Report our **win rate** (wins over wins plus losses) with a 95% interval per comparison, the mean 1-5 ratings when given, and the checks below, separately from observed-clip agreement.

**Pairing.** Per held-out VOD, take each method's top 10. A moment both methods picked (temporal IoU ≥ 0.5) says nothing about which is better, so it is left out of both lists and counted. The rest are paired by rank: our best unshared moment against the baseline's best unshared moment, and so on.

**Statistics.** Per comparison: the Wilson 95% interval and an exact two-sided sign test on the decisive judgments (ties left out), the win rate with ties counted as half, a 95% bootstrap interval that resamples pairs (1,000 resamples, seeded), and a sign test on per-pair majorities (for each pair, the method most of its raters chose; even pairs left out). Several raters judging the same pair aren't independent, so the Wilson interval and the judgment-level sign test are too optimistic when raters overlap; the pair bootstrap and the pair-majority test account for that. Neither accounts for **rater clustering**: one person judging every pair, with their own taste, counts as many judgments, and no interval here resamples raters. With about 10 raters, say so next to the result. Answers that rate the clips 1-5 without choosing count for the mean ratings only, and their number is reported. Also report position bias (how often A was picked; about 50% expected) and inter-rater agreement (mean pairwise percent agreement over pairs rated at least twice). At least 10 raters, each rating every pair, is the target (#69).

**Success criterion (set before rating):** ours is **better** only if all of these hold: at least 10 judged pairs from at least 2 VODs; the lower bounds of both win-rate intervals (Wilson and pair bootstrap) above 50%; the judgment-level sign test p < 0.05; and the pair-majority sign test p < 0.05 with more pairs won by ours than by the baseline (the test is two-sided, so its direction is checked separately). **Worse** is the same the other way round, and anything else is **inconclusive**. `score` applies this rule (`verdict` in `summary.json`, with the reasons when inconclusive).

### Running a taste test

Code: `autoclipper.eval.taste_test` and `scripts/taste_test.py`. Everything it writes under `artifacts/` stays out of git.

1. **Analyze each VOD with both methods**, writing two result files:

   ```bash
   uv run autoclipper analyze <vod link> --video <vod.mp4> --model artifacts/models/<run_id> --out artifacts/analysis/<id>-ours.json
   uv run autoclipper analyze <vod link> --video <vod.mp4> --scorer chat_spike --out artifacts/analysis/<id>-chat_spike.json
   ```

2. **Build the test.** Repeat `--ours`, `--baseline` and `--video` once per VOD, in the same order. The seed fixes the pair order and the A/B sides. The test ID is shown to raters, so it must not hint at the methods.

   ```bash
   uv run python scripts/taste_test.py build --test-id tt-1 --seed 7 \
       --ours artifacts/analysis/<id>-ours.json --baseline artifacts/analysis/<id>-chat_spike.json --video <vod.mp4>
   ```

   Clips are rendered like `autoclipper export` (default `center_crop`, no captions; `--layout` and `--captions` apply to every clip) into the cache `artifacts/taste-tests/clips/`. A cached clip's name holds the VOD, the interval, a hash of the render settings (layout, captions, export and facecam regions, facecam detection, package version, and with `--captions` the faster-whisper model `AUTOCLIPPER_WHISPER_MODEL`) and a hash of the source file's name and size, so later builds reuse a clip only when all of those match; a build without `--video` reuses the one cached clip with matching settings. The test's folder `artifacts/taste-tests/tt-1/` gets `page/` (the rating page `index.html` and the clips as `media/pair-NN-a.mp4`) and `key.json`, the private map from A/B to methods. The page's clips are copies (never links to the cache) with one shared timestamp, so file dates don't show which method made which clip. Paths in the key are relative to the working directory (else just the file name).

3. **Send raters the `page/` folder** (zipped), never `key.json`. A rater opens `index.html` in a browser, with no server or install, enters a name or initials, and goes through the pairs. Answers are saved in the browser as they go; *Download answers* saves `answers-tt-1-<name>-<session>.json` to send back. Before the next person rates on the same browser, press *New rater / start over*, which clears the saved answers; typing a different name over existing answers offers the same. Each start gets a random `session_id`, saved in the answer file, and `score` warns when two files with different names share one (a second rater who didn't start over). Put the files in `artifacts/taste-tests/tt-1/answers/`. A rater who sends two files (same name, ignoring case) counts once, with the later one; `score` prints which file replaced which, and its error messages name the answer file at fault. Files saved with a byte order mark are fine. Ask raters for distinct names.

4. **Score** into a new experiment folder (`exp-NNN`, [experiments](experiments.md)):

   ```bash
   uv run python scripts/taste_test.py score --key artifacts/taste-tests/tt-1/key.json \
       --answers artifacts/taste-tests/tt-1/answers --out experiments/exp-NNN-blind-taste-test
   ```

   This writes `summary.json` (every number above, the key's SHA-256 and the build settings), `summary.md` (the tables for the README) and `ratings.csv` (one row per answer, raters as `rater_1`, `rater_2`, ... numbered in the order of their answer files' SHA-256, not their names), from which the README's numbers can be reproduced. Names and notes never reach `experiments/`: notes go to `notes.md` next to the key (removed when a rescoring has none). Write the README from the [template](experiments.md#results-readme-template) and record the VODs, the number of shared moments left out, the raters and how they were recruited.

## 8. Reporting format

Every reported result includes:

- Dataset version, split file and fold, git SHA, run ID, seed(s)
- The metric with its 95% CI, next to the four baselines on the same split, population and budget
- Number of VODs, channels, moments and windows evaluated, plus excluded VODs and why

Template table:

| Model | Features | Hit rate@10 (95% CI) | Top-clip recall@10 | NDCG@10 | Notes |
|---|---|---|---|---|---|
| Random | — | TBD | TBD | TBD | |
| Chat spike | — | TBD | TBD | TBD | |
| Loudness | — | TBD | TBD | TBD | |
| Chat + loudness | — | TBD | TBD | TBD | |
| Logistic regression | chat + audio | TBD | TBD | TBD | |
| LightGBM | chat + audio | TBD | TBD | TBD | |

The [first final test](../../experiments/exp-009-held-out-test/README.md) (#49)
uses only the saved fold 0 test streamer. It compares the released
`lightgbm-v1` bundle with the four baselines and the app's fallback under the
same independent-discovery protocol. Its primary comparison is the paired
top-clip recall@10 difference against the fallback, with a 95% VOD-bootstrap
interval. The interval describes variation among the test streamer's VODs.
The release model and ranking settings were fixed before the test.

The [second one](../../experiments/exp-012-better-ranking/README.md) (#371) chose
the app's current model. It scored 10 streamers, drawn at random from a new
collection of big, mid and small channels, once. Each streamer counts once, and
the intervals are over streamers. A model beat the rules if the one-sided 90%
lower bound of its top-clip recall@10 gain was above zero and it was better on
more streamers than worse. Those 10 streamers can't be used to choose anything
again.

## 9. Implementation notes

- All implemented metrics live in `autoclipper.eval` with unit tests on hand-computed toy examples. The metrics marked planned above are not implemented yet.
- The [dataset v1 baseline runner](../../experiments/exp-004-baselines/README.md#reproduce-the-run)
  selects VODs from the saved validation fold and uses every window. It runs
  the named scorers on the saved features in their original windows with the
  shared candidate generator and its configured padding. This run uses the
  derived bundle for discovery and uses the pinned snapshots for evaluation.
  Its aggregate `metrics.json` is deterministic. The experiment README records
  the run ID and Git commit.
- The rotation runner `scripts/evaluate_rotation.py` (#346, [exp-007](../../experiments/exp-007-all-streamers/README.md))
  scores every scorer on every non-test streamer: rotation *r* validates on saved
  fold *r*'s validation streamer and trains on the other non-test streamers
  (`autoclipper.models.train.train(..., validation_streamer=...)`, which refuses
  the test streamer). It adds `chat_loudness_rules`, the shipped scoring rules, and
  reports per rotation and pooled, paired differences against `chat_loudness`
  and `chat_loudness_rules` with streamers better/worse, and § 3a's verdict per
  model. exp-004 to exp-006's runners keep to hit rate@10 and top-clip recall@10
  (`LEGACY_METRICS`), so their `metrics.json` still reproduce byte for byte.
- The speech runner `scripts/evaluate_speech.py` (#64, [exp-010](../../experiments/exp-010-speech-features/README.md))
  measures a shortlist feature, which can only reorder the top 50. On the same
  rotation it builds each VOD's shortlist from the base scorer, transcribes the
  shortlisted audio once, and compares the reordered top 10 with the base order,
  paired per VOD, with § 3a's verdict. The rerankers' training candidates come
  from nested base scorers (`train(..., exclude_streamers=...)`) that saw neither
  the candidate's streamer nor the rotation's validation streamer. The report
  holds aggregates only and the hash of the speech features it used.
- The final runner `scripts/evaluate_test_split.py` verifies the frozen split,
  the dataset tables it reads and the released bundle's checksum and training
  provenance. It selects only test VODs and fixes the candidate lists before
  loading their moments and clip snapshots for matching. The report contains
  aggregate scores, intervals, coverage and provenance.
- The evaluation CLI accepts an existing candidate table and writes
  `artifacts/reports/<run_id>/metrics.json` plus a Markdown summary
  (`summary.md`) with the dataset version, the moments' label rules version and
  clip reading (`label_rules_version`, `clip_position`), git commit (`-dirty` if
  tracked files changed) and seed. Keep the per-VOD report under `artifacts/`
  ([experiments](experiments.md)).

  ```bash
  uv run autoclipper evaluate --candidates c.parquet --moments moments.parquet --clips clips.parquet \
      --dataset-version v1 --scorer chat_spike --seed 0 [--run-id <id>] [--force] \
      [--vods test-vods.txt] [--flagged flagged.txt] [--split "<split file> fold 0"]
  ```

  `--vods` lists the VODs to evaluate (the test streamer's), one ID per line; by default every VOD with candidates is evaluated and other VODs' moments are ignored. `--flagged` lists VODs whose clip snapshot is flagged (left out of top-clip recall and NDCG). `--split` is recorded in the report. The git commit is that of the installed code, wherever the command runs from.

  Candidates have `video_id`, `candidate_id`, `start_s`, `end_s` and `score`; only each VOD's top 10 by score count. Moments and clips come from the same snapshot. The moments must carry one `clip_position` (data model § moments): since #126 a viewer clip is matched where it really is, `[vod_offset_s − duration_s, vod_offset_s)`, and moments built without the column (before #126) or mixing `v0` and `v1` are rejected, so numbers from the two rule versions can't be mixed or compared unknowingly. Report schema version 2 added these fields; version 3 adds `ndcg_at_10` (#346). The metrics are in `autoclipper.eval` (`metrics`, `bootstrap`, `harness`): hit rate@10, top-clip recall@10 and NDCG@10 per VOD, averaged, with VOD-resampled 95% intervals. A VOD with moments but no candidates scores 0.
- Bootstrap: 1,000 resamples of VODs with a fixed seed.
