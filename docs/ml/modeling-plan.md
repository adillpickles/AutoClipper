# Modeling Plan

| | |
|---|---|
| **Status** | Current. One window scorer; model progression: baselines → logistic regression → LightGBM → view ranker (in the app). Training target: independent discovery/scoring ([data sources and delivery defaults](../decisions/0011-data-sources-and-local-delivery.md)). Metrics and matching: [evaluation](evaluation.md). |
| **Last updated** | 2026-12-22 |
| **Related** | [Features](features.md) · [Evaluation](evaluation.md) · [Experiments](experiments.md) · [Scores and grades](scores-and-grades.md) · [Labeling](../data/labeling.md) |

## 0. The plan in plain English

**What the model learns.** For every 10-second window of a VOD: how likely is it that this moment is worth clipping? Training examples come from the clips viewers already made. A window that overlaps a viewer clip is a "good moment", and clips with more views than that streamer's typical clip count more. Windows more than a minute away from any clip are "not clipped" examples. Windows close to a clip are left out of training because their label is unclear.

**What it looks at.** Chat and audio signals for the window and its neighbors ([features](features.md)). Chat reacts 5–15 seconds late, so the model also sees the next few windows' chat.

**From scores to clips.** Smooth the scores, take the peaks, keep peaks at least 60 seconds apart, and turn each into a clip that starts about 20 seconds before the peak and runs 20–45 seconds by default (configurable). The best 50 make a shortlist; the analysis keeps them all and `clip_count` (automatic 5–20 by analyzed length, or the user's 1–20) decides how many become the ranked vertical clips; the same top moments in stream order make the highlights video ([API contract § 7](../architecture/api-contract.md#7-highlights-video)). Later, snap the start and end to natural pauses in speech.

**Phases (each one ships before the next starts):**

1. **Baselines:** random, biggest chat spike, loudest moment, and chat + loudness combined. No training.
2. **Logistic regression** on the Phase 1 features. Shows which signals matter.
3. **LightGBM.** Learns combinations such as "loud *and* chat laughing". Then the **view ranker** ([§ 2a](#2a-the-view-ranker-371)), which learns which moments of a stream were watched most.
4. **Polish:** pretrained laughter/scream/cheer detection (#63) and Whisper speech features for the shortlist (#64); plus deterministic plain-English explanations and short titles for every ranked moment derived from aggregate signals, with optional off-by-default LLM polish of the title only (#65). The scorer's ranking is final: explanations describe the ranked moments without reordering, dropping or rescoring them.

**Which scorer ships.** One: whichever wins the evaluation: now the view ranker. It scores every window, and the same scores rank the candidates.

**Train and test.** Leave-one-streamer-out rotation over the five pilot streamers: each fold trains on 3 streamers, validates on 1 and tests on 1, and the folds rotate so every streamer is tested once. Fold 0 is the primary split. Model and threshold choices use validation only. Windows from one streamer never end up on two sides.

## 1. What the scorer predicts

The product uses **one scorer**. It scores every 10-second window of the VOD, and candidates come from its peaks (§ 3). When the VOD has viewer clips, they can add candidates, which the same scorer ranks.

| | |
|---|---|
| Unit | Window (10 s) → candidate moment |
| Input | Chat + audio features per window and its neighbors ([features](features.md)) |
| Output | Score per window → peaks → candidates |
| Label | `label_pos` from [labeling](../data/labeling.md#4-window-labels); positive windows are weighted by moment strength (relative views, [labeling § 6](../data/labeling.md#6-normalization-across-channels)) |
| Why ML is needed | No clips exist for un-clipped time or small channels, and views are only a rough proxy for "worth posting" |

### Training target

For clips that already exist, Twitch gives us their view counts, so **predicting Twitch views of old clips from features is not useful by itself.** The target is:

- **Independent discovery/scoring.** Learn from noisy viewer clips (weighted by views relative to the channel's usual clips) using chat and audio signals, then compare with the baselines and human judgments. Clip popularity is a proxy outcome, not objective highlight quality. The same scorer ranks generated candidates.

Not in the MVP:

- **Early ranking.** Predicting later clip strength from what is known at a recorded cutoff (e.g. stream end) needs a clip snapshot taken at that cutoff. The pilot ingests each VOD once, at least 7 days after the stream ([labeling § 7](../data/labeling.md#7-view-count-maturity)), so it has no such snapshot; a scheduled collector would come with channel tracking (#37).
- **Short-form performance.** Out of scope this semester ([PRD scope](../product/prd.md#scope-at-a-glance)). It would need a separate target built from external engagement data.

## 2. Model progression

Start with the baselines and a simple trained model. Add complexity only for a measured weakness. Compare on validation; a model need not win to be a valid experiment. Delivery continues alongside research.

| Step | Model | Purpose |
|---|---|---|
| Baselines | Random, chat spike, loudness, chat + loudness ([evaluation § 2](evaluation.md#2-baselines)) | References on the same population and budget |
| Logistic regression | On standardized features | Sanity check. Coefficients show which signals matter. |
| LightGBM | Gradient-boosted trees (`LGBMClassifier`) on the same window labels and weights | Strong tabular default. Handles non-linearity and missing values. |
| View ranker | LightGBM LambdaRank on how viewed each moment was, trained on 36 streamers (§ 2a) | The app's model |
| Stretch features | Pretrained audio events and Whisper speech features on the shortlist; video features | Measured as ablations on the chosen scorer. Speech features: no clear difference ([exp-010](../../experiments/exp-010-speech-features/README.md)), so they don't change the ranking |

The app's scorer is chosen by [evaluation § 3a](evaluation.md#3a-choosing-the-apps-scorer-346-47): top-clip recall@10 on all four non-test streamers against the shipped rules, then its product checks, even if the answer is a baseline. Include genuine trained-ML work and meaningful signal ablations either way.

**The first model** (`lightgbm-v1`, #47) was untuned LightGBM averaged over 5 seeds, trained on 4 big streamers. It won validation ([exp-008](../../experiments/exp-008-lightgbm-5-seed/README.md)) but beat the rules neither on the reserved test streamer ([exp-009](../../experiments/exp-009-held-out-test/README.md), #49) nor on 10 new ones ([exp-012](../../experiments/exp-012-better-ranking/README.md)).

### 2a. The view ranker (#371)

The app's model, `view-ranker-v1`. [exp-012](../../experiments/exp-012-better-ranking/README.md) fixed its settings, how to choose and when it counts as better before scoring it, once, on 10 streamers nobody had used: 34.2% top-clip recall@10 against the rules' 25.3% (+8.8 points, 95% interval −4.0 to +21.7, better on 6 streamers, worse on 3). That beats the rules by the written test, but ten streamers is few.

- **Goal.** Each window gets a grade from 0 (nobody clipped it) to 4 (one of the stream's most-viewed moments) (`autoclipper.labels.view_grades`). LightGBM LambdaRank learns to put a stream's high grades above its other windows, instead of telling clipped from not clipped.
- **Data.** 116 VODs from 36 streamers with 20 to 5,000+ live viewers; 63 have audio.
- **Quiet chat.** Every VOD is also seen once with only 20%, 5% or 0% of its chatters, so the model learns to cope with less chat.
- **Inputs.** 81 chat, [reaction](features.md#reaction-features-features_reactions-371) and audio features. Raw rates and loudness levels are left out because they mean something else on every channel.
- **Score.** Five copies with different seeds each rank the stream's windows. The score is the average share of windows a window ranks above, 0 to 1. The #192 rules aren't applied: mixing the rules' ranking in did worse on the development streamers. [Viewer clips](#viewer-clips-in-the-score) are added afterwards, so the score can pass 1.
- **Limits.** With no chat left, and on the three mid-size test channels, the rules did better. Laughter, hype and shock come from an English word list. The app uses the rules when a VOD has no chat replay or no audio.

**Shipping it.** `scripts/build_app_model.py` trains it with the experiment's own code on all development streamers and writes a deterministic ZIP with `MODEL_CARD.md`, `build.json` and `app.json`. It refuses a dirty checkout. The app downloads that ZIP from a GitHub release, verifies a pinned SHA-256 and falls back to `chat_loudness` plus the ranking rules whenever it can't use it (`autoclipper.models.app_model`, [setup](../development/setup.md#the-apps-scorer)). Its 0–100 number is the model's rating within the VOD ([scores and grades § 3a](scores-and-grades.md#3a-with-the-trained-model-the-models-rating-within-the-stream)). The scorer is `autoclipper.models.ranker.ViewRankScorer`.

### 2b. Training runs

**Implementation:** `autoclipper train --config <yaml>` (`autoclipper.models.train`, scorers in `autoclipper.models.trained`) trains `logreg` or `lightgbm` on one saved fold and writes `artifacts/models/<run_id>/` ([experiments](experiments.md)). Choices the plan leaves open:

- **Training windows:** the fold's training streamers' `train_eligible` windows only, labeled `label_pos`, weighted by `sample_weight`. Buffer windows and immature captures are never used. The test streamer's windows are not read.
- **Class imbalance:** weights are rescaled so positives and negatives carry equal total weight (the view-based weights still order windows within a class). Metrics are PR-AUC (average precision) next to the positive rate, which is what random ranking scores; `run.json` leaves it `null` for a split with only one class.
- **Features:** every `features_chat` and `features_audio` column, or the families in `feature_families` minus `exclude_features` (the chat ablation, or dropping `chat_msg_rate_lead*` for a live experiment). The list is saved with the model and scoring requires exactly those columns.
- **Logistic regression:** L2, scikit-learn `LogisticRegression`; each feature is standardized with the training windows' mean and standard deviation (saved with the model), and a missing value counts as the mean. The standardized coefficients are in `run.json` (`feature_importance`).
- **LightGBM:** `LGBMClassifier`, defaults 200 trees, learning rate 0.05, 15 leaves, 80% row and column sampling, one thread and deterministic histograms, so a seed gives the same model. Missing values are handled natively; importances are total split gain.
- **Scores** are raw log-odds, so candidate generation treats them like the baselines' z-score sums. The config's `params` records what was used.
- **Hyperparameter search:** `scripts/tune_model.py` runs a seeded random search of at most 30 trials on one fold's validation streamer: trial 0 is the base parameters, the others draw from a recorded search space (integer or float, uniform or log scale), and the objective is validation average precision over confident windows. `scripts/evaluate_models.py` then evaluates the chosen parameters over three seeds, with `references` (other trained models, such as logistic regression or the untuned defaults) trained in the same run and compared like the baselines. [exp-006](../../experiments/exp-006-lightgbm/README.md) found that this objective did not track the top-10 metrics on dataset v1.
- **Datasets with dense highlights:** an eligible negative needs a window 60 s from any moment, so a fold with no such window can't be trained (the command says so). The synthetic pilot has one such VOD; `configs/train-synthetic.yaml` picks a fold that trains on it.

## 3. Candidate generation

Window scores → candidate moments. These rules apply to every scorer, baselines included:

1. Smooth scores over time (default: a rolling mean over 3 windows).
2. **Peak picking:** local maxima of the smoothed score.
3. **Non-max suppression:** drop peaks within `MIN_GAP_S` (default 60 s) of a higher one.
4. **Boundaries:** predictions trained against source-time labels already locate the source event. Start `PRE_S = 20` s before the peak window's start; end `POST_S = 10` s after the last consecutive window whose smoothed score stays at or above half the peak's. Then clamp the length to `[MIN_LEN_S, MAX_LEN_S] = [20, 45]` s (keeping the peak inside) and to VOD bounds. A raw chat-time heuristic converts its peak to source time once before this step; export never shifts it again. The user's **clip length** (#265; `autoclipper analyze --clip-length`, `candidate_params_for`) picks `[MIN_LEN_S, MAX_LEN_S]`: `auto` [20, 45] (the default above), `short` [15, 30], `medium` [30, 60], `long` [60, 90]; `MAX_LEN_S` never exceeds the export maximum (90 s). `PRE_S` and `POST_S` stay as they are, so a clip lengthened to its minimum grows after the peak.
5. **Shortlist and clip count:** keep the top `SHORTLIST_K = 50` candidates per VOD by score (ties by earlier start) as the shortlist. The analysis keeps the whole ranked list (at most `MAX_CANDIDATES = 200`); `clip_count` (automatic `clamp(floor(2 + 6*sqrt(hours) + 0.5), 5, 20)` for the analyzed length, or the user's chosen 1–20) decides how many the results page shows and the app renders as vertical clips, and the same top moments in stream order make the highlights video. **Evaluation is independent of the app's clip count:** `autoclipper.eval.metrics.TOP_K = 10`, the harness and every `scripts/evaluate_*.py` still score the top 10 of the shortlist. The stretch Whisper features (#64) work on the shortlist; explanations and titles (#65) describe the ranked candidates using aggregate signals without altering their order or scores.
6. **Viewer clips (product only):** a viewer-clip moment overlapping a discovered candidate marks it `source = both`; other moments become `viewer_clips` candidates, scored by the scorer's maximum window score over their span and cut to the same length rules around their highest-scoring window, starting no later than that window does. In the app's default ranking, clips also raise the score itself ([below](#viewer-clips-in-the-score)). For independent-discovery evaluation, hide clip metadata through scoring, boundary generation and selection; join ground truth only afterward.

All of these values are config parameters tuned on validation and recorded in each experiment's config.

The four [named validation baselines](evaluation.md#2-baselines) score the
saved feature rows in their original VOD windows. Their candidate intervals use
the padding in step 4 without an additional chat offset.

**Ranking rules (the app's default ranking only, #192).** Busy chat isn't always a moment: the stream's start ("hi", "LATE") and end ("bye"), stretches of silent audio (music muted out of the VOD; Helix reports no muted segments), greeting/farewell waves and answer spam in chat-guessing games. Before step 1, `autoclipper.models.ranking_rules.apply_ranking_rules` **down-weights** (never drops) such windows: each matching rule multiplies the window's height above the VOD's median score by its factor, so a window at or below the median is unchanged and rules compound (0.5 × 0.5 = 0.25). The thresholds and factors are in [`configs/ranking.yaml`](../../configs/ranking.yaml) (`autoclipper analyze --ranking-rules`, `autoclipper serve --ranking-rules`; without the option the commands read that file, or use the built-in `RankingRules()` defaults, which equal it, when run where it isn't):

| Flag | A window matches when | Default |
|---|---|---|
| `stream_start` / `stream_end` | it starts in the first `intro_s` / ends in the last `outro_s` seconds (skipped for VODs no longer than both together) | 180 s each, factor 0.5 |
| `range_start` / `range_end` | only part of the VOD is analyzed (#265) and the window is in that part's first `intro_s` / last `outro_s` seconds but not the stream's (skipped for parts no longer than both together) | as above, `edge_factor` |
| `silent_audio` | `audio_silence_frac ≥ silence_frac_min`, and Twitch doesn't report the window muted (a reported mute keeps the baselines' "audio missing" rule) | 0.95, factor 0.5 |
| `greetings` | it is in the first `intro_s` / last `outro_s` seconds (of the stream or the analyzed part) and `(chat_greeting_rate + chat_farewell_rate) / chat_msg_rate ≥ participation_frac_min` (whole-message greetings and farewells; a mid-stream "BYE BYE" kill wave or outraged "HEY" is never flagged) | 0.25, factor 0.5 |
| `answer_spam` | `chat_answer_frac ≥ answer_frac_min` in a window busy for its VOD: at least `answer_min_msgs` messages, `answer_min_msg_rate` msg/s and the VOD's `answer_rate_quantile` chat rate | 0.7, 40 messages, 2 msg/s, p90; **off by default** (factor 1.0): small channels' reactive chat is answer-shaped too, so it is enabled only after tuning on #40 |

**Part of a VOD** (#265; `autoclipper analyze --range START-END`, `analyze_vod(range_start_s=…, range_end_s=…)`). The user may skip a late start or an outro. Ingest and the features stay whole-VOD (cached; the z-scores and the timeline's `activity` describe the whole stream); only the windows lying inside the range are scored, ranked and turned into candidates, which `generate_candidates(bounds_s=…)` and pause snapping keep inside it. Viewer-clip moments that don't overlap the range are dropped, and so are muted segments, silent audio and chat gaps (`chat_partly_missing`) outside it from the warnings. The range's edges count as edges: someone who skips a late start marks where the stream really begins, so the part's first and last 3 minutes are its intro and outro (`range_start`, `range_end`), and greeting waves there count too. Each side is lowered once, so a window near both the stream's and the range's start is only `stream_start`, and a window in both the first and the last 3 minutes of a range barely over 6 minutes long is lowered once, by its start side; the separate flags keep a reason from calling a moment an hour in "near the start of the stream". The rules' statistics are the range's: the median a window's height is measured from, candidate generation's median and the `answer_spam` p90 chat rate are computed over the ranked windows. The result records the range as `analysis_range`. A range covering the whole VOD is the whole VOD and gives exactly today's result.

The rules apply to `chat_loudness` when it is the chosen default (`autoclipper analyze`, the API), including when it degrades to `chat_spike` or `loudness`, and so to the app's fallback when its trained model can't be used (#47); the app's model ranks without them (its bundle's `app.json` says `ranking_rules: false`, from exp-008), and a named `--scorer` and a trained `--model` rank unchanged, and the evaluation baselines of [evaluation § 2](evaluation.md#2-baselines) stay the plain sums. A rule with factor 1.0 changes and reports nothing. A candidate whose score a rule lowered keeps the flags in its explanation ("…; ranked lower: near the start of the stream, the VOD's audio is silent here" and a `ranking_rule` signal detail), and a VOD with at least `silent_warning_min_s` (60 s) of silent audio carries the `audio_partly_silent` warning. The defaults are first guesses from one VOD (2941757172), chosen so that its stream-intro moment at 0:40 (chat greetings over digital silence) no longer reaches the top 10; that single-VOD check is a sanity check, not a result (before/after list in PR #215). **Measured in [exp-007](../../experiments/exp-007-all-streamers/README.md):** on the four non-test streamers of dataset v1 the rules add 1.2 points of top-clip recall@10 over plain `chat_loudness` and lower no VOD. The defaults are still untuned; tune them on validation only.

### Viewer clips in the score

When a Twitch VOD already has viewer clips, the app's default ranking counts them ([exp-012](../../experiments/exp-012-better-ranking/README.md)). After the scorer and the ranking rules, and before step 1, `autoclipper.models.clip_boost.apply_clip_boost` raises the windows a clip covers:

```text
people = different viewers whose clips cover the window
signal = people / (people + 5)  ×  log(1 + people) / log(1 + the VOD's highest people)
score  = score + 2 × spread × signal
```

- **Few clips count for little.** `n / (n + 5)` people gives one clipper a sixth of the way to full trust, however quiet the stream is.
- **On a heavily clipped stream only the standouts rise**, because each window is compared with the VOD's most clipped one.
- **Nothing is lowered.** A window nobody clipped keeps its score, so new moments still rank, and a VOD without clips ranks exactly as before.
- **Views don't count.** Mixing in how often the clips were watched made the ranking worse than counting people.
- **The scale is the scorer's own.** `spread` is the distance from the VOD's 90th-percentile window score to its highest one. The same strength moves `chat_loudness` more than the model: one viewer's clip can put an ordinary moment in the rules' top 10, while a moment the model rates low stays out of its top 10 however many people clipped it.

It doesn't run for YouTube videos (they have no viewer clips), for a scorer named with `--scorer` or `--model`, or in the evaluation baselines. The result saves what each window got as `window_scores.clip_points`, and "How it works" shows it.

**Implementation:** `autoclipper.models.candidates.generate_candidates(scores, duration_s=..., features=..., moments=..., params=CandidateParams(...))` returns contract `Candidate`s (`autoclipper.analysis`, the `AnalysisResult` models with the § 4.5 invariants). Choices the rules leave open:

- Each smoothed peak moves to the highest raw score within the smoothing span; a candidate's score is that window's raw score, and non-max suppression uses the same score. A plateau is a peak only if it's higher than both neighbouring runs, so a step on the way up isn't one.
- "Half the peak" is measured from the VOD's median smoothed score, because scores can be negative (sums of z-scores).
- A candidate cut short by the VOD's start or end is moved inside it, keeping its length where possible.
- Viewer-clip moments are matched against every surviving peak, not just the top 50, so a clipped peak just outside the shortlist comes back as `both` rather than `viewer_clips`. Clip-backed candidates are added after the top-50 shortlist, up to the contract's 200. A moment overlapping several discovered candidates marks each `both`; moments never merge into each other. A moment that overlaps no scored window can't become a candidate of its own and is dropped: with a warning when the whole VOD is analyzed, at info with a range, where a moment reaching into the range by less than a window is routine. Such a moment still marks a candidate it overlaps `both`.
- `top_signals` lists up to 3 standardized features (`chat_msg_rate_z`, `chat_unique_rate_z`, `chat_msg_rate_rz`, `chat_msg_rate_lead1/2`, `audio_rms_max_z`, `audio_rms_rz`) whose maximum over the candidate's windows is at least 1.0, strongest first.
- `signal_strength` (#265, attached by `explain_candidates` with the explanations) holds the candidate's peak `chat_msg_rate_z` and `audio_rms_max_z` (Twitch-muted windows skipped), rounded to 2 decimals, `null` for a family that didn't arrive (and `audio_z` when every window of the candidate is Twitch-muted). Each family's own peak is used rather than the score's peak window, because chat lags the moment and the two families rarely peak in the same 10 s window.
- `grades` and `display_score` (#303, also from `explain_candidates`) grade Chat, Audio and Viewer clips A–D from fixed thresholds on each signal's own strength and average the grades' points into a 0–100 score on a fixed scale ([scores and grades](scores-and-grades.md)). They describe the moment's signals and never change its rank.

## 4. Training practices

- **Splits:** leave-one-streamer-out rotation (3 train / 1 validation / 1 test per fold, fold 0 primary), saved to disk ([labeling § 8](../data/labeling.md#8-splits)). Model and threshold choices use validation only; never tune on test.
- **Class imbalance:** positives are rare among windows. Use class weights or focal loss, and evaluate with PR-AUC and ranking metrics, never accuracy.
- **Hyperparameter search:** small and budgeted (e.g. ≤ 30 trials, Optuna or random search) on validation. Record the search space in the run config.
- **Seeds:** every run takes a seed. Where training is stochastic, report mean ± std over ≥ 3 seeds.
- **Feature leakage checklist:**
  - Independent-discovery inputs exclude clip metadata and clip-derived context (counts, titles, views, clip-inferred categories); apply the versioned chat clip-announcement filter in [features](features.md).
  - Fit cross-dataset preprocessing on train only. Unsupervised normalization within the current full input VOD is allowed for offline inference; see [features § Normalization](features.md#normalization).
  - No information from after the prediction time in "live" experiments.
- **Explainability:** every window prediction and candidate carries `top_signals`, the features that contributed most ([data model § predictions](../architecture/data-model.md#predictions-planned)), and `autoclipper.models.explain.explain_candidates` (#65, #303) attaches a deterministic `title`, one-sentence `reason`, structured `signal_details`, Chat / Audio / Viewer clips `grades` and a `display_score` built strictly from aggregate signals (chat rate/reaction categories, audio loudness lookback, viewer clips, optional audio events and pause-snapped speech boundaries — never raw chat text or usernames) without changing candidate order or scores. Permutation importance or SHAP help with analysis. Avoid presenting an explanation as proof of quality.

## 5. Ablations we plan to report

Each one answers a question a judge or reviewer would ask:

1. **Chat only vs. audio only vs. chat + audio.** Which signal matters?
2. **+ lead (look-ahead) chat features vs. without.** How much does chat lag matter? This also measures the cost of live mode.
3. **+ video features (stretch).** "Does video add anything beyond chat and audio?" This is a legitimate result whichever way it goes.
4. **Seen vs. unseen channels.** How well does the model generalize to new streamers?
5. **Large vs. small channels.** Does it work where clips are scarce?

## 6. Related work (for orientation)

- Chat-based highlight detection in live-streamed esports (e.g. Fu et al., *Video Highlight Prediction Using Audience Chat Reactions*, EMNLP 2017) found that audience chat reactions alone are strongly predictive of highlights. That supports chat-first.
- Commercial auto-clippers show there's demand. Our differentiation is learning from viewer clips and transparent evaluation.

> Any claim in project materials comparing AutoClipper to these tools must be backed by our own evaluation, not assumed.
