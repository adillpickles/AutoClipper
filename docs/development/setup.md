# Development Setup

| | |
|---|---|
| **Status** | Current Python and frontend setup. Tested on Windows 11 in PowerShell and Git Bash; CI runs Python on Ubuntu/Windows and frontend checks on Ubuntu. macOS is not yet tested. Background: [tooling](../decisions/0002-language-and-tooling.md). |
| **Last updated** | 2026-12-21 |

## Prerequisites

| Tool | Version | Why | Install |
|---|---|---|---|
| Git | recent | Version control | <https://git-scm.com/> |
| Python | 3.12 (pinned in `.python-version`) | Pipeline and ML | Nothing to install: `uv sync` uses an installed 3.12 or downloads one |
| uv | latest (the lockfile was made with 0.13) | Python package/env manager | Windows: `winget install --id astral-sh.uv -e` · macOS: `brew install uv` · [all options](https://docs.astral.sh/uv/getting-started/installation/) |
| FFmpeg | 6+ | Audio/video processing | Run `uv run autoclipper setup-tools` (recommended), or install manually: Windows `winget install Gyan.FFmpeg` · macOS `brew install ffmpeg` · Linux package manager |
| Caption font (Linux only) | Liberation Sans or Arimo | Burned-in captions ask for Arial; these have the same widths | Windows and macOS ship Arial. Linux: `sudo apt install fonts-liberation` (Debian, Ubuntu), `sudo dnf install liberation-sans-fonts` (Fedora), or Arimo from your package manager. Without one, fontconfig falls back to a wider font (DejaVu Sans) and captions render wider than planned. |
| yt-dlp | 2026.11.23 or later (locked) | VOD audio download; YouTube videos | Nothing to install: a Python dependency, installed by `uv sync` |
| Deno | 2.9.8 (2.3 or later; or Node.js 22+ on `PATH`) | The JavaScript runtime yt-dlp needs to read YouTube links (#376); Twitch VODs don't need it | Run `uv run autoclipper setup-tools` (recommended), or install Deno from <https://deno.com/> |
| TwitchDownloaderCLI | 1.56.6 | Chat replay and video segments | Run `uv run autoclipper setup-tools` (recommended), or download manually from <https://github.com/lay295/TwitchDownloader/releases/tag/1.56.6> |
| Node.js | 24 LTS (pinned in `web/.nvmrc`) | Web app in `web/` | <https://nodejs.org/> or a version manager (fnm, nvm, nvm-windows, Volta). npm comes with it. See [Frontend](#frontend-web). |
| GitHub CLI | optional | Issues/PRs from the terminal | <https://cli.github.com/> |

Check each required tool individually in the shell used by your editor:

```bash
git --version
uv --version
ffmpeg -version
TwitchDownloaderCLI --version
```

> **Windows:** winget adds tools to `PATH` for terminals opened *after* the install. If `uv` or `ffmpeg` is "not recognized" right after installing, open a new terminal (and restart VS Code so its terminals pick up the new `PATH`).

## First-time setup

Only Git and uv are needed for these steps. FFmpeg and TwitchDownloaderCLI are needed once you run media or chat tasks.

For the Windows app, see the [user guide](../user/windows-app.md); to build or release `AutoClipper-Setup.exe`, see [Windows installer: build and release](windows-download.md). For the Mac app, see [Mac app: build and test](mac-app.md).

**Just want to run the app from a clone?** With uv and Node.js 24 installed, on Windows double-click `scripts/demo.cmd` (close the two AutoClipper windows to stop it). Or from a terminal:

```bash
bash scripts/demo.sh                                           # macOS, Linux, Git Bash (Ctrl+C stops it)
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1      # Windows (close its two windows to stop)
```

Run `demo.sh` with `bash`, not `sh`. It does the install, `.env` (with a generated chat hash salt), `setup-tools`, `npm ci`, `web/.env.local` and `doctor` steps, then starts the backend and web app and opens the browser. Both scripts stop on a Node.js older than 24 (and warn on a newer one), remove a leftover `NEXT_PUBLIC_API_MODE` line from `web/.env.local` (it would make the app show fake data), and end with a MOCK mode notice when the backend runs mock jobs, or a "Twitch links need keys" note when it runs real analysis without Twitch credentials. `demo.ps1` also stops as soon as a server window exits during start-up, loads the main pages once so `next dev` has compiled them before the demo, and when port 8000 or 3000 already runs AutoClipper from another folder (or the other job mode) it shows the PID and folder and offers to stop it. Re-running is safe; `--skip-install` / `-SkipInstall` skips the installs and `--mock` / `-Mock` forces mock jobs. Without Twitch credentials the scripts still start real analysis: YouTube links work, and a Twitch link says it needs the credentials. `--api-port` / `-ApiPort` and `--web-port` / `-WebPort` change the ports (default 8000 and 3000), and `--demo-vod` / `-DemoVod` the VOD link it prints (and copies) for the start page. `demo.sh` writes the server logs (and the `uv sync` output) to `artifacts/demo-logs/`. If the captions extra can't be installed, both scripts install without it: they say captions are unavailable on this platform when uv reports a missing wheel, and show uv's error otherwise. The steps below are the manual version, plus the dev tooling.

**macOS, Linux, Git Bash:**

```bash
git clone https://github.com/adillpickles/AutoClipper.git
cd AutoClipper

# Create .venv with Python 3.12 and install the locked dependencies, dev tools and captions extra included
# (Plain `uv sync` works if you don't need burned-in Whisper captions.)
uv sync --extra captions

# Local config: fill in values privately (see below); never commit .env
cp .env.example .env

# Git hooks: Ruff, notebook output stripping, large-file and private-key checks
uv run pre-commit install

# Smoke test
uv run autoclipper setup-tools
uv run autoclipper doctor --jobs mock
uv run pytest
uv run autoclipper --help
```

**PowerShell:**

```powershell
git clone https://github.com/adillpickles/AutoClipper.git
cd AutoClipper
uv sync --extra captions
Copy-Item .env.example .env
uv run pre-commit install
uv run autoclipper setup-tools
uv run autoclipper doctor --jobs mock
uv run pytest
uv run autoclipper --help
```

`uv run pytest` should report only passed tests (tests that need FFmpeg are skipped until it is installed; see [testing](testing.md#ffmpeg-tests)), and `autoclipper --help` prints the CLI usage. The everyday lint, format, type-check and test commands are in [`AGENTS.md` § 5](../../AGENTS.md#5-commands).

Without `--extra captions`, CLI exports work with captions off (their default) and web exports work when you turn captions off in the clip editor; the automatic captioned exports on the results screen need `faster-whisper`.

### Check readiness (`autoclipper doctor`)

`autoclipper doctor` checks local tools, extras and credentials without network calls or loading models:

```bash
uv run autoclipper doctor              # checks for real VODs (--jobs pipeline, the default)
uv run autoclipper doctor --jobs mock  # checks for mock scenarios (no Twitch credentials)
uv run autoclipper doctor --json       # machine-readable PreflightReport JSON
```

- `[OK]`: ready to use.
- `[WARN]`: optional or degraded (for example `TwitchDownloaderCLI`, a JavaScript runtime for YouTube links (`deno`), `AUTOCLIPPER_CHAT_HASH_SALT` or the `captions` extra is missing, or Twitch credentials are unset: in pipeline mode the check reads "Twitch links need keys", since YouTube links work without them). `doctor` still exits `0` and `serve` starts normally.
- `[FAIL]`: required setup is missing (`ffmpeg`/`ffprobe` not found). `doctor` exits `1`.

`doctor` also prints which copy of each tool is in use (`config`, `managed` or `path`) and its local path (left out of `--json`). `autoclipper serve` prints the same summary at startup without blocking on warnings and serves it at `GET /api/v1/preflight`, with no secrets or local paths. When a check warns or fails, the web app shows a setup icon in its top bar with the fix steps.

### Managed external tools

`autoclipper setup-tools` downloads pinned, SHA-256-verified builds of **FFmpeg/FFprobe**, **TwitchDownloaderCLI** and **Deno** (the JavaScript runtime yt-dlp needs for YouTube links) directly from upstream releases into a per-user managed tools folder (AutoClipper does not bundle these binaries in git or its package):

| OS | Default managed tools folder (`AUTOCLIPPER_TOOLS_DIR` overrides) |
|---|---|
| Windows | `%LOCALAPPDATA%\AutoClipper\tools` (fallback `~/AppData/Local/AutoClipper/tools`) |
| macOS | `~/Library/Application Support/AutoClipper/tools` |
| Linux | `$XDG_DATA_HOME/autoclipper/tools` (fallback `~/.local/share/autoclipper/tools`) |

**Discovery precedence:** explicit path setting (`AUTOCLIPPER_FFMPEG_PATH`, `AUTOCLIPPER_FFPROBE_PATH`, `AUTOCLIPPER_TWITCH_DOWNLOADER_PATH`, `AUTOCLIPPER_DENO_PATH`) → managed tools folder (`<tools_dir>/bin/`) → `PATH`. For YouTube links, Node.js 22 or newer on `PATH` also works when no Deno is found. Run `uv run autoclipper doctor` to see which copy is in use. yt-dlp fetches YouTube's challenge solver script once from its GitHub release (checked against the hash it pins) and caches it in `<tools_dir>/yt-dlp-cache/`.

**Pinned release sources and licenses:**

| Tool | Platforms | Pinned version | Upstream source | License |
|---|---|---|---|---|
| FFmpeg & FFprobe | Windows x86_64 | 9.0.2 | [Gyan.dev codexffmpeg](https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2) (essentials build, static, `libx264` + `libass`) | GPL-3.0 |
| FFmpeg & FFprobe | Windows ARM64, Linux x86_64, Linux ARM64 | 9.0.2 (`autobuild-2026-10-31-12-59`) | [BtbN/FFmpeg-Builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-10-31-12-59) (`gpl-9.0`, static, `libx264` + `libass`) | GPL-3.0 |
| FFmpeg & FFprobe | macOS ARM64, macOS x86_64 | 9.1 | [Martin Riedl FFmpeg Build Server](https://ffmpeg.martin-riedl.de/) (signed static release builds, `libx264` + `libass`) | GPL-3.0 |
| TwitchDownloaderCLI | Windows x86_64, macOS ARM64/x86_64, Linux x86_64/ARM64 | 1.56.6 | [lay295/TwitchDownloader](https://github.com/lay295/TwitchDownloader/releases/tag/1.56.6) | MIT |
| Deno | Windows x86_64/ARM64, macOS ARM64/x86_64, Linux x86_64/ARM64 | 2.9.8 | [denoland/deno](https://github.com/denoland/deno/releases/tag/v2.9.8) | MIT |

Windows ARM64 has no official upstream `TwitchDownloaderCLI` release; pass `--tool ffmpeg --tool deno` to install FFmpeg and Deno only, and provide TwitchDownloaderCLI manually via `PATH` or `AUTOCLIPPER_TWITCH_DOWNLOADER_PATH` if needed.

**Useful options:**

```bash
uv run autoclipper setup-tools                    # install missing tools (idempotent; skips verified copies)
uv run autoclipper setup-tools --force            # re-download and verify all tools
uv run autoclipper setup-tools --tool ffmpeg      # install FFmpeg/FFprobe only
uv run autoclipper setup-tools --tool deno        # install Deno only (YouTube links)
uv run autoclipper setup-tools --show-urls        # list pinned URLs, filenames, SHA-256s and licenses
uv run autoclipper setup-tools --from-dir ./pkg   # offline install from pre-downloaded archives (SHA-256 verified)
```

When running the web app against `autoclipper serve`, missing tools can also be installed directly from the setup status icon in the app's top bar (calls `POST` / `GET /api/v1/tools/setup` and refreshes preflight automatically).

### Git hooks

After `pre-commit install`, the hooks run on the files you stage each time you `git commit`. The first commit takes a minute because pre-commit downloads the hook environments (needs network). Run all hooks on every file with `uv run pre-commit run --all-files`.

When a hook fixes files (Ruff, end-of-file or whitespace fixes, notebook output stripping), the commit stops. Review the changes, `git add` them and commit again. The large-file (500 KB) and private-key checks can't fix anything: unstage the file instead.

## Frontend (web/)

The Next.js app runs in browser mock mode by default, or against a local `autoclipper serve` backend when `NEXT_PUBLIC_API_ORIGIN` is set. These steps were tested on Windows 11 (Node 24.19.0) in PowerShell and Git Bash. CI runs the same checks on Ubuntu; nobody has tried them on macOS or Linux by hand yet.

**Node version.** `web/.nvmrc` pins Node **24** ("Krypton"). It was the Active LTS line when pinned on 2026-10-19, moves to Maintenance LTS on 2026-10-20, and is supported until 2028-04-30 ([Node.js release schedule](https://github.com/nodejs/Release#release-schedule)). Node 26 becomes Active LTS on 2026-10-28; moving to it means changing `.nvmrc` and `engines` in `web/package.json` together. Check with `node --version` (should print `v24.x`).

Install and run the dev server (<http://localhost:3000>):

```bash
cd web
npm ci
npm run dev
```

```powershell
Set-Location web
npm ci
npm run dev
```

### Running backend and frontend together

Start the FastAPI backend from the repository root (use `--jobs mock` if you want the built-in mock scenarios without Twitch credentials):

```bash
uv run autoclipper serve              # real pipeline jobs on http://127.0.0.1:8000
uv run autoclipper serve --jobs mock  # mock scenarios with real FFmpeg exports/highlights
```

Then configure `web/.env.local` (copied from `web/.env.example`) so the frontend calls the backend instead of browser mock mode:

```bash
cp web/.env.example web/.env.local
# web/.env.local contains: NEXT_PUBLIC_API_ORIGIN=http://127.0.0.1:8000
cd web
npm run dev
```

```powershell
Copy-Item web\.env.example web\.env.local
Set-Location web
npm run dev
```

Open <http://localhost:3000>. To switch back to browser mock mode without deleting `web/.env.local`, set `NEXT_PUBLIC_API_MODE=mock`. On a fresh checkout, browser mock mode needs its sample videos once: run `npm run mock-media` in `web/` (needs FFmpeg). `AUTOCLIPPER_CORS_ORIGINS` already allows `http://localhost:3000` and `http://127.0.0.1:3000` by default.

If you already have a downloaded copy of a VOD, the start page offers both **Upload or drop file** (which streams chunks to `<artifacts_dir>/uploads/` with progress and cancellation, validated by FFprobe) and **Use file path on this computer** (which reads an absolute path directly without copying). In both cases, the Twitch VOD link is still required for metadata, chat replay and viewer clips. From the CLI, pass the file with `--video`:

```bash
uv run autoclipper analyze <vod-url-or-id> --video /path/to/vod.mp4
uv run autoclipper highlights artifacts/analysis/<video_id>.json --video /path/to/vod.mp4
```

The file must cover the whole VOD from its start. If its length differs from Twitch's by more than 2 seconds, analysis fails with `video_mismatch`.

Completed uploads stay in `<artifacts_dir>/uploads/` for later previews and exports, even after deleting a job.

Run the same checks as CI before you push:

```bash
npm run lint && npm run typecheck && npm run format:check && npm run build
```

```powershell
# Windows PowerShell 5.1 has no &&, so this runs every check and you read each result.
npm run lint; npm run typecheck; npm run format:check; npm run build
```

`npm run format` fixes formatting. All scripts are listed in [`web/README.md`](../../web/README.md).

**Editor:** the ESLint, Prettier and Tailwind CSS IntelliSense extensions for VS Code, with Prettier as the formatter for files in `web/`.
## Configuration

`autoclipper` reads its settings once per run, from environment variables and from the `.env` file in the directory you run it in. Run it from the repository root, where you copied `.env.example`; parent directories are not searched. A variable set in the environment wins over the same variable in `.env`. Every variable is described in `.env.example`, and the code is `src/autoclipper/config.py`.

An untracked `.env` is convenient for local development. A shared worker or hosted deployment can supply the same variable names through its process environment or deployment secret configuration; no `.env` file is needed when those values are supplied. Keep Twitch credentials on the backend, rather than in browser-delivered frontend variables.

- An empty value (`TWITCH_CLIENT_ID=`) means unset. The Twitch credentials and the chat hash salt are only needed by the commands that use them; those stop with an error naming the missing variable.
- Relative paths in `AUTOCLIPPER_DATA_DIR` and `AUTOCLIPPER_ARTIFACTS_DIR`, and their defaults `./data` and `./artifacts`, are relative to the directory you run from. Use an absolute path to share one data folder between worktrees. `~` means your home directory.
- **Windows paths:** write them without quotes, even with spaces (`AUTOCLIPPER_DATA_DIR=D:\AutoClipper Data`), or with forward slashes. A network share works either way: `\\server\share\data` unquoted, or `//server/share/data`. Inside quotes python-dotenv decodes backslash escapes: in double quotes `"C:\new"` would contain a newline, and in single or double quotes `\\server` becomes `\server`, a folder on the current drive. AutoClipper rejects both instead of using them, and on Windows rejects any path that starts with a slash or backslash but has no drive letter.
- `AUTOCLIPPER_CORS_ORIGINS` lists the browser origins allowed to call `autoclipper serve` (comma-separated; default the local Next.js dev server on port 3000). An empty or whitespace value uses the default, and a value with no origins (such as `,`) is an invalid setting instead of allowing every origin.
- `AUTOCLIPPER_DESKTOP_SESSION_TOKEN` enables authentication for `autoclipper serve` on loopback. The Windows launcher generates it and passes it through the backend process environment. Leave it blank in `.env` for normal development.
- `AUTOCLIPPER_EXPORT_REGION` picks the part of the source frame vertical clips show, as `x,y,width,height` fractions of the frame (for example `0.25,0,0.5,1`), cropped to 9:16 around its center. Empty means a center crop.
- `AUTOCLIPPER_EXPORT_FACECAM_REGION` sets the default facecam rectangle (`x,y,width,height` fractions of the frame) for `--layout stacked` (#68) and `--layout screenshare` (#260); a per-clip `--facecam-crop` wins over it. It takes precedence over facecam detection (#191); per-channel presets in `configs/channels.yaml` are the fallback when no facecam is detected. Detection uses `opencv-python-headless`, which has no wheel for Intel Macs on macOS 13 or older or for Windows on ARM (uv would have to build it from source there); if OpenCV is missing at run time detection is skipped (preset or center crop) instead of failing the export.
- `AUTOCLIPPER_FACE_MODEL_DOWNLOAD` (default `true`) lets facecam detection download its face detector, YuNet (about 230 KB, checked against a pinned SHA-256), into `<artifacts dir>/cache/models/` the first time it needs it (#301). With `false`, offline, or behind a proxy that blocks `huggingface.co`, detection uses OpenCV's built-in Haar cascade, which misses angled and dim faces. To install it by hand, put `face_detection_yunet_2023mar.onnx` from OpenCV Zoo's `face_detection_yunet` model there; a file that fails the checksum is ignored. The streamer's facecam, once found, is remembered per VOD and channel in `<artifacts dir>/facecam/`; delete that folder to forget it.
- `AUTOCLIPPER_CHAT_PROGRESS` (default `true`) makes `autoclipper serve` read TwitchDownloaderCLI's `Downloading N%` status lines while a job downloads the chat replay, so the progress page shows the chat step's percentage and the time left follows it (#333). Only the number is read; nothing from the tool's output is logged. Set it to `0` (or `false`) to run the tool exactly as before, with no percentage: the kill switch if a tool version's output ever causes trouble. Restart `autoclipper serve` after changing it.
- `AUTOCLIPPER_WHISPER_MODEL` is the faster-whisper model used for captions (`tiny`, `base`, `small`, …; default `base`). Captions need the optional extra: `uv sync --extra captions`. The model downloads on first use.
- `AUTOCLIPPER_TOOLS_DIR` overrides AutoClipper's per-user managed tools folder (default: `%LOCALAPPDATA%\AutoClipper\tools` on Windows, `~/Library/Application Support/AutoClipper/tools` on macOS, `$XDG_DATA_HOME/autoclipper/tools` or `~/.local/share/autoclipper/tools` on Linux).
- `AUTOCLIPPER_FFMPEG_PATH`, `AUTOCLIPPER_FFPROBE_PATH`, `AUTOCLIPPER_TWITCH_DOWNLOADER_PATH` and `AUTOCLIPPER_DENO_PATH` optionally point to explicit executable paths. Tool discovery checks explicit config path → managed tools folder → `PATH`.
- **Malformed lines:** a line python-dotenv can't parse (for example an unclosed quote), or a `.env` that isn't UTF-8, stops every command with exit code 1 and the line number. AutoClipper never skips the line and falls back to a default.
- `.env` may only contain AutoClipper's variables, so a misspelled name is caught. An invalid value or an unknown name stops every command with `Error: invalid settings ...` and exit code 1. The message names the variable but never shows its value.

### The app's scorer

By default `autoclipper serve` jobs and a plain `autoclipper analyze <vod>` rank with the app's trained model: `view-ranker-v1`, a LightGBM ranker averaged over 5 seeds ([exp-012](../../experiments/exp-012-better-ranking/README.md); the bundle's `MODEL_CARD.md` has its training data, results and limits). On 10 streamers it had never seen it found more of the biggest clips than the rules it falls back to, on a small test.

- **Where it comes from:** the first analysis (or `serve`'s background warm-up at startup) downloads `view-ranker-v1.zip` (about 0.5 MB) from the `model-view-ranker-v1` GitHub release, checks it against the SHA-256 pinned in `autoclipper.models.app_model`, and unpacks it into `<artifacts dir>/cache/models/view-ranker-v1/`. The whole download must finish within 45 s (and each read within 15 s), so a slow connection holds an analysis up for about a minute at most before it falls back. Later runs load it from there without the network; a cached bundle whose files no longer load is downloaded again. A process loads it once. Its first load imports LightGBM, a few seconds on a warm disk and longer on a cold one, which `serve`'s warm-up takes off the first job.
- **When it can't be used**, the analysis never fails because of it. It ranks with `chat_loudness` plus the ranking rules (and viewer clips), records `scorer.name` `chat_loudness`, and logs one line: `WARNING ... scorer fallback video_id=<id> reason=<reason> using=chat_loudness`. Reasons: `not_downloaded` (downloads turned off and nothing usable cached), `download_failed` (also a disk error or the time limit), `checksum_mismatch`, `bad_archive`, `load_failed`, `score_failed`, `unexpected_error`, `chat_missing` / `audio_missing` (the model needs both), and `feature_mismatch`: this run's features aren't the versions the model was trained on (`chat-v2+lexicon-v2`, `reactions-v1+lexicon-v2` and `audio-v1` for `view-ranker-v1`, pinned in `autoclipper.models.app_model` beside its checksum), for example after editing `configs/lexicon.yaml` or passing another `--lexicon`. Any failure to find, download or load it is remembered for 5 minutes, then tried again; `serve` also logs one WARNING at startup when its warm-up fails.
- `AUTOCLIPPER_SCORER` (default `model`): set `AUTOCLIPPER_SCORER=chat_loudness` to switch the model off and always rank with the rules. Restart `autoclipper serve` after changing it.
- `AUTOCLIPPER_MODEL_DIR`: an unpacked bundle folder to use instead of the release (for example the `view-ranker-v1/` folder `scripts/build_app_model.py` writes); nothing is downloaded. Its feature versions come from its `build.json`; without them it can't be checked, and the first load logs one WARNING saying so.
- `AUTOCLIPPER_MODEL_DOWNLOAD` (default `true`): `false` never downloads, so only a cached or `AUTOCLIPPER_MODEL_DIR` bundle is used (the tests set this).
- **Explicit choices are strict:** `analyze --scorer NAME` and `analyze --model RUN` use exactly that scorer, never the app's model and never a fallback; a run that can't load fails with its error.
- **Check which ranked a result:** its `scorer` field reads `{"kind": "trained_model", "name": "view_ranker", "run_id": "view-ranker-v1"}` for the model and `{"kind": "heuristic", "name": "chat_loudness", ...}` after a fallback. `analyze` prints the name in its `analyzed ... scorer=` log line.
- **Rebuilding the bundle** needs exp-012's private development data and a clean checkout: `uv run --locked python scripts/build_app_model.py --bundle <data>` writes `artifacts/app-model/view-ranker-v1.zip` and prints its SHA-256. The same commit, data and locked packages give the same bytes; the bundle records its commit (`build.json`). A new bundle means a new release tag and model ID and a new pinned checksum. `lightgbm-v1`, the model before, still works through `AUTOCLIPPER_MODEL_DIR`.

### The AI helper

The optional AI helper (#385) is **off by default** and needs no `.env` setting: turn it on in the app's **Settings → AI helper** with your own DeepSeek API key (from the DeepSeek platform's API keys page). **Test key** checks the key by listing DeepSeek's models, which costs nothing; **Save and turn on** saves it and switches the helper on for new analyses. Each analysis then sends the text of the clips it shows, up to 20 (chat messages and any cached transcript, never audio or video), in at most 4 requests and waits at most 35 s; DeepSeek bills those requests to your account. The key is saved only in `ai-helper.json` next to the library database (`<artifacts dir>/` with `autoclipper serve`, the app's data folder in the downloaded app); delete that file, or press **Remove key**, to forget it. What exactly is sent: [data handling § 2](../data/data-governance.md#2-chat). If a call fails, the results show the usual reasons and say why.

### Storage and cleanup

The app's **Settings → Storage** shows disk use in plain groups and frees space safely ([API contract § 9.13](../architecture/api-contract.md#913-storage-and-cleanup)):

- **Downloaded videos and audio** — `data/raw/audio`, `data/raw/video` and `data/interim/audio`; deletes all of them or one video at a time. Analysis results, processed tables, transcripts and videos you added stay. Twitch clip exports and highlights videos download the segments they need again; a YouTube video's downloaded copy needs a re-analyze to download again before exporting. Cached previews keep playing.
- **Videos you added** — the app's copies of videos you uploaded, in `artifacts/uploads`. Your original files, results and finished clips stay; to preview or export from one of these videos again, add it and analyze it again.
- **Rendered clips and highlights** — files under `artifacts/exports` and `artifacts/highlights`; copies in your set output folder are never deleted. The analyses stay, so clips and highlights can be rendered again.
- **Working files and caches** — previews, filmstrips, transcripts, facecam detections, caption caches, model caches and the mock sample; they rebuild or download when needed.
- **Kept** — analysis results, remembered webcam positions, the library database, profiles, settings, the AI helper key, CLI-trained models/reports/features and processed data are never deleted here; neither are your output folder, `.env` Twitch keys or installed tools.

Cleanup refuses while a job, clip render, copy (running or waiting) or media fetch is active (per-video cleanup only checks that video), never follows symlinks or junctions, never deletes folders themselves (only empty folders left under cleaned roots) and reports any files it couldn't remove. The demo server (`autoclipper serve --jobs mock`) shows the sizes but never deletes anything.

## Twitch credentials

1. Log in at <https://dev.twitch.tv/console> (two-factor auth must be enabled on the account).
2. **Register Your Application.** Name: anything unique. OAuth redirect URL: `http://localhost`. Category: *Analytics Tool*. Client type: *Confidential*.
3. Copy the **Client ID** and generate a **Client Secret**. Supply `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` through `.env` or the environment. With `autoclipper serve` running, the web app's **Settings > Twitch keys** also works: it checks the keys with Twitch and writes them into the `.env` of the folder you started the server from ([API contract § 9.12](../architecture/api-contract.md#912-twitch-keys)). Keys set in the environment can't be changed there.
4. The team shares one registered app (already done, #4). Reuse its credentials on development machines and collection workers, sharing them privately and keeping them out of git and logs. Hosted instances can use deployment-managed environment variables.
5. **If the secret is ever committed or pasted somewhere public,** generate a new Client Secret in the console right away and update everyone's `.env`. Deleting it from git history doesn't undo the leak.

## Chat hash salt

The chat parser replaces every chatter's username and user ID with a salted hash, and the pseudonymized messages are kept in `data/interim/chat/` ([data handling](../data/data-governance.md#2-chat)). Hashes only need to be consistent within one VOD (for unique-chatter counts), so each machine can use its own salt. Use the same salt for all of your own ingests, and never commit it.

To make a salt, generate a long random value and set `AUTOCLIPPER_CHAT_HASH_SALT` in `.env` or the environment:

```bash
uv run python -c "import secrets; print(secrets.token_hex(32))"
```

Code that pseudonymizes gets the salt with `get_settings().require_chat_hash_salt()` and hashes with `autoclipper.privacy.pseudonymize()`; without a salt it stops with an error naming the variable.

## Editor setup

- **VS Code:** accept the recommended extensions when you open the folder (listed in `.vscode/extensions.json`): Python, Pylance, Ruff, EditorConfig, Even Better TOML and markdownlint. Pylance reads the Pyright settings in `pyproject.toml`.
- Use the project's `.venv` interpreter (`uv sync` creates it): *Python: Select Interpreter* → `.venv`.
- Format on save with Ruff.

## Windows notes

- Use **Git Bash** or **PowerShell**. The setup steps above are given and tested for both.
- `.gitattributes` enforces LF except Windows `.bat`, `.cmd` and `.ps1` scripts (CRLF). Match `.editorconfig`; do not reset/re-checkout unrelated work to fix a warning.
- Long paths: `git config --global core.longpaths true` if you hit path-length errors.
- Make sure `ffmpeg` and `TwitchDownloaderCLI` are on `PATH` in the shell your editor uses.

## Disk space

A development install is about **2 GB** before any VODs (measured Dec 2026): `.venv` ~0.95 GiB, `web/node_modules` ~0.5 GiB, `web/.next` ~0.55 GiB. `data/` and `artifacts/` have no cap: a normalized WAV is ~115 MiB per VOD-hour, uploads and YouTube downloads can be gigabytes, and every export stays until deleted. One working checkout held 22 GiB of `data/` and 5 GiB of `artifacts/`. Delete what you no longer need, or point `AUTOCLIPPER_DATA_DIR` / `AUTOCLIPPER_ARTIFACTS_DIR` at another folder or drive.

Caches outside the checkout are shared by all your projects (sizes measured on one PC, Dec 2026):

| Cache | Size seen | Safe to reclaim |
|---|---:|---|
| uv cache | ~5 GiB (AutoClipper's locked packages ~255 MiB) | mostly hardlinks into installed packages (including the Windows app's `runtime/uv-cache`), so deleting it frees almost nothing (~1 MiB measured) and only makes later installs download again; leave the app's `runtime/uv-cache` alone |
| npm cache | ~8.6 GiB | `npm cache clean --force` (next `npm ci` downloads again) |
| pytest temp (`%TEMP%\pytest-of-<user>`, `${TMPDIR:-/tmp}/pytest-of-<user>`) | ~1.3–1.9 GiB (mostly WAVs) | delete `pytest-*` folders older than a day when no tests are running |
| Hugging Face models (`%USERPROFILE%\.cache\huggingface\hub`, `~/.cache/huggingface/hub`) | ~1.1 GiB | delete unused `models--Systran--faster-whisper-<model>` folders; the default `base` model (~141 MiB) downloads again when captions need it |
| Playwright browsers (`%LOCALAPPDATA%\ms-playwright`, `~/Library/Caches/ms-playwright`) | ~743 MiB | remove if you don't run web e2e; reinstall with `npx playwright install chromium` in `web/` |

**Windows (PowerShell):**

```powershell
npm cache clean --force
Get-ChildItem "$env:TEMP\pytest-of-$env:USERNAME" -Directory -ErrorAction SilentlyContinue |
  Where-Object LastWriteTime -lt (Get-Date).AddDays(-1) | Remove-Item -Recurse -Force
Remove-Item -Recurse -ErrorAction SilentlyContinue "$env:USERPROFILE\.cache\huggingface\hub\models--Systran--faster-whisper-base.en"
Remove-Item -Recurse -ErrorAction SilentlyContinue "$env:LOCALAPPDATA\ms-playwright"
```

**macOS:**

```bash
npm cache clean --force
find "${TMPDIR:-/tmp}/pytest-of-$(whoami)" -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf {} + 2>/dev/null
rm -rf ~/.cache/huggingface/hub/models--Systran--faster-whisper-base.en
rm -rf ~/Library/Caches/ms-playwright
```

Only delete Hugging Face model folders you don't use; `base` is the default model (`base.en` is an example of an unused one). Don't remove pytest temp folders while tests are running.

## AI agent setup

- **Claude Code:** reads `CLAUDE.md` (which imports `AGENTS.md`) automatically. Run it from the repo root.
- **Codex and others:** read `AGENTS.md`.
- Task workflow: [AGENTS.md](../../AGENTS.md); publication and review: [CONTRIBUTING](../../CONTRIBUTING.md).

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `Error: invalid settings in the environment or …` | The lines below it name each bad variable. Fix the value, or remove or rename a line that isn't in `.env.example` ([Configuration](#configuration)). |
| `… .env has lines that can't be parsed (line N)` or `… is not valid UTF-8 text` | Fix that line of `.env` (usually an unclosed quote), or save the file as UTF-8. |
| `TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not set, but calling the Twitch API needs them` | Fill both in `.env` ([Twitch credentials](#twitch-credentials)), and run the command from the directory that holds `.env`. |
| `401 Unauthorized` from Helix | Wrong client ID/secret, or an expired token. The client should refresh automatically. Check `.env`. |
| `429 Too Many Requests` | Rate limit hit. The client should back off. If you see it often, lower concurrency. |
| yt-dlp fails on Twitch | Update it: `uv lock --upgrade-package yt-dlp && uv sync` |
| TwitchDownloader output schema changed | Pin the previous release and open a `bug` issue |
| `ffmpeg: command not found`, or AutoClipper reports `'ffmpeg' was not found on PATH` | Not on `PATH`. Restart the terminal after installing. |
| `uv: command not found` / `'uv' is not recognized` | Not on `PATH` yet. Open a new terminal after installing uv (see the Windows note above). |
| ``The lockfile at `uv.lock` needs to be updated, but `--locked` was provided`` (CI or locally) | `pyproject.toml` changed without a new lock. Run `uv lock` and commit `uv.lock` with `pyproject.toml`. |
| uv warns `Failed to hardlink files; falling back to full copy` | Harmless. The clone and uv's cache are on different drives. Set the environment variable `UV_LINK_MODE=copy` to silence it. |
| `npm warn EBADENGINE` in `web/` | You're not on Node 24. Switch versions (see [Frontend](#frontend-web)). |
| npm warns that `unrs-resolver` install scripts were blocked (seen with npm 11.19 and 12.2) | Harmless. Its native binary comes from an optional dependency; the blocked script is only a fallback. Don't approve it unless something breaks. |
| `npm audit` reports high-severity `braces` advisories in `web/` | Comes from the lint toolchain (`eslint-config-next` → `fast-glob`), not from app code, and has no fixed version yet. Don't run `npm audit fix --force`: it downgrades `eslint-config-next` to v14. |
