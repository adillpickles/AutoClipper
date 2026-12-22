# Data Model

| | |
|---|---|
| **Status** | Current. Schemas support the [labeling rules](../data/labeling.md) and [Parquet storage](../decisions/0005-local-storage-parquet-duckdb.md). |
| **Last updated** | 2026-12-07 |

These are the tables that pipeline stages exchange. Update this document with schema changes and version any change that affects existing datasets or results. Explain the rationale in the PR and make the doc updates with the implementation ([AGENTS.md § Engineering basics](../../AGENTS.md#6-engineering-basics)).

## Conventions

- **Storage:** Parquet, one file per table, or partitioned by `video_id` for large tables.
- **IDs:** Twitch IDs are **strings**, kept exactly as the API returns them.
- **VOD time:** `float64` seconds from VOD start, with column names ending `_s`.
- **Wall-clock time:** `timestamp[us, tz=UTC]`, column names ending `_at`.
- **Pseudonymized user identifiers:** `str` HMAC-SHA256 hex digests (salted, see `.env.example`), column names ending `_hash`.
- **Nullability:** every column is non-null unless marked *nullable*.

## Entity relationships

```mermaid
erDiagram
    BROADCASTER ||--o{ VOD : streams
    VOD ||--o{ CLIP : "has (via video_id)"
    VOD ||--o{ CHAT_MESSAGE : has
    VOD ||--o{ WINDOW : "sliced into"
    WINDOW ||--o| WINDOW_LABEL : "optional training annotations"
    VOD ||--o{ MOMENT : has
    MOMENT ||--|{ CLIP : "merges"
    WINDOW }o--o{ MOMENT : "overlaps"
    WINDOW ||--o{ FEATURE_ROW : "described by"
    WINDOW ||--o{ PREDICTION : "scored by"
    MOMENT ||--o{ PREDICTION : "scored by"
```

---

## `broadcasters`

| Column | Type | Notes |
|---|---|---|
| `broadcaster_id` | str | Twitch user ID |
| `login` | str | Channel login name (public) |
| `display_name` | str | |
| `broadcaster_type` | str | `partner`, `affiliate` or `""` (affects VOD retention) |
| `fetched_at` | timestamp | |

Streamer identities are public and not pseudonymized. Chatters are (see `chat_messages`).

A YouTube channel (#376) is stored the same way: `broadcaster_id` is its channel ID (`UC…`), `login` its `@handle` in lower case without the `@` (the channel ID when it has none), and `broadcaster_type` `""`.

## `vods`

Source: Helix **Get Videos**.

| Column | Type | Notes |
|---|---|---|
| `video_id` | str | Primary key |
| `broadcaster_id` | str | FK → `broadcasters` |
| `stream_id` | str, *nullable* | |
| `title` | str | |
| `created_at` | timestamp | API video creation time; not a verified live-stream clock origin |
| `duration_s` | float | Parsed from Twitch's `"3h8m33s"` format |
| `type` | str | `archive` (past broadcast), `highlight`, `upload`. We use `archive`. |
| `language` | str | |
| `view_count` | int | At fetch time |
| `muted_segments` | list<struct<offset_s: float, duration_s: float>> | Normalize the API's documented `null` (none muted) to `[]`; an absent/malformed field is a validation error, not implicitly no muting |
| `game_ids` | list<str>, *nullable* | If derivable. Clip-derived categories are analysis metadata, excluded from independent-discovery inputs. |
| `fetched_at` | timestamp | |

A YouTube video (#376, source: yt-dlp) is stored as a `vods` row too: `video_id` `yt-<YouTube ID>`, `type` `archive` (only finished videos are analyzed), `stream_id` `null`, `muted_segments` `[]`, `language` `other` and `view_count` YouTube's. Its "Most replayed" curve is saved next to it in `processed/youtube/<key>.json` (`version`, the details and `heatmap`: a list of `[start_s, end_s, value]` triples, or `null` when YouTube has none), which ingest checks before it calls YouTube again (and asks again when it saved no curve over an hour ago). Files named after a YouTube video use its case-safe path key `<key>` (`autoclipper.ingest.media.video_path_key`: `yt-`, the ID in lower case, `-` and 3 hex digits marking the upper-case characters), never the raw ID, because Windows and macOS file names ignore case: the audio (`raw/audio/<key>.<ext>`, `interim/audio/<key>.wav`), the joined video (`raw/video/<key>/full.mp4`), the curve and the analysis JSON (`artifacts/analysis/<key>.json`), the temporary raw live chat (`raw/chat/<key>.live_chat.json`, deleted after parsing) and the parsed chat (`interim/chat/<key>.parquet`). A Twitch ID is its own key.

## `clips`

Source: Helix **Get Clips**. Immutable snapshot files: one row per `clip_id` **within a snapshot**, stored under `data/processed/clips/<snapshot_id>.parquet`. Deduplicate query overlaps within that snapshot; never overwrite an earlier observation. A manifest pins snapshot ID, capture start/end in UTC, discovery ranges/horizon, coverage status and file path. Each row retains its actual `fetched_at`; a paginated capture is not an instantaneous historical snapshot. The logical observation key is `(snapshot_id, clip_id)`.

| Column | Type | Notes |
|---|---|---|
| `clip_id` | str | Unique within the selected snapshot |
| `video_id` | str, *nullable* | FK → `vods`. Normalize the API's empty string to null when no VOD link exists. |
| `broadcaster_id` | str | |
| `creator_hash` | str | Pseudonymized clip creator |
| `title` | str | Written by the clipper. May be useful as weak text signal. |
| `game_id` | str | Category at clip time |
| `language` | str | |
| `created_at` | timestamp | When the clip was made |
| `vod_offset_s` | float, *nullable* | Helix `vod_offset`, stored unchanged: where the clip **ends** ([exp-002](../../experiments/exp-002-clip-offset-check/README.md), confirmed in [exp-003](../../experiments/exp-003-clip-end-confirmation/README.md)). The clip covers `[max(vod_offset_s − duration_s, 0), vod_offset_s)`; read it only through `autoclipper.labels.moments.clip_interval` ([labeling § 2](../data/labeling.md#2-from-clips-to-moments)). **Null** happens (VOD deleted, processing delay). Such rows are excluded from labeling. |
| `duration_s` | float | Source interval length; parse the API value, do not assume a universal 60 s maximum |
| `view_count` | int | At `fetched_at`. Grows over time, so always store when it was observed. |
| `is_featured` | bool, *nullable* | |
| `fetched_at` | timestamp | |

## `chat_messages`

Source: TwitchDownloader chat replay, Twitch live chat, or a YouTube live-stream replay's chat replay (`autoclipper.ingest.youtube_chat`, yt-dlp's `live_chat` subtitle; same columns, `source` `replay`, `bits` 0). The parser returns these rows in memory; `autoclipper ingest` saves them as `data/interim/chat/<video_id>.parquet` (YouTube files use `<key>`). Author identifiers become hashes, and mentions and known names are redacted from message text at parse time. The raw replay is a temporary download deleted after a successful parse ([data sources § 2](../data/data-sources.md#2-chat-replay-twitchdownloader-unofficial), [§ 3a](../data/data-sources.md#3a-youtube-videos-yt-dlp-unofficial-376)). Keeping the pseudonymized table means chat features ([features](../ml/features.md)) can be changed and recomputed after the VOD expires. Hashes support counts such as unique chatters.

| Column | Type | Notes |
|---|---|---|
| `video_id` | str | |
| `offset_s` | float | Message time from VOD start |
| `user_hash` | str | Hashed author ID |
| `text` | str | Message text, redacted at parse time: `@` mentions become `@user` and chatter names become `user` |
| `emote_ids` | list<str> | Native Twitch emotes in the message |
| `n_emotes` | int | Including third-party emotes where detectable |
| `is_subscriber` | bool, *nullable* | From badges |
| `is_moderator` | bool, *nullable* | From badges |
| `bits` | int | 0 if none |
| `source` | str | `replay` or `live` |

## `moments`

Derived from **one pinned clips snapshot** (the viewer-clip snapshot taken at ingest, [labeling § 7](../data/labeling.md#7-view-count-maturity)) and one label-rules version in [labeling](../data/labeling.md#2-from-clips-to-moments). Record these in the dataset manifest; do not aggregate historical rows across snapshots or count them as distinct clips.

| Column | Type | Notes |
|---|---|---|
| `moment_id` | str | `{video_id}:m{index}`, `index` 0-based in `start_s` order ([labeling § 2](../data/labeling.md#2-from-clips-to-moments)) |
| `video_id` | str | |
| `start_s` | float | Earliest start among member clips |
| `end_s` | float | Latest end among member clips |
| `n_clips` | int | Number of distinct viewer clips merged |
| `total_views` | int | Sum of member clip views (at observation time) |
| `max_views` | int | |
| `first_clip_created_at` | timestamp | Lets us measure how fast viewers clipped the moment |
| `clip_ids` | list<str> | |
| `views_observed_at` | timestamp | Latest member `fetched_at` in the selected snapshot; not an assertion that all counts were observed simultaneously |
| `clip_position` | str | How clip positions were read: `end` (label rules `v1`, the default) or `start` (`v0`). One value per table; the evaluation records it and rejects a table that mixes them ([labeling § 9](../data/labeling.md#9-label-rules-versioning)) |

## `windows`

Fixed-length slices of each VOD, available **without labels or a training split**. Built with the [windowing rules](../data/labeling.md#3-windows); feature extraction consumes these signal windows.

| Column | Type | Notes |
|---|---|---|
| `window_id` | str | `{video_id}:{index}` |
| `video_id` | str | |
| `index` | int | 0-based |
| `start_s` | float | |
| `end_s` | float | |
| `is_muted` | bool | Overlaps a muted segment |

## `window_labels` (training/evaluation only)

Separate annotations keyed by `window_id`, derived from a pinned observed-clips snapshot and saved split. No annotation row means **unavailable ground truth**, not `False`. Never require this table to analyze a new VOD. In a covered weak-label dataset, `False` denotes no observed overlap, not verified absence of a highlight.

| Column | Type | Notes |
|---|---|---|
| `window_id` | str | FK → `windows`, unique in the dataset version |
| `label_pos` | bool | Window overlaps an observed moment in source-video time; labels are never chat-lag shifted |
| `label_n_clips` | int | Graded label: clips overlapping this window |
| `label_moment_id` | str, *nullable* | |
| `split` | str | `train`, `val` or `test` in the dataset version's primary split (fold 0). Splits are a leave-one-streamer-out rotation over the five pilot streamers (3 train / 1 val / 1 test per fold); the other folds read their split from the saved split file ([labeling § 8](../data/labeling.md#8-splits)) |
| `train_eligible` | bool | Positive or at least 60 s from any moment, with a mature capture. Training must also select the fold's `train` streamers; this flag applies to all roles |
| `moment_strength` | float, *nullable* | Positive moment's max views / max(channel median views, 1), within the selected snapshot; null for negatives and immature captures |
| `sample_weight` | float, *nullable* | `1 + log1p(moment_strength)` for eligible positives, 1 for eligible negatives; null for buffer/immature rows. Weight version recorded in the manifest |

These additions make the v0 sampling and default weighting explicit; see
[dataset-build decisions](../decisions/0012-labeled-dataset-build.md). Evaluation keeps
buffer annotations; it must not silently filter on `train_eligible`.

## `features_<family>`

One table per signal family (`features_chat`, `features_audio`, `features_reactions` for the app's model, optional `features_video`), keyed by `window_id`. Definitions live in [features](../ml/features.md).

| Column | Type | Notes |
|---|---|---|
| `window_id` | str | Join key |
| `<feature columns>` | float | Named `<family>_<signal>_<stat>`, e.g. `chat_msg_rate_z` |
| `feature_version` | str | Bumped when a feature's definition changes |

## `predictions` (planned)

Planned only: no code writes or reads a `predictions` table yet. Evaluation takes candidate tables directly.

| Column | Type | Notes |
|---|---|---|
| `run_id` | str | Experiment/run that produced it |
| `target_type` | str | `window` or `moment`. The scorer scores windows; a `moment` row holds the maximum window score over a viewer-clip moment's span (for the [ranking-agreement diagnostic](../ml/evaluation.md#5-ranking-agreement-with-viewer-clips-secondary)) |
| `target_id` | str | `window_id` or `moment_id` |
| `score` | float | Higher = more clip-worthy |
| `top_signals` | list<str> | Feature names that contributed most, strongest first. Always present; empty only when no signal stands out |

## `candidates` (API/CLI output, JSON)

**Defined in the [API contract § 4](api-contract.md#4-results-and-candidates) (#13).** What `autoclipper analyze` writes and what `GET /api/v1/jobs/{job_id}/result` returns: one `AnalysisResult` JSON document per analyzed VOD, with `schema_version`, `generated_at`, `vod` (ID, title, broadcaster, `duration_s`, `created_at`), `scorer` (`kind`, `name`, `run_id`), `n_viewer_clips_total`, optional `clip_count` (the resolved number of clips shown and auto-rendered, 1–20; the requested count or the automatic count for the analyzed length), `warnings` and `candidates`, plus the optional pipeline counts `n_chat_messages` (chat messages read) and `n_windows` (10 s windows scored), omitted when unknown (#188; the web app showed them on its progress screen until #264), the optional `activity` (#213): `step_s` plus the chat rate (messages per second) and loudness (dBFS) per point, downsampled from the per-window `chat_msg_rate` and `audio_rms_mean` to at most 300 points for the results timeline, with `null` for a family that didn't arrive or a point where nothing was measured, the optional `analysis_range` (#265): the `start_s` and `end_s` of the part of the VOD that was ranked, omitted for the whole VOD (`n_windows` then counts that part's windows; `n_chat_messages`, `n_viewer_clips_total` and `activity` stay whole-VOD), and the optional `#354` walkthrough fields `window_scores` (full-precision per-window rank scores, recorded rolling-mean `smoothed` series with partial edge windows, snapped peak indices, kept peak indices and candidate peak links inside the ranked span) and `viewer_moments` (merged Twitch viewer-clip moment intervals and clip counts across the whole VOD), plus the optional `display_score_is_model_rating` (true when every candidate's `display_score` is the trained model's rating within the VOD (#47); omitted otherwise) and the optional `ai_helper` record (set when the optional AI helper (#385) ran for this analysis, whether or not it worked; omitted when it was off). The contract is normative for semantics, invariants and synthetic examples; this table summarizes one candidate.

| Field | Type | Notes |
|---|---|---|
| `candidate_id` | str | Opaque; unique within one result |
| `rank` | int | 1 = best; exactly `1..N`; follows `score`, ties by earlier `start_s`, then `candidate_id` |
| `score` | float | Higher = better according to `scorer`; comparable only within one result; not a calibrated probability |
| `start_s` | float | Source-time seconds from VOD start, already aligned; export applies no chat-lag shift |
| `end_s` | float | Exclusive: `[start_s, end_s)` with `0 ≤ start_s < end_s ≤ vod.duration_s`, and inside `analysis_range` when it is present |
| `source` | str | `viewer_clips`, `discovered` or `both`: **how the candidate was generated**, not whether ground truth overlaps it |
| `n_viewer_clips` | int | Distinct viewer clip IDs merged into the candidate; 0 exactly when `source` is `discovered` |
| `top_signals` | list<str> | Feature names that contributed most, strongest first. Always present; empty only when no signal stands out. Fallback input when `reason` is absent |
| `title` | str \| null | Short human title built deterministically from aggregate signals (no raw chat text or usernames); `null` only on older `1.0` results |
| `reason` | str \| null | Plain-English one-line "why this moment" explanation from aggregate signals without changing order or score; `null` only on older `1.0` results |
| `signal_details` | list<`SignalDetail`> | Structured contributing signals (`kind`, `label`, `detail`) behind `reason` for UI tooltips/expanders; `[]` if none |
| `speech_features` | `SpeechFeatures` \| omitted | Optional Phase 2 shortlist Whisper features (#64; [features § Phase 2](../ml/features.md#phase-2-features-after-the-mvp-works)); omitted when not computed |
| `title_source` | `"llm"` \| omitted | `"llm"` when the optional title polisher (#65) reworded `title`; omitted for the deterministic title |
| `signal_strength` | `SignalStrength` \| omitted | Peak chat and audio window z-scores inside the candidate (`chat_z`, `audio_z`, each `null` when that family is missing; `audio_z` also when every window of the candidate is Twitch-muted) for the results grades (#259); on every pipeline candidate (#265), omitted only in older results |
| `display_score` | int \| omitted | 0–100 on a fixed scale from the grades' points (#303); omitted when not computed (results saved before it existed, raw pre-explanation candidates) and also when no signal could be graded |
| `grades` | `CandidateGrades` \| omitted | Chat, audio and viewer-clips grades, always all three when present (#303; `most_replayed` only on a YouTube video ranked by that curve, #376); omitted when not computed |
| `ai_summary` | str \| omitted | The optional AI helper's one-line summary (#385); shown instead of `reason` on the clip card. Omitted unless the user turned the helper on and its call worked ([API contract § 9.11](api-contract.md#911-the-ai-helper-385)) |
| `ai_nudge` | float \| omitted | The AI helper's score nudge (#385), −0.05 to 0.05 of the score's size, already in `score`, so only near-ties reorder; omitted when not nudged |

Candidate generation rules (peaks, 20–45 s default length, a shortlist of the top 50 per VOD, deduplication with viewer clips) are in [modeling plan § 3](../ml/modeling-plan.md#3-candidate-generation) (#27). An analysis keeps every ranked candidate (at most 200, `MAX_CANDIDATES`); `clip_count` (automatic 5–20 by analyzed length, or the user's 1–20) only decides how many of them the results page shows, how many are rendered automatically and the highlights default. Evaluation keeps its own fixed top-10 metrics. Jobs can also take an optional `video_path` (a local VOD file, [API contract § 3.1](api-contract.md#31-create-a-job)). The highlights video (`HighlightsVideo`), built from the top candidates and written to `artifacts/highlights/<highlights_id>.mp4`, is specified in [API contract § 7](api-contract.md#7-highlights-video).

## `catalog`

| Column | Type | Notes |
|---|---|---|
| `object_type` | str | `vod_meta`, `clips`, `chat`, `audio`, `video` (a YouTube video's whole video, #376), … A YouTube video has no `clips` row: that step doesn't apply. Its `chat` row records the live chat replay (`ok`, or `unavailable` when the video has no chat replay, asked about again once the row is over an hour old; `tool` `yt-dlp@…`). Its `vod_meta` row is `failed` with an error starting `unsupported: ` while the video is still live or upcoming, so the next analysis asks YouTube again. |
| `object_key` | str | Usually `video_id` |
| `status` | str | `ok`, `failed`, `unavailable` (e.g. VOD deleted or subscriber-only) |
| `tool` | str | e.g. `helix`, `TwitchDownloaderCLI@1.56.6`, `yt-dlp@2026.11.23` (also a YouTube video's `vod_meta`), `local-file` |
| `stage_version` | str | The ingest stage's version: `"1"`; chat rows `"2"` since #240 (downloaded with `--threads 1` and coverage-checked; a partly missing chat replay under a `"1"` row is downloaded again once, [data sources § 2](../data/data-sources.md#2-chat-replay-twitchdownloader-unofficial)) |
| `created_at` | timestamp | |
| `error` | str, *nullable* | |

## Dataset versioning

A **dataset version** (e.g. `v1`) pins: VOD IDs, immutable snapshot IDs/manifests, capture times and coverage, label/feature/preprocessing versions, retained source availability and the saved split. It's recorded in `data/splits/<dataset_version>.json` with counts. Inference runs record their inputs and stage versions without inventing a training split. Experiments always cite a dataset version; bump it when any pinned input or contract changes, never edit one in place.

`autoclipper build-dataset` saves derived tables under
`data/processed/datasets/<dataset_version>/`, with a copy of the split/lineage document
as `manifest.json`, QC as `quality.json`, and a review `README.md`. The copied
`clips.parquet` combines selected observations with an additional non-null string
`snapshot_id` column: its key is `(snapshot_id, clip_id)`, not `clip_id` alone.
This file is omitted if no captures are available. All other clip fields retain the
source schema. A consumer must select the VOD's pinned snapshot from `coverage`
before joining clip labels or evaluating; never mix repeated observations.
The split JSON includes `dataset_version`, `seed`, `primary_fold`, five `folds`
(each maps `train`/`val`/`test` to broadcaster IDs), label and weight versions,
parameters, feature versions, environment versions, per-VOD `coverage`, `inputs`
and `outputs` (`path`, SHA-256), and `quality` counts/review samples.
The manifest also records `video_ids` and `excluded_video_ids`. With `build-dataset
--vods <list>`, the list itself is a hashed input and only its VODs contribute derived
tables, captures and streamer folds. `quality.counts` records VODs, streamers,
windows, annotated windows, positives, confident negatives and moments;
`quality.chat_coverage_by_vod` records the ingest coverage check's five-minute
counts and gaps, with `partly_missing` flags. Older frozen manifests need not have
these additional reporting fields and are never rewritten to add them.
`scripts/verify_dataset.py` checks the saved manifest copies, the full Parquet
inventory and its hashes, and equality of `quality.json` with the manifest's
QC object. Any pinned capture requires a clip table, even an empty one.
The verifier checks its observation count, snapshot membership and uniqueness
of the (snapshot ID, clip ID) pair. The selected IDs must match the VOD table,
with disjoint excluded IDs and one clip coverage record per selected VOD. When
QC includes per-VOD chat coverage, it must cover the same population exactly once.
Moments must refer to selected VODs. The verifier reproduces every saved fold
from the seed and broadcaster IDs. VOD, window and label keys must be unique
and non-null. Labels cover exactly the windows with complete clip coverage and
use the broadcaster's primary (fold 0) role. Label and eligibility flags must
be boolean and non-null. Eligible rows have positive, finite weights. Other rows
have null weights.

Each feature table must have the extractor's exact ordered columns and types,
one row per window, finite feature values and its declared feature version.

Rebuild comparisons match digests to data-root-relative input paths. New builds
record a `role` on the lexicon and active VOD list so either file can move
between machines. Comparisons with the original pilot use the filenames for
external configs. The old builder also included the diagnostic VOD's discovery
JSON in lineage. The verifier discounts that legacy entry when its VOD is
excluded, its capture is outside the saved coverage and its Parquet was never
pinned. It compares configuration, coverage, folds, QC and output hashes.
Review findings may be added to the dataset README and a separate `review.json`;
they do not rewrite the immutable build-time quality report or saved split.
