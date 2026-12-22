# exp-012: Viewer clips in the ranking, and a ranker trained on many more streamers

- **Issue** [#371](https://github.com/adillpickles/AutoClipper/issues/371)
- **Questions** (A) When a VOD already has viewer clips, does counting them in the score find more
  of the moments that end up most watched? (B) Does a model trained on many more streamers, some
  with their chat thinned out, beat the simple rules on streamers it has never seen?
- **Status** Design. Committed before anything was scored on the new streamers.
- **Settings** [config.yaml](config.yaml). **Code** `scripts/evaluate_better_ranking.py`.

## Data

Private, like dataset v1 ([data handling](../../docs/data/data-governance.md#1-where-data-lives)):
this file and `metrics.json` hold totals only, and streamers are never named.

| Set | Streamers | Used for |
|---|---|---|
| Dataset v1 without its reserved test streamer | 4 | training and choosing |
| A first collection of new streamers | 10 | training and choosing |
| A second collection: big, mid and small channels | about 22 | training and choosing. Mostly chat, clips and metadata without audio |
| **Sealed**: drawn at random from the second collection before any download | 10 (3 big, 3 mid, 4 small) | scored once, at the end |

Dataset v1's reserved test streamer is never read. Big, mid and small are 5,000 or more, 500 to
4,999 and 20 to 499 live viewers when the channels were picked; the two older sets are all big
channels. A VOD counts if its chat and clip list are complete.

**Quiet chat** is simulated by keeping a random 20 %, 5 % or 0 % of a VOD's *chatters* with all
their messages. This is a stand-in: a thinned big chat is not a small channel's chat.

## Metrics

As in [the evaluation protocol](../../docs/ml/evaluation.md): the app's own candidate generator,
top 10 per VOD. **Headline: top-clip recall@10.** Guards: strict recall@10 (a pick must be within
15 s of the top clip itself, not of the often minutes-long moment around it) and NDCG@10. Every
number is a mean over VODs within a streamer, then over streamers, so each streamer counts once.
Intervals are 95 % t intervals over streamers.

## Part A: viewer clips

`autoclipper.models.clip_boost` raises the windows viewers clipped, by how many different people
clipped them and how often those clips were watched. A lone clip counts for little, nothing is
lowered, and a VOD without clips is unchanged.

Ranking by clips and scoring against the same clips would prove nothing, so each test hides some:

| Test | The app sees | Judged on |
|---|---|---|
| First 1 h, first 24 h | Clips made within that time of the moment, **without views** (nobody knows them yet) | The final top clips by views |
| 50 %, 20 %, 5 % | A random share of the clips, with their views (3 draws) | The top clips **among the clips it didn't see** |

A 50 % share keeps half of the clips the judge would have used, so the levels aren't comparable
between tests, only the gain over no clips within a test. The clip lists were taken once, a week or
more after each stream, so how fast views build up can't be tested. Scoring against clips the app
was shown is not reported.

**Choosing** (development streamers, on top of the rules): of the six strengths in the config,
drop any that loses more than 1 point of headline against no clips in any test. Take the best mean
over the five tests, or the first in the list within 1 point of it.

## Part B: models

| Name | What |
|---|---|
| Rules | Chat + loudness with the ranking rules; chat alone where a VOD has no audio |
| `lgb` | The shipped recipe (5 LightGBM models averaged) trained on all development streamers |
| `lgb_thin` | The same, plus one thinned copy of every VOD |
| `ranker` | LambdaRank on how viewed each moment was, 5 seeds averaged, features that don't depend on channel size, thinned copies |
| `react` | `ranker` plus finer chat reactions (who talks, laughs, repeats) over the next 30 s |
| `ranker_rules`, `react_rules` | The same models averaged half and half with the rules' ranking |

**Choosing:** leave one streamer out over all development streamers. Drop a candidate whose strict
recall or NDCG@10 at full chat, or mean headline over the three thinned levels, is more than
1 point below the rules'. Take the best headline at full chat, or the first in the order above
within 2 points of it. No other setting is tried.

## The sealed run

Once: the rules, the shipped `lightgbm-v1`, the chosen model and a random ranking, at all four chat
levels, and the chosen clip strength on each of them.

## Decisions

1. **A model beats the rules** if, at full chat, its headline gain per streamer has a one-sided
   90 % lower bound above zero **and** it is better on more streamers than it is worse. Anything
   else is level, and the simpler one (the rules) wins.
2. **The app's default** is the chosen model if it beats the rules. If only `lightgbm-v1` beats
   them, that stays. If both do, the chosen model must lead `lightgbm-v1` by 2 points to replace
   it. If neither does, the default becomes the rules and the models stay an option.
3. **Viewer clips count in the app's score** if, on top of the scorer that becomes the default,
   the chosen strength's mean gain over the five tests is above zero on the sealed streamers and
   it is better on more streamers than worse.

With ten streamers only gains of roughly 6 points or more can pass rule 1.

## Results

To be added after the run.
