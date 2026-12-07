# exp-008: A ranking model trained on how viewed each moment was

- **Issue** [#371](https://github.com/adillpickles/AutoClipper/issues/371)
- **Question** Does a model that learns *which moments got the most views in their own stream*,
  from richer chat reactions and sound events, find more of the biggest moments than the shipped
  rules and than untuned LightGBM (exp-007's winner)? By how much, and is it a big margin?
- **Why** exp-007's models learn "was this clipped at all" from chat volume and loudness. Views
  are concentrated: one moment holds about half of a VOD's clip views. A model that ranks by
  views, and sees who is reacting and how, should find the big moments more often.
- **Status** The plan below was committed before the code that produces the result, and before
  any run (`f6016661`); results added after. One run, no tuning, nothing changed after it.
- **Answer** Against the shipped rules: **clear win** (42.2% against 25.8%), not a big win.
  Against untuned LightGBM, its best seed and its 5-seed average: **no clear difference**.
- **Code** Git commit `ca10d8c1` on Windows 11 x64 (AMD, 16 logical cores), with the locked
  dependencies and the `audio-events` extra. About 2.5 minutes per run after the new feature
  tables are built (about 6 minutes for all 20 VODs, almost all of it the sound-event
  detector). Two runs wrote byte-identical [`metrics.json`](metrics.json), and so did a run on
  tables rebuilt from scratch. That holds for the same feature tables only: the view ranker's
  rows move with float noise in the sound-event table (see
  [Reproduce the run](#reproduce-the-run)).
- **Data** The team's frozen `dataset-v1.zip` (SHA-256 `79f1e8fc…478b`), extracted unchanged:
  manifest `780857d8…`, the same as exp-007. The two new feature tables are built next to it
  from the same chat replays and audio (see [Reproduce the run](#reproduce-the-run)).

## Plan (fixed before the run)

**Population.** As exp-007: frozen dataset `v1`, saved `splits/v1.json`, fold 0's test streamer
held out and never read. Validation rotates over the other four streamers; each rotation trains
on the remaining three. 20 validation VODs. Same candidate generator, no viewer clips during
discovery.

**The model (`view_ranker`), one fixed setting** ([`config.yaml`](config.yaml)):

| Part | Setting |
|---|---|
| Label | A grade per 10 s window from the view rank, within its VOD, of the best clip whose own interval overlaps it: 4 = the 3 most-viewed clips, 3 = 4th–5th, 2 = 6th–20th, 1 = any other clip, 0 = no clip. Built from the training streamers' clips only |
| Training rows | Every window of the training streamers' VODs |
| Model | LightGBM LambdaRank, one VOD = one query, gains 0/1/3/7/15, top-30 cutoff; 7 leaves, at least 100 windows per leaf, half the features per tree, 300 trees at 0.03 |
| Seeds | Five models (seeds 0–4). A window's score is the mean of its within-VOD percentile rank in each. One saved model, so there are no seeds to average over |
| Features | Today's chat and audio features without the raw per-second rates and loudness levels, plus the two new families below |

**New features**, all relative to the same VOD (*corrected after the run, wording only:* all
independent of channel size; 8 of the 12 sound columns are plain detector probabilities, and
message length and subscriber share are plain values):

| Family | Columns |
|---|---|
| `reactions` (chat) | Over the next 30 s: chat volume (percentile, against the last 5 and 15 minutes and the 30 s before); unique chatters; counts of laughs, laughs with skull and crying emoji and "dead"-style phrases, hype, shock, "?"-only, "clip", all-caps, emoji, "W"/"L"-only, first-time chatters, returning chatters (silent for 10 minutes or more), short and emote-only messages, each as a share of chat, a percentile and a z-score against the last 5 minutes; the most repeated message and token; the 2 s burst peak; message length; subscriber share |
| `sound_events` (audio) | YAMNet laughter, scream, cheer and music: the window's value, the next 30 s and a percentile |

Clip links are removed from chat first, as for every chat feature.

**Rows scored in the same run**

| Row | What it is |
|---|---|
| `chat_loudness_rules` | **Reference 1**, the shipped rules, as in exp-007 |
| `lightgbm_defaults` | **Reference 2**, untuned LightGBM as exp-007 reports it: seeds 0–2, averaged per VOD |
| `lightgbm_best_seed` | The best of those three seeds on the pooled headline metric (ties to the lower seed) |
| `lightgbm_5seed` | Seeds 0–4 as one ranking: the mean of each window's within-VOD percentile rank |
| **`view_ranker`** | **The new model** |
| `view_ranker_rules` | The new model with the ranking rules on top |
| `view_ranker_lightgbm` | The new model and `lightgbm_5seed` averaged 50/50 (percentile ranks) |
| `view_ranker_chat` | The new model trained without any audio feature: what a VOD without audio would get |

The run is valid only if `chat_loudness_rules` and `lightgbm_defaults` reproduce exp-007's
numbers (25.8% and 39.1% pooled top-clip recall@10).

**Metrics**

- **Headline: top-clip recall@10**, unchanged from exp-007.
- **Guard 1: strict top-clip recall@10** (new, [evaluation § 3b](../../docs/ml/evaluation.md#3b-strict-top-clip-recall10)).
  The moments holding top clips are long (often minutes), so the headline can credit a pick far
  from the clip. Here a top-10 pick must overlap the top clip's own interval within 15 s.
- **Guard 2: NDCG@10.** Hit rate@10 is reported for continuity.

**Comparison.** `view_ranker` minus a reference, paired per VOD. Pooled mean with a 95%
VOD-bootstrap interval (1,000 resamples, seed 0); each streamer's mean difference and "better on
k of 4"; and a 95% t interval over the four streamer means, which treats the streamer as the
unit.

**Verdict against each reference**, the first that applies:

| Verdict | Needs |
|---|---|
| **Big win** | All of: pooled headline gain at least the bar; better on 4 of 4 streamers; the t interval over streamers excludes 0; strict recall gain at least +10 points; NDCG@10 gain above 0 |
| **Clear win** | exp-007's rule on the headline: the VOD-bootstrap interval's lower bound is above 0 and better on at least 3 of 4 streamers |
| **Edge on the guard metrics only** | Not a clear win on the headline, but that same rule holds for strict recall or for NDCG@10 |
| **Worse** | exp-007's rule the other way round on the headline |
| **No clear difference** | Anything else |

| Reference | Headline bar for a big win |
|---|---|
| The shipped rules (`chat_loudness_rules`, 25.8%) | **+15 points** |
| Untuned LightGBM (`lightgbm_defaults`, 39.1%) | **+10 points** |

Why these numbers: about half of each VOD's biggest clips show no chat or loudness spike at all,
so roughly 55–60% is the ceiling for a model that reads reactions. +15 and +10 are each about
half of the room left above the reference. The same verdict is also computed against
`lightgbm_best_seed` and `lightgbm_5seed` with the LightGBM bar, as sensitivity: either may be
what the app ships.

**What was known before the run.** This setting came out of about 70 exploratory variants on
these same 20 VODs (not committed; aggregates only). There, a close variant passed the bar
against the rules and missed it against LightGBM (+9 points, inside the noise). So passing
against the rules here shows the build matches the exploration, not new evidence; fresh
streamers (#357) or the test streamer are the real check. Three things differ from that variant
and were not tried separately: the loudness percentiles are dropped, sound events use the
repository's detector (window maximum, four families), and laugh, hype and shock come from
`configs/lexicon.yaml`. The setting above is final whatever they cost.

**No tuning.** One setting, run once. If a bug invalidates the run, the fix and the rerun are
recorded here.

**Later, not in this run.** The test streamer is read once, in a separate step, after this
result is recorded. On a dataset with more streamers (#357) the same config runs unchanged,
with "better on at least 80% of the streamers" in place of "4 of 4".

*Changed after the run (the owner's decision):* no test-streamer read is planned for the view
ranker. The single read is kept for the model the app ships (#47, #49); this model is not
shipping and showed no difference worth spending it on.

## Reproduce the run

Extract the team's frozen `dataset-v1.zip` so the data root directly contains `splits/v1.json`
and `processed/datasets/v1/`. The new feature tables need the chat replays and normalized audio
the dataset was built from (`data/interim/chat` and `data/interim/audio` of the pilot
collection); they are not in the bundle. From the checkout root:

```bash
uv sync --locked --extra captions --extra audio-events
uv run --locked python scripts/build_extra_features.py \
    --data-dir "/path/to/frozen-data-root" --dataset-version v1 --fold 0 \
    --chat-dir "/path/to/pilot/data/interim/chat" \
    --audio-dir "/path/to/pilot/data/interim/audio"
uv run --locked python scripts/evaluate_view_ranker.py \
    --config experiments/exp-008-view-ranker/config.yaml \
    --data-dir "/path/to/frozen-data-root" \
    --out artifacts/reports/exp-008-view-ranker/metrics.json \
    --reference-metrics experiments/exp-007-all-streamers/metrics.json
cmp artifacts/reports/exp-008-view-ranker/metrics.json experiments/exp-008-view-ranker/metrics.json
```

- The build writes `processed/features_extra/v1/features_reactions.parquet` (SHA-256
  `6f54ebee…ea5a` here) and `features_sound_events.parquet` (`10e73ffc…6c98`) under the data
  root, for the 20 non-test VODs only. It downloads the 16 MB YAMNet model once and caches each
  VOD's raw event probabilities, so a second build is quick. The reaction table is plain
  arithmetic on chat and rebuilt to the same hash every time.
- **The sound-event table depends on the detector's thread count, and so do the view ranker's
  rows.** The recorded table was built with 6 detector threads, which the build now pins
  (`DETECTOR_THREADS`; `--threads` overrides it). With the pin, a rebuild from scratch on this
  machine gave both recorded hashes and the committed `metrics.json`, byte for byte. Without
  it, the review's rebuild with 10 threads changed the detector's probabilities by at most
  9e-7 and 125 percentile values by up to 0.006, and that was enough to move the view ranker:

  | Row | Committed (6 threads) | Rebuilt with 10 threads |
  |---|---:|---:|
  | `view_ranker`, pooled recall / strict / NDCG@10 | 42.2% / 30.5% / 24.6% | 42.9% / 31.2% / 24.4% |
  | `view_ranker`, streamers A / B / C / D | 41.0 / 30.7 / 56.7 / 40.7 | 37.0 / 30.7 / 63.3 / 40.7 |
  | `view_ranker_lightgbm`, pooled recall | 39.6% | 42.1% |

  The rules, the three LightGBM rows and the chat-only ranker did not move, and no verdict
  changed (+17.1 over the rules, +3.8 over untuned LightGBM, −1.7 against the best seed and the
  5-seed average). So `cmp` passes only from the same tables. On another machine, package
  version or thread count, expect the view-ranker rows to move by up to about 1 point pooled
  and **up to about 7 points for a single streamer**. Quote its per-streamer numbers with that
  in mind.
- The run saves 28 models (4 rotations × 5 LightGBM seeds, a view ranker and a chat-only view
  ranker, each of the last two holding 5 boosters) into
  `artifacts/models/exp-008-view-ranker-r<N>-…/`, replacing earlier runs of the same IDs.
- With `--reference-metrics` the run fails unless `chat_loudness_rules` and
  `lightgbm_defaults` reproduce exp-007's four top-10 metrics. They did
  (`reproduces_reference_metrics: true`).

**What the run reads of the test streamer.** The same as exp-007: the shared manifest, each
table's bytes for its checksum, and the key column the Parquet reader decodes to apply the VOD
filter. The two new tables hold no row of the test streamer at all, and the feature build opens
only the 20 non-test VODs' chat and audio files. A test checks the rows each model is fitted on,
that every Parquet reader predicate in the run holds only the VOD key, and that the runner,
the trainer and the feature build each read every table through the VOD filter (an unfiltered
read of a dataset table fails it).

## Results

20 VODs from 4 streamers, 30,112 windows, 2,099 observed moments, as in exp-007. 95%
VOD-bootstrap intervals. `chat_loudness_rules` and `lightgbm_defaults` are exp-007's rows,
reproduced exactly.

| Row | Top-clip recall@10 | Strict top-clip recall@10 | NDCG@10 | Hit rate@10 |
|---|---:|---:|---:|---:|
| `chat_loudness_rules` (reference 1) | 25.8% (13.9–39.5) | 16.1% (6.0–28.3) | 16.8% (8.6–25.5) | 79.0% (73.0–84.5) |
| `lightgbm_defaults` (reference 2) | 39.1% (31.4–49.5) | 27.7% (20.9–35.9) | 22.9% (15.2–32.0) | 86.8% (82.3–90.7) |
| `lightgbm_best_seed` (seed 2) | 44.6% (35.0–55.8) | 26.6% (19.0–34.3) | 24.6% (14.6–36.4) | 86.5% (81.5–91.0) |
| `lightgbm_5seed` | **44.6%** (35.5–55.5) | 30.9% (21.7–41.9) | 24.4% (15.3–34.7) | 86.5% (82.5–90.5) |
| **`view_ranker`** | **42.2%** (31.7–54.7) | 30.5% (21.3–39.4) | 24.6% (15.5–34.3) | 85.5% (80.5–91.0) |
| `view_ranker_rules` | 38.9% (29.9–47.8) | 27.8% (19.8–35.8) | 21.1% (13.6–29.4) | 85.5% (80.5–90.5) |
| `view_ranker_lightgbm` | 39.6% (29.2–51.1) | **37.3%** (28.2–48.5) | **32.6%** (20.3–46.8) | 86.5% (82.0–90.5) |
| `view_ranker_chat` | 43.7% (31.6–56.1) | 31.9% (21.6–42.9) | 29.0% (18.1–42.0) | 86.0% (80.5–91.5) |

**The verdicts** (`view_ranker` minus the reference, per VOD, in points; streamers better /
worse out of 4):

| Against | Top-clip recall@10 | Strict top-clip recall@10 | NDCG@10 | t interval over 4 streamers (headline) | Verdict |
|---|---:|---:|---:|---:|---|
| The shipped rules | **+16.4 (+3.3 to +30.1); 3 / 1** | **+14.4 (+1.3 to +27.1); 3 / 1** | +7.8 (−3.3 to +18.4); 3 / 1 | −9.2 to +42.1 | **Clear win** |
| Untuned LightGBM | +3.2 (−7.1 to +14.6); 3 / 1 | +2.8 (−6.3 to +10.7); 4 / 0 | +1.6 (−4.0 to +7.3); 2 / 2 | −7.1 to +13.4 | **No clear difference** |
| LightGBM, best seed | −2.3 (−11.3 to +8.2); 1 / 3 | +3.9 (−4.0 to +11.1); 3 / 0 | 0.0 (−8.3 to +7.2); 3 / 1 | −15.7 to +11.0 | No clear difference (sensitivity) |
| LightGBM, 5 seeds | −2.3 (−12.7 to +9.2); 1 / 3 | −0.4 (−10.7 to +8.9); 2 / 2 | +0.2 (−7.1 to +7.6); 2 / 2 | −21.6 to +16.9 | No clear difference (sensitivity) |

- **Against the shipped rules it is a clear win, not a big win.** The gain passes the +15 point
  bar and the strict and NDCG guards, but two of the five big-win checks fail: it is better on 3
  of 4 streamers, not 4, and the t interval over the streamer means includes zero. Untuned
  LightGBM already had this verdict in exp-007.
- **Against LightGBM there is no clear difference**, on the headline or on either guard, so it
  is not an edge on the guard metrics either. The gain over untuned LightGBM is +3.2 points
  against a +10 bar, and it is 2.3 points *behind* both the best seed and the 5-seed average.

**Per streamer, top-clip recall@10** (5 VODs each; the same letters as exp-007):

| Row | A | B | C | D |
|---|---:|---:|---:|---:|
| `chat_loudness_rules` | 25.0% | 0.0% | 31.7% | 46.7% |
| `lightgbm_defaults` | 29.7% | 30.7% | 51.8% | 44.2% |
| `lightgbm_best_seed` | 31.0% | 38.3% | 60.7% | 48.3% |
| `lightgbm_5seed` | 26.0% | 38.3% | 60.7% | 53.3% |
| **`view_ranker`** | 41.0% | 30.7% | 56.7% | 40.7% |
| `view_ranker_rules` | 41.0% | 26.7% | 47.3% | 40.7% |
| `view_ranker_lightgbm` | 37.0% | 26.7% | 49.0% | 45.7% |
| `view_ranker_chat` | 41.0% | 24.0% | 59.0% | 50.7% |

The view ranker's gain over the rules by streamer is +16.0, +30.7, +25.0 and −6.0 points:
streamer D, where the rules are already strongest, is the one it loses. Against untuned LightGBM
it is +11.3, 0.0, +4.9 and −3.6. The rows with sound events (`view_ranker`,
`view_ranker_rules`, `view_ranker_lightgbm`) can move by 4 to 7 points for one streamer with
float noise alone (see [Reproduce the run](#reproduce-the-run)); the verdicts held when they
did.

**The other rows** (not verdicts; each row minus the reference, same layout):

| Row | Against | Top-clip recall@10 | Strict top-clip recall@10 | NDCG@10 |
|---|---|---:|---:|---:|
| `lightgbm_5seed` | The shipped rules | +18.8 (+4.8 to +31.8); 4 / 0 | +14.8 (−0.1 to +29.9); 3 / 1 | +7.6 (−0.8 to +16.6); 3 / 1 |
| `lightgbm_5seed` | Untuned LightGBM | +5.5 (+0.2 to +10.9); 3 / 1 | +3.2 (−1.4 to +9.5); 2 / 2 | +1.5 (−1.3 to +4.6); 2 / 2 |
| `view_ranker_rules` | Untuned LightGBM | −0.2 (−7.6 to +7.2); 1 / 3 | +0.1 (−7.7 to +6.8); 2 / 2 | −1.8 (−8.3 to +4.0); 2 / 2 |
| `view_ranker_chat` | Untuned LightGBM | +4.6 (−5.6 to +15.0); 3 / 1 | +4.2 (−5.1 to +14.1); 3 / 1 | +6.1 (−1.3 to +14.5); 3 / 1 |
| `view_ranker_lightgbm` | Untuned LightGBM | +0.5 (−7.3 to +8.4); 2 / 2 | +9.6 (+2.7 to +16.2); 4 / 0 | +9.6 (+3.3 to +16.9); 4 / 0 |
| `view_ranker_lightgbm` | LightGBM, 5 seeds | −5.0 (−13.8 to +5.1); 1 / 3 | +6.4 (−1.3 to +13.8); 3 / 1 | +8.2 (+1.6 to +15.5); 3 / 1 |

- **Averaging five LightGBM seeds is the largest headline number here** (44.6%, better than the
  rules on 4 of 4 streamers), and it removes the seed lottery: seeds 0, 1 and 2 alone score
  35.8%, 36.9% and 44.6%. It supports #47's choice. Its t interval over streamers still
  includes zero (−9.6 to +47.1).
- **The ranking rules on top of the view ranker cost 3.3 points** (38.9%), as #47 expects for a
  model: the rules were written for the chat + loudness sum.
- **Without any audio feature the view ranker is no worse** (43.7%). A VOD with no audio loses
  nothing measurable, and the sound-event detector did not earn its extra dependency here.
- **The 50/50 blend with 5-seed LightGBM trades the headline for precision.** It has the best
  strict recall (37.3%) and NDCG@10 (32.6%), and the gains over untuned LightGBM on both are
  clear of zero on 4 of 4 streamers, while its headline (39.6%) is 5 points under 5-seed
  LightGBM. It is one of three extra rows and was not the pre-set candidate, so this is a lead
  for a fresh dataset, not a result. Its headline is the least stable number here (42.1% in
  the 10-thread rebuild); its lead on the two guards held there too.

**What the view ranker uses** (share of split gain, averaged over the four rotations): the new
reaction features 81.9%, sound events 9.3%, the earlier chat features 5.9%, the earlier audio
features 3.0%. The largest single column, from the four runs' `run.json`, is
`react_returning_pct` (21.6%): how many chatters who had been silent for 10 minutes or more
speak up in the next 30 s. Then first-time chatters (6.0%), the two laugh percentiles (5.8% and
4.5%) and shock (4.3% and 3.6%). Short messages hold 2.0% across their three columns.

## Conclusion

- **The build did not reproduce the exploration.** The close variant explored before the run
  scored 48.3% on these VODs; the model as specified and built scores 42.2%. The plan named
  three untested differences (no loudness percentiles, the repository's sound-event detector,
  the repository's lexicon) and fixed the setting "whatever they cost". They, and picking the
  best of about 70 variants on 20 VODs, cost about 6 points.
- **The view ranker is a clear win over the shipped rules and no better than LightGBM.** It
  finds about 1.75 of the 4.15 moments that hold a VOD's 5 most-viewed clips (83 moments in
  the 20 VODs), against 1.07 for the rules and 1.85 for 5-seed LightGBM.
- **#47 should not change.** 5-seed LightGBM is at least as good on the headline, needs no new
  features and no extra dependency, and is already decided. Nothing here argues for shipping
  the view ranker instead.
- **What a user would notice:** against today's app, about two more of the biggest moments in
  every three streams (0.7 per stream); against the planned 5-seed LightGBM, nothing they
  could tell apart.
- **What stays in the repository.** The reaction features, the view grades, the `view_ranker`
  scorer and strict top-clip recall@10 are tested and opt-in (`autoclipper train` with
  `model: view_ranker`; `autoclipper analyze --model <run>`). The app's default is unchanged.

## Caveats

- **Twenty VODs, four streamers.** Every interval is wide; a 10-point difference between two
  models is inside the noise here. The t interval over streamers includes zero for every model
  against the rules, 5-seed LightGBM included.
- **This population is used up.** The setting was chosen on these VODs, and eight rows were
  compared. The verdicts above are for the one pre-set row. The next honest check is a dataset
  with new streamers (#357): the same config, unchanged.
- **The test streamer was not read, and no read is planned for this model.** The single read
  is kept for the model the app ships (#47, #49).
- **The view ranker's numbers carry float noise.** A different detector thread count moved its
  pooled recall by 0.7 points and one streamer's by 6.6 (see
  [Reproduce the run](#reproduce-the-run)). The build pins the thread count; another machine
  can still differ.
- **The blend and the chat-only row are leads, not findings** (see above).
- **Sound events are window maxima from the repository's detector.** The exploration computed
  them over fixed audio blocks; the two agree only loosely (correlation 0.77–0.95 per column),
  and the built ones carry 9% of the model's gain.
- **A `view_ranker` run scores a VOD's windows relative to each other** (percentile ranks), so
  its scores are not comparable across VODs. `autoclipper analyze` scores the whole VOD and cuts
  a range afterwards, so a range analysis gives the same scores as the full one.
