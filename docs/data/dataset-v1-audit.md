# Dataset v1 audit for issue #40

The frozen pilot dataset reproduced locally. The audit covered the original
implementation through `5649dde`, using the pilot inventory from the team's
Drive collection. Two builder defects and four verifier defects were reproduced
on disposable roots. The branch includes a fix and regression coverage for each.
The [acceptance handoff](dataset-v1-acceptance.md) links the verified playback
and independent rebuild records. [Issue #40](https://github.com/adillpickles/AutoClipper/issues/40)

## What reproduced

The archived source inventory matched the Drive manifest byte for byte. A fresh
build reproduced the table and class counts in the private quality report.
All seven Parquet hashes, all five streamer folds and the saved quality report matched. Each
feature table covers the full window population, and every label belongs to the
correct broadcaster role in the primary fold. The local handoff ZIP passed all
15 of its internal checksum entries. The [build report](dataset-v1.md) records
the original builder revision, manifest digest and reproduction commands.

## Findings and fixes

| Audit reproduction | Change on the issue branch |
| --- | --- |
| Removing the clip table and its manifest entry still reported the frozen clip count. | The verifier derives the required inventory from pinned captures, checks the files and hashes, and reads the actual clip count and snapshot keys. A build with zero captures has six tables. A pinned capture with zero observations still requires the seventh table. |
| A VOD with duration zero aborted the entire build during chat coverage measurement. | That VOD contributes zero windows and an explicit unavailable coverage entry. Processing continues for the remaining VODs. |
| Removing the excluded diagnostic capture reproduced every output but caused the rebuild comparison to fail. | Discovery pins only selected capture manifests. The verifier recognizes the discovery-only JSON in the original pilot lineage when comparing against a fresh build. |
| Replacing the standalone quality report with an empty object still passed verification. | Verification reads the saved QC file and compares it with the frozen manifest, including the seeded review windows. |
| Swapping two input hashes between files still passed the rebuild comparison. | Each digest is compared with its data-relative path or configuration role. Regression tests cover swapped digests and relocated configurations. |
| Duplicate label keys and labels incorrectly assigned to training passed when the output hash was refreshed. | Verification now requires unique keys, exactly the covered-window population and label roles matching the saved primary fold. Tests also cover missing/unknown label keys, null roles and valid partial annotation coverage. |

Moment endpoints follow the source clips, while playable windows stop at the
reported VOD duration. The private dataset README records the affected counts.

## Verification after the fixes

All 63 dataset builder and verifier tests passed. The full Python suite passed
with 2,749 tests and 19 Windows-only skips on macOS ARM64. The updated verifier accepted
the frozen pilot and its extracted handoff bundle. Two fresh builds used the
same metadata, chat, audio, config and seed. One root contained the diagnostic capture
manifest and the other contained only the selected captures. Their new
manifests matched byte for byte. Each build also matched the original frozen
dataset on the consumed inputs, seven table hashes, folds and QC.
All twenty review MP4s contain video and audio and passed full FFmpeg decoding.
That media-integrity check does not establish perceptual playback review.

## Windows CI failure on PR #284

Both reported commits failed the Windows Python job during synthetic test setup:

- `13426d9`: [two failing tests](https://github.com/adillpickles/AutoClipper/actions/runs/46220271735/job/141213155998),
  for no clip captures and changed standalone QC.
- `950ffd3`: [eight failing cases](https://github.com/adillpickles/AutoClipper/actions/runs/46221692497/job/141217601292),
  adding five label-damage cases and partial annotation coverage to the same two.

All failures reached `synthetic.dataset._publish`, which tried to remove the
empty output directory with `Path.rmdir`. The tests had passed `tmp_path` as that
output, while the shared isolation fixture had already made it the process's
working directory. Windows holds that directory open and raises
`PermissionError: [WinError 32]`. The verifier's assertions had not run yet.

The initial two tests introduced this setup mistake, and the label-validation
follow-up copied it. macOS and Ubuntu permitted the directory removal, so their
passes did not reveal the portability failure. The earlier handoff reported
local verification while Windows CI was still pending; the Windows failure
needed follow-through before treating the PR's checks as complete.

The fix generates data in a child directory in every affected test. A module
fixture also rejects removal of the current directory on all platforms. With
this guard alone, all eight cases failed locally before the path fix, reproducing
the setup error on macOS. The real generation, publication and verifier checks
remain in use. No tests are skipped and no retry policy is widened.
After the path fix, all 63 dataset builder and verifier tests pass locally with
the guard enabled. The PR's latest check results record the platform matrix.

Future dataset tests should use `tmp_path / "data"` (or another child) for
replaceable outputs. Check all jobs on the latest PR head before calling the
CI matrix green. The old commit indicators retain their failed history; the
new head's check results determine whether the fix passes.

## Acceptance evidence

- **Playback.** The reviewer watched all twenty seeded clips at 1× with audio
  and recorded a finding for each labeled window. The private playback record
  is linked from the [acceptance checklist](dataset-v1-acceptance.md#current-evidence).
- **Independent rebuild.** A teammate reproduced the frozen QC counts and all
  seven table hashes from a fresh checkout and a checksum-verified copy of the
  shared inputs. The attestation and log record the macOS ARM64 environment and
  successful comparison. [Acceptance checklist](dataset-v1-acceptance.md#current-evidence)

The initial connector upload returned HTTP 403 (`insufficientParentPermissions`).
Team access was confirmed on 2026-11-30 and all three ZIPs are listed in the
Drive folder linked from the [acceptance handoff](dataset-v1-acceptance.md#artifacts-and-access).

The frozen dataset and review media stay in project storage. The repository
contains the code and regression tests. Derived statistics stay in private team storage.
