# Deploying the landing page and the sample app

Two static deployments on Vercel (#347). Neither runs a backend: real analyses run in the app on
the user's PC (a hosted backend was decided against: a paid server and slow CPU jobs).

| Project | Root directory | What it serves |
| --- | --- | --- |
| Landing page | `site/` | The static page (no build step). Its **Try it yourself** section links to the sample app. |
| Sample app | `web/` | The Next.js app in **sample mode**: two real, finished analyses, read-only, with a guided tour. |

GitHub Pages (`.github/workflows/pages.yml`) keeps publishing `site/` to
<https://adillpickles.github.io/AutoClipper/> as a mirror until the Vercel URL replaces it.

## The sample set

Sample mode serves a static set of real analyses: one JSON per job in the API contract's shapes,
the 9:16 clips, the 16:9 video around each moment (the editor and the timeline play it), the
editor timeline's frames, the thumbnails and the activity data. `scripts/export_sample.py` copies
the chosen jobs' records and media into a disposable sandbox (never writing to the source
library), runs the backend in-process over that copy, renders cue-frame contact sheets for visual
caption review, and packs the approved set into a zip.

### Step 1: export and build visual review artifacts

```bash
uv run python scripts/export_sample.py \
    --source-artifacts D:/projects/AutoClipper/artifacts \
    --source-data D:/projects/AutoClipper/data \
    --job job_74ce1af90c5fb90c --job job_670ab22c6591e841 \
    --tour job_74ce1af90c5fb90c:c004 \
    --out web/public/sample \
    --review-dir artifacts/sample/review
```

- It packages only finished, current, captioned renders that already exist in the source library
  (never calling `POST /exports`). It screens both the packaged render's captions (matching its
  `export_id`) and a fresh transcript of each final web-encoded MP4 against `BLOCKED_WORDS`
  (`--drop job_id:candidate_id` drops more by hand). Confirmed language drops (`reason: "language"`)
  and unverifiable captions (`reason: "captions_unverified"`) are tracked separately so only
  confirmed language drops appear in the `"hidden for language"` label.
- Kept clips keep their original ranks, scores, grades, `window_scores` (filtering `candidate_peaks`
  to kept candidates) and `viewer_moments`; `curation` records how many top clips are hidden and
  which clip the guided tour opens (`--tour`, or the first clip with enough caption lines).
- Reruns validate that `--out` never overlaps the source library in either direction, keep all
  review logs, contact sheets and zip paths outside `--out`, stage the new set beside `--out`, and
  swap using a unique run-owned backup only after every check passes.
- Clips are re-encoded for the web (720×1280 H.264, capped near 0.9 Mbit/s; the source video
  640×360, the moment plus 4 s each side), so a 45 s clip is about 3–5 MB. Media never go into
  git: `web/public/sample/` and `artifacts/` are git-ignored.

### Step 2: visually review burned-in captions and approve

For every shipped MP4, Step 1 writes:

- `artifacts/sample/review/transcripts.txt`: full untruncated render and final-MP4 transcripts.
- `artifacts/sample/review/sheets/<job_id>/<candidate_id>-<export_id>.jpg`: a tiled contact sheet
  of frames taken from the final shipped MP4 at each caption cue.
- `artifacts/sample/review/caption-review.json`: per-export review record keyed by `export_id`
  and the shipped MP4's `clip_sha256` (every export starts `"approved": false`).

Inspect every contact sheet in `artifacts/sample/review/sheets/` to verify the on-screen burned-in
text on every shipped MP4. If any clip has unwanted burned-in text, re-run Step 1 with
`--drop <job_id>:<candidate_id>`. Once every shipped clip is clean, mark `"approved": true` (and
optionally `"reviewed_by"`) for every entry in `artifacts/sample/review/caption-review.json`.

### Step 3: pack the approved ZIP

```bash
uv run python scripts/export_sample.py \
    --pack-only \
    --out web/public/sample \
    --zip artifacts/sample/sample-data-v2.zip \
    --approve-captions artifacts/sample/review/caption-review.json
```

`--pack-only` refuses to build the ZIP unless every packaged `export_id` is marked
`"approved": true` in `caption-review.json` with a matching `clip_sha256` on disk, and packs only
the public sample files (`index.json`, `jobs/*.json`, `media/**`).

**`sample-data-v1`** (Dec 4 2026): Kai Cenat "BEATING GTA 6 RIGHT NOW \*FINALE\*" (VOD 2935613960,
8 clips) and caseoh_ "LOSING MY MIND" (VOD 2947692748, 9 clips), 87.2 MB, SHA-256
`6fa9a83c4b28649e0b6f869b5f1c6c2ddd7c4f2b94a6af81e3b0f27c87e07b2e`. Three clips were dropped for
their captions (Kai #1 and #3, caseoh_ #8). The next export (`sample-data-v2`, format 2) adds
explicit `curation` metadata, original ranks, `window_scores`, `viewer_moments` and visual caption
approval once #360 merges.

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
| `NEXT_PUBLIC_DOWNLOAD_URL` | where "Download AutoClipper" goes | no; default the latest GitHub release |
| `NEXT_TELEMETRY_DISABLED` | `1` | no |

Leave `NEXT_PUBLIC_API_ORIGIN` unset. `web/vercel.json` sets the build command and caches the
sample's media for a day. The landing page links to `https://autoclipper-sample.vercel.app`; name
the project `autoclipper-sample` to get that URL, or update the three links in `site/index.html`
(§ Try it yourself: the "Open the sample" button, the caseoh_ link and the preview image link).

The set is about 87 MB of static files. That is within what a static deployment serves, but check
the project's usage page after the first deploy: every visit that plays clips downloads a few MB.

### Landing page (`site/`)

| Setting | Value |
| --- | --- |
| Root Directory | `site` |
| Framework Preset | Other |
| Build command | none (leave empty) |
| Output directory | `.` |

No environment variables. `site/vercel.json` turns on clean URLs and caches `assets/` for a week.

### After the first deploy

- Update the links that name the Pages URL: `site/index.html` (`canonical`, `og:url`, `og:image`),
  `README.md`, `site/README.md` and the repository's About link.
- Decide on `.github/workflows/pages.yml`: keep it as a mirror, or remove it once the Vercel URL is
  the public one.

## Checking a sample build locally

```bash
cd web
NEXT_PUBLIC_API_MODE=sample SAMPLE_DATA_DIR=public/sample npm run build:sample
npm run start -- --port 3820                   # then open http://127.0.0.1:3820/library
```

The tour starts on the first visit to a results page (or with `?tour=1`); the banner's
"Take the tour" starts it over. The e2e tests (`npm run test:e2e:sample`) use a synthetic set
instead, so they need no real media ([testing](testing.md#end-to-end-tests-web)).
