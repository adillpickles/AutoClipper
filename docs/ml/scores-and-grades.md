# Scores and Grades

| | |
|---|---|
| **Status** | Current (#303). The constants live in `autoclipper.models.explain`; this page explains them. |
| **Last updated** | 2026-11-30 |
| **Related** | [Features](features.md) · [Modeling plan](modeling-plan.md) · [API contract § 4.2](../architecture/api-contract.md#42-candidate) |

Every ranked candidate carries a **display score** (0–100) and three **grades**: Chat, Audio and Viewer clips, each a letter A–D (or none, when the signal wasn't available) with one plain line saying why. They describe how strong the moment's own signals were, on a fixed scale. They are not the ranking: the rank comes from the scorer's `score` ([API contract § 4.3](../architecture/api-contract.md#43-score-rank-and-ties)), and the display score never reorders anything.

## 1. Each signal's strength

| Signal | Strength | Over |
|---|---|---|
| Chat | The highest of three z-scores against the VOD's own windows: the message rate (`chat_msg_rate_z`), unique chatters (`chat_unique_rate_z`) and reaction messages (laugh + hype + shock messages per second, z-scored the same way). Reactions count only when one category is at least 15% of a window's messages and at least 0.1 per second, because a reaction that is usually near zero turns a few messages into a huge z-score. | The windows overlapping the candidate |
| Audio | The peak `audio_rms_max_z` over the windows with usable audio: not muted by Twitch (`audio_is_muted`) and not digitally silent (`audio_silence_frac` below 0.95, the ranking rules' silence level). A detected scream, laugh or cheer (`audio_evt_*`, opt-in) makes the audio at least a B; music doesn't count. | Same |
| Viewer clips | `n_viewer_clips`, the distinct viewer clips merged into the candidate | — |

Z-scores are rounded to one decimal before grading, the way the details show them, so "z=3.0" is always an A.

Using the highest of the three chat z-scores keeps a big channel honest both ways: its chat is busy all stream, so the message rate barely rises even for a great moment, but a wave of laughs still shows in the reaction z-score.

## 2. Points and letters

Each signal's strength becomes 0–100 points (linear between the listed values), and the letter is the band the points fall in:

| Letter | Points | Chat or audio z | Viewer clips |
|---|---|---|---|
| A | 80–100 | 3 or more (100 from z = 6) | 5 or more (100 from 10) |
| B | 60–79 | 2 to 3 | 2 to 4 |
| C | 40–59 | 1 to 2 | 1 |
| D | 0–39 | below 1 (0 at z ≤ 0) | 0 (25 points) |

Why these numbers: a z-score of 1, 2 or 3 means the moment rose 1, 2 or 3 standard deviations above the stream's usual level. Most windows of a stream sit below 1, a clear spike passes 2, and a moment the stream reacted to hard passes 3. A single viewer clip is weak evidence (C), a few clippers agree (B), and five or more is a moment people clearly wanted to share (A). Zero clips is a D, not a 0: nobody clipping a moment is weaker evidence than a quiet chat.

## 3. The display score

```text
display_score = round( Σ weight × points / Σ weight )   over the available signals
weights: chat 0.45, audio 0.30, viewer clips 0.25
```

Chat weighs most because it is the strongest single signal ([features](features.md#chat-features-features_chat)); audio is noisier (game sound is loud too); viewer clips are direct human evidence, but sparse. Rounding is half up.

So the score is roughly the "grade point average" of the letters, and the tests hold it to that (`tests/models/test_explain.py`):

- three As score at least 80;
- a C or D in any available signal keeps the score below 90;
- only Cs and Ds keep it below 60;
- the same moment scores the same whatever else is in the result: a result may have no moment above 80, and that is fine.

The score and the rank can disagree. The default scorer (`chat_loudness` with the ranking rules) ignores viewer clips, so a heavily clipped moment can score higher than one ranked above it.

## 4. A signal that isn't available

An unavailable signal has no letter (`grade: null`), its note says why, and it is **left out of the score**: the other signals' weights scale up. It is never counted as 0.

| Signal | Not available when | Note says |
|---|---|---|
| Chat | No chat replay arrived (`chat_missing`), or none of the candidate's windows has a chat value | No chat replay was available for this VOD / Chat wasn't measured here |
| Audio | No audio arrived (`audio_missing`); Twitch muted every window of the candidate; every unmuted window is digitally silent (often music muted out of the VOD, which Twitch doesn't report); or no window has a loudness value | No audio was available / Twitch muted the audio here / The audio is silent here / Audio wasn't measured here |
| Viewer clips | The VOD has no viewer clips: the clip list couldn't be fetched (`viewer_clips_missing`), or it came back empty (a VOD too new to have clips, or a channel nobody clips) | Twitch's viewer clips couldn't be fetched / Nobody has clipped this VOD yet |

**Viewer clips on a VOD too new to have any** count as *not available*, not as a D. Zero clips on the whole VOD says nothing about any one moment, and grading every moment of a fresh stream or a small channel D would punish exactly the users who need discovery most. Once the VOD has clips, a moment nobody clipped is a **D** ("Viewers clipped other moments of this stream, but not this one"): viewers watched it and clipped something else.

`explain_candidates` learns which case applies from its `n_viewer_clips_total` argument (the result's field: null when the fetch failed, 0 when there are none). Without it, a VOD counts as having clips when any of its candidates has one, and the note for the other case reads "No viewer clips were found for this VOD".

When no signal at all is available, the candidate has no `display_score` (omitted) but still all three grades with their notes.

## 5. Title, sentence and details agree

- The **title** (2–5 words) names a signal only when it is graded A or B: "Loud audio & shocked chat" means Audio and Chat are both A or B. "Big" and "erupts" wording needs an A. A moment whose best signals are Cs gets a "Small chat bump" style title, and one where nothing rose "Quiet stream moment".
- The **reason** is one short plain sentence about the same A and B signals ("Chat erupted in laughter while the audio got really loud, and a few viewers clipped it"), falling back to the Cs ("Chat picked up a little") or "Nothing stood out much here". It has no numbers. When the ranking rules lowered the moment, it ends with "; ranked lower: …" as before (#192).
- The **grade notes** are plain words too ("Chat was clearly busier than usual, with lots of laughing").
- The numbers are in **`signal_details`**, one entry per statistic, none repeated: `chat_rate` (times the usual rate and its z-score), `chat_unique` (only when it beats the message rate), `chat_laugh` / `chat_hype` / `chat_shock` (the reaction's share of messages and the reaction z-score, only when it counts), `chat_events`, `chat_emotes`, `chat_caps`, `audio_loudness` (how far back nothing was louder, and the z-score), `audio_event`, `viewer_clips`, `pause_snap` and `ranking_rule`. The chat and loudness entries appear whenever the signal was measured, even when weak, so every grade has its number behind it.

`signal_strength` keeps its contract meaning (the peak `chat_msg_rate_z` and `audio_rms_max_z`, muted windows skipped). It is a raw reading: the Chat grade can be higher than its `chat_z` suggests (reactions or unique chatters), and the Audio grade is unavailable where its windows are silent.

## 6. Results saved before these fields

`display_score` and `grades` are optional: results saved before #303 load unchanged with both omitted, and serialize back without them.

## 7. Checking the scale

The scale was checked by re-running the explanations on the saved real results of the pilot VODs. Before, the median-to-best scaling put almost every top 10 in the 80s and 90s; now the top 10 of a typical VOD spreads out, moments with a C or D grade stay out of the 90s, and on a big channel whose chat is busy all stream the chat grades come out lower than on a small one, with the reaction z-score lifting the moments where chat clearly laughed. That check is a sanity check on a handful of VODs, not an evaluation result; whether the thresholds should move is a question for dataset v1 ([evaluation](evaluation.md)).
