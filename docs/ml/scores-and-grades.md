# Scores and Grades

| | |
|---|---|
| **Status** | Current (#303; the trained model's number, #47). The constants live in `autoclipper.models.explain` and `autoclipper.models.app_model`; this page explains them. |
| **Last updated** | 2026-12-22 |
| **Related** | [Features](features.md) · [Modeling plan](modeling-plan.md) · [API contract § 4.2](../architecture/api-contract.md#42-candidate) |

Every ranked candidate carries a **display score** (0–100) and three **grades**: Chat, Audio and Viewer clips. Each grade is a letter A–D, or none when the signal wasn't available, with one plain line saying why. The grades describe how strong the moment's own signals were, on a fixed scale. The rank comes from the scorer's `score` ([API contract § 4.3](../architecture/api-contract.md#43-score-rank-and-ties)), and the display score never reorders anything. What the display score measures depends on the scorer (§ 3): with the app's trained model it is the model's **overall rating** of the moment within its stream, so it follows the rank; with the `chat_loudness` fallback it is the grades' weighted points.

## 1. Each signal's strength

| Signal | Strength | Read from |
|---|---|---|
| Chat | The highest of three z-scores against the VOD's own windows: the message rate (`chat_msg_rate_z`), unique chatters (`chat_unique_rate_z`) and reaction messages (laugh + hype + shock messages per second, z-scored the same way). Reactions count only when one category has at least 3 messages in a window (0.3 per second) that make up at least 15% of the window's messages. The reaction z-score also divides by at least 0.25 messages per second: on a stream where reactions are rare, the usual spread is tiny, and a few messages would otherwise score like a huge spike. | The candidate's windows, minus any inside a gap of the chat replay |
| Audio | The peak `audio_rms_max_z` over the windows with usable audio: not muted by Twitch (`audio_is_muted`), with audio frames (windows past the end of the audio have `audio_rms_max` and `audio_silence_frac` both 0), and not digitally silent (`audio_silence_frac` below 0.95, the ranking rules' silence level). | The candidate's windows |
| Viewer clips | `n_viewer_clips`, the distinct viewer clips merged into the candidate. When the VOD's clip total is known, also its **lift**: the clips over what a moment this long gets on average on this VOD (`n_viewer_clips_total` × the moment's length / the VOD's length). | — |

Z-scores are rounded to one decimal before grading, as the details show them, so "z=3.0" is always an A.

Taking the highest of the three chat z-scores keeps a big channel honest both ways. Its chat is busy all stream, so the message rate barely rises even for a great moment, but a wave of laughs still shows in the reaction z-score.

**Audio events** (`audio_evt_*`, opt-in): a scream, laugh or cheer detected with probability 0.8 or more makes the Audio grade at least a B ("A scream or shout was detected in the audio"). It doesn't make the moment *loud*: titles only say "Loud" or "Big" when the loudness alone grades B or better ("Scream moment" vs. "Loud scream moment"). Detections from 0.5 to 0.8, and music at any probability, are listed in the details but don't change the grade.

## 2. Points and letters

Each signal's strength becomes 0–100 points, linear between the listed values. The letter is the band the points fall in:

| Letter | Points | Chat or audio z | Viewer clips (count) | Viewer clips (lift) |
|---|---|---|---|---|
| A | 80–100 | 3 or more (100 from z = 6) | 5 or more (100 from 10) | 10× or more (100 from 20×) |
| B | 60–79 | 2 to 3 | 2 to 4 | 3× to 10× |
| C | 40–59 | 1 to 2 | 1 | 1× to 3× |
| D | 0–39 | below 1 (0 at z ≤ 0) | 0 (25 points) | below 1× |

Why these numbers: a z-score of 1, 2 or 3 means the moment rose 1, 2 or 3 standard deviations above the stream's usual level. Most windows of a stream sit below 1, a clear spike passes 2, and a moment the stream reacted to hard passes 3. One viewer clip is weak evidence (C), a few clippers agreeing is stronger (B), and five or more means people clearly wanted to share it (A). Zero clips is a D, not a 0: nobody clipping a moment is weaker evidence than a quiet chat.

**Viewer clips are graded like chat: against the stream's usual level.** A clipped moment gets the *lower* of its count points and its lift points. On a rarely clipped VOD the lift is high, so the counts decide. On a heavily clipped VOD, where five clips on a moment is ordinary, the lift decides, and the note says so ("Clipped more than a typical moment of this stream, which gets clipped a lot"). Without the VOD's clip total, the counts alone decide.

## 3. The display score

The result's `scorer` decides which of two numbers a candidate carries. The grades (§ 1–2) are the same either way.

### 3a. With the trained model: the model's rating within the stream

When the app ranks with its trained model (`scorer.kind` `trained_model`, the default since #47), the number is the model's own score put on a 0–100 scale **for that VOD**, and the result says so with `display_score_is_model_rating: true` ([API contract § 4.1](../architecture/api-contract.md#41-analysisresult)). Clients key the number's wording on that field, not on the scorer:

```text
low  = the VOD's 90th-percentile window score      (display_low_quantile in the bundle's app.json)
high = the VOD's highest window score
display_score = round( clamp( 100 × (score − low) / (high − low), 0, 100 ) )
```

When the user analyzed only a range, both ends come from the range's windows, so 100 is the strongest moment of that range. `score` is the candidate's model score (the share of the stream's windows it ranks above, [modeling plan § 2a](modeling-plan.md#2a-the-view-ranker-371)) plus what [viewer clips](modeling-plan.md#viewer-clips-in-the-score) added; `low` and `high` include that too. The mapping is monotone, so a candidate ranked higher never shows a lower number. Rounding and the clamp at 0 can give neighbours the same number. 100 is the stream's strongest moment. 0 means "no higher than a typical good stretch of this stream" (its top 10% of windows start there). The mapping is `autoclipper.models.app_model.within_vod_scale`. A VOD whose windows all score the same, or that has fewer than 2 windows, gets no scale; its candidates then keep the grade-based number of § 3b, and the result leaves `display_score_is_model_rating` out.

**Why this mapping.** Chosen on the first model, `lightgbm_5seed`: its 200 top-10 picks from the 20 validation VODs, and on the demo VOD ([exp-008](../../experiments/exp-008-lightgbm-5-seed/README.md#the-0100-number-display-decided-after-the-run-nothing-above-depends-on-it)):

| Mapping | Validation top 10s | Demo VOD top 10 (#1 … #10) |
|---|---|---|
| Raw sigmoid of the score (× 100) | Bunched: every pick reads 94–99, 6 distinct values, #1 minus #10 median 1.5 | 96, 95, 95, 94, 93, 92, 92, 92, 92, 92 |
| Calibrated probability | Flat: the share of picks matching a moment doesn't rise with the score | — |
| One fixed scale across streams | Spreads, but the level shifts by streamer: the median #1 reads 23 on one streamer, 81–98 on the others | — |
| **Within the VOD, p90 → 0, max → 100 (chosen)** | Median per rank 100, 94, 88, 84, 79, 74, 69, 65, 64, 62; #10 ranges 39–77; #1 minus #10 median 38 | **100, 83, 83, 67, 65, 53, 53, 51, 50, 50** |

Lower anchors bunch more: with the median or the 75th percentile as 0, the validation #10 medians are 81 and 74. The demo VOD (2941757172, 787 windows) has p90 1.61 and max 3.23, so its #2 (score 2.96) reads 83.

The view ranker keeps the same mapping. On 26 streams from 10 left-out development streamers, with viewer clips counted, the median number is 100 for #1, 93 for #2 and 60 for #10 (the middle 80% of #10s: 43 to 72), much like before. On a stream nobody clipped the picks sit closer together: 100, 99, … 90, because every pick already ranks near the very top of its stream. A higher zero point would spread those but push clipped streams' #10 down to 42 or lower.

What the number can't say:

- **It isn't comparable across streams.** A 70 on one VOD and a 70 on another are each relative to their own stream's best moment.
- **It isn't a chance.** The model's score says how a moment ranks within its stream, not how likely it is to be good.
- **The letters don't add up to it.** A moment can rate 100 with an Audio D: the model weighs 81 chat and audio features and viewer clips are added on top, while the letters grade three signals on fixed scales. The web app says so under the score in the clip's pop-up, and screen readers hear "Model rating" instead of "Score".
- **Its colour uses the grade bands** (80 and up lime, 60–79 yellow, below 60 orange). On the model's scale that means "near the stream's best", "clearly above its usual good moments" and "in its top windows, but well behind the best". A top-10 pick in orange is still a top-10 pick.

### 3b. With `chat_loudness` (the fallback): the grades' weighted points

```text
display_score = round( Σ weight × points / Σ weight )   over the available signals
weights: chat 0.45, audio 0.30, viewer clips 0.25
```

Chat weighs most because it is the strongest single signal ([features](features.md#chat-features-features_chat)). Audio is noisier, since game sound is loud too. Viewer clips are direct human evidence, but sparse. Rounding is half up.

So the score is roughly the "grade point average" of the letters, and the tests (`tests/models/test_explain.py`) hold it to that:

- three As score at least 80;
- a C or D in any available signal keeps the score below 90;
- only Cs and Ds keep it below 60;
- the same moment scores the same whatever else is in the result, so a result may have no moment above 80, and that is fine.

The score and the rank can disagree. The rank adds chat, loudness and [viewer clips](modeling-plan.md#viewer-clips-in-the-score) without a ceiling, while each grade stops at 100 points, so a moment with three good grades can score higher than one ranked above it for a single huge chat spike. This is the number when the app falls back to `chat_loudness`, when `AUTOCLIPPER_SCORER=chat_loudness`, and for any `--scorer` or `--model` run.

## 4. A signal that isn't available

An unavailable signal has no letter (`grade: null`). Its note says why, and it is **left out of the score**: the other signals' weights scale up. It is never counted as 0.

| Signal | Not available when | Note says |
|---|---|---|
| Chat | No chat replay arrived (`chat_missing`); every window of the candidate is inside a gap the replay lost (`chat_missing_spans`); or no window has a chat value | No chat replay was available for this VOD / The chat replay couldn't be downloaded (the `chat_missing` warning's `download_failed` reason) / The chat replay is missing here / Chat wasn't measured here |
| Audio | No audio arrived (`audio_missing`); Twitch muted every window of the candidate; the audio ended before it (windows without audio frames); every remaining window is digitally silent (often music muted out of the VOD, which Twitch doesn't report); or no window has a loudness value | No audio was available / The audio couldn't be downloaded (`audio_missing` with `download_failed`) / Twitch muted the audio here / There's no audio for this part of the VOD / The audio is silent here / Audio wasn't measured here |
| Viewer clips | The VOD has no viewer clips: the clip list couldn't be fetched (`viewer_clips_missing`), or it came back empty (a VOD too new to have clips, or a channel nobody clips) | Twitch's viewer clips couldn't be fetched / Nobody has clipped this VOD yet |

A candidate **partly** inside a chat gap is graded on its windows outside the gap. Its note ends with "(part of the chat replay is missing here)". Audio works the same way: muted, frameless and silent windows are skipped and the rest are graded.

**Viewer clips on a VOD too new to have any** count as *not available*, not as a D. Zero clips on the whole VOD says nothing about any one moment, and grading every moment of a fresh stream or a small channel D would punish exactly the users who need discovery most. Once the VOD has clips, a moment nobody clipped is a **D** ("Viewers clipped other moments of this stream, but not this one"): viewers watched it and clipped something else.

`explain_candidates` learns about the VOD's clips from its `n_viewer_clips_total` argument (the result's field: null when the fetch failed, 0 when there are none). It learns about gaps in the chat replay from `chat_missing_spans`, the `(start_s, end_s)` stretches the replay lost: a window counts as lost when its start lies in one, as on the timeline. Without `n_viewer_clips_total`, a VOD counts as having clips when any of its candidates has one, the note for the other case reads "No viewer clips were found for this VOD", and clips are graded on counts alone. Without `chat_missing_spans`, every window's chat is trusted.

When no signal at all is available, the candidate has no `display_score` (omitted; with the trained model it still gets its rating, since the model needs chat and audio to run at all), all three grades still carry their notes, and the title is "Unmeasured moment".

## 4a. YouTube videos (#376)

A YouTube video has no viewer clips: its Viewer clips grade is always unavailable ("YouTube videos have no viewer clips.") and left out of the score. Its Chat grade is graded when a live-stream replay's chat replay arrived, with the same rules as a Twitch VOD; when it didn't, the grade is unavailable ("YouTube videos have no chat replay here.", or "The chat replay couldn't be downloaded, so the score leaves chat out" when the fetch failed). When it was ranked by YouTube's "Most replayed" curve, it gets a fourth grade, **Most replayed** (`grades.most_replayed`):

| Letter | Points | The curve's highest value over the moment (0–1, opening capped) | Note says |
|---|---|---|---|
| A | 80–100 | 0.8 or more | One of the most replayed parts of the video |
| B | 60–79 | 0.6 to 0.8 | Replayed more than most of the video |
| C | 40–59 | 0.4 to 0.6 | Replayed about as often as the rest of the video |
| D | 0–39 | below 0.4 | Replayed less than most of the video |

Points are the value × 100, and Most replayed weighs 0.45 in the display score, like chat: it is the audience's own reaction, the YouTube counterpart of a chat spike. A moment the curve doesn't reach has no letter ("YouTube's Most replayed curve doesn't cover this part"). The reason leads with the replay level when it grades B or better ("One of the most replayed parts of the video, and the audio got really loud"), and the title says "Most replayed moment" (A) or "Often replayed moment" (B). The web app shows Most replayed, Chat (when graded) and Audio for a YouTube video, and not the empty Viewer clips grade.

With a "Most replayed" curve, the curve ranks the video even when chat arrived; chat still feeds the Chat grade, explanations, the timeline and the AI helper, and the display score weights every available family (chat 0.45, audio 0.30, Most replayed 0.45). Without a curve, a YouTube video with chat is ranked by `chat_loudness` plus the ranking rules (not the app's model, which was trained on Twitch chat and isn't measured on YouTube yet), and grades Chat and Audio; without chat it is ranked and graded on audio alone (`loudness`, with `most_replayed_missing`). Whether chat, the curve or the rules rank YouTube replays best is not measured on YouTube yet; the ranking is unchanged until it is.

## 5. Title, sentence and details agree

- The **title** (2–5 words) names a signal only when it is graded A or B, so "Loud audio & shocked chat" means Audio and Chat are both A or B. Wording that claims more needs more: "Big chat spike" and "Chat erupts" need a Chat A, and "Loud", "Big laugh" and "Loudest moment" need the loudness itself (not a detection) to grade A or B. A title never names a single viewer clip (C). A moment whose best signals are Chat or Audio Cs gets an explicitly small title ("Small chat bump", "Small loudness bump"); one where nothing rose is "Quiet stream moment".
- The **reason** is one short plain sentence about the same A and B signals ("Chat erupted in laughter while the audio got really loud, and a few viewers clipped it"). When viewer clips counted in the ranking, it names even one ("Chat picked up a little, and a viewer clipped it"). When nothing is graded higher, it falls back to the Chat and Audio Cs in mild words ("Chat picked up a little"), or to "Nothing stood out much here". It has no numbers. When the ranking rules lowered the moment, it ends with "; ranked lower: …" as before (#192).
- The **grade notes** are plain words too ("Chat was clearly busier than usual, with lots of laughing"). A D says which kind: "Chat stayed near its usual pace" (z from 0 to 1), "Chat was quieter than usual" (below 0), "Nobody chatted here" (no messages), and for audio "About as loud as usual" or "Quieter than usual for this stream".
- The numbers are in **`signal_details`**, one entry per statistic, none repeated:
  - `chat_rate`: times the usual rate and its z-score;
  - `chat_unique`: whenever unique chatters beat the message rate, since that's when they set the grade;
  - `chat_laugh` / `chat_hype` / `chat_shock`: the reaction's share of messages and the reaction z-score, whenever reactions count;
  - `chat_events`, `chat_emotes`, `chat_caps`;
  - `audio_loudness`: how far back nothing was louder, and the z-score;
  - `audio_event`: every detection from 0.5;
  - `viewer_clips`: the count, and the lift when it's known;
  - `pause_snap` and `ranking_rule`.

  The chat-rate and loudness entries appear whenever the signal was measured, even when weak. So the number behind every grade is in the details.

`signal_strength` keeps its contract meaning: the peak `chat_msg_rate_z` and `audio_rms_max_z`, with muted windows skipped, and also windows without a reading (chat gaps, audio past its end). It is a raw reading. The Chat grade can be higher than its `chat_z` suggests (reactions or unique chatters), and Audio is ungraded where its windows are silent.

## 6. Results saved before these fields

`display_score` and `grades` are optional: results saved before #303 load unchanged with both omitted, and serialize back without them.

The web app (`web/src/lib/score.ts`) shows such a result on the same scale as far as its data allows. It is an **approximation**:

- **Chat and Audio** are graded from `signal_strength`, the peak message-rate and loudness z-scores, with the thresholds and weights above.
- **Viewer clips** are graded from the count measured against the result's `n_viewer_clips_total` and `vod.duration_s`, exactly as in § 2 and § 4:
  - a VOD with no clips at all leaves them out;
  - a clip list that couldn't be fetched (`null`) leaves them out;
  - otherwise the lower of the count's points and the lift's points counts.
- **Notes** use the same plain words.
- **It can't see** unique chatters, chat reactions or audio events. Those only ever raise a Chat or Audio grade, so an old result can read lower than a fresh analysis.
- **Rounding:** `signal_strength` is stored at two decimals and the pipeline grades the unrounded peak at one. At a stored value exactly halfway (2.95, −0.05), the raw value could have rounded either way. The web rounds down, never more generously than the pipeline, so 2.95 is graded as 2.9 and −0.05 as −0.1 ("quieter than usual"). Everywhere else it agrees with the pipeline.
- **No score before `signal_strength`:** a result saved before #259 gets Viewer clips grades but no score, and the app shows no score for it rather than a made-up one.
- **Titles aren't rewritten.** An old title can still name a signal the approximate grades call C or D. Old reasons that quote numbers are rewritten as a plain sentence when the result has `signal_strength`; one saved before it keeps its reason as saved, since there is nothing to rebuild it from. Their chat reaction is taken only from the old wording about chat ("laugh reactions", "laughing chat"), never from a laugh or scream heard in the audio.

Analysing the VOD again gives the real grades.

## 7. Checking the scale

The scale was checked by re-running the explanations on the saved real results of the pilot VODs. Before, the median-to-best scaling put almost every top 10 in the 80s and 90s. Now the top 10 of a typical VOD spreads out, and moments with a C or D grade stay out of the 90s. On a big channel whose chat is busy all stream, chat grades come out lower than on a small one, and the reaction z-score lifts the moments where chat clearly laughed. On heavily clipped VODs, the Viewer clips grade spreads across the letters instead of giving most clipped moments an A. This is a sanity check on a handful of VODs, not an evaluation result; whether the thresholds should move is a question for dataset v1 ([evaluation](evaluation.md)).
