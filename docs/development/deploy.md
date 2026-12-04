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
editor timeline's frames, the thumbnails and the activity data. `scripts/export_sample.py` makes it
from a running `autoclipper serve` and packs it into a zip:

```bash
uv run autoclipper serve --port 8000          # the library with the finished analyses
uv run python scripts/export_sample.py --api http://127.0.0.1:8000 \
    --job job_74ce1af90c5fb90c --job job_670ab22c6591e841 \
    --out web/public/sample --zip artifacts/sample/sample-data-v1.zip
```

- It keeps each job's top 10 clips that have a finished automatic render, drops clips whose
  captions have slurs or heavy profanity (`BLOCKED_WORDS`; `--drop job_id:candidate_id` drops
  more by hand), ranks the rest again 1..N, and fails when a job keeps fewer than 6
  (`--min-clips`). It prints every kept clip's captions for a last read.
- Clips are re-encoded for the web (720×1280 H.264, capped near 0.9 Mbit/s; the source video
  640×360, the moment plus 4 s each side), so a 45 s clip is about 3–5 MB.
- No chat text, usernames or local paths go into the set; the captions are the streamer's own
  words. Media never go into git: `web/public/sample/` and `artifacts/` are git-ignored.

**`sample-data-v1`** (Dec 4 2026): Kai Cenat "BEATING GTA 6 RIGHT NOW \*FINALE\*" (VOD 2935613960,
8 clips) and caseoh_ "LOSING MY MIND" (VOD 2947692748, 9 clips), 87.2 MB, SHA-256
`6fa9a83c4b28649e0b6f869b5f1c6c2ddd7c4f2b94a6af81e3b0f27c87e07b2e`. Three clips were dropped for
their captions (Kai #1 and #3, caseoh_ #8).

### Publishing it

The build downloads the zip, so it must be at a public URL. The default is a GitHub release
asset:

1. Create a release with the tag `sample-data-v1` (mark it a pre-release, so "latest" keeps
   pointing at the app download).
2. Upload `sample-data-v1.zip` as an asset. Its URL is
   `https://github.com/adillpickles/AutoClipper/releases/download/sample-data-v1/sample-data-v1.zip`.

A new set gets a new tag (`sample-data-v2`) and an updated `SAMPLE_DATA_URL`; never replace an
asset in place, or deployments built from the old one change under it.

## How the build gets it

`npm run build` runs `web/scripts/fetch-sample.mjs` first (`prebuild`). With
`NEXT_PUBLIC_API_MODE=sample` and no set in `web/public/sample/`, it downloads `SAMPLE_DATA_URL`,
checks `SAMPLE_DATA_SHA256` when set, and unpacks it there (a small zip reader, no dependencies).
A set already in place is kept, so a local build uses the one `export_sample.py` wrote. Any other
mode returns at once, so CI and the desktop builds are unchanged.

## Vercel settings

Import the repository twice (**Add New → Project**), once per root directory.

### Sample app (`web/`)

| Setting | Value |
| --- | --- |
| Root Directory | `web` |
| Framework Preset | Next.js (detected) |
| Build / Install command | defaults (`npm run build`, `npm install`) |
| Node.js version | 24.x (from `engines` in `web/package.json`) |

Environment variables (Production and Preview):

| Variable | Value | Needed |
| --- | --- | --- |
| `NEXT_PUBLIC_API_MODE` | `sample` | yes |
| `SAMPLE_DATA_URL` | the release asset URL above | only if it isn't the default |
| `SAMPLE_DATA_SHA256` | the set's SHA-256 above | recommended |
| `NEXT_PUBLIC_DOWNLOAD_URL` | where "Download AutoClipper" goes | no; default the latest GitHub release |
| `NEXT_TELEMETRY_DISABLED` | `1` | no |

Leave `NEXT_PUBLIC_API_ORIGIN` unset. `web/vercel.json` caches the sample's media for a day. The
landing page links to `https://autoclipper-sample.vercel.app`; name the project
`autoclipper-sample` to get that URL, or change the two links in `site/index.html` (§ Try it
yourself).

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
NEXT_PUBLIC_API_MODE=sample npm run build      # uses web/public/sample, or downloads the set
npm run start -- --port 3820                   # then open http://127.0.0.1:3820/library
```

The tour starts on the first visit to a results page (or with `?tour=1`); the banner's
"Take the tour" starts it over. The e2e tests (`npm run test:e2e:sample`) use a synthetic set
instead, so they need no real media ([testing](testing.md#end-to-end-tests-web)).
