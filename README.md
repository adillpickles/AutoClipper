# AutoClipper

> **Find the highlights in a long Twitch stream.**
> Paste a Twitch VOD link, get its best moments ranked, preview and trim them, and export vertical, captioned clips ready to post, or one highlights video to watch.

**Website:** [adillpickles.github.io/AutoClipper](https://adillpickles.github.io/AutoClipper/): what it does, a short demo clip and how to get it.

![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-lightgrey)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

> [!IMPORTANT]
> **Project status: pre-alpha.** The local CLI pipeline (`ingest`, `analyze`, `export`, `highlights`, `doctor`, `serve`) and the Next.js web app run end to end on a real two-hour Twitch VOD. Ranking uses chat activity and loudness; logistic regression and LightGBM trained on the real dataset have not yet clearly beaten that baseline ([exp-005](experiments/exp-005-logreg/README.md), [exp-006](experiments/exp-006-lightgbm/README.md)). See [`docs/project/status.md`](docs/project/status.md) for what exists today.

---

## What it looks like

Paste a Twitch VOD link; AutoClipper reads the chat and audio and comes back with the top 10 moments as ranked, captioned vertical clips. These screens use the app's built-in mock data, placeholder channel names and thumbnails, and synthetic test-pattern video, not real stream footage; the sample stream has only 3 moments, so the screens show a top 3 rather than a top 10.

<table>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/start.webp" alt="Start page: the heading Find the best moments in a stream over one box for a Twitch VOD or channel link, with a plus button for a video file and an arrow to continue; under it the profiles Clips, Clips + highlights, Highlights and a saved Gameplay shorts, with a settings button; then Recent, four analyses as large covers with their lengths, one still running at 33% with about 4 minutes left, with Clear all and Library links"><br><sub><b>Start:</b> paste a VOD or channel link, pick a profile</sub></td>
    <td width="50%"><img src="docs/img/screenshots/results-list.webp" alt="Results in list view: the VOD's thumbnail, title, channel and date with Re-analyze and a Twitch button; a toolbar with Grid, List and Timeline, Top 3 · 3 ready, Highlights video and Download; then each ranked clip as a 9:16 player with a score ring of 75, 44 or 33, its title, letter grades for chat, audio and viewer clips, a one-line reason, Details, and Download, Share and Edit buttons"><br><sub><b>Results:</b> ranked clips with a score, grades and a reason</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/editor.webp" alt="Clip editor: the clip's title and its score of 75 with Reset and Export in the top bar; a 9:16 Split facecam preview with a Bold caption sample, labelled Sample captions, in the middle of the frame and its lit word in cyan; Layout, Crop and Captions controls above it; the Captions panel open on the right with the five caption styles, text, outline and highlight colours and the placement (Default, Top or Middle, Middle picked); and a timeline underneath with a filmstrip, a waveform, a chat lane and the clip's trim handles"><br><sub><b>Clip editor:</b> layout, caption look and trim on a timeline</sub></td>
    <td width="50%"><img src="docs/img/screenshots/library.webp" alt="Library gallery: analyses as 16:9 covers with search, status filters with counts and By channel, All and Gallery views; one still running at 33% with about 4 minutes left, three done with their clip counts and one failed with its reason; Select mode is on with two covers ticked and a floating bar with 2 selected, Select all and Delete 2"><br><sub><b>Library:</b> every analysis, one click from its results; delete what you don't need</sub></td>
  </tr>
</table>

<details>
<summary>More screens: setup, settings, progress, clip grid, clip pop-up, highlights video, timeline, crop boxes, channels, phone, Split facecam output</summary>

<table>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/setup.webp" alt="Setup page: the VOD's cover with its title, channel, date and length and Find moments; under the cover a range bar with trim handles and typed start and end times, 0:01:00 to 0:04:30 (3m 30s); Customise open beside it with Clips, Clips + highlights or Highlights, the clip length, the four layouts as pictures (Split facecam picked, Fill, Full frame, Screen share), the captions switch, the five caption styles, and text, outline and highlight colours and placement with a sample"><br><sub><b>Setup:</b> range with typed times, layout pictures, captions</sub></td>
    <td width="50%"><img src="docs/img/screenshots/settings.webp" alt="Settings: the profiles (Clips as the default, Clips + highlights, Highlights and a custom Gameplay shorts) beside the selected Gameplay shorts profile: clips on and no highlights video, the four layouts as pictures with Full frame picked, Bold captions with white text, a black outline, a yellow highlight and middle placement on a live sample, and short clips; the output folder below"><br><sub><b>Settings:</b> profiles with layout pictures and caption colours</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/progress.webp" alt="A running analysis on its results page: the VOD's thumbnail with chat activity bars rising over it, the title and channel, and five steps: Fetch done, Chat in progress while the chat replay downloads, then Audio, Analyze and Render, with About 4 min left under them"><br><sub><b>Progress:</b> the step it's on and the time left</sub></td>
    <td width="50%"><img src="docs/img/screenshots/results.webp" alt="Results grid: square clip covers with a score ring of 75, 44 or 33 and their length, each with its title and download, share and edit buttons; above them the Grid, List and Timeline toggle, Top 3 · 3 ready, Highlights video and Download"><br><sub><b>Results grid:</b> covers, scores and quick actions</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/clip-popup.webp" alt="Clip pop-up: the clip's 9:16 player beside Clip 1 of 3 with up, down and close buttons, the title, a score ring of 75 with chat, audio and viewer-clip grades of A, B and B and a note for each, the reason, Details, and Download, Share and Edit"><br><sub><b>Clip pop-up:</b> score, grades, reason and actions</sub></td>
    <td width="50%"><img src="docs/img/screenshots/highlights.webp" alt="Highlights video dialog: stream order or best first, the play order with each moment's length against the 15-minute limit, the three moments ticked with start and end fields, a Burn in captions switch with a sample frame, text, outline and highlight colours and placement, and Make highlights video"><br><sub><b>Highlights video:</b> pick, order and trim the moments</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/img/screenshots/timeline.webp" alt="Timeline view: a large player showing the stream at 1:58 above a bar that names moment #1, Loud audio and laughing chat with a score of 75, and Open clip; the top moments listed beside it in stream order; under it the whole stream as a track with chat activity and loudness drawn behind the three ranked moments and the playhead on moment #1"><br><sub><b>Timeline:</b> the VOD player over the stream's chat and loudness</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/img/screenshots/editor-crop.webp" alt="Clip editor in crop mode: the whole source frame with a Gameplay box and a Facecam box, each with corner handles, beside a small 9:16 preview of the result, and a note that the facecam box starts where the facecam was detected"><br><sub><b>Crop boxes:</b> move the gameplay and facecam areas</sub></td>
    <td width="50%"><img src="docs/img/screenshots/channels.webp" alt="Channels: a bar of three tracked channels with All and Add; user_001's header with 3 processed and 1 in progress, an Auto-process new VODs switch turned on and Process all; its five VODs as 16:9 tiles, three checked as processed with their clip counts, one at 33% with about 4 minutes left and one not processed yet"><br><sub><b>Channels:</b> processed VODs, Process all and auto-process</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td><img src="docs/img/screenshots/results-phone.webp" width="220" alt="Results on a 375 px wide phone: the VOD's thumbnail, title, channel and Re-analyze, a compact toolbar, and two columns of clip covers with scores, lengths, titles and actions"><br><sub><b>Results on a phone</b></sub></td>
    <td><img src="docs/img/screenshots/editor-phone.webp" width="220" alt="Clip editor on a 375 px wide phone: the title and Export, layout, crop and caption controls, the 9:16 preview, a timeline with filmstrip, waveform and chat lane, and Layout and Captions tools along the bottom"><br><sub><b>Editor on a phone</b></sub></td>
    <td><img src="docs/img/stacked-output.png" width="180" alt="A Split facecam 9:16 export of test-pattern video: the facecam region on top, gameplay below"><br><sub><b>Split facecam output</b></sub></td>
  </tr>
</table>

</details>

**What it does today**

- **Top 10 vertical clips:** ranked 9:16 clips with burned-in captions, each with a score out of 100, letter grades for chat, audio and viewer clips, and a one-line reason. They render automatically when an analysis finishes, along with a highlights video if you asked for one. While an analysis runs, its page shows the step it's on and about how long is left.
- **Four layouts, five caption styles:** Fill, Split facecam (the webcam over the gameplay; the webcam box is detected automatically, a heuristic that falls back to Fill), Full frame and Screen share (both keep the whole game screen in view), each shown as a picture where you choose it; captions in Classic, Bold, Karaoke, Boxed or Minimal, with your own text, outline and highlight colours and top or middle placement.
- **Profiles:** saved presets for the outputs, layout, captions and clip length, picked on the start page and fine-tuned on the setup page, where you also choose the part of the stream to analyze by dragging the range or typing its start and end times.
- **Clip editor:** preview each layout and caption look, drag the crop boxes for the gameplay and facecam, and trim on a timeline with a filmstrip, waveform and chat lane.
- **Highlights video:** join the moments you pick into one 16:9 video, in stream order or best first, with each moment's start and end adjustable.
- **Timeline:** a large VOD player above the whole stream, with measured chat rate and loudness behind every ranked moment; dragging the track moves the player and snaps to the top moments.
- **Channels:** track several channels, see which of their VODs are processed, open or process any of them, process them all, or switch on auto-process to queue new VODs while the app is open.
- **Share, download and library:** share a finished clip, copy a caption with a timestamped VOD link, download one clip or a ZIP of all of them, and find every analysis in the library, which opens its results and lets you re-analyze or delete VODs.

Ranking today uses chat activity and loudness. The trained scorers (logistic regression and LightGBM) are built. Trained on the real dataset, both are inconclusive against the baselines so far ([exp-005](experiments/exp-005-logreg/README.md), [exp-006](experiments/exp-006-lightgbm/README.md)).

## Start here (humans and AI agents)

Start with the task guide and current state, then read what's relevant:

1. [`AGENTS.md`](AGENTS.md): task workflow and pointers to the docs for your area.
2. [`docs/project/status.md`](docs/project/status.md): what exists right now and what's next.
3. [`docs/product/prd.md` § Scope at a glance](docs/product/prd.md#scope-at-a-glance): what we're building (must / should / could / won't).
4. [`docs/architecture/overview.md`](docs/architecture/overview.md): how the system fits together.
5. [`CONTRIBUTING.md`](CONTRIBUTING.md): how to pick up an issue, open a PR and get it merged.
6. The issue you're working on ([GitHub issues](https://github.com/adillpickles/AutoClipper/issues), ordered by week in the [roadmap](docs/product/roadmap.md)), plus the docs [`AGENTS.md` § 3](AGENTS.md#3-what-to-read-for-which-task) lists for that kind of task.

## Get it

On Windows 10 or 11 (x64), download [`AutoClipper-Setup.exe`](https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe) from [the latest release](https://github.com/adillpickles/AutoClipper/releases/latest) and run it (per-user install, no admin rights required). Because the installer is not code-signed yet, if Windows SmartScreen shows **"Windows protected your PC"**, click **More info** → **Run anyway**. On first launch, a setup window installs Python and the locked dependencies once, then AutoClipper opens in its own window; user data stays in `%LOCALAPPDATA%\AutoClipper`. See the [Windows installer guide](docs/development/windows-download.md).

## First local run

**One command:** with uv and Node.js installed (step 1), this does steps 2–5 and opens the app in your browser:

```bash
bash scripts/demo.sh                                           # macOS, Linux (Ctrl+C stops it)
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1      # Windows (close its two windows to stop)
```

Run `demo.sh` with `bash`, not `sh`. It installs dependencies and tools, creates `.env` with a generated chat hash salt, writes `web/.env.local`, runs `autoclipper doctor` and starts the backend and web app. Without Twitch credentials in `.env` it starts in mock mode. Where the captions extra has no wheel (Intel Macs, macOS 13 or older, Windows on ARM) it installs without captions and says so. Re-running is safe. Flags: `--mock` / `-Mock`, `--skip-install` / `-SkipInstall`, `--api-port` / `-ApiPort`, `--web-port` / `-WebPort`, `--demo-vod` / `-DemoVod`.

### 1. Prerequisites

- **[uv](https://docs.astral.sh/uv/getting-started/installation/)** — manages the Python **3.12** environment pinned in [`.python-version`](.python-version) (`uv sync` downloads 3.12 if needed).
- **[Node.js 24 LTS](https://nodejs.org/)** — pinned in [`web/.nvmrc`](web/.nvmrc) (`npm` is included).
- **FFmpeg & FFprobe** (6+, with `libx264` and `libass` for captions) and **[TwitchDownloaderCLI 1.56.6](https://github.com/lay295/TwitchDownloader/releases/tag/1.56.6)** — no need to hunt for them by hand; step 2 installs pinned, SHA-256-verified copies into your per-user AutoClipper tools folder via `uv run autoclipper setup-tools` (existing copies on `PATH` or explicit `AUTOCLIPPER_*_PATH` overrides also work).

Platform-specific install commands, pinned tool sources/licenses, offline setup, PowerShell equivalents, git hooks and troubleshooting live in [`docs/development/setup.md`](docs/development/setup.md).

### 2. Install

From the repository root:

```bash
# Python backend and CLI (includes faster-whisper for burned-in captions, used by default on web clip exports)
uv sync --extra captions

# Download pinned, SHA-256-verified FFmpeg/FFprobe and TwitchDownloaderCLI into your managed tools folder
# (safe to re-run; skips tools that are already installed and verified)
uv run autoclipper setup-tools

# Web frontend
cd web && npm ci && cd ..
```

If you prefer system-installed tools on `PATH` or an offline install, see [`docs/development/setup.md#managed-external-tools`](docs/development/setup.md#managed-external-tools) (`--show-urls` and `--from-dir`). If you omit `--extra captions`, CLI exports work with captions off (the default) and web exports work when you turn captions off in the clip editor; automatic captioned exports on the results screen need `faster-whisper`.

### 3. Configure `.env`

Copy `.env.example` to `.env` in the repository root (`Copy-Item .env.example .env` in PowerShell) and fill in the values privately — never commit `.env`:

```bash
cp .env.example .env
```

`autoclipper` reads `.env` from the current working directory (run commands from the repository root), and process environment variables override it:

- `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` — app credentials from the [Twitch Developer Console](https://dev.twitch.tv/console). Required for real VOD analysis; not needed for `--jobs mock`.
- `AUTOCLIPPER_CHAT_HASH_SALT` — secret HMAC key used to pseudonymize chatter and clip-creator IDs. Generate a random value with:

  ```bash
  uv run python -c "import secrets; print(secrets.token_hex(32))"
  ```

All optional variables (storage paths, Whisper model size, export crop regions, CORS origins, log level) are documented in [`.env.example`](.env.example) and [`docs/development/setup.md#configuration`](docs/development/setup.md#configuration).

### 4. Check readiness (`autoclipper doctor`)

Before starting the server, verify local tools, extras and credentials without making network calls or loading models:

```bash
uv run autoclipper doctor              # checks for real VODs (--jobs pipeline, default)
uv run autoclipper doctor --jobs mock  # checks for mock scenarios (no Twitch credentials)
uv run autoclipper doctor --json       # machine-readable PreflightReport JSON
```

What the preflight statuses mean:

- `[OK]` — ready to use.
- `[WARN]` — optional or degraded capability (for example, `TwitchDownloaderCLI`, `AUTOCLIPPER_CHAT_HASH_SALT`, or the `captions` extra is missing; or Twitch credentials are unset in `mock` mode). `autoclipper doctor` still exits `0` and `autoclipper serve` starts normally.
- `[FAIL]` — required setup is missing (`ffmpeg`/`ffprobe` not found in the managed tools folder or on `PATH`, or `TWITCH_CLIENT_ID`/`TWITCH_CLIENT_SECRET` unset in `pipeline` mode). `autoclipper doctor` exits `1`.

`autoclipper doctor` also prints which copy of each tool is in use (`config`, `managed`, or `path`) and its local path (omitted from `--json` and `GET /api/v1/preflight`). `autoclipper serve` prints the same preflight summary at startup (never blocking startup on warnings) and serves it at `GET /api/v1/preflight` (no secrets or local file paths are included). When the web app talks to the backend, a setup icon appears in the top bar whenever a check warns or fails. It opens those checks with their fix steps, plus a one-click download (`POST` / `GET /api/v1/tools/setup`) of pinned, SHA-256-verified FFmpeg/FFprobe and TwitchDownloaderCLI builds with live progress, which refreshes preflight automatically.

### 5. Run the backend and web app

Terminal 1 (repository root):

```bash
uv run autoclipper serve              # real pipeline jobs on http://127.0.0.1:8000 (API docs at /docs)
# or, without Twitch credentials (built-in mock scenarios, real FFmpeg exports/highlights):
uv run autoclipper serve --jobs mock
```

Terminal 2 (connect the Next.js dev server to the backend):

```bash
cp web/.env.example web/.env.local    # sets NEXT_PUBLIC_API_ORIGIN=http://127.0.0.1:8000
cd web && npm run dev                 # open http://localhost:3000
```

`AUTOCLIPPER_CORS_ORIGINS` already allows `http://localhost:3000` and `http://127.0.0.1:3000` by default. Leave `NEXT_PUBLIC_API_ORIGIN` unset (or set `NEXT_PUBLIC_API_MODE=mock`) to run the web app in browser-only mock mode without starting the backend; on a fresh checkout, run `npm run mock-media` inside `web/` once (needs FFmpeg) to generate the sample MP4s it plays.

### 6. Avoid segment downloads with a local VOD file

If you already downloaded the full VOD (starting at the VOD's start), AutoClipper can read audio and cut previews, clips and highlights from that file instead of downloading audio or video segments from Twitch. The Twitch VOD link is still required for broadcast metadata, chat replay and viewer clips; your video file only replaces the media download.

- **Web app:** on the start page, open the **+** menu in the link box and either **upload the video file** (or drop it on the box; it streams in chunks directly to the server with live progress and cancellation) or choose **Use a file path on this computer…** and paste its absolute path (`video_path` on `POST /api/v1/jobs`) to skip copying multi-gigabyte files when the server runs on the same machine.
- **CLI:**

  ```bash
  uv run autoclipper analyze <vod-url-or-id> --video /path/to/vod.mp4
  uv run autoclipper highlights artifacts/analysis/<video_id>.json --video /path/to/vod.mp4
  ```

The local file must cover the full VOD from its start; if its duration differs from Twitch's reported duration by more than 2 seconds, analysis fails with `video_mismatch`.

## The problem

Twitch streams run 4–12+ hours, but the moments worth watching or posting add up to a few minutes. Finding them means scrubbing footage by hand.

| Who | Pain today | With AutoClipper |
|---|---|---|
| **Viewer** who missed the stream | Can't sit through a 7-hour VOD | Watch one highlights video of the best moments |
| **Small streamer** without an editor or clippers | Their best moments never get posted | Paste the VOD, download captioned vertical clips in minutes |
| **Clipper / editor** | Hours of scrubbing for 30 seconds of gold | Get the top 10 moments as ready-to-post vertical clips |

Viewer-made clips help, but they're duplicated, incomplete, missing for smaller streams, and their view counts measure popularity rather than whether a moment works as a highlight.

## What we're building

**The MVP:** paste a VOD link (and optionally the path to a VOD you already downloaded) → the pipeline pulls viewer clips, chat and audio → chat and audio signals plus a trained model rank moments across the whole VOD (even when nobody clipped anything) → the app shows the top 10 as ranked, captioned 9:16 clips → nudge start/end and download them, or join them into one 16:9 highlights video.

The full scope, including what's explicitly out (live clipping, auto-posting, TikTok view prediction), is in the [PRD scope table](docs/product/prd.md#scope-at-a-glance).

## How it works

```text
Twitch VOD URL
   │
   ├─▶ 1. Collect        VOD info + viewer clips (Twitch API), chat replay, audio
   ├─▶ 2. Signals        chat activity and audio loudness in short windows across the VOD
   ├─▶ 3. Rank           baselines + trained model (logistic regression → LightGBM)
   ├─▶ 4. Clips          top 10 moments auto-cut to 9:16 with captions
   ├─▶ 5. Highlights     the top moments joined into one 16:9 video, on request
   └─▶ 6. App            ranked clips: preview, trim, crop, download
```

Viewer clips double as **noisy training labels**: roughly, a stretch of the VOD that viewers clipped counts as a good moment ([modeling plan](docs/ml/modeling-plan.md#0-the-plan-in-plain-english)). The model is evaluated on streamers it never trained on and compared against simple baselines (random, biggest chat spike, loudest audio, and chat + loudness combined). Results get reported honestly, even if a baseline wins. See [evaluation](docs/ml/evaluation.md). The training and evaluation code is built and tested on synthetic data. The 25-VOD pilot collection exists, but the labeled dataset built from it and a model trained on that dataset don't exist yet.

## Tech stack

| Layer | Choice | Why | Background |
|---|---|---|---|
| Pipeline and ML | Python 3.12, uv, pandas/Polars, scikit-learn, LightGBM | All the ML is Python. uv gives one-command, reproducible setup. LightGBM learns combinations of tabular signals. | [Tooling](docs/decisions/0002-language-and-tooling.md) |
| Signals | Twitch Helix API, TwitchDownloader (chat), yt-dlp + NumPy (audio) | Chat and audio are cheap per-second signals that run on a laptop. Video is only downloaded for clips we export. | [Build order](docs/decisions/0004-staged-scope-chat-and-audio-first.md) |
| Data storage | Parquet files + DuckDB | Fast analytics on a laptop with no database server to run | [Storage](docs/decisions/0005-local-storage-parquet-duckdb.md) |
| Export | FFmpeg, faster-whisper, OpenCV | Standard tool for cutting, cropping and burning in captions; Whisper captions run on CPU; OpenCV finds the facecam for the Split facecam layout | [Architecture § Export](docs/architecture/overview.md#46-export) |
| Backend | FastAPI + background worker | Same language as the ML. Processing a VOD takes minutes, so jobs run outside the request. | [App stack](docs/decisions/0007-web-application-stack.md) |
| Frontend | Next.js + TypeScript + Tailwind | The team knows it; supports a polished UI with a custom highlight timeline | [App stack](docs/decisions/0007-web-application-stack.md) |
| Quality | Ruff, Pyright, pytest, pre-commit, GitHub Actions | Fast, deterministic feedback for humans and agents. Actions is free for this public repo. | [Tooling](docs/decisions/0002-language-and-tooling.md) |
| Delivery | Local setup first; website + download (stretch) | A laptop is enough to start. Shared collection/storage and hosted deployment are options as the product develops. | [Data and delivery](docs/decisions/0011-data-sources-and-local-delivery.md) |

## Documentation

| If you want to… | Read |
|---|---|
| Know what we're building and why | [PRD](docs/product/prd.md) |
| See the plan, milestones and dates | [Roadmap](docs/product/roadmap.md) |
| Find something to work on | [GitHub issues](https://github.com/adillpickles/AutoClipper/issues), ordered by week in the [roadmap](docs/product/roadmap.md) |
| Understand the system design | [Architecture](docs/architecture/overview.md) · [Data model](docs/architecture/data-model.md) |
| Work with the data | [Sources](docs/data/data-sources.md) · [Collection](docs/data/collection-plan.md) · [Pilot report](docs/data/pilot-report.md) · [Labeling](docs/data/labeling.md) |
| Work on the models | [Modeling plan](docs/ml/modeling-plan.md) · [Evaluation](docs/ml/evaluation.md) |
| Set up a dev environment | [Setup](docs/development/setup.md) |
| Contribute a change | [CONTRIBUTING](CONTRIBUTING.md) |
| Work with AI coding agents | [AGENTS.md](AGENTS.md) · [Parallel work](docs/agents/parallel-work.md) |
| Understand why a choice was made | [Technical choices](docs/decisions/README.md) |
| See every doc | [`docs/README.md`](docs/README.md) |

## Contributing

Pick an issue, branch, open a PR that says `Closes #N`, and squash-merge once CI is green. [`CONTRIBUTING.md`](CONTRIBUTING.md) walks through every step, including PR titles, labels and screenshots for UI work.

## Data handling

Keep media, datasets and secrets out of git; where data lives is in [data handling](docs/data/data-governance.md).

## Background

AutoClipper is built by a four-person team (4 FPS) in the [CUNY Tech Prep](https://cunytechprep.org/) Data Science track, Fall 2026.

## License

[MIT](LICENSE).
