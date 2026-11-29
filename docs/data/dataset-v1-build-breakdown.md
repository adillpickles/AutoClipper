# Dataset v1: changes, findings and build breakdown

- **Build date:** 2026-11-28
- **Issue:** #40 — Build dataset v1 from the pilot VODs
- **Branch:** `feat/40-dataset-v1`
- **State:** original build verified locally. The [audit and fixes](dataset-v1-audit.md) record subsequent verification and outstanding acceptance checks.

This document explains the implementation, the real-data findings and the steps
that produced `v1`. The shorter [v1 build report](dataset-v1.md) records the
aggregate counts, quality exceptions and reproduction commands.

## 1. What v1 contains

`v1` freezes the tables that the baseline and trained-model experiments will use:
VOD metadata, source-time windows, viewer-clip moments, window labels, chat/audio
features and saved streamer splits.

The inputs came from the existing private `pilot-v1-2026-11-06` collection. That is
the source collection's name; `v1` is the derived dataset built from it. The
collection was reused without refreshing its clip counts or views.

The resulting dataset has:

- 25 active VODs from 5 streamers, covering 103.44 VOD-hours.
- 25 complete, mature clip snapshots and 12,777 clip observations.
- 37,240 windows, all annotated and each represented in both feature tables.
- 19,514 positives, 7,119 confident negatives and 10,607 buffer windows.
- 2,255 merged viewer-clip moments.
- 25 chat features and 14 audio features per window.
- Five saved streamer folds, with fold 0 designated as primary.

Real-data baseline evaluation and model training remain #41–#43.

## 2. What changed in the repository

### Explicit selection of the active pilot

The shared source directory also contains a diagnostic VOD from a sixth streamer.
The previous builder read every metadata VOD, while its fold generator requires
exactly five streamers. Selecting the active pilot before building folds was
therefore necessary.

[`build-dataset --vods`](../../src/autoclipper/cli.py) now accepts a text file with
one Twitch VOD link or ID per line. The
[dataset builder](../../src/autoclipper/labels/dataset.py):

- Hashes the selection file and records selected/excluded VOD IDs.
- Accepts blank lines, comments and a UTF-8 byte-order mark.
- Rejects empty lists, invalid entries, duplicates and IDs absent from metadata.
- Rejects duplicate VOD metadata rows.
- Excludes unlisted VODs before creating windows, features and streamer folds.
- Excludes their automatically discovered captures from derived data; explicitly
  requesting an unlisted VOD's capture fails.
- Filters combined captures to selected VODs and their streamers' unplaced clips.

The source metadata table is retained. The all-VOD default remains available for
existing synthetic workflows; the real pilot command explicitly supplies `--vods`.

### More complete build metadata and quality reporting

The frozen manifest now includes selected/excluded IDs and aggregate table/class
counts. Quality reporting also records each VOD's five-minute chat coverage and
suspect gaps using the existing ingest coverage checker.

This complements the ten-second chat-window coverage check. It helps distinguish
a quiet window from a long gap in a busy replay. The build reports flags rather
than silently repairing or replacing frozen inputs.

### A reusable verifier

[`scripts/verify_dataset.py`](../../scripts/verify_dataset.py) reads the built
dataset and checks:

- The dataset manifest and saved split are identical copies.
- Output paths stay within the dataset directory and table checksums match.
- Actual table/class counts agree with the frozen report.
- Label keys are unique, cover exactly the complete-coverage windows and match
  the saved primary streamer fold's assignments.
- Chat/audio features each have one row per window and no missing or non-finite values.
- When comparing a second build: source hashes, selected population, seed, rules,
  parameters, versions, coverage, folds, quality and output hashes agree.

It reads derived outputs only. Source hashes are checked by the builder before
publication. It does not regenerate splits or overwrite a dataset.

### Tests and documentation

New tests cover selection errors, diagnostic exclusion, changed inputs,
reproducible table bytes, corrupted artifacts, changed lineage/folds and invalid
feature rows. A saved synthetic dataset is also run through all four baselines,
independent-discovery candidate generation and evaluation to check the #41 handoff.

Labeling, collection, schema and project-status documentation were updated. No
Python dependencies, feature definitions or label-rule thresholds were changed.

The implementation was committed locally in two steps:

- `cbfe5f2` — `feat(data): pin active VODs in frozen datasets`.
- `5649dde` — `feat(data): verify and record pilot dataset v1`.

## 3. How v1 was built

### Step 1: verify prerequisites and use current main

Dependencies #35, #38, #23 and #24 were confirmed merged. Work branched from
`origin/main` at `1261ee9`, rather than continuing the old #38 checkout.

The existing pipeline already supplied windowing, moment merging, annotations,
features and frozen folds. This task assembled the real dataset using those
components and added the selection/verification support above.

### Step 2: obtain and check the source files

The build used the source collection's metadata, clip Parquets and JSON manifests,
pseudonymized chat Parquets, and normalized 16 kHz mono WAV audio. Reading these
files did not require the original chat-hashing salt or Twitch credentials.

The Drive connector could retrieve the smaller files, but its 256 MiB download
limit blocked most WAVs. Browser downloads supplied the large audio files.
All 106 downloaded files, including the 25 active WAVs, were checked against their
archive sizes and SHA-256 values before the dataset was built.

The build used a local copy at `data/pilot-v1/source/data/`. Original source files
were not rewritten, and no dataset, media, chat dump or secret entered git. The
builder itself makes no network request; file transfer and later review-video
downloads were separate preparation steps.

### Step 3: commit the builder and pin its configuration

The builder was committed before the real run so the manifest could identify the
code that produced it:

`cbfe5f2673bb191ed6c9312fbda0cd15006b898b`

The configuration was:

- Dataset version `v1`; label rules `v1`; seed `42`.
- Active population from `configs/pilot_vods.txt`.
- Window length and stride: 10 s.
- Maximum gap for merging clip intervals: 5 s.
- Confident-negative distance from a moment: at least 60 s.
- Chat features `chat-v2+lexicon-v2`; audio features `audio-v1`.
- Weight configuration `one-plus-log1p-relviews-v1`.

The run used Python 3.12.15, Polars 2.1.0 and PyArrow 26.0.0 from the locked
environment. The actual command was:

```bash
uv run autoclipper build-dataset --data-dir data/pilot-v1/source/data --vods configs/pilot_vods.txt --dataset-version v1 --seed 42
```

### Step 4: create source-time windows and moments

Each selected VOD was divided into non-overlapping ten-second windows. A final
partial window shorter than five seconds is dropped; muted windows are flagged
and retained.

For each selected snapshot, label rules `v1` interpret a viewer clip as:

```text
[max(vod_offset_s - duration_s, 0), vod_offset_s)
```

The clip-end interpretation had already been adopted in #126 following the pilot
alignment studies. This task used that decision; it did not discover the offset
semantics or introduce a new correction.

Overlapping intervals, or intervals separated by at most five seconds, are merged
into moments. Long connected groups remain whole for labeling.

### Step 5: annotate windows and assign weights

A window is positive when it overlaps a merged moment. An un-clipped window is
eligible as a confident negative only when it is at least 60 s from every moment.
Other un-clipped windows remain annotated but are excluded from training as buffers.

For a positive, moment strength is its maximum clip views divided by the channel's
median clip views in the selected snapshot, with a denominator floor of 1. Its
sample weight is `1 + log1p(moment_strength)`; eligible negatives receive weight 1.

All 25 selected snapshots were complete and mature. In general, missing or
incomplete coverage supplies no annotations, and immature captures supply no
training weights/eligibility. Missing ground truth is never silently converted
into negative labels.

### Step 6: extract features and save streamer folds

Chat and audio features are computed from the signal inputs, separately from
labels and viewer-clip annotations. Clip-link filtering is applied before chat
aggregation. Feature tables join to windows through `window_id`.

Five broadcaster IDs are sorted and shuffled with seed 42. Each saved fold assigns
three streamers to training, one to validation and one to test; the roles rotate
so every streamer is tested once. All VODs of one streamer stay together.

`train_eligible` means a row may be used for training when its saved role is
`train`. It does not grant permission to train on validation/test rows or filter
the evaluation population.

### Step 7: freeze the outputs

The builder hashes consumed inputs, computes the tables and quality report,
rechecks input hashes, stages outputs and publishes the split file last. Existing
versions are refused rather than overwritten.

The derived directory contains seven Parquet tables:

- `vods.parquet` and `clips.parquet`.
- `windows.parquet`, `moments.parquet` and `window_labels.parquet`.
- `features_chat.parquet` and `features_audio.parquet`.

It also contains `manifest.json`, `quality.json` and a review `README.md`.
`splits/v1.json` stores the frozen folds and a copy of the build metadata.

The frozen split/manifest SHA-256 is:

`780857d889c9ce48a88d6f1ce17d048b023843d89e645af2228ec47a8ad0e0ec`

### Step 8: rebuild and verify the handoff bundle

A second output root, `data/pilot-v1/rebuild/data/`, read the same source files
through links and independently regenerated `v1`. The manifest, QC, folds and
all seven table hashes matched exactly.

A compact dataset bundle was then prepared, extracted into
`data/pilot-v1/bundle-check/`, and checked again against the original build. That
check passed without needing source media in the extracted bundle.

## 4. What the real data revealed

### Positive labels are dense in this pilot

There are 19,514 positive windows and 7,119 confident negatives. The pilot should
therefore not be described as a uniformly sparse, rare-positive dataset.

Fold 0 also has very different label populations: 14,700 positives in 22,815
training windows; 4,008 in 7,297 validation windows; and 806 in 7,128 test windows.
The streamer split was retained. Moving individual windows between roles to
equalize those rates would break the held-out-streamer protocol.

### Long label moments are an expected consequence of merging

Of 2,255 moments, 522 exceed 90 s. The longest is 1,341.4 s; the median is 51.9 s.
Chains of overlapping clips can therefore label a long stretch of a VOD. The
candidate/export duration limits operate later and do not shorten these labels.

### Chat passed the measured coverage checks

After clip-link filtering, 37,126 of 37,240 windows contain eligible chat. Every
selected replay has messages in every five-minute stretch, and none triggered
the suspect-gap checker. This is evidence about the checks run; it does not prove
that every original Twitch message was captured.

### Weak labels do not establish highlight quality

The 10 seeded positives and 10 confident negatives were visually inspected using
one frame per second across each ten-second window. Twenty-second MP4s, including
five seconds of context on each side, were downloaded separately for that review.

Some positive windows show menus or little visible action. Negative windows
include combat and a game-ending animation. An absence of viewer clips therefore
still does not establish an absence of interesting content.

No labels, thresholds or folds were changed after seeing those samples. Continuous
playback and audio were not assessed. Detailed visual observations are stored in
the private dataset's `README.md` and later `review.json`.

The immutable manifest/QC still say `manual_review: pending`, which records the
build-time state. Later review records were added separately to preserve the
original manifest and its hash.

### The corrected clip positions change the label population

A separate `v1-clip-start-comparison` build used the old `v0` rule on the same
inputs and seed. It produced 2,170 moments, 20,052 positives and 7,080 confident
negatives across the same 37,240 windows.

Those are label-count differences from a reproducible build. They are not
evidence that either rule improves a model's hit rate. The adopted clip-end
interpretation remained the rule for `v1`.

### Local runtime setup affected test execution

On macOS ARM64, LightGBM needed the missing `libomp` runtime, and the initial
FFmpeg installation lacked subtitle support. Checks passed after installing
`libomp` and using `ffmpeg-full` on PATH. No dependency changes were made to
`pyproject.toml` or `uv.lock`.

## 5. Verification evidence

The completed implementation passed:

```bash
uv run ruff check .
uv run ruff format --check .
uv run pyright
uv run pytest
```

The original implementation's full suite had **2,734 passed and 19 Windows-only skips**, with
subtitle-capable FFmpeg on PATH. The full branch diff against `origin/main` was
reviewed, and the working tree was clean after the two implementation commits.

The full-suite invocation on this Mac was:

```bash
PATH=/opt/homebrew/opt/ffmpeg-full/bin:$PATH uv run pytest
```

The source-file checks, real build, separate-root rebuild and extracted-bundle
verification were additional data checks. A teammate has not independently
repeated the build; cross-OS/CPU byte identity remains unverified.

## 6. Where the artifacts are and how to reuse them

Local, git-ignored artifacts:

- Dataset root: `data/pilot-v1/source/data/`.
- Derived tables and review notes: `processed/datasets/v1/` under that root.
- Dataset bundle: `data/pilot-v1/dataset-v1.zip` — approximately 6.1 MB.
- Review clips: `data/pilot-v1/review-v1.zip` — approximately 55.3 MB.
- PR description draft: `artifacts/issue-40-pr-description.md`.

The dataset bundle includes the seven derived tables, frozen split/manifest,
quality report, review notes, active list, lexicon and checksums. Source audio,
chat-message tables and review video remain separate. Keep these artifacts within
the team's approved project access and storage.

To verify an extracted dataset bundle from the repository root:

```bash
uv run python scripts/verify_dataset.py --data-dir "<extracted dataset root>" --dataset-version v1
```

To rebuild from a fresh copy of the private source collection:

```bash
uv run autoclipper build-dataset --data-dir "<pilot data root>" --vods configs/pilot_vods.txt --dataset-version v1 --label-rules-version v1 --seed 42
```

To compare two builds of the same version:

```bash
uv run python scripts/verify_dataset.py --data-dir "<first data root>" --compare-data-dir "<second data root>" --dataset-version v1
```

Use a fresh output root for a rebuild; do not overwrite the frozen `v1`.

## 7. Remaining work and the #41 handoff

Before treating issue #40 as fully closed, complete the full-playback viewing
check and the team-storage handoff. The bundles are still local and have not been
uploaded to Drive. The existing private Drive
collection remains the reusable source for rebuilding.
The [acceptance handoff](dataset-v1-acceptance.md) now supplies exact playback and
teammate rebuild instructions and private record templates. The attempted bundle
upload returned HTTP 403 (`insufficientParentPermissions`), so the local bundles
still need a writable team destination.

For #41, use the saved fold's validation streamer for iteration and reserve test
numbers for the final write-up. Generate baseline candidates from chat/audio
alone, with viewer clips hidden until evaluation matching. Keep the buffer
windows in the evaluation population and use the same candidate budget and
matching rules across methods.

The compatibility test establishes that all four baseline interfaces can consume
saved dataset tables. Actual baseline performance on this real dataset is still
unmeasured.
