# Dataset v1: acceptance and handoff (#40)

This is the checklist for finishing [issue #40](https://github.com/adillpickles/AutoClipper/issues/40)
after the dataset build merged in [PR #284](https://github.com/adillpickles/AutoClipper/pull/284). The
[build report](dataset-v1.md) records the frozen dataset; the
[audit](dataset-v1-audit.md) records verification and fixes.

## Current evidence

- [x] Frozen manifest pins the active VODs, captures, rules, features and folds.
- [x] Quality exceptions are recorded in the private dataset README and QC report.
- [x] Original outputs, local rebuild and extracted bundle pass verification.
- [x] Selected VODs, coverage, all seeded folds, label weights and feature schemas pass verification.
- [x] Review the ten seeded positives and ten confident negatives at 1× with
  audible audio and record observations for all twenty labeled windows.
- [x] A teammate rebuilt from a fresh copy of the shared sources and matched
  the frozen counts and all seven table hashes.
- [x] Team access to the dataset, review and acceptance bundles confirmed.

The playback review and teammate rebuild were completed on 2026-12-01.
The records contain the operators, UTC completion times, observations and
verification output. The rebuild used the pinned checkout and a fresh copy of
the verified inputs on macOS ARM64.

- [Playback review](https://drive.google.com/file/d/1p73T2bT7nFYGYw_qBQ1HXL67qoIuQEuj/view)
- [Rebuild attestation](https://drive.google.com/file/d/1ejoLh2qx5IPNxRNnilbzlo3HB3nPwngN/view)
- [Rebuild command log](https://drive.google.com/file/d/1buf_EjaFlVU56vttKf4y3n1oK1AxW8ma/view)

## Artifacts and access

The team confirmed access on 2026-11-30. The
[Dataset v1 handoff folder](https://drive.google.com/drive/folders/1-1_PTnUQ1DlXJVgx4eYJYRxfZW_N75ld)
contains the three ZIPs. The
[source collection](https://drive.google.com/drive/folders/1nclXvRc0Od8VrjL-vmnqR6jPWt8ma9xD)
is a sibling folder with the inputs for a fresh rebuild.

The bundle contents and local SHA-256 values are:

- `dataset-v1.zip`: seven tables, manifest, split, QC, configs and
  existing visual-review notes; SHA-256
  `79f1e8fce28d10bcb0e00f1b05720cdcdf2ccb41144580a724414f506291478b`.
- `review-v1.zip`: the twenty review MP4s and their existing notes;
  SHA-256 `21807d2a9b901b9aff9e3517c5a422f54b495799965237ab59f8e551f8c65f38`.
- `acceptance-v1.zip`: the original handoff and blank playback/rebuild evidence
  templates. SHA-256
  `4faebe932100a1908679f61d8aa462395b53cd2a21dd7bb1af11ee1be140319e`.

Local copies under `data/pilot-v1/` are git-ignored. Keep media and completed
evidence in private team storage.

## Playback review

1. Extract `review-v1.zip` and `acceptance-v1.zip` locally. Open
   `playback-review-template.json` to see the exact seeded window IDs and files.
   The 20 template entries match the seeded IDs and time bounds in the frozen
   `quality.json`. All 20 MP4s pass full FFmpeg decoding of video and audio.
2. Watch all `positive-01.mp4` through `positive-10.mp4` and
   `confident_negative-01.mp4` through `confident_negative-10.mp4` at 1x with
   audible audio. Each clip includes the window plus five seconds of context on
   either side. Review the central ten-second window as well as its context.
3. For each sample, record whether playback/audio were checked and a concrete
   observation, including quiet menus, missed highlights or alignment problems.
   Weak negatives do not establish absence of a highlight. Keep labels, folds
   and thresholds fixed during this review.
4. Save the completed template as `playback-review.json`, with the reviewer and
   UTC completion time, in the restricted team folder for evidence.
   Keep the original frame-sequence review and immutable manifest/QC intact.

## Teammate rebuild

Use a fresh checkout and two separate directories. Copy `processed/vods.parquet`,
`processed/clips/`, `interim/chat/` and `interim/audio/` from the source
collection's `data/` directory into `pilot-source`, preserving those relative
paths. Check each copied file's size and SHA-256 against `MANIFEST.tsv`. Keep
the metadata table intact and let `configs/pilot_vods.txt` select the active VODs.
Extract `dataset-v1.zip` into `frozen-reference` so `splits/v1.json` and
`processed/datasets/v1/` are directly below it. Keep this reference intact.

From the checkout root:

```bash
git fetch origin refs/pull/284/head
git switch --detach 0978376c847846ba2f7ab5c3e2e287567e94fc9d
git rev-parse HEAD
uv sync --locked
uv run --locked autoclipper build-dataset --data-dir "/path/to/pilot-source" --vods configs/pilot_vods.txt --dataset-version v1 --label-rules-version v1 --seed 42
uv run --locked python scripts/verify_dataset.py --data-dir "/path/to/pilot-source" --compare-data-dir "/path/to/frozen-reference" --dataset-version v1
```

Expect seven verified tables and `rebuild_compared: true`. Compare the
printed counts to the frozen private `quality.json`. The comparison checks
consumed source digests, folds, coverage, QC and all output hashes. If it fails,
record the error and environment rather than editing either manifest to match.

Save the command output as `rebuild-log.txt`. Complete
`rebuild-attestation-template.json` as `rebuild-attestation.json`, including
the teammate, UTC completion time, checkout SHA, operating system,
architecture and verification result. Store both files in the restricted team
folder for evidence.

## Closing the issue

Both checks are verified. The acceptance follow-up closes #40 on merge with
`Closes #40` in its PR description. The real baseline and model experiments
follow in #41–#43.
