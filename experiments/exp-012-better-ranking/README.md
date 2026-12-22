# exp-012: Viewer clips in the ranking, and a ranker trained on many more streamers

- **Issue** [#371](https://github.com/adillpickles/AutoClipper/issues/371)
- **Questions** (A) When a VOD already has viewer clips, does counting them in the score find more
  of the moments that end up most watched? (B) Does a model trained on many more streamers, some
  with their chat thinned out, beat the simple rules on streamers it has never seen?
- **Status** Done. The design below was committed before anything was scored on the new streamers;
  results start at [Results](#results).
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

| Question | Answer |
|---|---|
| Do viewer clips help? | **Yes.** +6.8 points on the sealed streamers on top of the chosen model (95 % +3.0 to +10.6), better on 8, worse on 1 |
| Does a model beat the rules? | **Yes, by the written rule, but not by much certainty.** `react` found 34.2 % of the top clips against 25.3 % (+8.8, 95 % −4.0 to +21.7), better on 6 streamers, worse on 3 |
| Did the old model beat them? | **No.** `lightgbm-v1` +2.4 (95 % −5.4 to +10.2), better on 3, worse on 2 |
| What ships | `react`, trained on all development streamers, as `view-ranker-v1`, with viewer clips counted at strength `people_2`. The rules stay the fallback |

All numbers are percent or percentage points; [metrics.json](metrics.json) has every one.

### Development: viewer clips

116 VODs, 36 streamers (20 big, 8 mid, 8 small), 644 h, 23,460 clips; 63 VODs have audio. Headline
gain over the rules without clips, per test:

| Strength | First 1 h | First 24 h | 50 % | 20 % | 5 % | Mean |
|---|---:|---:|---:|---:|---:|---:|
| No clips (level) | 26.8 | 26.8 | 21.2 | 24.0 | 25.5 | 24.9 |
| `people_05` | +3.0 | +3.7 | +0.3 | −0.3 | −0.3 | +1.3 |
| `both_05` | +1.3 | +1.3 | −0.3 | −0.1 | −0.2 | +0.4 |
| `people_1` | +5.5 | +6.0 | +0.9 | +0.0 | −0.5 | +2.4 |
| `both_1` | +3.0 | +3.7 | +0.6 | −0.1 | −0.2 | +1.4 |
| **`people_2`** | +10.9 | +14.8 | +1.6 | +0.6 | −0.1 | **+5.6** |
| `both_2` | +5.5 | +6.0 | +0.8 | +0.3 | −0.4 | +2.5 |

`people_2` won: 95 % +3.8 to +7.4, better on 29 streamers, worse on 7. It is the strongest one
tested, so a stronger one might do better still. Counting views helped less than counting people.

### Development: models

Each streamer scored by models that never saw it. Columns 2–5 are the headline at each chat level.

| Ranking | Full chat | 20 % | 5 % | 0 % | Strict recall | NDCG@10 | Gain at full chat (95 %) |
|---|---:|---:|---:|---:|---:|---:|---|
| Rules | 26.8 | 20.2 | 13.7 | 6.3 | 24.3 | 20.8 | |
| `lgb` | 27.1 | 21.5 | 16.6 | 7.8 | 24.6 | 23.1 | +0.3 (−3.2 to +3.8) |
| `lgb_thin` | 29.1 | 24.7 | 18.1 | 5.9 | 26.3 | 24.2 | +2.3 (−1.8 to +6.5) |
| `ranker` | 26.5 | 25.9 | 19.5 | 8.6 | 23.7 | 24.4 | −0.3 (−4.6 to +4.1) |
| `ranker_rules` | 27.7 | 25.1 | 17.2 | 9.4 | 25.1 | 25.9 | +0.9 (−1.8 to +3.5) |
| **`react`** | **32.0** | 28.9 | 22.0 | 7.4 | 28.9 | 26.9 | +5.2 (+0.9 to +9.5) |
| `react_rules` | 30.4 | 27.8 | 20.3 | 9.0 | 27.7 | 25.5 | +3.6 (+0.1 to +7.1) |

All six passed the guards. `react` had the best headline, and `react_rules`, the closest, comes later
in the order, so `react` was chosen.

### Sealed streamers, scored once

30 VODs, 10 streamers (3 big, 3 mid, 4 small), 158 h, 1,568 clips, all with audio.

| Ranking | Full chat | 20 % | 5 % | 0 % | Strict recall | NDCG@10 | Big | Mid | Small |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Random | 6.0 | 6.0 | 6.0 | 6.0 | 5.6 | 4.6 | 6.9 | 5.1 | 6.0 |
| Rules | 25.3 | 24.9 | 18.4 | **14.2** | 24.7 | 21.8 | 25.6 | **36.1** | 17.1 |
| `lightgbm-v1` | 27.7 | 21.2 | 13.6 | 8.8 | 26.4 | 22.3 | 28.3 | 32.4 | 23.8 |
| **`react`** | **34.2** | **27.7** | **25.8** | 11.4 | **36.2** | **36.2** | **28.9** | 31.7 | **40.0** |

Rule 1 for `react`: the one-sided 90 % lower bound is +1.0 and it is better on 6 streamers against 3,
so it beats the rules. For `lightgbm-v1` the bound is −2.4, so it doesn't.

Viewer clips at `people_2`, headline gain over the same ranking without clips:

| On top of | First 1 h | First 24 h | 50 % | 20 % | 5 % | Mean (95 %) | Better / worse |
|---|---:|---:|---:|---:|---:|---|---|
| Rules | +18.5 | +19.8 | +1.9 | +2.1 | +1.4 | +8.7 (+3.6 to +13.9) | 9 / 1 |
| `lightgbm-v1` | +11.6 | +10.1 | +4.5 | +3.4 | +0.7 | +6.1 (+1.2 to +10.9) | 9 / 0 |
| **`react`** | +14.0 | +16.0 | +2.9 | +1.6 | −0.5 | **+6.8 (+3.0 to +10.6)** | 8 / 1 |

### What to keep in mind

- **Ten streamers is a small test.** The two-sided 95 % interval of the model's gain includes zero.
  The written rule asked for a 90 % one-sided bound, and it passed by one point.
- **Where the rules did better:** the three mid-size channels, and VODs with every chatter removed.
  The groups are too small to say more.
- **Most of the clips' gain is in the first-hours tests.** There the app sees most of the very clips
  it is later judged on, without their views, as it would in use: on the development streamers 88 %
  of the top clips were made within the first hour and 96 % within 24. In the hidden-share tests it
  is judged only on clips it never saw. There the gain is 3 points or less, and each test's 95 %
  interval includes zero.
- **Clips are a stand-in** for good moments.

### Differences from the design

- The audio of 7 sealed VODs failed in the collector and was decoded separately from the same
  Twitch audio before anything was scored. No sealed VOD was dropped for it.
- `metrics.json` was put together after the run by the added `report` step, which only joins the
  saved results.

## Reproduce

The data is private. With it, from the repo root:

```bash
E=experiments/exp-012-better-ranking
for step in clips-dev models-dev choose; do
  uv run python scripts/evaluate_better_ranking.py $step --config $E/config.yaml --bundle <data> --out <private folder>
done
uv run python scripts/build_app_model.py --bundle <data>   # the shipped model
```

`blind` refuses to run twice in the same folder. The sealed streamers have been used: a new
question needs new ones.
