# Dataset v1: pilot build and quality checks (#40)

For the implementation changes, findings and step-by-step process, see the
[v1 build breakdown](dataset-v1-build-breakdown.md).
The [issue #40 audit](dataset-v1-audit.md) records the reproduced defects,
their fixes and the remaining acceptance checks.
The [acceptance handoff](dataset-v1-acceptance.md) lists the exact playback and
teammate rebuild steps, prepared bundles and evidence locations.

**Built locally on 2026-11-28.** The source is the team's private
`pilot-v1-2026-11-06` Drive collection (#35). That collection version and this
derived dataset version, `v1`, are different artifacts. No dataset or media is
committed to git. No model was trained or evaluated on the real data in this task.

## Frozen inputs and outputs

The collection's access terms keep derived statistics in team storage. Read
`processed/datasets/v1/quality.json` in the private dataset for table and class
counts, per-fold positive rates and moment lengths. The private dataset README
records the interpretation and exceptions.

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
The downloaded source files matched their archive sizes and SHA-256 values.
All selected capture Parquets matched their manifest VOD and clip count. Each
normalized WAV passed the one-second duration check. The verifier accepted the
frozen tables, saved folds, separate-root rebuild and extracted handoff.

To retrieve the exact builder after a squash merge, fetch the original PR head
and verify that the pinned commit is in its history:

```bash
git fetch origin refs/pull/284/head
git merge-base --is-ancestor cbfe5f2673bb191ed6c9312fbda0cd15006b898b FETCH_HEAD
git show --no-patch cbfe5f2673bb191ed6c9312fbda0cd15006b898b
```

## Quality checks and exceptions

- Moment endpoints follow the source clip and can extend beyond the reported
  VOD duration. Feature windows stop at the playable boundary.
- The saved folds keep streamers together even when their label densities differ.
  Candidate/export duration limits apply after connected moments are merged.
- The private QC report covers missing clip offsets, chat gaps and label density.
- **Visual review is limited.** All 10 seeded positives and 10 confident negatives
  were visually inspected as ten sequential frames per 10 s window (1 Hz), from
  downloaded MP4s with 5 s context on each side. Continuous playback and audio
  were not assessed. Findings are recorded in the private dataset's `README.md`
  and `review.json`; review media stays outside git.
- Viewer-clip distance determines eligibility for a confident negative. See the
  private review notes for examples and playback observations.

The frozen manifest/QC retain their original build-time `manual_review: pending`.
Later visual findings are separate review records; frozen files were not rewritten.
Full-motion/audio review is still unverified, so that limitation must accompany
any claim that the issue's viewing requirement is complete.

For the old clip-start reading, the same inputs and seed were also built separately
as `v1-clip-start-comparison` with rules `v0`. Its private quality report
records the effect of the position change on the label population.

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
