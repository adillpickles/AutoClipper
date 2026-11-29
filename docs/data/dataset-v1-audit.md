# Dataset v1 audit for issue #40

The frozen pilot dataset reproduced locally. The audit covered the original
implementation through `5649dde`, using the pilot inventory from the team's
Drive collection. Two builder defects and four verifier defects were reproduced
on disposable roots. The branch includes a fix and regression coverage for each.
Full playback and a teammate rebuild remain open. [Issue #40](https://github.com/adillpickles/AutoClipper/issues/40)
The [acceptance handoff](dataset-v1-acceptance.md) contains the steps and private
evidence templates for completing those checks.

## What reproduced

The archived source inventory matched the Drive manifest byte for byte. A fresh
build reproduced 25 active VODs from five streamers, 12,777 clip observations,
2,255 moments and 37,240 labeled windows. Of those windows, 19,514 are positive,
7,119 are confident negatives and 10,607 are in the buffer. All seven Parquet
hashes, all five streamer folds and the saved quality report matched. Each
feature table covers the full window population, and every label belongs to the
correct broadcaster role in the primary fold. The local handoff ZIP passed all
15 of its internal checksum entries. The [build report](dataset-v1.md) records
the original builder revision, manifest digest and reproduction commands.

## Findings and fixes

| Audit reproduction | Change on the issue branch |
| --- | --- |
| Removing the clip table and its manifest entry still reported 12,777 verified clips. | The verifier derives the required inventory from pinned captures, checks the files and hashes, and reads the actual clip count and snapshot keys. A build with zero captures has six tables. A pinned capture with zero observations still requires the seventh table. |
| A VOD with duration zero aborted the entire build during chat coverage measurement. | That VOD contributes zero windows and an explicit unavailable coverage entry. Processing continues for the remaining VODs. |
| Removing the excluded diagnostic capture reproduced every output but caused the rebuild comparison to fail. | Discovery pins only selected capture manifests. The verifier recognizes the discovery-only JSON in the original pilot lineage when comparing against a fresh build. |
| Replacing the standalone quality report with an empty object still passed verification. | Verification reads the saved QC file and compares it with the frozen manifest, including the seeded review windows. |
| Swapping two input hashes between files still passed the rebuild comparison. | Each digest is compared with its data-relative path or configuration role. Regression tests cover swapped digests and relocated configurations. |
| Duplicate label keys and labels incorrectly assigned to training passed when the output hash was refreshed. | Verification now requires unique keys, exactly the covered-window population and label roles matching the saved primary fold. Tests also cover missing/unknown label keys, null roles and valid partial annotation coverage. |

Six merged moments end one second past the corresponding VOD's reported
duration. Each follows the endpoint in its source clip. The build report records
this exception so downstream consumers can distinguish moment endpoints from
the playable window boundaries.

## Verification after the fixes

All 63 dataset builder and verifier tests passed. The full Python suite passed
with 2,749 tests and 19 Windows-only skips on macOS ARM64. The updated verifier accepted
the frozen pilot and its extracted handoff bundle. Two fresh builds used the
same metadata, chat, audio, config and seed. One root contained all 26 capture
manifests and the other contained only the 25 active captures. Their new
manifests matched byte for byte. Each build also matched the original frozen
dataset on the consumed inputs, seven table hashes, folds and QC.
All twenty review MP4s contain video and audio and passed full FFmpeg decoding.
That media-integrity check does not establish perceptual playback review.

## Evidence needed to close the issue

- **Playback.** The review notes cover the correct ten seeded positives and ten
  confident negatives at one frame per second. Watch those same windows at full
  speed with audio and record the observations in the private review record.
- **Independent rebuild.** A teammate should use the shared pilot inputs, run the
  commands in the build report in a fresh root, and record the resulting counts
  and comparison. The local bundle is reusable, and the shared Drive folder
  contains the source collection. Local verification on one machine establishes
  same-host reproducibility.
- **Bundle access.** The connector upload to the team folder was rejected with
  HTTP 403 (`insufficientParentPermissions`). The three handoff ZIPs are prepared
  locally; a writable team destination or an editor's upload is still needed.

The frozen dataset and review media stay in project storage. The repository
contains the code, regression tests and aggregate results.
