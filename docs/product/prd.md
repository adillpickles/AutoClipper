# Product Requirements Document: AutoClipper

| | |
|---|---|
| **Status** | Current. The MVP is built. Scope set 2026-10-31: two outputs (vertical clips and a highlights video), flexible collection, storage and delivery defaults. |
| **Last updated** | 2026-12-22 |
| **Related** | [Roadmap](roadmap.md) · [Architecture](../architecture/overview.md) · [API contract](../architecture/api-contract.md) · [Modeling plan](../ml/modeling-plan.md) · [Evaluation](../ml/evaluation.md) |

## Scope at a glance

**The MVP, end to end by demo night:** give the app a Twitch VOD → it pulls the chat and audio → it scores every moment of the stream → it comes back with the **top moments as ready-made vertical clips** (9:16, captioned; the default count scales with the analyzed length, 5–20 clips, or the user chooses 1–20), ranked, each with a one-line reason → the user previews, nudges start/end if needed, and downloads them one by one or all at once, **or turns the top moments into one highlights video** to watch.

| Priority | What's in it |
|---|---|
| **Must (MVP)** | VOD in (Twitch link, or an already-downloaded VOD plus its link) · download chat with TwitchDownloader and audio with yt-dlp · viewer-clip list from the Twitch API · chat and audio features for every few seconds of the VOD · baselines (random, biggest chat spike, loudest moment, chat + loudness) and a trained model (logistic regression, then LightGBM) tested on a streamer it never saw · top clips auto-rendered as 9:16 MP4s with burned-in captions (automatic count 5–20 by analyzed length, or chosen 1–20) · results screen: ranked clip cards with preview, score ring and title (one-line reason in a tooltip) · trim and re-export · download · **highlights video**: the top moments joined into one 16:9 video |
| **Should (polish)** | Laughter/scream/cheer detection with a pretrained audio model · speech (Whisper) signals for the shortlist · an LLM rerank of the top ~30 moments that also writes the reason and a title · clip start/end snapped to natural speech pauses · a whole-VOD timeline/heatmap view · signal-by-signal comparison · blind taste test with classmates · caching analyzed VODs |
| **Could (stretch)** | Facecam stacked over gameplay (smart crop) · track channels and auto-analyze each new VOD · desktop app download plus a project website · video signals (scene cuts, motion) · thumbs up/down feedback · Docker |
| **Won't (this semester)** | Clipping live streams in real time · auto-posting to TikTok, Reels or Shorts · training video models from scratch · predicting TikTok/Reels views · Kick input · accounts and payments · mobile app |

**Editing stays small:** trim on the clip timeline, a 9:16 crop (center crop or a named layout), captions on/off with a choice of style, and picking which moments go into the highlights video. No effects beyond these export choices.

**The model goal** is to beat the baselines on a streamer it never trained on. If it doesn't, we say so; the app still ships with the best scorer we have.

---

## 1. Summary

AutoClipper turns a long Twitch VOD into its best moments. It reads the two cheapest, strongest signals of a great moment, **chat going wild** and **the streamer getting loud**, scores every few seconds of the stream, and hands back two things:

- **Vertical clips:** the top moments as ranked, captioned 9:16 clips (20–45 s each by default; automatic count 5–20 by analyzed length, or chosen 1–20), ready to post on TikTok, Reels or Shorts.
- **A highlights video:** the same top moments, in stream order, joined into one 16:9 video for someone who wants to watch the best of the stream.

Viewer-made clips on Twitch tell us which moments people already cared about. We use them as training examples, not as the answer: the app also finds moments nobody clipped.

**One-line pitch:** *Someone had to scrub an 8-hour stream to find those 30 seconds. AutoClipper finds them for you.*

## 2. Problem

**Clipping is a real side hustle, and watching a whole VOD is a big ask.** Popular streamers' highlights are reposted by clip accounts, and fans who missed a stream want the best parts. The bottleneck is finding and formatting the moments:

1. **Scrubbing is slow.** Streams run 4–10+ hours.
2. **Viewer clips are noisy.** Big streams produce hundreds of duplicate, inside-joke or badly trimmed clips.
3. **Small or fresh streams have few clips,** and small streamers rarely have a community of clippers.
4. **Formatting is busywork.** Turning 16:9 gameplay+facecam into a captioned 9:16 short, or stitching moments into a recap, is repetitive.

## 3. Users

| User | Wants | Main output |
|---|---|---|
| **Clipper/editor** | Ready-to-post clips from a stream without watching it | Vertical clips |
| **Small streamer** | Clips of their own broadcasts without hiring an editor or having clippers | Vertical clips (and a highlights video for YouTube) |
| **Viewer/fan** | The best parts of a stream they missed, in one video | Highlights video |

All three use the same app and the same analysis; only the export differs.

## 4. The app experience

The analysis is a black box to the user; the output is finished video.

1. **Start.** Paste a Twitch VOD link for metadata, chat and viewer clips, or a YouTube video link. If you already downloaded the VOD, upload or drop the video file, or paste its absolute path when the server runs on the same computer.
2. **Wait.** A progress screen: "Downloading chat… Listening to audio… Finding moments… Rendering clips (4 of 12)".
3. **Results.** When analysis finishes, the app opens the results by itself. A grid of clip cards in rank order: 5 to 20 by the stream's length, or the number the user chose (1–20). Each card shows the vertical clip (playable), its rank and 0–100 score ring, and its length. Its title is on the card; the one-line reason, e.g. "Chat exploded to 9× normal and the streamer screamed", is in a tooltip and in the list and the clip pop-up.
4. **Adjust.** Open a card to trim it on the clip timeline and re-render, or change its captions (on/off and style) or framing layout.
5. **Download or share** one clip or all of them. A Share button sends a finished clip or highlights video to another app through the browser's share sheet where it can (the MP4 itself, or the caption and link), and offers "Copy title, channel and VOD link" (title, channel and a Twitch VOD link at the moment) and "Copy VOD link at this moment"; Download sits beside it. Posting to TikTok or YouTube directly is out of scope.
6. **Highlights video.** A "Make highlights video" button joins the top moments (all of them by default; untick any you don't want; uses your trims) in stream order into one 16:9 video, then offers it for download.

A whole-stream timeline with the top moments highlighted is a Should, as a secondary view. It works like a video editor's timeline: a scrub bar across the VOD with shaded and numbered spans for the ranked moments, hover or drag to see the time, the moment there and a preview frame when the video is available, and click to open that moment.

## 5. Delivery

- **Initial setup.** `autoclipper serve` starts the backend and the app opens in the browser. A team laptop is the first demo target; the core flow needs no hosting service.
- **Collection and storage.** Download a VOD once and reuse its media and processed tables. A team machine, shared drive, collection worker or hosted storage can supply the same versioned inputs. No teammate needs to repeat another person's completed downloads.
- **Distribution (Could):** a project website that explains the project, shows a demo video, links the repo and offers a packaged download (#70). It can also link to a hosted app when one is available.
- **Hosted deployment is an option.** Choose it when it improves access or the demo and fits available resources. Extend the [API contract](../architecture/api-contract.md), job persistence and media-input handling as the deployment needs; these are implementation choices within the project.

## 6. Goals and non-goals

| # | Goal | How we'll know |
|---|---|---|
| G1 | Find the moments worth clipping | Our top 10 overlap viewer clips more often than the baselines, on a streamer the model never saw |
| G2 | Find moments nobody clipped | Discovery works from chat + audio alone; checked in the taste test |
| G3 | Hand back finished video | Correct trim, 9:16 clips and a 16:9 highlights video, readable captions, plays everywhere |
| G4 | Be easy to use | A classmate goes from VOD to downloaded clip and highlights video without help |
| G5 | Credible data science | Reproducible evaluation; which signals matter |

**Non-goals:** auto-publishing, Kick input, end-to-end video models, live clipping, predicting short-form views, accounts and billing.

## 7. Functional requirements

### Ingestion

- Accept a Twitch VOD link or ID; resolve its metadata (channel, duration, muted segments) with the Twitch API.
- Accept an already-downloaded VOD file (plus its link for chat and clips) instead of downloading again.
- Fetch the VOD's viewer clips (clip position in the VOD — Helix reports the clip's end, see [labeling § 2](../data/labeling.md#2-from-clips-to-moments) — duration, views) with the Twitch API.
- Download the chat replay with TwitchDownloader; hash usernames and redact mentions at parse time; keep the pseudonymized messages and compute per-window totals.
- Download audio-only with TwitchDownloader or yt-dlp; report missing or muted audio.
- Cache downloads and processed tables locally so re-running a VOD is fast.

### Analysis

- Merge overlapping viewer clips into one moment.
- Compute chat and audio features for every window (see [features](../ml/features.md)).
- Score every window with the selected scorer (a baseline or the trained model).
- Turn scores into candidate moments (20–45 s by default) across the whole VOD, including parts nobody clipped and VODs with zero clips.
- For each candidate return rank, score, start/end in VOD seconds and its strongest signals, which the app turns into a one-line reason.

### Export

The cutting rules are in [architecture § Export](../architecture/overview.md#46-export); the API is in the [API contract](../architecture/api-contract.md).

- **Vertical clips.** Cut the selected interval from the source video exactly as trimmed (times are already aligned; no extra chat-lag shift). Reframe to 9:16 by center crop or a configured region (smart crop is a Could). Burn in captions from speech-to-text (faster-whisper). Output H.264/AAC MP4, 1080×1920, at most 90 s.
- **Auto-render.** When analysis finishes, the server renders what the job asked for before anyone opens the results (#187, #268): clip exports of the job's `clip_count` candidates (automatic 5–20 by analyzed length, or the user's chosen 1–20) with the job's layout, captions (on when `/health` reports `captions_available`, unless the job turned them off) and caption style, and a highlights video of the same moments when the job asked for one. The results page asks for the same exports, gets those renders back instead of new ones, falls back to uncaptioned exports when captioning fails for a clip, and fills in the cards as they finish; the highlights dialog opens on the job's video.
- **Re-analyze.** Analyzing a VOD again reuses its finished analysis. A "Re-analyze" action on the results page and in the Library's ⋯ menu (each with a confirm) runs a fresh analysis of the same VOD and video source, which then replaces the old one in the Library (#187).
- **Highlights video.** On request, join the chosen moments (default: the job's clips with their current trims, automatic 5–20 by analyzed length or chosen 1–20) in stream order into one H.264/AAC MP4 at 1920×1080, original framing, with a 0.5 s fade between moments, captions optional (off by default), at most 15 minutes.

### Interface

- CLI commands for the pipeline, exports and experiments (`autoclipper analyze`, `export`, `highlights`, `train`, `evaluate`).
- A local web app (FastAPI + Next.js, [web stack](../decisions/0007-web-application-stack.md)) following § 4.

## 8. Non-functional requirements

| Requirement | Target |
|---|---|
| Runs on a student laptop without a GPU | Chat + audio features for a 6-hour VOD in ≤ 10 minutes, excluding download |
| Reproducibility | Any reported metric regenerates from a commit + dataset version + seed |
| Cross-platform | Windows, macOS, Linux |
| Polite API use | Respects Twitch API rate limits |
| Robustness | Handles missing chat, deleted VODs, muted audio, clips without a VOD timestamp |

## 9. Success metrics

See [evaluation](../ml/evaluation.md). In short, starting simple:

| Stage | Metric | Must beat |
|---|---|---|
| First | **Hit rate@10**: of our top 10 moments (evaluation remains at 10 independent of the app's clip count), how many overlap a real viewer clip, on a held-out streamer | Random, chat spike, loudness, chat + loudness |
| Next | Recall of the most-viewed clips; NDCG@10 weighted by clip views | Same |
| Polish | Blind taste test: classmates rate our clips vs. the chat-spike baseline's (1–5) | Chat-spike baseline |

> **Results so far:** the first model did not beat the rules on the held-back streamer ([exp-009](../../experiments/exp-009-held-out-test/README.md)). The model the app uses now beat them on 10 streamers it had never seen, by a small margin on a small test ([exp-012](../../experiments/exp-012-better-ranking/README.md)). The blind taste test (#69) has not been run.

## 10. Constraints

- **Team:** four students, part time, building with AI coding agents.
- **Compute:** start with laptops and available free resources; choose shared workers or hosting to fit the workload and budget.
- **Data:** Twitch API for metadata and viewer clips; TwitchDownloader and yt-dlp for chat, audio and video ([data sources and delivery](../decisions/0011-data-sources-and-local-delivery.md)). These tools are unofficial and can break when Twitch changes things.
- **VOD expiry:** Twitch deletes VODs after 7–60 days, so download the pilot VODs early.

## 11. Risks

Main implementation challenges:

1. **Downloader tools break** → pin versions, download early, keep local copies.
2. **Noisy labels** (duplicate clips, clips that start late) → merge clips into moments, generous time matching.
3. **Scope creep** → nothing from Should/Could until the MVP runs end to end.

## 12. Milestones

See [roadmap](roadmap.md).
