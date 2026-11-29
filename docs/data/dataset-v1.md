# Dataset v1: pilot build and quality checks (#40)

For the implementation changes, findings and step-by-step process, see the
[v1 build breakdown](dataset-v1-build-breakdown.md).
The [issue #40 audit](dataset-v1-audit.md) records the reproduced defects,
their fixes and the remaining acceptance checks.
The [acceptance handoff](dataset-v1-acceptance.md) lists the exact playback and
teammate rebuild steps, prepared bundles and evidence locations.

**Built locally on 2026-11-28; pending merge.** The source is the team's private
`pilot-v1-2026-11-06` Drive collection (#35). That collection version and this
derived dataset version, `v1`, are different artifacts. No dataset or media is
committed to git. No model was trained or evaluated on the real data in this task.

## Frozen inputs and outputs

- 25 active VODs, 5 streamers, 103.44 VOD-hours; 1 diagnostic VOD excluded.
- 25 selected clip captures, all complete and mature; 12,777 clip observations.
- 37,240 windows, each with a label and one row in each feature table.
- 19,514 positive windows; 7,119 confident negatives; 10,607 buffer windows.
- 2,255 merged moments; 25 chat features and 14 audio features per window.
- 5 saved 3/1/1 streamer folds, seed 42, fold 0 primary.
- Label rules `v1` (clip ends), weights `one-plus-log1p-relviews-v1`,
  features `chat-v2+lexicon-v2` and `audio-v1`.
- Builder commit: `cbfe5f2673bb191ed6c9312fbda0cd15006b898b`.
- Frozen `splits/v1.json` SHA-256:
  `780857d889c9ce48a88d6f1ce17d048b023843d89e645af2228ec47a8ad0e0ec`.
- Source collection `MANIFEST.tsv` SHA-256:
  `24acf9c4de67ccda4cc43f8ecf447db42186275ed6db278e0ea089c528419657`.

The build pins the active-list and lexicon hashes, VOD IDs, captures, source-file
hashes, feature/rule versions, coverage, parameters, folds and derived-table hashes.
All 106 downloaded input files (25 WAVs plus metadata, chat and clip files) matched
their archive sizes and SHA-256 values. Raw compressed audio and collection logs
were not needed for this build. All seven output tables passed checksum checks;
both feature tables have one finite-valued row per window. The strengthened
verifier also checks unique label keys, complete-coverage window alignment and
label assignments against the saved primary streamer fold.

## Quality checks and exceptions

- No clips had a null VOD offset or an empty interval. No selected VOD lacked
  complete, mature clip coverage or the required chat/audio input.
- Six source clips end one second past the corresponding VOD's reported duration.
  Their six merged moments retain those endpoints under label rules `v1`.
  Feature windows end at or before the reported VOD duration.
- Chat covered 37,126 of 37,240 windows after clip-link filtering. All 25 replays
  had messages in every five-minute stretch; no suspicious gaps were flagged.
- **Unequal positive rates are retained.** Fold 0 has 14,700 positives in 22,815
  training windows, 4,008 in 7,297 validation windows, and 806 in 7,128 test windows.
  The pilot's streamers have different clip densities. Balancing them by moving
  windows between roles would violate the held-out-streamer protocol. These are
  label-population counts, not model-performance results.
- **Long connected moments stay whole.** There are 522 moments longer than 90 s;
  lengths range from 5 to 1,341.4 s, with median 51.9 s. This follows the adopted
  gap-merging rule. Candidate/export duration limits do not split label moments.
- **Visual review is limited.** All 10 seeded positives and 10 confident negatives
  were visually inspected as ten sequential frames per 10 s window (1 Hz), from
  downloaded MP4s with 5 s context on each side. Continuous playback and audio
  were not assessed. Findings are recorded in the private dataset's `README.md`
  and `review.json`; review media stays outside git.
- **Weak labels remain noisy.** Some positives show menus or little visible
  action. Negative samples include combat and a game-ending animation. Thus
  "confident negative" remains a clip-distance sampling rule, not verified
  absence of a highlight. No labels, thresholds or folds were changed after review.

The frozen manifest/QC retain their original build-time `manual_review: pending`.
Later visual findings are separate review records; frozen files were not rewritten.
Full-motion/audio review is still unverified, so that limitation must accompany
any claim that the issue's viewing requirement is complete.

For the old clip-start reading, the same inputs and seed were also built separately
as `v1-clip-start-comparison` with rules `v0`: 2,170 moments, 20,052 positives and
7,080 confident negatives across the same 37,240 windows. This comparison did not
replace `v1` or tune a scorer; it records the effect of the adopted position fix.

## Reusing and rebuilding

The locally prepared bundle is `data/pilot-v1/dataset-v1.zip` (git-ignored). It
contains `processed/datasets/v1/`, `splits/v1.json`, the active list and lexicon,
review notes and checksums. It has the tables needed by #41–#43, without source
audio, chat messages or review media. It has not been uploaded to Drive. Keep it
within the team's approved project storage/access; the private Drive collection
remains the reusable source for a complete rebuild. The connector's upload to
the team folder returned HTTP 403 (`insufficientParentPermissions`); bundle
publication needs a writable destination. See the acceptance handoff for the
prepared files and checksums.

With locked dependencies and a fresh copy of the source collection's `data/` root:

```bash
uv run autoclipper build-dataset --data-dir "<pilot data root>" --vods configs/pilot_vods.txt --dataset-version v1 --label-rules-version v1 --seed 42
uv run python scripts/verify_dataset.py --data-dir "<pilot data root>" --dataset-version v1
```

Repeat in a second, fresh data root, then compare:

```bash
uv run python scripts/verify_dataset.py --data-dir "<pilot data root>" --compare-data-dir "<rebuilt data root>" --dataset-version v1
```

The original builder at `cbfe5f2` produced identical manifests in two local
output roots on macOS ARM64. The audited builder records more precise input
lineage. Compare its rebuilt tables, QC and folds with the frozen original
using the verifier above. Source files were shared read-only between the local
roots. A teammate has not independently repeated the build,
and byte identity across operating systems/CPU architectures is unverified.
The verifier reads derived outputs only; the builder rechecks source hashes before
publication. It never overwrites a dataset or changes a review note.

For #41, read the saved fold and use its validation streamer while test-split
numbers are reserved for the final write-up. Feed only chat/audio features into
the four baselines; pass no viewer moments to candidate generation, then join the
pinned clips/moments for evaluation. The build's training-eligibility flag must
not filter the evaluation population. Baseline execution is tested on synthetic
saved datasets; real baseline results remain #41.
