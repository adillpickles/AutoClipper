<div align="center">

# AutoClipper

**Turn a long Twitch stream into its best clips, ready to post.**

### [▶ Try it in your browser](https://tryautoclipper.vercel.app/?tour=1) &nbsp;·&nbsp; [🌐 Website](https://getautoclipper.vercel.app) &nbsp;·&nbsp; [⬇ Download for Windows](https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe)

<img src="docs/img/hero.gif" width="960" alt="The headline 'Turn a long Twitch VOD into' ends with rotating words: clips worth posting, a week of posts, your best moments, a highlights reel. Below it, AutoClipper's top 10 results for a real Jynxzi stream.">

</div>

## See it run

<img src="docs/img/walkthrough.gif" width="960" alt="Someone pastes a Twitch link, opens the ranked results, plays a captioned clip with its score and reasons, then trims it in the clip editor and exports it.">

Paste a link, get ranked clips, trim one, export. [**Try it yourself →**](https://tryautoclipper.vercel.app/?tour=1)

## What it looks like

<table>
  <tr>
    <td width="50%"><img src="site/assets/shot-start.webp" alt="The start page: a box for a Twitch VOD or channel link, output choices and recent streams."><br><sub><b>Start:</b> paste a VOD link</sub></td>
    <td width="50%"><img src="site/assets/shot-results.webp" alt="The top 10 moments of a real stream as a grid of vertical clips, each with a score and a title."><br><sub><b>Results:</b> the top 10 moments, ranked</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="site/assets/shot-popup.webp" alt="One clip open beside its score, its chat, audio and viewer-clip grades and a one-line reason."><br><sub><b>Clip:</b> score, grades and why it was picked</sub></td>
    <td width="50%"><img src="site/assets/shot-editor.webp" alt="The clip editor: a 9:16 split-facecam preview over a timeline with a filmstrip, waveform and chat lane."><br><sub><b>Editor:</b> layout, captions and trim</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="site/assets/shot-highlights.webp" width="50%" alt="A finished 16:9 highlights video of the stream's top moments, with Download and Share."><br><sub><b>Highlights:</b> the best moments in one video</sub></td>
  </tr>
</table>

## What it does

- Finds a stream's 10 best moments from chat and audio.
- Cuts each one to a 9:16 clip with captions.
- Explains every pick with a score and a short reason.
- Lets you trim, crop and style captions before you download.
- Joins the best moments into one 16:9 highlights video.

## How it works

<table>
  <tr>
    <td width="33%" valign="top" align="center"><img src="site/assets/step-link.webp" alt="A Twitch VOD link pasted into the start page."><br><b>1. Paste a link</b><br><sub>Any Twitch VOD. A downloaded copy works too.</sub></td>
    <td width="33%" valign="top" align="center"><img src="site/assets/step-signals.webp" alt="A moment scored 76: chat B, audio A, viewer clips B."><br><b>2. Read the stream</b><br><sub>Chat, loudness and viewer clips, across the whole stream.</sub></td>
    <td width="33%" valign="top" align="center"><img src="site/assets/step-clip.webp" width="34%" alt="A vertical clip: facecam on top, gameplay below, the caption 'What?'."><br><b>3. Rank and cut</b><br><sub>The top 10 become captioned vertical clips.</sub></td>
  </tr>
</table>

Today the app ranks moments with chat and loudness rules. A LightGBM model trained on viewers' own clips found about 1.5× as many of each stream's most-viewed moments, on streamers it never saw (top-clip recall@10: 39% vs 26%). It's being switched in. [Results →](experiments/exp-007-all-streamers/README.md)

## Built with

![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white) ![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white) ![LightGBM](https://img.shields.io/badge/LightGBM-2E7D32) ![scikit-learn](https://img.shields.io/badge/scikit--learn-F7931E?logo=scikitlearn&logoColor=white) ![Polars](https://img.shields.io/badge/Polars-CD792C?logo=polars&logoColor=white) ![faster-whisper](https://img.shields.io/badge/faster--whisper-412991) ![FFmpeg](https://img.shields.io/badge/FFmpeg-007808?logo=ffmpeg&logoColor=white) ![Next.js](https://img.shields.io/badge/Next.js-000000?logo=nextdotjs&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white) ![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white) ![Vercel](https://img.shields.io/badge/Vercel-000000?logo=vercel&logoColor=white)

## Team

Built by Adil, Harrison, Rashen and Shahad.

## Run it from source

```bash
bash scripts/demo.sh                                        # macOS, Linux
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1   # Windows
```

Needs [uv](https://docs.astral.sh/uv/) and [Node.js 24](https://nodejs.org/). Full guide: [setup](docs/development/setup.md).

---

<sub>[Docs](docs/README.md) · [Contributing](CONTRIBUTING.md) · Chat usernames are hashed; no stream recordings or secrets in git ([data handling](docs/data/data-governance.md)) · [MIT license](LICENSE) · Built at [CUNY Tech Prep](https://cunytechprep.org/)</sub>
