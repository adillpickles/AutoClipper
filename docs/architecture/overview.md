# Architecture Overview

| | |
|---|---|
| **Status** | The plan of record. Ingest, config, the FFmpeg runner and the synthetic dataset exist ([status](../project/status.md)); the rest is being built. |
| **Last updated** | 2026-10-31 |
| **Related** | [Data model](data-model.md) · [API contract](api-contract.md) · [Conventions](../development/conventions.md) · [Tooling](../decisions/0002-language-and-tooling.md) · [Storage](../decisions/0005-local-storage-parquet-duckdb.md) · [Application stack](../decisions/0007-web-application-stack.md) |

---

## 1. Design principles

1. **A pipeline of idempotent stages.** Each stage reads files and writes files. Re-running a stage with the same inputs produces the same outputs and skips work that's already done. This makes the system debuggable, cacheable and agent-friendly: every stage can be built and tested on its own.
2. **Files are the interface.** Stages communicate through versioned Parquet/JSON artifacts with documented schemas ([data model](data-model.md)), not through in-memory coupling. Any stage can be swapped as long as it honors the contract.
3. **Reusable processing, parallel interface development.** Pipeline logic lives in the `autoclipper` Python package; CLI/app adapters call it. Build UI and export prototypes with synthetic candidates while processing/ML develops. The product includes the complete app flow, initially runnable on a laptop and adaptable to hosted deployment.
4. **Cheap signals first.** Chat and audio are per-second numbers that are cheap to compute and strong. Video is expensive and optional ([build order](../decisions/0004-staged-scope-chat-and-audio-first.md)).
5. **Practical compute.** Start with laptop-scale chat/audio analysis. Shared workers, storage and hosted deployment can be added for the workload; the initial setup needs no cloud services.
6. **One time base.** Inside the pipeline, every position is **seconds from VOD start** (`*_s`). Wall-clock time is only used for metadata.

## 2. System context

```mermaid
flowchart LR
    user([Clipper / small streamer / viewer]) -->|VOD link or file| app[AutoClipper app]
    app -->|Helix API: videos, clips, users| twitch[(Twitch API)]
    app -->|chat replay - unofficial| tdl[TwitchDownloader CLI]
    app -->|audio/video download - unofficial| ytdlp[yt-dlp]
    app -->|ranked clips, 9:16 MP4s, highlights video| user
    tdl --> twitch
    ytdlp --> twitch
```

## 3. Pipeline

```mermaid
flowchart TD
    subgraph ingest [1 · Ingest]
        A1[Resolve VOD metadata<br/>Get Videos] --> A2[Fetch viewer clips<br/>Get Clips]
        A1 --> A3[Download chat replay<br/>+ pseudonymize]
        A1 --> A4[Download audio only]
    end
    subgraph label [Training and evaluation annotations]
        B1[Merge overlapping clips<br/>into moments]
        L[Annotate windows<br/>+ saved split]
    end
    B2[Slice VOD into unlabeled windows]
    subgraph feat [3 · Features]
        C1[Chat features per window]
        C2[Audio features per window]
        C3[Video features per window<br/>stretch]
    end
    subgraph model [4 · Scoring and candidates]
        D1[Viewer-clip moments]
        D2[Score every window<br/>baseline or trained model]
    end
    subgraph export [5 · Export]
        E1[Get video segment<br/>download or local file] --> E2[Exact trim]
        E2 --> E3[9:16 reframe] --> E4[Captions] --> E5[Vertical clip MP4]
        E2 --> H1[Join top moments<br/>16:9, fades] --> H2[Highlights video MP4]
    end

    A2 --> B1
    A1 --> B2
    B1 --> L
    B2 --> L
    A3 --> C1
    A4 --> C2
    B2 --> C1 & C2 & C3
    C1 & C2 & C3 --> D2
    A2 --> D1
    L -. training / evaluation only .-> T[Fit and evaluate model]
    T -. trained artifact .-> D2
    D1 & D2 --> F[Candidates JSON]
    F --> export
```

### Stage responsibilities

| # | Stage | Input | Output | Planned module |
|---|---|---|---|---|
| 1a | Resolve VOD | VOD URL or ID | `vods` row | `autoclipper.ingest.twitch_api` |
| 1b | Fetch clips | `video_id` (+ broadcaster, date range) | `clips` rows | `autoclipper.ingest.twitch_api` |
| 1c | Chat replay | `video_id` | `chat_messages` (pseudonymized) | `autoclipper.ingest.chat` |
| 1d | Audio | `video_id` | audio file (e.g. 16 kHz mono) | `autoclipper.ingest.media` |
| 2a | Moments | `clips` | `moments` | `autoclipper.labels.moments` |
| 2b | Windows | `vods` | unlabeled `windows` | `autoclipper.labels.windows` |
| — | Training annotations | `windows`, pinned `moments`, split | `window_labels` | `autoclipper.labels.windows` |
| 3 | Features | `windows`, chat, audio | `features_*` tables | `autoclipper.features.{chat,audio,video}` |
| 4 | Scoring | signal features + trained artifact (or a baseline); viewer-clip moments when the VOD has them | `predictions`, candidates | `autoclipper.models` |
| — | Training | features + annotations + split | model artifact | `autoclipper.models` |
| — | Evaluation | predictions + labels + split | metrics report | `autoclipper.eval` |
| 5a | Clip export | candidate + video | 9:16 MP4 | `autoclipper.export` |
| 5b | Highlights video | list of candidates + video | 16:9 MP4 | `autoclipper.export.highlights` |

## 4. Components in more detail

### 4.1 Ingest

- **Twitch API client:** app access token via the OAuth client-credentials flow, cached until expiry. One small wrapper per endpoint used, with typed response models. Handles pagination cursors, `429` + `Ratelimit-Reset` backoff, and retries on `5xx`. See [data sources](../data/data-sources.md).
- **Chat:** the TwitchDownloader wrapper parses the raw JSON, hashes and redacts identities, and deletes the raw file; the ingest command keeps the pseudonymized messages and features are per-window aggregates ([data sources and delivery](../decisions/0011-data-sources-and-local-delivery.md)).
- **Media:** download audio for analysis with yt-dlp or TwitchDownloader. For previews and exports, fetch only the needed video segments, or read the VOD file the user already has. Keep the demo VODs' media locally before they expire.
- **Catalog:** every ingested object is recorded in a catalog table (what, when, tool version, status) so collection is resumable and auditable.

### 4.2 Moments and labels

- **Moments:** overlapping viewer clips for the same VOD are clustered into one *moment* with aggregate stats (clip count, total views, earliest creation). This removes duplicate-clip noise.
- **Windows:** 10 s slices cover the VOD independently of labels. Training/evaluation annotations come from pinned moments in a separate table; inference windows need no labels or split. Window size stays tunable in experiments ([labeling](../data/labeling.md)).

### 4.3 Features

Pure functions from (unlabeled window table + signal) → feature table. Normalize within the current input VOD offline, or use a rolling baseline; fit learned cross-dataset transforms on train only. Apply the same versioned clip-announcement filter during training/inference. Candidate features are in [features](../ml/features.md).

### 4.4 Models

- A thin, consistent interface: `fit(train_df) → model`, `score(df) → scores`, `save/load`.
- Baselines implement the same interface, so evaluation code treats every model the same way.
- Model artifacts are saved under `artifacts/models/<run_id>/` with their config, feature list, dataset version and git SHA.

One scorer scores every window of the VOD from chat and audio; candidates (20–45 s) are built around score peaks and merged with viewer-clip moments when the VOD has clips ([modeling plan](../ml/modeling-plan.md), #27). The app ships whichever scorer wins the evaluation (#47). Zero-clip evaluation hides clip data from the scorer; ground truth joins afterward.

### 4.5 Evaluation

A single harness takes predictions + labels + a saved split and produces the metric suite from [evaluation](../ml/evaluation.md), with bootstrap confidence intervals. All reported numbers come from this harness.

### 4.6 Export

FFmpeg-based. Every FFmpeg call goes through `autoclipper.ffmpeg`: commands are argument lists run with a timeout, and `probe` reads duration and streams. There are two outputs.

**Vertical clips** (the app requests them for the top 10 when analysis finishes, and again after a trim):

1. Get the video: fetch the segment with TwitchDownloader or yt-dlp, or read the user's local VOD file.
2. Preview and trim the already aligned VOD interval, respecting manual adjustments and clamping to media bounds. Chat-time heuristics align once during candidate generation; export never applies another lag shift. Context padding is separate and explicit. `autoclipper.export.cut` pads first, then clamps to the span that the video and audio streams used both cover, measured from their last packets because metadata durations are missing (MKV) or estimated (MPEG-TS); at the end of a VOD the audio often stops a little before the video. Times are on the timeline analysis uses: second t of the normalized analysis audio is second t of an export and of the audio cut for captions. Every FFmpeg read of a source uses the same timeline options (`autoclipper.ffmpeg.TIMELINE_OPTIONS`: forward timestamp jumps stay gaps, jumps back are joined). A source whose timestamps restart, such as two recordings joined byte for byte or an HLS discontinuity, is cut from a stream copy of the part around the interval written with FFmpeg's corrected timestamps (`autoclipper.export.timeline`). Gaps in the audio's timestamps become silence in the export and in the caption audio. Finding resets reads the packets of the whole file once per MPEG-TS, MPEG-PS or FLV source and process; other formats are never corrected and cost nothing. Times count from the file's start: the export assumes the source file starts at VOD time 0, so a caller exporting from a segment file (`media_start_s > 0`) subtracts `media_start_s` first. It reports the requested and actual intervals separately, and refuses an interval that starts after the media ends or leaves less than 0.5 s inside it. The cut is frame-accurate at non-keyframe starts: decoding begins at the last video keyframe at or before the start (`autoclipper.export.seek`, read from the packet list with ffprobe), also in containers without an index (MPEG-TS).
3. Basic 9:16 crop or configured layout; other aspect ratios and detection-based smart crop are optional. Layouts (`autoclipper.export.reframe`), named as in the [API contract](api-contract.md): `center_crop` (the largest centered 9:16 area, the default), `configured_region` (`FixedRegion`: a rectangle in normalized source coordinates set with `AUTOCLIPPER_EXPORT_REGION`, cropped to 9:16 around its center; `layout_from_settings` builds it), `stacked` (`StackedLayout`, #68: a facecam region on top over a gameplay region below inside 1080×1920), `fit` (`FitLayout`, #260: the whole frame scaled to the 1080 px width, 1080×608 for 16:9, centered over the frame's largest centered 9:16 area, blurred and scaled to fill 1080×1920; the blur runs at 216×384 with `gblur=sigma=12:steps=4`, about a 60 px sigma at full size; a source narrower than 9:16 is scaled to the 1920 px height instead) and `screenshare` (`ScreenShareLayout`, #260: the whole frame scaled to the 1080 px width at the top, with the facecam region enlarged below to fill the remaining 1080×1312 for 16:9, trimmed to that pane's shape like the `stacked` facecam pane; the top pane is at most 1248 px high, so the facecam pane keeps at least 35 % of the height, and a portrait source's frame is centered in the top pane over a blurred copy of its middle, as `fit` shows it). In code, `FixedRegion` can also pad a region of any shape with black (`fit="pad"`). The app calls these Fill (`center_crop`), Split facecam (`stacked`), Gameplay (`fit`) and ScreenShare (`screenshare`).

   **Crop overrides** (#260). A clip can carry two normalized `(x, y, width, height)` source rectangles: `crop` for the main pane (`center_crop`, and `configured_region`, which then renders like `center_crop`), the gameplay pane (`stacked`) or the top pane (`screenshare`, a zoom that keeps the frame's shape), and `facecam_crop` for the facecam pane (`stacked`, `screenshare`). `fit` ignores both, and `center_crop` and `configured_region` ignore `facecam_crop`; the API refuses an override its layout doesn't use (`422`). `autoclipper.export.reframe.crop_override` checks each: values must be finite, width and height 0.02–1 of the frame (so pixels sent instead of fractions fail), and the rectangle must overlap the frame; one reaching past an edge is moved back inside, keeping its size. The pane then shows the largest area of its own shape at the rectangle's center (9:16 for `center_crop`, 1080×1248 for the `stacked` gameplay pane, 1080×672 for its facecam pane, 1080×1312 for the `screenshare` facecam pane at 16:9), so a rectangle of the wrong shape loses a little on two opposite sides; a pane left under 16 px on a side fails with `InvalidLayoutError`. A full-frame `crop` is exactly the default center crop. A `facecam_crop` replaces detection, the configured region and the channel preset, and is trimmed around its own center (no face anchor). A gameplay `crop` is shown where it was put: the pane isn't moved off the facecam (#229). With either override, `stacked` uses the default 35 % facecam split rather than a channel preset's, so the clip matches the clip editor's preview. When `stacked` falls back to `center_crop` (no facecam), `crop` still applies; when `screenshare` falls back to `fit`, it's dropped with the facecam. A detected box reaching past the frame's edge is clamped to the frame; if less than 16 px of it is left inside on a side, it counts as no detection, so the render falls back instead of failing. The API keeps both overrides to 4 decimals, so a box nudged by a fraction of a pixel reuses the render ([contract § 6.1](api-contract.md#61-create-an-export)).

   **Facecam for `stacked` and `screenshare`** (`autoclipper.export.facecam`, #191). `render_clip` picks the facecam region in this order: a `facecam_crop` override (#260), an explicit region (CLI `--facecam-region`, `AUTOCLIPPER_EXPORT_FACECAM_REGION`, or a `StackedLayout` the caller passes), then the overlay detected in the clip, then the channel's `stacked_layout` preset in `configs/channels.yaml` (CLI `--channel`). `choose_facecam` is the detection-and-preset part of that order, shared with the API's framing endpoint (below); a detected box reaching past the frame's edge is clamped to the frame. With none of them, or when detection sees a full-screen camera, `stacked` renders `center_crop` and `screenshare` renders `fit`, and it warns (CLI: `Warning: …` on stderr; always logged). Every fallback (a preset, an estimated box, or `center_crop`) is reported as a `LayoutWarning` with the layout actually rendered and a one-sentence `note` for people; the API saves both on the render as `effective_layout` and `layout_note`, and the clip editor shows the note under the layout picker after the render (#218). Detection is best effort: any error while detecting (FFmpeg, OpenCV missing or failing to load, the file going away) is logged and treated as no facecam, so it never fails an export; `render_clip` reports it as a `LayoutWarning` with `detection_failed`, and the API then doesn't reuse that render for an identical request. Detection seeks to 7 times spread across the clip and decodes one keyframe at each (`-skip_frame nokey`, the same `TIMELINE_OPTIONS` as every other source read, four FFmpeg processes in parallel), scaled to 640 px wide grayscale, and runs OpenCV's bundled frontal-face Haar cascade (`opencv-python-headless`) on each. A face counts when it sits in the same place (centers within half a face width) in at least 60 % of the frames (and at least 3) and its pixels change between frames, which rules out a face-like pattern in a still picture or a game board. The overlay box grows from the face: each side looks outward (from 0.1 face sizes past the face, 0.3 inside it for the top, up to 2.5 face sizes) for the closest strong edge that stays put across the frames (the 25th percentile of the per-frame gradients, so moving gameplay drops out) and covers at least 40 % of the box's side; without one it takes the frame edge when the search reaches it, or pads one face size. Results: `found` (a border on both axes, a face under 22 % of the frame width, a box under 35 % of the frame); `found_padded` (no border on both axes, but the face sits near a frame corner: a 4:3 box 3 face widths wide, flush with that corner and grown so the face plus half a face of margin stays inside, or `not_found` if that box would cover over 35 % of the frame; a channel preset wins over it only when the face's center lies inside the preset's facecam region, so a camera moved to another corner still gets the estimate, with a warning); `not_found` (no steady, live face); `inconsistent` (faces, but not in one place); or `full_camera` (a face over 22 % of the frame width, a box over 35 % of the frame, or a borderless face away from the corners). Detection takes about 0.3–1.5 s per clip on a laptop CPU. Results are cached per source file (path, size, modification time) and interval: in memory for the process (the API server), and as JSON in `<artifacts dir>/cache/facecam/` for `autoclipper export`. The detected region keeps the channel preset's gameplay region and `facecam_fraction` when there is a preset. The facecam box is rarely the top pane's shape (1080×672 at the default `facecam_fraction`), so part of it is trimmed. A detected box (`found` or `found_padded`) carries the detected face (`StackedLayout.face`), and the trim is centered on the face and then kept inside the box, so a face near the box's top or bottom (or side) stays whole in the pane; the part of a face box that reaches past the overlay's border isn't camera and isn't shown. Presets and explicit regions have no face and keep the trim centered on the box. The gameplay pane is the largest 1080×1248 (at the default split) area of the gameplay region, centered; when that area would include part of the facecam, which is already in the top pane, it moves (same size, horizontally and/or vertically, staying inside the gameplay region and the frame) to the nearest position that keeps 0.5 % of the frame clear of the facecam box, or else just clear of the box itself; when no position avoids the facecam (a wide or mid-edge webcam), the pane stays centered, so the middle of the gameplay never leaves it (#229). Offsets stay even. On the QA clip with a bottom-left webcam ending at x 570, the pane moves from x 493–1427 to 580–1514. `DETECTOR_VERSION` (3) and `STACKED_PLAN_VERSION` (2, the gameplay shift) are part of the API's reuse key for `stacked` and `screenshare` renders, and `WHOLE_FRAME_PLAN_VERSION` (`fit`, `screenshare`) and `CROP_OVERRIDE_VERSION` (any crop override) for theirs (#260), so renders framed before these changes aren't reused; the key holds only what the layout reads (a `facecam_crop` replaces the detector, the configured region and the preset) and is unchanged for requests without overrides, so older renders are still reused. The API (`autoclipper serve`) lists `stacked`, `fit` and `screenshare` for every candidate with exportable media and renders them the same way: `AUTOCLIPPER_EXPORT_FACECAM_REGION` as the explicit region, the channel preset (matched by broadcaster ID, login or display name) as the fallback. Its framing endpoint (`GET …/candidates/{candidate_id}/framing`, #260) tells the clip editor where that facecam is before anything renders: on the background fetch worker it probes the frame size of the file an export would cut (the job's own video or the candidate's downloaded segment) and runs the same order over the candidate's interval with `detect_facecam`'s process-wide cache, so an export of the untrimmed candidate reuses that detection.
4. Captions: speech-to-text (faster-whisper, CPU-capable) → word timestamps → burned-in subtitles. `autoclipper.export.captions.export_clip_with_captions` extracts the clip's own audio (the actual cut interval, 16 kHz mono WAV), transcribes it with word timestamps (model `AUTOCLIPPER_WHISPER_MODEL`, default `base`, int8 on CPU, voice-activity filter on), and groups the words into short lines: at most 5 words, 24 characters and 3 s per line, with a new line after a 0.6 s pause; a line stays up across gaps shorter than 0.3 s. Each line keeps its timed words. The lines are written as an ASS file in one of five caption styles (`CAPTION_STYLES`, #261) and burned in by FFmpeg's `subtitles` filter in the same encode, through `export_clip`'s `filters_for_cut` hook, which also gets the reframe plan: on `screenshare` every style is centered on the seam between the frame on top and the enlarged facecam below (`caption_center_y`; 608 px down for a 16:9 source), so it covers neither the middle of the screen nor the face, while every other layout's captions are written exactly as before. Sizes below are for the 1080×1920 frame and scale with the frame height (the highlights video's 1080 px): `classic`, the default, is today's look, unchanged byte for byte: white bold text, size 84, a black outline of 7 and a shadow of 2, centered with its bottom 460 px above the frame's bottom. `bold` is size 100 uppercase with a black outline of 10, and the word being spoken is yellow (#FFE600), one ASS event per word from its start to the next word's. `karaoke` is size 88 with an outline of 6, and each word turns from white to green (#4ADE80) at its start time and stays lit for the rest of the line (`\k` tags timed from the word starts). libass wraps between words but never inside one, so when a line's widest word plus its outline would be wider than the frame less its 80 px side margins (a long shout like "NOOOOOOOOOOOOOOO"), `bold` and `karaoke` shrink the line until it fits (`\fscx`/`\fscy` at the start of every event, measured with the advance table below). `boxed` is white size 72 text without an outline on a rounded box (#141414, 85 % opaque, padding 0.45 × 0.22 of the font size, corner radius 0.32 of it), with its bottom at the same 460 px; the box is an ASS drawing, so the text is laid out by the renderer: one row, or two balanced rows when one would be wider than the frame less its margins, shrunk to fit if even that is too wide, with widths from Arial Bold's advance table (`autoclipper.export.text_width`); the box is sized for text 8 % wider than measured, so a wider fallback font still leaves padding inside it. `minimal` is regular-weight size 64 text in a soft dark halo, so it stays readable on bright video: a 50 % black outline of 3 blurred by `\blur3` at the start of each event (with an outline, libass blurs only the outline and shadow, so the text stays sharp) and a 2 px shadow at 60 % black. It sits lower than the other styles, with its bottom 370 px up, which keeps it above most of the bottom overlays (handle, caption, audio line) that the short-video platforms draw over roughly the bottom 320–420 px. A line without word timings is shown as plain text in any style. An unknown style raises `UnknownCaptionStyleError` before any work; `None` means `classic`. Every style asks for Arial, as captions always have. Windows and macOS ship it. On Linux, install `fonts-liberation` (or Arimo; [setup](../development/setup.md)) so fontconfig maps Arial to the metric-compatible Liberation Sans; without one it falls back to a wider font such as DejaVu Sans, and captions render wider than the renderer measured. A clip with no audio or no recognized speech is exported without captions; a failed transcription fails the export and writes nothing. faster-whisper is an optional extra (`uv sync --extra captions`); without it a captioned export fails with an error that says how to install it. The model loads once per process and model size. Turning captions off means calling `export_clip` itself. Transcription runs in-process with no timeout of its own; only the FFmpeg steps have one.
5. Encode H.264/AAC, 1080×1920, at most 90 s (checked by `render_clip`, below). `autoclipper.export.encode.export_clip`: libx264 `yuv420p`, constant 30 fps by default, `+faststart`, stereo AAC; a source without audio gets a silent AAC track. The MP4 is written to a temporary file and moved into place only after its probe matches (H.264 1080×1920 + AAC, each stream covering the whole clip), so a failed export leaves nothing at the output path. Without `overwrite` the move never replaces an existing file.

One pipeline runs these steps for the CLI and the API: `autoclipper.export.clip.render_clip` takes a source file, the exact interval, a contract layout name (`center_crop`, `configured_region` when `AUTOCLIPPER_EXPORT_REGION` is set, `stacked`, `fit` or `screenshare`), optional crop overrides, whether to caption and the caption style (`ClipSpec.caption_style`, `classic` by default). It refuses an interval over 90 s, a missing file, an invalid crop override, and an interval the media doesn't cover to within one output frame (instead of delivering a shorter clip). Then it runs `export_clip`, or `export_clip_with_captions` when captions are on, reporting the `transcribing` and `rendering` stages as it goes. `autoclipper export <video> --start --end [--layout center_crop|configured_region|stacked|fit|screenshare] [--crop x,y,w,h] [--facecam-crop x,y,w,h] [--facecam-region] [--channel] [--channels] [--no-detect-facecam] [--captions] [--caption-style classic|bold|karaoke|boxed|minimal]` (a style implies `--captions`; `--facecam-crop` and `--facecam-region` can't be combined) writes to `<artifacts dir>/exports/<video>_<start>-<end>.mp4` by default. `autoclipper serve` renders each export request into `<artifacts dir>/exports/<export_id>.mp4` on the shared render workers, in the request's `caption_style` (`null` is `classic`; the style is part of the reuse key only when captions are on, so an uncaptioned render is reused whatever style is asked for), sourcing media from the job's `video_path` when given, from a downloaded VOD segment cached under `data/raw/video/<video_id>/` (fetched with `TwitchDownloaderCLI videodownload` during `obtaining_media` and cut with times shifted by `media_start_s`) for real pipeline jobs without one, or from the mock sample video under `--jobs mock`.

**Highlights video** (on request, `autoclipper.export.highlights`, #71): `render_highlights` takes resolved segments (start/end in VOD seconds, 1–20), cuts each exactly like a clip — same timeline handling, no padding, no chat-lag shift — keeping the original framing at 1920×1080 (a source that isn't 16:9 is scaled to fit and letterboxed, `ReframePlan` with a 16:9 target), and joins them with a 0.5 s fade through black (the last 0.25 s of one segment fades out, the first 0.25 s of the next fades in, picture and sound together, so the video lasts the sum of its segments). Optional captions, off by default, are burned in per segment with the clip captioning in the request's caption style (`HighlightsRequest.caption_style`; `ass_subtitles` takes the 16:9 play resolution). One segment may be at most 90 s (the export maximum) and the whole video 15 minutes, checked before anything is opened; a violation raises `invalid_highlights_bounds` with the offending segment's index. `autoclipper highlights <result.json> --video <path> [--count] [--order chronological|rank] [--captions] [--caption-style STYLE] [--segments FILE.json] [--out PATH]` reads a saved `AnalysisResult`, resolves the top `count` candidates (or the explicit segments, validated against the result), orders them (§ 7.1's rules) and writes `autoclipper_<video_id>_highlights.mp4` to `artifacts/highlights/`; the API's highlights endpoints (#72) resolve and render the same way, in the request's `caption_style`, cutting from `video_path` when given, fetching per-moment video segments (merging overlapping spans) during `obtaining_media` for real pipeline jobs without one, or using the mock sample video under `--jobs mock`.

The preview worker uses the same FFmpeg timeline options as exports. It serves compatible MP4s directly, remuxes compatible streams from other containers and encodes only streams that need conversion. Header and tail-packet probes check the prepared file's usable coverage before the API offers it for a candidate.

**Clip timeline** (`autoclipper.api.timeline_media`, #269): the clip editor's lanes under its trim handles ([API contract § 6.8](api-contract.md#68-clip-timeline)). The waveform and chat lanes are computed in the request from files ingest already wrote (the analysis WAV's peaks per point, and messages per second from the chat table's `offset_s`, with `null` inside suspect replay gaps), so they don't wait for any video. The filmstrip is one horizontal JPEG sprite of the span's tiles, built from the candidate's preview file on the preview worker once that file is ready. One FFmpeg run makes it: when every tile's slice holds a video keyframe (Twitch sends one every 2 s), it decodes only keyframes (`-skip_frame nokey`, the keyframes found in the packet list with ffprobe) and each tile shows the keyframe nearest its slice's middle; otherwise it decodes every frame and takes the first at or after each middle (after a gap in the video's timestamps, the frames just after it; past its end, the last frame shown again). Either way the response's frame times are the frames the tiles hold, worked out from the packet list. Sprites are cached in `artifacts/media/filmstrips/` by the video file's identity (path, size, modification time), span, tile count and tile size.

Clip exports and highlights videos share one render queue, served by a few render workers (`AUTOCLIPPER_RENDER_WORKERS`; 2 from 4 CPUs, else 1, #243), so one clip's transcription overlaps another's encode. Rendered files stay in `artifacts/` until the user deletes them; the server never deletes them on its own. A job's finished clips or highlights videos also download as one ZIP (`autoclipper.export.archive`, API contract § 7.6): members are stored uncompressed under their download names and streamed in fixed-size chunks from the request's thread pool, so neither the event loop nor the render worker waits on it, and a `missing.txt` lists renders that weren't ready. When the user has set an output folder (Settings page, API contract § 9.9), each finished render is also copied there under its download name by a separate copy worker (`autoclipper.export.output_folder`), so copying a large file never holds up the next render. Copies go through a temporary `.autoclipper-*.part` file; one interrupted by shutdown is removed at once, and one left by a crash is cleaned up after an hour.

Analytical results stay usable when video is unavailable: permanent source unavailability (VOD deleted, subscriber-only, missing local file) disables both preview and export with an actionable explanation, while transient download or preview-preparation failures (`fetch_failed`) report the failure on preview without caching it permanently so later preview requests and exports can retry. Never claim an export succeeded or invent replacement media.

### 4.7 Interfaces

- **CLI** (`autoclipper …`) is the primary interface for development and data work. Planned subcommands: `ingest`, `build-dataset`, `features`, `train`, `evaluate`, `analyze`, `export`, `highlights`, `serve`.
- **Web API** (FastAPI, [web stack](../decisions/0007-web-application-stack.md)), versioned under `/api/v1` and started by `autoclipper serve` on localhost: jobs, results, per-candidate media, clip exports and the highlights video, as specified in the [API contract](api-contract.md). Analysis jobs run the real pipeline by default (`--jobs pipeline`); `--jobs mock` keeps the built-in scenarios for frontend work, and the health endpoint says which is running. Long-running work runs on in-process background workers with bounded concurrency and explicit failure states; that's enough for a local single-user app. Analysis is mostly waiting on downloads, so up to `AUTOCLIPPER_ANALYSIS_WORKERS` jobs run at once (default 2, #262). Jobs for one VOD run one after the other because they share its ingest files, and the tables shared across VODs (`catalog.parquet`, `processed/vods.parquet`, `processed/broadcasters.parquet`) are read and rewritten under one process-wide lock (`autoclipper.ingest.catalog.SHARED_TABLES_LOCK`).
- **Web app** (Next.js + TypeScript + Tailwind): start → setup → library → results (a grid, list or stream timeline of the ranked clips, with progress while the analysis runs) → clip editor (preview and trim) → download (one clip, or all finished clips or highlights videos as a ZIP), plus "Make highlights video" (the moments picker with trims, order and captions, then progress and download; #72). Built early against mock data; preview plays local files.
- **Distribution** (stretch, #70): a project website with a packaged app download, and a link to a hosted app if deployed. Local execution is the first supported setup; hosting can extend it as needed.

## 5. Storage layout

Everything below is **git-ignored**. See [storage](../decisions/0005-local-storage-parquet-duckdb.md).

```text
data/
├── raw/                         # exactly as downloaded; never edited
│   ├── api/<endpoint>/<date>/…json
│   ├── chat/<video_id>.json     # TwitchDownloader output; deleted after parsing
│   ├── audio/<video_id>.<ext>   # best audio-only format as served (.ts for Twitch)
│   └── video/<video_id>/segment-<begin>-<end>.<ext>   # downloaded preview/export media (#46)
├── interim/                     # parsed, pseudonymized, per-VOD
│   ├── chat/<video_id>.parquet # pseudonymized messages (hashed authors, redacted text)
│   ├── audio/<video_id>.wav    # 16 kHz mono, for feature extraction
│   └── transcripts/<video_id>/ # cached Whisper word-timed spans keyed by audio source & model (#64)
├── processed/                   # analysis-ready tables (see data-model.md)
│   ├── vods.parquet
│   ├── clips/<snapshot_id>.parquet  # immutable observation + manifest
│   ├── moments.parquet
│   ├── windows.parquet
│   ├── window_labels.parquet    # training/evaluation only
│   └── features/<family>.parquet
├── splits/<dataset_version>.json
└── catalog.parquet
artifacts/
├── analysis/<video_id>.json   # one AnalysisResult per analyzed VOD (`autoclipper analyze`)
├── models/<run_id>/
├── reports/<run_id>/
├── exports/<export_id>.mp4      # one file per clip export; candidate_id repeats across results
└── highlights/<highlights_id>.mp4  # one file per highlights video
```

## 6. Cross-cutting concerns

| Concern | Approach |
|---|---|
| Configuration | One config module that reads env vars (`.env.example`) with typed defaults. CLI flags override env. |
| Logging | Python `logging`, structured key=value messages. Never log secrets. |
| Errors | Fail loudly with actionable messages. Stage-level retry for network errors only. Never silently drop rows: count and log them. |
| Idempotency | Key outputs by inputs (including snapshot/dataset IDs) and stage version. A refresh is a new observation; `--force` must not overwrite pinned historical inputs. |
| Versioning | `dataset_version` for processed data. Each stage records its code version. Each run records its git SHA. |
| Chat | Author IDs hashed at parse time (enough for unique-chatter counts); the raw replay file is deleted after parsing to save space; features are per-window aggregates. See [data handling](../data/data-governance.md). |
| Testing | Unit tests on pure functions with synthetic fixtures. No network in unit tests. See [testing](../development/testing.md). |

## 7. Initial infrastructure defaults

- Parquet + DuckDB for pipeline data; in-memory API job records and files for results and exports.
- An in-process worker for analysis and rendering; a separate worker or queue can be added when needed.
- A laptop for the first development and demo setup. Shared collection, shared storage and hosted deployment are valid options.
- Load the trained model in the API process initially; add serving infrastructure only when it solves a measured need.

These defaults keep the first implementation small. Adapt them in the same change as the feature or deployment that needs something different, keeping the API and data contracts current.
