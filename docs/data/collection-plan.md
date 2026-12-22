# Data Collection Plan

| | |
|---|---|
| **Status** | Current. Pilot scope from [data sources and delivery defaults](../decisions/0011-data-sources-and-local-delivery.md); snapshot rules in [labeling](labeling.md). |
| **Last updated** | 2026-11-28 |

## Why collection is urgent

Twitch VODs expire ([data sources](data-sources.md#vod-retention)), and pilot VODs must also be at least 7 days old before they're ingested ([labeling § 7](labeling.md#7-view-count-maturity)). That leaves a limited window per VOD, so start the pilot promptly. App, export and evaluation work proceeds alongside it.

## What we collect per VOD

Everything is collected in one `autoclipper ingest` run per VOD (#34). Run it on a suitable team machine or worker and share the completed media and tables. Teammates can reuse those outputs without downloading the same VOD again.

| Item | Source | When | Approx. size (6 h VOD) |
|---|---|---|---|
| VOD metadata | Get Videos | At ingest | KB |
| Viewer-clip snapshot | Get Clips | At ingest, once; the VOD must be at least 7 days old ([labeling § 7](labeling.md#7-view-count-maturity)); record the capture time | KB–MB |
| Chat replay | TwitchDownloader | At ingest | JSON of at least 90 MB for busy pilot chats (deleted after parsing); the pseudonymized table is ~0.5 MB per hour |
| Audio | yt-dlp or TwitchDownloader (audio only) | At ingest | ~0.6 GB compressed (~100 MB per hour; some VODs ~170) plus a ~0.7 GB WAV (115 MB per hour) |
| Video | yt-dlp or TwitchDownloader | On demand for preview/export; retain the demo and evaluation set in the chosen storage | Not measured (the pilot collected audio only) |

Sizes and times measured on the 25 pilot VODs are in the [pilot report](pilot-report.md). Each clip snapshot is immutable and records capture times, query ranges, coverage and dataset lineage ([data model](../architecture/data-model.md#clips)). Later-created clips and pagination limits affect which clips a snapshot contains. A VOD younger than 7 days at capture is flagged and left out of view-weighted labels and metrics.

## Channels and VODs

The pilot channels are listed in [`configs/channels.yaml`](../../configs/channels.yaml): five large channels, each with a `login` and a short `reason`. Collect **~5 VODs per channel** that are at least 7 days old and still available, then scale up if the pilot shows it's worth it (resource use, label density, coverage of held-out-streamer evaluation). The chosen VODs are collected in `configs/pilot_vods.txt` (public VOD links only), created by the pilot download (#35). Changes to either list go through PRs. Channels were picked because they:

1. **Have an active clip culture:** many viewer clips per stream, so labels are dense.
2. **Stream in English**, to keep captions and text features simple.
3. **Mix content types:** "Just Chatting"/IRL, FPS, variety. The model shouldn't learn one game's quirks only.
4. **Are large:** dense viewer clips give dense labels. Evaluation hides or subsamples a held-out VOD's clips to measure how much the scorer depends on clips ([evaluation § 6](../ml/evaluation.md#small-streamer-simulation)). That covers the "few or no clips" half of the small-streamer case, not a small channel's quieter chat; small channels can be added after the pilot if time allows.
5. **Have public VOD history** with retention long enough to collect. Subscriber-only VODs are skipped ([data sources](data-sources.md#subscriber-only-vods)).

Check clip activity before adopting a channel: one date-filtered Get Clips request over a recent VOD should return clips of that VOD with VOD offsets. The first pilot channel for sports reactions, `flight23white` (FlightReacts), had no clips at all in the pilot month and was replaced by `loltyler1` (#35).

**The active pilot is `configs/pilot_vods.txt`, not everything in the data directory.** The catalog and `processed/vods.parquet` also hold diagnostic VODs, such as the ingested zero-clip `flight23white` VOD `2894413562`. Dataset building, labels and evaluation select their VODs from the active list (and its channels), and leave diagnostic VODs out of clip-supervised labels: a VOD without clips has no positives, and labeling every window of it negative would be wrong.

Pass `--vods configs/pilot_vods.txt` to `autoclipper build-dataset` to enforce and
hash this selection. Do not trim or overwrite the shared metadata table to exclude
diagnostic VODs; the dataset builder filters its derived tables before making folds.

## Targets

| Milestone | VODs with clips + chat + audio | Notes |
|---|---|---|
| Pipeline smoke test | 5 | From 2–3 channels |
| Pilot dataset (baselines and first models) | ~25 | ~5 per channel in `configs/channels.yaml` |
| Scale-up | Based on the pilot | Add VODs or channels if results and disk/download costs justify it |

Measure disk, download and feature costs before scaling. Keep compressed audio in `data/raw/`; WAV is transient. Features alone can't support preview or export after a VOD expires, so retain the media needed for the demo and evaluation in the chosen storage.

## Ingest

The pilot runs `autoclipper ingest` (#34) once for each VOD in `configs/pilot_vods.txt` (#35). For one VOD it:

1. Fetches the VOD metadata (Helix Get Videos) and checks the VOD's age.
2. Takes the viewer-clip snapshot (Helix Get Clips, chunked by time range) and records its capture time and coverage.
3. Downloads and parses the chat replay (TwitchDownloader), then deletes the raw file. The run is bounded: a chatdownload that exceeds its limit (15 min plus 15 min per VOD-hour, four hours when the VOD's length is unknown) is killed and recorded like any step failure.
4. Downloads the audio (yt-dlp or TwitchDownloader), while the chat downloads when the drive has room for both.
5. Records each step's status and tool versions in the catalog.

- **Idempotent and resumable:** the catalog records what's done. Re-runs pick up failures. Deleted and subscriber-only VODs are recorded as `unavailable`.

How `autoclipper ingest <vod link or id> [--media FILE]` (`autoclipper.ingest.vod.ingest_vod`) does this:

- **Outputs.** Each output is written to a temporary file and moved into place:
  - `data/processed/vods.parquet`: one row per VOD, replaced when it is fetched again.
  - `data/processed/clips/<video_id>-<capture start, YYYYMMDDTHHMMSSZ>.parquet` with a `.json` manifest. The manifest holds `snapshot_id`, the capture start and end, the creation-time span searched, the number of ranges queried, any `saturated_ranges` and `complete`, the clip counts, the VOD's age in days, and `mature` (at least 7 days old at capture; a younger VOD is flagged, not refused).
  - `data/interim/chat/<video_id>.parquet`.
  - `data/interim/audio/<video_id>.wav` (plus `<video_id>.source.json` when normalized from a local file).
- **Catalog.** `data/catalog.parquet` has one row per `(object_type, object_key)` for the steps `vod_meta`, `clips`, `chat` and `audio`. A re-run replaces the row, so it always shows the latest state, and the tool column holds `helix`, `TwitchDownloaderCLI@<version>`, `yt-dlp@<version>` or `local-file`.
- **Skipping and failures.** A step is skipped when its row is `ok` and its output still exists (and, for audio, its source matches: downloaded vs. local file and unchanged local-file identity), or when the row is `unavailable`. A clip snapshot is taken only once. A failing step is recorded with its error, and the other steps still run; the command then exits with code 2. When Twitch has no published video with the ID (deleted or expired), every step is recorded `unavailable` without trying, and the command exits 0.
- **Missing settings.** Twitch credentials or the chat hash salt being unset fails only the steps that need them.
- **Local media.** `--media` converts the audio of a video or audio file you already have instead of downloading it, also after a download was refused (`unavailable`). Switching between downloaded audio and `--media`, or changing the local file, invalidates and rebuilds the cached WAV. The file must last as long as the VOD (within 5 s or 1 %), so a clip or another VOD's file is refused rather than misaligning the audio with chat and clip times. When the metadata isn't available yet, the check runs on the first later run that has it, on the cached audio; a mismatch deletes the WAV and records the audio as `failed`.
- **No usernames on disk.** The raw chat file, which holds usernames, is deleted after parsing, and also when the download or the parse fails or is interrupted. A raw file left by a killed run is removed at the start of the next one.
- **Polite:** respect rate limits, run downloads sequentially (or with low concurrency), and add a random delay between media downloads.

There is no scheduled collector in the MVP. Watching channels for new VODs automatically is the stretch channel-tracking issue (#37).

## Data sharing within the team

Raw data **never goes in git**. Use a shared directory, direct copy or hosted storage to make completed media and versioned tables available to the team. Point `AUTOCLIPPER_DATA_DIR` at a shared directory when possible; for object storage, synchronize the same versioned layout to the machine running a stage. Use one writer per shared catalog or dataset output to avoid collisions. Chat is shared as the pseudonymized message tables and per-window features; the raw replay file is deleted after parsing ([data handling](data-governance.md)).
