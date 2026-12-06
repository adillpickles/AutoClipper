# exp-008: A ranking model trained on how viewed each moment was

- **Issue** [#371](https://github.com/adillpickles/AutoClipper/issues/371)
- **Question** Does a model that learns *which moments got the most views in their own stream*,
  from richer chat reactions and sound events, find more of the biggest moments than the shipped
  rules and than untuned LightGBM (exp-007's winner)? By how much, and is it a big margin?
- **Why** exp-007's models learn "was this clipped at all" from chat volume and loudness. Views
  are concentrated: one moment holds about half of a VOD's clip views. A model that ranks by
  views, and sees who is reacting and how, should find the big moments more often.
- **Status** The plan below was committed before the code that produces the result, and before
  any run.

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

**New features**, all relative to the same VOD:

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
