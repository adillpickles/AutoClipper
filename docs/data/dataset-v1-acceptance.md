# Dataset v1: acceptance and handoff (#40)

This is the checklist for finishing [issue #40](https://github.com/adillpickles/AutoClipper/issues/40)
and [PR #284](https://github.com/adillpickles/AutoClipper/pull/284). The
[build report](dataset-v1.md) records the frozen dataset; the
[audit](dataset-v1-audit.md) records verification and fixes.

## Current evidence

- [x] Frozen manifest pins the 25 active VODs, captures, rules, features and folds.
- [x] Quality exceptions are explained in the build report.
- [x] Original outputs, local rebuild and extracted bundle pass verification.
- [x] Label keys and primary-fold assignments pass the strengthened verifier.
- [ ] Watch the ten seeded positives and ten confident negatives at normal speed
  with audio, and record the observations.
- [ ] A teammate rebuilds from the shared sources in a fresh root and records
  matching counts and the comparison result.
- [ ] Confirm the derived dataset and review bundles are accessible in team storage.

The two viewing/rebuild checks require actual observations and a teammate's
execution record. Existing frame-sequence notes and local checks do not complete
them. Keep the issue open until the evidence below is recorded.

## Artifacts and access

The [team Drive folder](https://drive.google.com/drive/folders/1_1UBZ9bxM6yUxjjTOvarANmXPQbq8MKt)
contains the existing
[source collection](https://drive.google.com/drive/folders/1nclXvRc0Od8VrjL-vmnqR6jPWt8ma9xD).
The compact derived dataset and review video are separate bundles:

- `data/pilot-v1/dataset-v1.zip`: seven tables, manifest, split, QC, configs and
  existing visual-review notes; SHA-256
  `79f1e8fce28d10bcb0e00f1b05720cdcdf2ccb41144580a724414f506291478b`.
- `data/pilot-v1/review-v1.zip`: the twenty review MP4s and their existing notes;
  SHA-256 `21807d2a9b901b9aff9e3517c5a422f54b495799965237ab59f8e551f8c65f38`.
- `data/pilot-v1/acceptance-v1.zip`: this handoff and blank playback/rebuild
  evidence templates. A blank template is not completed evidence.

These paths are local and git-ignored. The attempted connector upload to the
team folder returned HTTP 403, `insufficientParentPermissions`; no bundle was
uploaded. An editor of that folder can upload the three prepared ZIPs, or provide
a writable team folder. Preserve the existing team-only access.

## Playback review

1. Extract `review-v1.zip` and `acceptance-v1.zip` locally. Open
   `playback-review-template.json` to see the exact seeded window IDs and files.
   The same IDs are frozen in the dataset's `quality.json`.
   All twenty MP4s contain video and audio and pass full FFmpeg decoding; this
   technical check is separate from watching and listening to them.
2. Watch all `positive-01.mp4` through `positive-10.mp4` and
   `confident_negative-01.mp4` through `confident_negative-10.mp4` at 1x with
   audible audio. Each clip includes the window plus five seconds of context on
   either side. Review the central ten-second window as well as its context.
3. For each sample, record whether playback/audio were checked and a concrete
   observation, including quiet menus, missed highlights or alignment problems.
   Weak negatives do not establish absence of a highlight. Keep labels, folds
   and thresholds fixed during this review.
4. Save the completed template as `playback-review.json`, with the reviewer and
   UTC completion time, alongside the private dataset's existing review notes.
   Keep the original frame-sequence review and immutable manifest/QC intact.

## Teammate rebuild

The teammate uses their own fresh checkout and a fresh copy of the source
collection's `data/` directory. The compact dataset ZIP alone cannot rebuild
features because it does not contain source chat or audio. Do not rebuild into
the frozen dataset directory or reuse prebuilt outputs.

From the checkout root:

```bash
uv sync --locked
git rev-parse HEAD
uv run autoclipper build-dataset --data-dir "<fresh source data root>" --vods configs/pilot_vods.txt --dataset-version v1 --label-rules-version v1 --seed 42
uv run python scripts/verify_dataset.py --data-dir "<fresh source data root>" --compare-data-dir "<extracted frozen dataset root>" --dataset-version v1
```

Expected result: seven verified tables, `rebuild_compared: true`, 25 VODs,
five streamers, 37,240 windows and labels, 19,514 positives, 7,119 confident
negatives, 2,255 moments and 12,777 clip observations. The comparison checks
consumed source digests, folds, coverage, QC and all output hashes. If it fails,
record the error and environment rather than editing either manifest to match.

Save the command output and complete `rebuild-attestation-template.json` as
`rebuild-attestation.json`, including the teammate, UTC time, checked-out commit
and verification result. Put this record in the private team dataset folder.

## Closing the issue

Once playback, teammate reproduction and bundle access are confirmed, link the
private evidence location from the build report and record the reviewer/date and
matching aggregate counts. Update the checklist here, audit and project status
in the same PR; replace `Part of #40` with `Closes #40` in the PR description.
Do not mark the dataset merged in project status before the PR is merged. The
human handles merging. Real baseline/model experiments remain #41–#43.
