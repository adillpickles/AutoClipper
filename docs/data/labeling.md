# Labeling: From Viewer Clips to Training Labels

| | |
|---|---|
| **Status** | Adopted. Current rules: `v1` (viewer-clip positions read as clip ends, #126); `v0` stays buildable for comparison (§ 9). Tune the numbers (window size, lag, buffers) from the pilot data and bump the version when they change. |
| **Last updated** | 2026-12-06 |

Viewer clips are **noisy, incomplete positive labels**: a clip says viewers cared about a stretch of the VOD; no clip doesn't mean nobody would. These rules turn clips into training and evaluation labels. Analyzing a new VOD never needs them.

---

## 1. What a viewer clip tells us (and what it doesn't)

| A clip **does** tell us | A clip **doesn't** tell us |
|---|---|
| At least one viewer found this stretch worth saving | That un-clipped time is boring (small audiences clip less) |
| Roughly where in the VOD it happened (`vod_offset`) | Exactly where the *moment* is inside the clip |
| How many people watched the clip on Twitch (`view_count`) | How it would perform as a standalone short on TikTok/Reels |
| When it was made (`created_at`) | Whether the clip was cut well |

Known biases to design around:

- **Clip-start bias.** Clips are created *after* something happens, from a buffer of recent stream. By default the clip covers the seconds leading up to the click, so the payoff is often in the **later** part of the clip. ⚠️ Verify this empirically: plot chat-rate peaks relative to clip start and end across many clips. *Pilot result (#36): confirmed once clip positions are corrected. Helix `vod_offset` is the clip's end, not its start ([exp-002](../../experiments/exp-002-clip-offset-check/README.md)); read as the start, the payoff seems to come before the clip. Label rules `v1` read it as the end (§ 2). See § 5.*
- **Duplicate clips.** Big moments get clipped many times with slightly different boundaries. That's a strength signal, but it's also duplication that must be merged.
- **Popularity bias.** Bigger channels produce more clips and views. Normalize per broadcaster.
- **Positive-unlabeled (PU) data.** Absence of a clip ≠ negative, especially in small streams.
- **View-count maturity.** Views keep growing for days, so compare clips at a consistent age.

## 2. From clips to moments

**Moment merging** clusters a VOD's clips into distinct moments:

1. Drop clips with null `vod_offset_s` or null `video_id` (count and log them).
2. Represent each clip as the interval `[max(vod_offset_s − duration_s, 0), vod_offset_s)`: Helix's `vod_offset` is where a clip **ends** ([exp-002](../../experiments/exp-002-clip-offset-check/README.md), [exp-003](../../experiments/exp-003-clip-end-confirmation/README.md)). A clip that would start before the VOD is cut at 0. A clip whose interval is empty (`vod_offset_s = 0`) is dropped and counted; a negative `vod_offset_s` is an error. Label rules `v0` read the position as the start, `[vod_offset_s, vod_offset_s + duration_s)` (§ 9).
3. Sort by start. Merge clips whose intervals **overlap or are within `GAP_S` seconds** of the current cluster.
4. **Long groups stay whole.** A long chain of overlapping clips is one moment for labeling. Clip length is handled separately: candidates are 20–45 s by default ([modeling plan § 3](../ml/modeling-plan.md#3-candidate-generation)) and exports can be trimmed up to 90 s.
5. A moment's interval spans the earliest member start through the latest member end, including gaps up to `GAP_S`. Aggregate stats are defined in [data model § moments](../architecture/data-model.md#moments).

| Parameter | Value | Rationale |
|---|---|---|
| `GAP_S` | 5 s | Clips of the same moment usually overlap heavily |
| Candidate length | 20–45 s default, configurable | Set at candidate generation; doesn't cap or split label moments |
| Export maximum | 90 s, configurable | Limits user trims; doesn't cap or split label moments |

`n_clips` counts **distinct clip IDs**, not distinct creators. A moment's strength comes from its clips' relative views (§ 6). Build moments from one pinned snapshot (the clip snapshot taken at ingest, § 7), never a mixture of observations.

Clip positions become intervals in one place, `autoclipper.labels.moments.clip_interval`, with a `ClipPositionRule` (`CLIP_END`, the default, or `CLIP_START` for `v0`). Moments, window labels, candidate generation, the evaluation match and the pilot report all read clips through it; the rule's name is stored in each moment's `clip_position`. Implemented in `autoclipper.labels.moments.merge_clips_into_moments` (`clip_ids` in start order, then end, then ID; a clip listed twice with the same position counts once). Use half-open intervals `[start_s, end_s)` for overlap; touching edges alone don't overlap (but they are within `GAP_S`, so they merge). `moment_id` is `{video_id}:m{index}`, with `index` 0-based in `start_s` order; merged moments never overlap, so starts are unique within a VOD. Synthetic tests cover gaps, touching edges, chains and ties.

## 3. Windows

- The VOD is cut into fixed windows of `WINDOW_S` seconds with stride `STRIDE_S`.
- Default: `WINDOW_S = 10`, `STRIDE_S = 10` (non-overlapping). Overlapping windows are an experiment, not the default.
- The last partial window is dropped if shorter than `WINDOW_S / 2`.
- Windows overlapping a **muted segment** are flagged `is_muted` (audio features unreliable) and kept, not dropped.
- Implemented in `autoclipper.labels.windows` (`make_windows` for one VOD, `windows_for_vods` for a `vods` table). A window ends at the VOD's end if cut short there.

## 4. Window labels

| Label | Definition |
|---|---|
| `label_pos` | `True` if the window overlaps any moment interval |
| `label_n_clips` | Number of clips whose interval (§ 2) overlaps the window |
| `label_moment_id` | The overlapping moment with the most clips; ties go to the earlier `start_s` |

Positive windows are weighted in training by the strength of their `label_moment_id` moment (§ 6).

**Confident negatives:** train on observed positives and negatives **at least `NEG_BUFFER_S` (60 s) from any moment**. "Confident" is shorthand for this sampling rule, not verified absence of highlights. Buffer windows outside moments are excluded from training but kept in the window-level evaluation population. See [evaluation](../ml/evaluation.md#4-window-level-diagnostics); do not apply this training filter to evaluation silently.

Missing clip collection/ground truth is not `label_pos=False`. New-VOD inference uses unlabeled windows; annotated weak-label datasets require a pinned snapshot and coverage record ([data model](../architecture/data-model.md#windows)).

`autoclipper.labels.annotations.label_windows` keeps every covered window, including the
buffer, in `window_labels`. `train_eligible` means it may be used for training **when its
fold role is `train`**; it does not grant permission to train on validation/test rows.
The distance is the shortest interval-to-interval gap, with exactly 60 s eligible.
Moment overlap includes any small gap retained during merging, so a positive can have
`label_n_clips = 0`. Choose the moment with most member clips, then earliest start.

The initial weight configuration is `one-plus-log1p-relviews-v1`: positive weight
`1 + log1p(moment_strength)`, confident-negative weight 1. `moment_strength` is
`max_views / max(channel_median_views, 1)`. The denominator floor handles all-zero
view counts; the added 1 keeps zero-view positives useful. The median includes
unplaced clips of that broadcaster in the **same selected snapshot**, never other
channels or historical captures. For ingest's per-VOD snapshots this is a per-capture
baseline; the combined synthetic snapshot includes all of its channel's clips.
Buffer rows have null `sample_weight`. Immature captures retain binary annotations
but have null strengths/weights and no training-eligible rows. This weighting fills
in the previously configurable v0 default and is the same in `v1`, which changes only
where clips are (§ 2).

## 4a. View grades (#371)

A second, graded label for the opt-in [view ranker](../ml/modeling-plan.md#2a-view-ranker-371). It is computed at training time from the pinned clip snapshot and is not a column of `window_labels`, so dataset `v1` is unchanged.

1. Rank a VOD's clips by `view_count`, most viewed first; ties go to the smaller `clip_id`. A clip listed twice counts once, with its higher view count. Clips without a position keep their rank.
2. A window's grade comes from the best-ranked clip whose **own** interval (§ 2, not the merged moment) overlaps it:

| Grade | Best overlapping clip |
|---|---|
| 4 | One of the VOD's 3 most-viewed clips |
| 3 | 4th or 5th |
| 2 | 6th to 20th |
| 1 | Any other clip |
| 0 | No clip |

Why the clip's own interval: a moment merges every overlapping clip and can run for minutes, so grading the whole moment would mark windows far from what viewers watched. Why ranks within the VOD: views differ by orders of magnitude between channels, and the model ranks one VOD's windows against each other. Implemented in `autoclipper.labels.view_grades.view_grades` (version `view-grades-v1`, recorded in a run's `run.json`).

## 5. Chat lag

Chat reacts **after** the event: viewers see the stream with a delay, then type. Expect a lag of several seconds up to roughly 15 s. ⚠️ Estimate it from data by cross-correlating chat rate with moment starts.

- **Features handle lag, labels don't.** Labels stay in true VOD time (where the clip is). Chat features for window *t* include **lead** features from windows *t+1…t+k* (see [features](../ml/features.md)). For offline VOD analysis it's legitimate to look slightly ahead in chat.
- **Live mode** (future work, not this semester) can't look ahead, so it must use only past chat. Keep lead features in a separate, clearly named group so they can be dropped.
- **Source-time output:** viewer-clip boundaries and model predictions against these labels are already in VOD time. A heuristic locating a peak in chat time converts it once before creating candidates. **Export applies no chat-lag shift**; context padding and manual trimming are separate operations ([architecture § export](../architecture/overview.md#46-export)).

> **Pilot measurement (#36, [exp-001](../../experiments/exp-001-chat-lag-alignment/README.md), [exp-002](../../experiments/exp-002-clip-offset-check/README.md)).** On the 25 pilot VODs, chat peaks **12 s (95 % CI 3–16 s)** after the streamer's loudest moments and stays above half its peak from −1 to +24 s. Matching 50 top clips' own audio against their VODs shows that **Helix `vod_offset` is the clip's end** (true end = `vod_offset` + 0.7 s, IQR 1.1 s), not its start, and a check on 50 new clips, top and low-view, with criteria committed locally before the run, passed ([exp-003](../../experiments/exp-003-clip-end-confirmation/README.md): median error 0.685 s, 80 % within 2 s). Read as the start, as `v0` does, every clip interval sits one clip length after its content.
>
> **What changed** (details in [pilot report § 16](pilot-report.md#16-exploration-findings-36)):
>
> 1. `WINDOW_S = 10` and the chat lead features `lead{1..3}` (30 s) stay; they cover the measured delay and spread.
> 2. **Adopted in `v1` (#126):** a clip's interval is `[vod_offset_s − duration_s, vod_offset_s)` (§ 2; the 0.7 s residual is below the window size). Comparing it with `v0` on dataset v1 is tracked in #40.
> 3. **Adopted (#126):** the same reading is used wherever viewer-clip positions are: moments for candidates, the ±15 s evaluation match and viewer-clip exports. The #36 study code keeps reading reported positions as starts, as the record of the measurement.

## 6. Normalization across channels

Raw view counts and chat rates differ by orders of magnitude between channels:

- **Views:** a clip's relative views are `rel_views = view_count / median(view_count)` over the channel's own clips in the same snapshot. A moment's strength is the `rel_views` of its most-viewed clip (`max_views` / channel median). Each channel is normalized by its own clips, so this works for held-out streamers too. Strength weights positive windows in training (the exact weighting, e.g. `log1p`, is an experiment config value) and sets graded relevance for NDCG@10 ([evaluation](../ml/evaluation.md)). It's a label quantity only, never an inference feature.
- **Chat/audio features:** z-scored against the same VOD's own distribution, or a rolling baseline (see [features](../ml/features.md)).
- Fit cross-dataset scalers/imputation and other learned preprocessing on training data only. Offline, unsupervised statistics from the current input VOD are available at inference and may normalize that VOD's signals. Never pool held-out VODs to fit preprocessing or use held-out labels to tune it.

## 7. View-count maturity

Clip views keep growing for days after a stream. To compare like with like:

- Pilot VODs are picked to be **at least 7 days old** (from the VOD's `created_at`) when they are ingested. The viewer-clip snapshot is taken once, at ingest (`autoclipper ingest`, #34/#35), and its capture time is recorded along with each clip's `created_at`. This fixes a minimum VOD age, not clip age: later-created clips have had less exposure.
- A VOD younger than 7 days at capture, or one whose snapshot is missing, is flagged in the manifest and left out of view-weighted labels and metrics. Never silently substitute another snapshot.
- Relative views (§ 6) compare a clip only with the channel's own clips in the same snapshot.

## 8. Splits

Adjacent windows are highly correlated, so **random window-level splits leak**. Rules:

1. **Leave one streamer out.** Each fold uses the five pilot streamers as 3 for training, 1 for validation and 1 for test. Test streamers are never seen in training. This measures generalization to new streamers, which is what the product needs.
2. **Rotate:** five folds, so every pilot streamer is the test streamer once. Fold 0 is the dataset version's primary split; the other folds are saved alongside it.
3. **Model and threshold choices use validation only.**
4. **Secondary temporal check:** within training channels, hold out each channel's most recent VODs.
5. Splits are generated once per dataset version with a fixed seed, saved to `data/splits/<dataset_version>.json`, and **never regenerated silently**.

**The test streamer's data is touched only for final reported numbers.** Day-to-day iteration uses validation.

Implementation: sort broadcaster IDs, shuffle with `random.Random(seed)`, and let
fold i test streamer i and validate on streamer i+1 (wrapping). The other three train.
Exactly five distinct streamers with VODs are required. A new version is refused if
either its output directory or saved split already exists; there is no overwrite flag.
Read the saved folds to select alternate roles; `window_labels.split` is fold 0 only.
The secondary temporal check is an experiment-level holdout within the training
channels, not an additional assignment in these primary folds.

## 9. Label rules versioning

All parameters above are bundled as `label_rules_version` (currently `v1`). When a change affects labels or existing results, increment the label and dataset versions and update this document with the implementation. Explain the change in the PR so earlier runs remain reproducible.

| Version | Clip interval | Change |
|---|---|---|
| `v0` | `[vod_offset_s, vod_offset_s + duration_s)` | The starting rules |
| `v1` (default) | `[max(vod_offset_s − duration_s, 0), vod_offset_s)` | Helix reports clip ends (#126); everything else as `v0` |

`build-dataset --label-rules-version v0` still builds `v0` for comparison. The version is recorded in the dataset's `manifest.json`, `quality.json` and split file, in the moments' `clip_position` column, and in every evaluation report.

## 10. Quality checks (run on every dataset build)

- The label rules version and clip reading used (`label_rules_version`, `clip_position`)
- % of clips dropped for null `vod_offset_s` (alert if > 20%), and clips dropped for an empty interval
- Moments per VOD-hour, per channel (look for outliers)
- Distribution of moment lengths, including long connected groups
- Chat coverage: % of windows with ≥ 1 message
- Per-VOD five-minute chat coverage and suspect gaps from the ingest coverage check
- Positive rate per split (should be similar across splits)
- Manual spot-check: watch 10 random positives and 10 random confident negatives per dataset version, and record the findings in the dataset's README.

## 11. Building a dataset

From the repo root, after ingesting five streamers:

```bash
uv run autoclipper build-dataset --vods configs/pilot_vods.txt --dataset-version v1 --seed 42
# Optional: --data-dir <root> --lexicon configs/lexicon.yaml
# --label-rules-version v0 builds the old clip-start reading for comparison (default v1).
# If a VOD has several captures, select one with repeated --snapshot <snapshot_id>.
```

The command reads `processed/vods.parquet`, clip capture Parquets with adjacent JSON
manifests, `interim/chat/<video_id>.parquet` and `interim/audio/<video_id>.wav`.
`--vods` pins and hashes the active list before building windows or folds. It accepts
one Twitch VOD link or ID per line, blank lines and `#` comments; empty lists,
duplicates, invalid entries and IDs absent from metadata fail before publication.
Unlisted VODs (including diagnostic VODs and other VODs of the same streamer) are
excluded from the derived tables. Their automatically discovered captures are
read only to identify their VOD and omitted from the frozen input hashes.
Explicitly selecting an unlisted VOD's snapshot is an error. A combined
capture retains only the selected VODs' clips and unplaced clips of their streamers.
Without `--vods`, every metadata VOD is included, for existing synthetic workflows.
Never use that default on the shared pilot directory, which includes a sixth,
diagnostic streamer. The manifest lists selected and excluded VOD IDs explicitly.

Each per-VOD capture must contain only clips with its VOD ID. If the capture
declares `n_clips`, it must match the source table before filtering.
All selected VODs need chat and normalized audio. For a positive reported VOD
duration, the WAV duration must match within one second (Helix reports whole
seconds). A zero-duration VOD has no duration reference and produces no windows. A missing
clip manifest or `complete=false` capture leaves that VOD unlabeled (features/windows
are still saved). A complete empty snapshot supplies observed-negative labels.
Multiple captures for one VOD fail unless explicitly selected. Capture age is
computed from its start and VOD creation time; no alternative snapshot is substituted.

The builder writes `processed/datasets/<version>/` with `vods`, `windows`, `moments`,
`window_labels`, `features_chat`, `features_audio` and the selected `clips` observations
as Parquet. It also writes `quality.json`, `manifest.json` and a `README.md` for manual
review. `splits/<version>.json` pins folds, parameters, coverage/maturity, source hashes,
feature/weight versions and output hashes. Inputs are rechecked before publication;
changed inputs abort the build. Outputs are staged, with the split file published last.
Use one writer per data root, as with collection.

Every quality check above is printed as JSON. Chat coverage uses eligible messages
after the feature extractor's clip-link filter. The report includes all five folds'
positive rates, table/class counts, null-offset counts and the >20% alert, moment
lengths and channel densities, plus seeded review samples (up to ten of each class).
`chat_coverage_by_vod` checks raw message offsets in five-minute stretches and
records gaps with busy chat at their edges (`partly_missing`); this complements the
filtered, ten-second-window chat coverage above. These are reported quality checks,
not an automatic repair or deletion of frozen inputs. Explain any flags in the
dataset README before using the version in an experiment. Manual review starts
as **pending**, with findings to be recorded by the reviewer; generation is not a
substitute for watching the samples.

A VOD with a reported duration of zero contributes zero windows. Its chat coverage
entry records that duration, `partly_missing: null` and the reason. Other VODs in
the build retain their measured coverage.

For an offline smoke test with five fake streamers (the normal generator has only two):

```bash
uv run autoclipper synth --pilot --seed 1 --no-video
uv run autoclipper build-dataset --data-dir data/synthetic/pilot-seed-1 --dataset-version smoke-v1 --seed 42
```

The synthetic generator manifest pins its single combined capture and explicitly
covers the generated no-clips VOD. No real data is fetched. Real dataset assembly
and review are recorded in the [dataset v1 report](dataset-v1.md) (#40).
