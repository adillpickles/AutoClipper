<div align="center">

# AutoClipper

![Python](https://img.shields.io/badge/Python_3.12-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white)
![LightGBM](https://img.shields.io/badge/LightGBM-2E7D32)
![scikit-learn](https://img.shields.io/badge/scikit--learn-F7931E?logo=scikitlearn&logoColor=white)
![Polars](https://img.shields.io/badge/Polars-CD792C?logo=polars&logoColor=white)
![faster-whisper](https://img.shields.io/badge/faster--whisper-412991)
![FFmpeg](https://img.shields.io/badge/FFmpeg-007808?logo=ffmpeg&logoColor=white)
<br>
![Next.js](https://img.shields.io/badge/Next.js-000000?logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-000000?logo=vercel&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**Turn a long stream or video into its best clips, ready to post.**

### [▶ Try it in your browser](https://tryautoclipper.vercel.app/?tour=1) &nbsp;·&nbsp; [🌐 Website](https://getautoclipper.vercel.app) &nbsp;·&nbsp; [⬇ Download for Windows or Mac](https://getautoclipper.vercel.app/#get)

<img src="docs/img/title-card.svg" width="100%" alt="Turn a long Twitch VOD into clips worth posting, a week of posts, your best moments, or a highlights reel.">

</div>

## The problem

Twitch streams run for hours, but the moments worth sharing add up to a few minutes. Clippers and small streamers find them by scrubbing through the recording by hand. Viewers who missed the stream have no quick way to catch up.

## What AutoClipper does

- Finds a stream's best moments from its chat, its audio and the clips viewers already made: 5 to 20 of them, by its length, or the number you choose.
- Cuts each one into a vertical 9:16 clip with burned-in captions.
- Gives every pick a score and a one-line reason.
- Lets you trim, crop and restyle a clip before you download it.
- Joins the best moments into one 16:9 highlights video to watch.
- Follows Twitch and YouTube channels: see their latest streams and videos and analyze one with a click.
- Works on YouTube videos too, ranked by YouTube's "Most replayed" data when a video has it.

## How it works

1. **Ingest.** Pull the VOD's details and viewers' clips from the Twitch API, then the chat replay and the audio. For a YouTube video, yt-dlp gets the details, the "Most replayed" curve, the video and any live chat replay.
2. **Windows.** Cut the stream into 10-second time windows.
3. **Features.** Measure each window's signals: how many people chat, how much they laugh, and how loud the stream is.
4. **Scoring.** A LightGBM ranking model (machine learning) rates every window. It learned from 36 streamers which moments viewers clipped and watched most, and reads only chat and audio, so it works on a stream nobody has clipped. Moments that viewers did clip then score higher. If the model can't run, the app uses chat plus loudness, with rules that play down silence, greetings and the stream's first and last 3 minutes ([results](#evaluation-results)).
5. **Top moments.** Pick the highest peaks, at least a minute apart, and move each clip's edges to nearby pauses.
6. **Clips.** FFmpeg cuts each moment and reframes it to 9:16. faster-whisper (speech-to-text) writes the captions.
7. **Highlights.** On request, join the top moments into one 16:9 video with short fades.

The app's **How it works** page shows how a real stream's clips were picked: [open it](https://tryautoclipper.vercel.app/how-it-works).

## Evaluation results

How many of a stream's 5 most-watched clips the app's top 10 found, on 30 streams from
10 streamers no model had seen, scored once:

| Ranking | Normal chat | Quiet chat (5% of chatters) |
|---|---:|---:|
| Random | 6% | 6% |
| Chat + loudness + rules (the fallback) | 25% | 18% |
| The model before (4 streamers) | 28% | 14% |
| **The model now (36 streamers)** | **34%** | **26%** |

The model beat the fallback on 6 of the 10 streamers and lost on 3. Ten streamers is a small
test: the 95% range of its lead is −4 to +22 points. These numbers leave viewers' own clips out.
Counting them added 14 to 16 points when the app had seen the early clips, and 3 points or less
for clips it hadn't seen. [The full test](experiments/exp-012-better-ranking/README.md)

## What it looks like

<table>
  <tr>
    <td width="50%"><img src="site/assets/shot-start.webp" alt="The start page: a box for a stream, video or channel link, output choices and recent streams."><br><sub><b>Start:</b> paste a stream or video link</sub></td>
    <td width="50%"><img src="site/assets/shot-results.webp" alt="The top moments of a real stream as a grid of vertical clips, each with a score and a title."><br><sub><b>Results:</b> the top moments, ranked</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="site/assets/shot-popup.webp" alt="One clip open beside its score, its chat, audio and viewer-clip grades and a one-line reason."><br><sub><b>Clip:</b> score, grades and why it was picked</sub></td>
    <td width="50%"><img src="site/assets/shot-editor.webp" alt="The clip editor: a 9:16 split-facecam preview over a timeline with a filmstrip, waveform and chat lane."><br><sub><b>Editor:</b> layout, captions and trim</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="site/assets/shot-highlights.webp" alt="Choosing the moments for the highlights video: 13 ticked in play order, 9:29 together, with a Make highlights video button."><br><sub><b>Highlights:</b> the best moments in one video</sub></td>
    <td width="50%"><img src="docs/img/walkthrough.gif" alt="Someone pastes a Twitch link, finds the stream's moments, plays a captioned clip with its score and reasons, then trims it in the editor and exports it."><br><sub><b>See it run</b> (waits cut)</sub></td>
  </tr>
</table>

<h3 align="center"><a href="https://tryautoclipper.vercel.app/?tour=1">▶ Try it yourself</a></h3>

## Getting started

**In your browser:** open the [sample](https://tryautoclipper.vercel.app/?tour=1).

**Windows 10 or 11:** download [`AutoClipper-Setup.exe`](https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe) and run it. The [Windows guide](docs/user/windows-app.md) covers the "Windows protected your PC" prompt and adding your Twitch keys.

**Mac (M1 chip or newer, macOS 14 or newer):** download `AutoClipper.dmg` from the [website](https://getautoclipper.vercel.app/#get). It shows the steps for opening it the first time, which are also in the [Mac guide](docs/user/mac-app.md).

**From source** (macOS, Linux or Windows). You need [Git](https://git-scm.com/), [uv](https://docs.astral.sh/uv/) and [Node.js 24](https://nodejs.org/). One script installs the rest, including FFmpeg, and opens the app:

```bash
git clone https://github.com/adillpickles/AutoClipper.git
cd AutoClipper
bash scripts/demo.sh                                        # macOS, Linux
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1   # Windows, or double-click scripts/demo.cmd
```

Twitch links need your own free [Twitch keys](docs/user/windows-app.md#add-your-twitch-keys); YouTube links work without them. To show the app to someone, follow the [demo runbook](docs/demo.md).

Or step by step:

```bash
uv sync --extra captions                 # Python 3.12 env with captions
uv run autoclipper setup-tools           # FFmpeg and TwitchDownloaderCLI
cp .env.example .env                     # add Twitch keys and a chat hash salt
uv run autoclipper serve                 # backend on http://127.0.0.1:8000; keep it running
# then, in a second terminal:
cd web && npm ci && cp .env.example .env.local && npm run dev   # app on http://localhost:3000
```

The full guide is [setup](docs/development/setup.md).

## Usage

```bash
# Rank a VOD's moments → artifacts/analysis/<video_id>.json
uv run autoclipper analyze https://www.twitch.tv/videos/2941757172
uv run autoclipper analyze <vod link> --video vod.mp4 --range 10:00-2:30:00   # your own file, part of the stream

# Cut one captioned vertical clip (seconds from the VOD's start)
uv run autoclipper export vod.mp4 --start 3720 --end 3755 --layout stacked --captions

# Join the top moments into a 16:9 highlights video
uv run autoclipper highlights artifacts/analysis/<video_id>.json --video vod.mp4 --count 8

# Start the backend API for the web app (--jobs mock: built-in test jobs, no Twitch keys)
uv run autoclipper serve
```

Every command has `--help`. The full list is in [AGENTS.md § 5](AGENTS.md#5-commands).

## Project structure

```text
src/autoclipper/   Python package: ingest, features, models, export, API, CLI
web/               Next.js web app
site/              landing page
scripts/           one-command demo, experiment and helper scripts
configs/           channels, ranking rules, training configs
experiments/       experiment write-ups and results
notebooks/         data exploration
packaging/         Windows installer and Mac app build
tests/             pytest suite
docs/              product, architecture, data, ML and development docs
```

## Documentation

- [Architecture](docs/architecture/overview.md) and [API contract](docs/architecture/api-contract.md)
- [Data model](docs/architecture/data-model.md) and [labels](docs/data/labeling.md)
- [Modeling plan](docs/ml/modeling-plan.md), [features](docs/ml/features.md), [scores and grades](docs/ml/scores-and-grades.md) and [evaluation](docs/ml/evaluation.md)
- [Experiments](experiments/README.md)
- [Project status](docs/project/status.md)
- [Data handling](docs/data/data-governance.md)
- [Every doc](docs/README.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [AGENTS.md](AGENTS.md)

## License

[MIT](LICENSE)

<p align="center"><sub>Built by Adil, Harrison, Rashen and Shahad at <a href="https://cunytechprep.org/">CUNY Tech Prep</a>.</sub></p>
