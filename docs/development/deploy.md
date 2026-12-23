# Deploying the sample app

The sample app is a static deployment on Vercel (#347): the Next.js app in `web/` in **sample
mode**, serving two real, finished analyses read-only with a guided tour. It runs no backend: real
analyses run in the app on the user's PC (a hosted backend was decided against: a paid server and
slow CPU jobs). The landing page links to it; its deployment is described with the landing page.

## The sample set

Sample mode serves a static set of real analyses: one JSON per job in the API contract's shapes,
the 9:16 clips, the 16:9 video around each moment (the editor and the timeline play it), the
editor timeline's frames, each clip's poster frame, the thumbnails and the activity data. `scripts/export_sample.py` copies
the chosen jobs' records and media into a disposable sandbox (never writing to the source
library), runs the backend in-process over that copy, renders multi-page cue contact sheets for
visual caption review, and packs the approved set into a zip.

**`sample-data-v2`** shows two streams:

- **Lead:** Kai Cenat "KAI VS SPEED: FIRST TO MAKE A MILLION DOLLARS IN GTA 6" (VOD `2939504732`).
  The tour opens on its #1 clip.
- caseoh_ "LOSING MY MIND" (VOD `2947692748`), without the borderline clip `c009`
  ("bust on me bro").

### Step 1: re-analyze and render the two sample VODs

The library's jobs predate #360 and lack `window_scores`, `viewer_moments` and renderer-recorded
caption cue sidecars. To build `sample-data-v2` with full walkthrough data without touching the
owner's main library:

1. Copy the two VODs' cached ingest tables and segments (`data/catalog.parquet`,
   `data/processed/`, and each VOD's files under `data/interim/` and `data/raw/`) from the
   read-only source `data/` into a disposable temp folder (for example `temp-v2/data`; the backend
   makes `temp-v2/artifacts`). Never point a temporary server at the owner's `data/` or
   `artifacts/`. The cached chat, audio and clip segments mean no VOD download.
2. Start the merged backend against that disposable folder on an unused port (not 3000/8000) with
   the opt-in `AUTOCLIPPER_RECORD_RENDERED_CAPTIONS=1` flag (normal app use writes no caption
   sidecars):

   ```bash
   AUTOCLIPPER_DATA_DIR=/path/to/temp-v2/data \
   AUTOCLIPPER_ARTIFACTS_DIR=/path/to/temp-v2/artifacts \
   AUTOCLIPPER_RECORD_RENDERED_CAPTIONS=1 \
   uv run autoclipper serve --port 3821
   ```

3. Submit both VODs (`2939504732` and `2947692748`, range `3600–7200`, stacked layout, classic
   captions) to that temporary server and let analysis + automatic top-10 captioned clip renders
   finish. Each rendered clip writes its exact burned-in cue sidecar
   (`<export>.captions.json`, tied to `render_id` and `mp4_sha256`) next to the MP4 inside
   `temp-v2/artifacts/exports/`. Record the **new** finished job IDs (`<KAI_JOB_ID>` and
   `<CASEOH_JOB_ID>`), then stop the temporary server.

### Step 2: export and build visual caption contact sheets

```bash
uv run python scripts/export_sample.py \
    --source-artifacts /path/to/temp-v2/artifacts \
    --source-data /path/to/temp-v2/data \
    --job <KAI_JOB_ID> --job <CASEOH_JOB_ID> \
    --tour <KAI_JOB_ID>:c001 \
    --drop <CASEOH_JOB_ID>:c009 \
    --out web/public/sample \
    --review-dir artifacts/sample/review
```

- It packages only finished, current, captioned renders that already exist in the source library
  (never calling `POST /exports`). Confirmed language drops (`reason: "language"`) and unverifiable
  captions (`reason: "captions_unverified"`) are counted separately in `curation` (for the export
  report; the app shows no label).
- Kept clips are numbered 1..N in rank order (a dropped clip leaves no gap) and keep their scores,
  grades, `window_scores` (filtering
  `candidate_peaks` to kept candidates, and keeping what each score is made from: `base_scores`,
  `rules_median`, `rule_adjustments` and the chat and loudness `signals`) and `viewer_moments`. By default the exporter **fails** if
  any exported job is missing `window_scores` or `viewer_moments` (including when viewer clips were
  unavailable, telling the operator to retry collection; pass `--allow-legacy-results` only when
  intentionally exporting pre-#360 legacy results).
- `--out` and `--review-dir` must each not exist, be empty, or carry the exporter's ownership marker
  from a previous run (`.autoclipper-sample-out` / `.autoclipper-sample-review`), and neither may
  overlap the source library or each other. Both folders and any separate transcript log are built
  in staging first and swapped transactionally, keeping all backups until every swap succeeds and
  restoring every prior path on failure.
- Clips are re-encoded for the web: 720×1280 H.264 and the source video (the moment plus 4 s each
  side) 1280×720, both CRF-capped near 3 Mbit/s (`--clip-bitrate`, `--source-bitrate`,
  `--source-height`), so a 45 s clip and its source are about 15–38 MB together. Media never go
  into git: `web/public/sample/` and `artifacts/` are git-ignored.
- Each clip gets a poster image (`<id>-poster.jpg`, 540 px wide), a frame read from the finished
  MP4 with the app's rule (1.5 s in, or for a dark opening the first later try that isn't mostly
  black). The app shows it instead of loading the video to grab a frame; sets without posters
  (v1) still grab one.

### Step 3: visually review burned-in captions and approve

For every shipped MP4, Step 2 writes outside `--out`:

- `artifacts/sample/review/transcripts.txt`: full untruncated render and final-MP4 transcripts.
- `artifacts/sample/review/sheets/<job_id>/<candidate_id>-<export_id>-p01.jpg` (and `-p02.jpg`, …):
  multi-page contact sheets picking a real decoded video frame (`ffprobe`) strictly inside each
  rendered cue's interval (no frame cap and no skipping close cues; split at 24 frames per page).
- `artifacts/sample/review/caption-review.json`: per-export review record keyed by `export_id`
  and the shipped MP4's `clip_sha256` (every export starts `"approved": false`).

Inspect every contact-sheet page to verify the on-screen burned-in text on every shipped MP4. If
an export lacks a render-tied `.captions.json` sidecar (matching `render_id` and `mp4_sha256`), or
any rendered cue has no decoded video frame inside its interval, the export is marked
`"needs_full_playback": true` and must be watched in full and confirmed with
`"full_playback": true` alongside `"approved": true`. If any clip has unwanted burned-in text,
re-run Step 2 with `--drop <job_id>:<candidate_id>`. Once every shipped clip is clean, mark
`"approved": true` (and `"full_playback": true` where required) in
`artifacts/sample/review/caption-review.json`.

### Step 4: pack the approved ZIP and verify walkthrough fields

```bash
uv run python scripts/export_sample.py \
    --pack-only \
    --source-artifacts /path/to/temp-v2/artifacts \
    --source-data /path/to/temp-v2/data \
    --out web/public/sample \
    --zip artifacts/sample/sample-data-v2.zip \
    --approve-captions artifacts/sample/review/caption-review.json
```

`--pack-only` refuses to build the ZIP unless:

- `--zip` is a new `.zip` path that does not already exist and does not overlap `--out` or any
  supplied source roots (written to an exclusively created unique partial before moving into place);
- `--out` contains **only** the explicit structured manifest files (`index.json`, the listed
  `jobs/<job_id>.json` files, validated candidate MP4/preview/filmstrip/poster assets and job artwork;
  index export entries must match validated candidate exports, and any stray file fails);
- every listed job carries both `#360`'s `window_scores` and `viewer_moments` (unless
  `--allow-legacy-results` is passed); and
- the approval record is the current review format (an older record, made from sheets that could
  miss cues, is refused and its approvals are never carried into a new review); and
- every packaged captioned `export_id` is marked `"approved": true` with a matching `clip_sha256`
  (and `"full_playback": true` when `needs_full_playback` is true).

If a swap fails and putting a previous folder back fails too (a second Windows lock), the exporter
says which target wasn't restored and keeps the backup folder holding its previous files.

The app reads the job IDs from the set itself, so a new set needs no code change. A link to a job
the set no longer has opens the Library and starts the tour.

**`sample-data-v1`** (Dec 4 2026): Kai Cenat "BEATING GTA 6 RIGHT NOW \*FINALE\*" (VOD 2935613960,
8 clips) and caseoh_ "LOSING MY MIND" (VOD 2947692748, 9 clips), 87.2 MB, SHA-256
`6fa9a83c4b28649e0b6f869b5f1c6c2ddd7c4f2b94a6af81e3b0f27c87e07b2e`. Three clips were dropped for
their captions (Kai #1 and #3, caseoh_ #8).

**`sample-data-v2`** (exported Dec 6 2026, waiting for caption approval): jobs
`job_0bd9a900ca7519de` (Kai Cenat, VOD 2939504732, 10 clips, scores 56–84) and
`job_50749a851f9fa759` (caseoh_, VOD 2947692748, 8 clips: `c008` dropped for language, `c009` by
hand), about 437 MB at 720p and near 3 Mbit/s. It replaces v1 once approved, packed and uploaded.

### Publishing it

The sample build downloads the zip from a public URL (by default a GitHub release asset):

1. Create a release with the tag `sample-data-v2` (mark it a pre-release, so "latest" keeps
   pointing at the app download).
2. Upload `sample-data-v2.zip` as an asset. Its URL is
   `https://github.com/adillpickles/AutoClipper/releases/download/sample-data-v2/sample-data-v2.zip`.

A new set gets a new tag (`sample-data-v2`, `sample-data-v3`, …) and updated `SAMPLE_DATA_URL` and
`SAMPLE_DATA_SHA256` together; never replace an asset in place, or deployments built from the old
one change under it.

## How the build gets it

Plain `npm run build` runs `next build` with no sample download, so CI and the Windows installer
build (#70) stay independent of sample assets.

`npm run build:sample` runs `web/scripts/fetch-sample.mjs` first, then `next build`:

- **Remote builds** (`NEXT_PUBLIC_API_MODE=sample`): require **both** `SAMPLE_DATA_URL` and a
  pinned 64-character hex `SAMPLE_DATA_SHA256` together. Cached assets in `web/public/sample/` are
  reused only when `.sample-meta.json` matches both URL and archive SHA-256 and every unpacked file
  matches its recorded size and SHA-256 manifest.
- **Local fixtures**: set `SAMPLE_DATA_DIR=<path>` (for example `SAMPLE_DATA_DIR=public/sample`
  or `SAMPLE_DATA_DIR=public/sample-test`) to validate and use a local sample folder without
  downloading.

## Vercel settings

Import the repository twice (**Add New → Project**), once per root directory.

### Sample app (`web/`)

| Setting | Value |
| --- | --- |
| Root Directory | `web` |
| Framework Preset | Next.js (detected) |
| Build command | `npm run build:sample` (also pinned in `web/vercel.json`) |
| Install command | `npm install` (default) |
| Node.js version | 24.x (from `engines` in `web/package.json`) |

Environment variables (Production and Preview):

| Variable | Value | Needed |
| --- | --- | --- |
| `NEXT_PUBLIC_API_MODE` | `sample` | yes |
| `SAMPLE_DATA_URL` | the release asset URL above (e.g. `sample-data-v2.zip`) | yes (required with `SAMPLE_DATA_SHA256`) |
| `SAMPLE_DATA_SHA256` | the set's 64-character hex SHA-256 | yes (required with `SAMPLE_DATA_URL`) |
| `NEXT_PUBLIC_DOWNLOAD_URL` | where "Download AutoClipper" goes | no; default the website's Windows and Mac downloads |
| `NEXT_TELEMETRY_DISABLED` | `1` | no |

Leave `NEXT_PUBLIC_API_ORIGIN` unset. `web/vercel.json` sets the build command and caches the
sample's media for a day. The project is `autoclipper-sample`, with `tryautoclipper.vercel.app`
added under **Settings → Domains**: `https://tryautoclipper.vercel.app` is the address the landing
page links to.

Size: v1 is 87 MB of static files and v2 about 437 MB. Both fit a GitHub release asset (2 GiB per
file). Check the first v2 deploy on Vercel (build time and the project's usage page): every visit
that plays clips downloads a few MB. If v2 is too big there, export again with
`--clip-bitrate 2M --source-bitrate 2M` (about two thirds the size).

## Checking a sample build locally

```bash
cd web
NEXT_PUBLIC_API_MODE=sample SAMPLE_DATA_DIR=public/sample npm run build:sample
npm run start -- --port 3820                   # then open http://127.0.0.1:3820/library
```

Opening the sample offers the tour with a small welcome card (the first visit, or `?tour=1` on any
page); Settings → Help → "Restart the tour" starts it over. The e2e tests (`npm run test:e2e:sample`) use a synthetic set
instead, so they need no real media ([testing](testing.md#end-to-end-tests-web)).
