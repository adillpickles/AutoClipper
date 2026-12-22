# Data Sources

| | |
|---|---|
| **Status** | Current. Endpoint details are checked against Twitch's official reference (dates below). Items marked ⚠️ are measured in the pilot. |
| **Last updated** | 2026-12-07 |

> **Agents: don't invent API fields or parameters.** If a field you need isn't documented here or in the official reference, check the live docs or open a `spike` issue.

## Overview

| Source | What we get | Official? | Used for | When |
|---|---|---|---|---|
| Twitch Helix **Get Users** | Broadcaster ID, type | ✅ | Resolving channels | MVP |
| Twitch Helix **Get Videos** | VOD metadata, duration, muted segments | ✅ | VOD discovery | MVP |
| Twitch Helix **Get Clips** | Viewer clips + `vod_offset` + views (query limits apply) | ✅ | Training labels, evaluation | MVP |
| **TwitchDownloader** (CLI, pinned) | Chat replay with offsets; VOD audio/video | ❌ unofficial | Chat features; audio features, export | MVP |
| **yt-dlp** | VOD audio/video | ❌ unofficial | Audio features, export | MVP |
| **yt-dlp** on **YouTube** | Video details, "Most replayed" curve, live chat replay, audio and video | ❌ unofficial | Analyzing a YouTube video (#376) | MVP |
| Twitch **chat** (IRC / EventSub) | Live chat messages | ✅ | Backup chat source; live mode | Not planned (live clipping is out of scope) |
| 7TV / BTTV / FFZ emote APIs | Third-party emote sets | ✅ (their own APIs) | Emote features | optional |
| External short-form engagement data | Public clip-account videos + views | depends on tool | Short-form performance model | out of scope this semester |

---

## 1. Twitch Helix API (official)

- **Reference:** <https://dev.twitch.tv/docs/api/reference>. The details below were checked against it and the [API guide](https://dev.twitch.tv/docs/api/guide) on 2026-10-21; `autoclipper.ingest.twitch_api` implements them.
- **Base URL:** `https://api.twitch.tv/helix`
- **Auth:** the team shares one app registered at <https://dev.twitch.tv/console>. Supply its credentials through an untracked `.env` or the worker/deployment environment ([setup](../development/setup.md#configuration)). Use the [**client-credentials** grant](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow) to get an *app access token*. The parameters go in an `x-www-form-urlencoded` body, not the URL:

  ```http
  POST https://id.twitch.tv/oauth2/token
  Content-Type: application/x-www-form-urlencoded

  client_id=<TWITCH_CLIENT_ID>&client_secret=<TWITCH_CLIENT_SECRET>&grant_type=client_credentials
  ```

  The response has `access_token`, `expires_in` (seconds) and `token_type`. Send `Client-Id: <id>` and `Authorization: Bearer <token>` on every request. Cache the token until shortly before `expires_in` runs out, and on `401` get a new one (app tokens [can't be refreshed](https://dev.twitch.tv/docs/authentication/refresh-tokens/), only requested again).

- **Rate limits:** Helix uses a token-bucket limit per client. **Read the `Ratelimit-Limit`, `Ratelimit-Remaining` and `Ratelimit-Reset` response headers** instead of hard-coding a number. `Ratelimit-Reset` is a Unix epoch timestamp in seconds. On `429`, sleep until `Ratelimit-Reset`. On `503`, the guide says to retry once.
- **Pagination:** responses include `pagination.cursor`. Pass it as `after` to get the next page. `first` sets the page size (max 100). An empty `pagination` object means there are no more pages; near the end a cursor can also lead to an empty page.

### Get Videos: <https://dev.twitch.tv/docs/api/reference/#get-videos>

- Query by `user_id` with `type=archive` for past broadcasts, or by `id` (up to 100 per request) for specific VODs. By `id`, unknown IDs are ignored, and the response is `404` only if none were found.
- Fields we use: `id`, `user_id`, `stream_id` (null unless the video is an archive), `title`, `created_at`, `duration` (string like `"3h8m33s"`, which we parse to seconds), `type`, `language`, `view_count`, `muted_segments` (`offset`, `duration`, both integer seconds).
- There's no game/category field, so `vods.game_ids` can't be filled from Get Videos.
- `muted_segments` is `null` when no segments are muted. Normalize documented null to `[]` internally; missing/malformed fields require validation rather than silently assuming no muting.

### Get Clips: <https://dev.twitch.tv/docs/api/reference/#get-clips>

- Query by `broadcaster_id` (plus `started_at`/`ended_at`), by `game_id`, or by clip `id`.
- **There's no "clips for this video" filter.** Query the broadcaster by clip-creation date range and keep rows whose `video_id` matches. The broadcast's wall-clock interval is only the first search range; later snapshots extend it to catch clips created after the stream.
- Fields we use: `id`, `broadcaster_id`, `creator_id` (hashed at ingest), `video_id`, `game_id`, `language`, `title`, `view_count`, `created_at`, `duration`, `vod_offset`, `is_featured`.
- **`vod_offset` can be null**, e.g. when the VOD is deleted or not yet processed. Store the row but exclude it from labeling.
- ⚠️ **`vod_offset` is the clip's end, not its start** (measured in [exp-002](../../experiments/exp-002-clip-offset-check/README.md): 50 pilot clips matched by audio; true end = `vod_offset` + 0.7 s, IQR 1.1 s; live and post-stream clips alike; confirmed on 50 new clips, including low-view ones, with criteria committed locally before the run, in [exp-003](../../experiments/exp-003-clip-end-confirmation/README.md)). Ingest stores it unchanged as `vod_offset_s`; the pipeline reads a clip as `[max(vod_offset_s − duration_s, 0), vod_offset_s)` through one helper, `autoclipper.labels.moments.clip_interval` ([labeling § 2](labeling.md#2-from-clips-to-moments), #126).
- `video_id` may be an **empty string** when the associated video is unavailable; normalize it to internal null. Broadcaster/game queries return clips by descending views, so incomplete discovery can favor popular clips.
- **Pagination limit (verified 2026-10-09):** [Get Clips](https://dev.twitch.tv/docs/api/reference/#get-clips) returns approximately 1,000 results across pages for a query. **Chunk queries into short time ranges** and deduplicate by `clip_id`; subdivide saturated ranges. We list eight ranges at once and read them in order: a stream from a month ago takes over a hundred ranges. A completed page sequence does not prove all clips were retrieved. **The answer also changes from one request to the next (measured 2026-12-22):** the most-viewed clips are always there, but clips with a few views come and go. Two lookups of one month-old stream found 262 and 259 clips and shared 164, with short ranges as well as long ones. Its top 10 moments then differed by one or two. ⚠️ Measure coverage and record potentially incomplete ranges in the early spike.
- **Clip creation time is not VOD event time.** Date filters select when a clip was created; viewers can clip a past VOD later. Searching only the broadcast's wall-clock interval misses those clips, so the snapshot taken at ingest searches from the broadcast start to the capture time, then filters by `video_id`.
- **Implementation:** `autoclipper.ingest.clips.fetch_vod_clips` (one VOD) and `fetch_channel_clips` (several VODs of one channel, listed once) search from the earliest VOD's `created_at` to the capture time in 6-hour ranges. A range whose listing reaches 900 results is split into quarters, down to 1 minute, keeping the clips it already returned. Clips whose `video_id` matches are kept, duplicates are dropped by `clip_id` (the date filter includes both range ends), and other VODs' records are only counted, so a malformed one can't fail the fetch. It returns `clips` rows with creator IDs hashed, plus a summary: ranges queried, ranges split, ranges still at the limit at 1 minute (possibly incomplete), and counts of clips without a VOD offset, of other VODs and of duplicates.
- ⚠️ **View counts grow over time** and may be updated with a delay. Always store `fetched_at`. Labels use the one snapshot taken at ingest, when the VOD is at least 7 days old ([labeling § 7](labeling.md#7-view-count-maturity)).

### Clip media

The official [Get Clips Download](https://dev.twitch.tv/docs/api/reference/#get-clips-download) endpoint only works for a channel's own broadcaster or editors, and only covers existing clips, not the surrounding VOD footage. We download VOD media with TwitchDownloader or yt-dlp instead ([data sources and delivery defaults](../decisions/0011-data-sources-and-local-delivery.md)).

### Get Users: <https://dev.twitch.tv/docs/api/reference/#get-users>

- Resolve `login` → `id` and `broadcaster_type` (`partner`/`affiliate`/`""`). Up to 100 `id` and `login` values in total per request.

### VOD retention

Checked 2026-10-13: [Twitch's VOD policy](https://help.twitch.tv/s/article/video-on-demand) states 7 days for ordinary broadcasters, 14 for Affiliates and 60 for Partners, Prime and Turbo users. `broadcaster_type` alone does not reveal every retention entitlement, and a streamer can delete or unpublish a VOD earlier. Features do not preserve video, so download the media needed for the demo and evaluation while the VOD is up, and mark VODs that disappear as `unavailable` in the catalog ([collection plan](collection-plan.md)).

### Subscriber-only VODs

Subscriber-only VODs are skipped: the downloader tools can't fetch them without a subscriber login. The collector records them as `unavailable` in the catalog and moves on.

## 2. Chat replay: TwitchDownloader (unofficial)

- **Repo:** <https://github.com/lay295/TwitchDownloader>. We use the **CLI** (`TwitchDownloaderCLI`), not the GUI.
- **Pinned version:** release **1.56.6** (Dec 2 2026), which writes chat JSON format **1.4.0**, the same as 1.56.5. It fixes 1.56.5 reporting every VOD as invalid from Dec 1 2026 on, and chat downloads being cut short (#337). The format was read from the 1.56.5 source (tag `1.56.5`, commit `f8335ca`) ([`ChatRootInfo.cs` L16][td-info]). `autoclipper.ingest.chat` rejects other format versions with `ChatDownloadError` and logs a warning for other tool versions. It reads the tool version from the banner the CLI prints first on stdout, `TwitchDownloaderCLI 1.56.6 Copyright (c) …` ([`Program.cs` L79–L94][td-banner]). Per the source, `TwitchDownloaderCLI --version` prints the name and version to stderr and exits with code 1.
- The wrapper runs ([`ChatDownloadArgs.cs`][td-args], [`IFileCollisionArgs.cs`][td-collision]):

  ```bash
  TwitchDownloaderCLI chatdownload --id <video_id> --output data/raw/chat/<video_id>.json --threads 1 --collision Overwrite
  ```

  `--threads 1` matters (#240). With the tool's default of 4 parallel chunks, 1.56.5 returned 5,200 of the demo VOD 2941757172's 38,897 messages: chat in 9 of its 27 five-minute stretches, half-hour holes, exit code 0 and nothing in the log. One thread got chat in all 27 stretches in about 2.5 minutes for the 2.2-hour VOD.

  Optional `--embed-images` also embeds the BTTV/FFZ/7TV emote lists (with images), the only way the file reveals third-party emotes.
- **Free space:** before running `chatdownload`, the drive holding `data/raw/chat` must have room for the estimated replay (50 MB per VOD-hour, at least one VOD-hour) plus a 256 MiB safety margin; otherwise the download doesn't start and the failure says how much room is needed and how much is free in GB (`insufficient_disk_space` for a job). The check is in `autoclipper.disk_space`.
- **Timeout (#89):** the wrapper ends the tool when a run exceeds `chat_download_timeout_s` (15 min plus 15 min per VOD-hour, four hours when the VOD's length is unknown; one thread runs at about 256 messages per second, so a 100k-messages-an-hour chat needs about 6.5 min per VOD-hour, #240), deletes the partial raw file and raises `ChatDownloadError`, so ingest records a failed step instead of waiting forever. `chatdownload` is a single process, so ending it ends the download.
- **Progress (#333):** while the comments download, the tool prints `[STATUS] - Downloading N%` on stdout and rewrites it in place with a carriage return (N is how far into the VOD the newest comment fetched reaches), then `Backfilling Commenter Info N%` and `Writing Output File`. For an API job, `run_command` reads stdout as it arrives and reports the `Downloading` percentage as the chat stage's `stage_fraction` (api-contract.md § 3.3); nothing else in the output is read or logged. On the demo VOD 2941757172 (1.56.6, two runs) the percentages took 173-174 s and the steps after them 13-14 s. A run that prints no percentage reports nothing, and `AUTOCLIPPER_CHAT_PROGRESS=0` runs the tool as before (`subprocess.run`, output read once it exits). Timeout, Ctrl+C and the partial-file cleanup work the same either way; after the tool ends, its output readers get 5 s before they're abandoned, so a pipe left open can't hang the job.
- **Coverage check (#240):** after parsing, ingest cuts the VOD into five-minute stretches and counts the ones with any chat (`autoclipper.ingest.chat_coverage`); the chat step's catalog detail says how many. A *gap* is a run of empty stretches 15 minutes or longer. A gap is *suspect* when the stretch on each side of it has at least 10 messages (one side for a gap at the start or end of the VOD): busy chat doesn't stop dead for a quarter of an hour and then resume busy. Gaps are judged by their edges rather than by the VOD's average, so a quiet stream that ends in a raid burst isn't flagged. A replay with a suspect gap is *partly missing*, and ingest then:
  - downloads it once more right away and keeps whichever download covers more stretches (logged, counts only);
  - on a later run, re-downloads a saved partly missing replay **once** if its catalog row predates the fix (chat `stage_version` `"1"`), so a file saved with the old command is repaired by analyzing the VOD again (the API's Re-analyze too). The saved file is replaced only if the new download covers more; whether it helped, found no more chat or failed (for example because the VOD was deleted), the step's new row carries chat `stage_version` `"2"` and its detail says what happened, so that replay is never downloaded again by itself. A replay that is gappy on Twitch's side therefore costs one extra download, not one per analysis;
  - saves a replay that is still partly missing after the retry, with the gaps in the step's detail; `analyze` then adds the `chat_partly_missing` warning ([API contract § 3.5](../architecture/api-contract.md#35-degraded-results-and-failures)). To try again by hand, delete `interim/chat/<video_id>.parquet` and analyze or ingest the VOD.

  **On the timeline (#304).** A suspect gap is lost chat, not a quiet chat, so the results timeline must not draw it as zero. The result's `activity` (`autoclipper.features.activity`) leaves the windows inside a suspect gap unmeasured: those points are `null` (drawn as a gap) rather than `0`. It measures the gaps from the chat features' per-window message counts (`binned_chat_coverage`), which give the same coverage as the offsets, give or take the clip-link messages the features drop. Results analyzed before this have zeros there, often from replays saved before `--threads 1`, and no warning. `mark_missing_chat` finds the suspect gaps in such a result's own chat series and marks the empty points inside them `null`. A point that crosses a five-minute boundary (40, 70 or 80 s points on long VODs) counts on the side that has chat, so a gap keeps its real length. When a gap overlaps the analyzed range and there's no `chat_partly_missing` warning yet, it adds one saying to re-analyze. Re-analyzing rebuilds the result from the VOD's current chat, first downloading again a replay saved before the fix, as above. A stretch that is really quiet (a gap between quiet stretches, or one shorter than 15 minutes) stays a measured `0`.

  Known limit: the raw replay has one fixed path per VOD (`raw/chat/<video_id>.json`), and ingest deletes a leftover one when it starts. Two ingests of the same VOD at once (the CLI and the backend, say) can delete each other's raw file and fail that chat step; run it again.

  `uv run python scripts/chat_coverage.py [--data-dir DIR]` prints the coverage of every saved chat file (counts only, never chat text). It exits 0 when every replay is whole, 4 when any is partly missing, and 1 when the data directory or its `interim/chat` folder doesn't exist.
- **Fields we read** (all from [`ChatRoot.cs`][td-root] unless noted; how the downloader fills them: [`ChatDownloader.cs`][td-dl]):

  | JSON field | Becomes | Source |
  |---|---|---|
  | `FileInfo.Version` `{Major, Minor, Patch}` | format check | [`ChatRootInfo.cs` L5][td-info] |
  | `video.id` | file must match the requested VOD | L203; [downloader L456][td-dl-vid] |
  | `comments[].content_id` | per-message VOD check | L163; [downloader L170][td-dl-comment] |
  | `comments[].content_offset_seconds` | `offset_s` | L164 |
  | `comments[].commenter._id` | `user_hash` (the stable user ID; `name` is the login, `display_name` the display name) | L23–L25; [downloader L172–L177][td-dl-comment]; [GQL `commenter.id`][td-gql] |
  | `commenter.name`, `commenter.display_name` | only used to redact names from text; a comment without both is skipped as malformed | L23, L25 |
  | `message.body` | `text`, redacted (concatenated fragment texts) | L105; [downloader L248][td-dl-body] |
  | `message.fragments[].text` / `.emoticon.emoticon_id` | `emote_ids`, `n_emotes` | L49, L55–L56, L107 |
  | `message.user_badges[]._id` | `is_subscriber` (`subscriber` or `founder`), `is_moderator` (`moderator`) | L71, L108 |
  | `message.bits_spent` | `bits` (0 if absent). The downloader takes the first cheer amount in the body ([`TwitchRegex.cs` L10][td-bits]), so later cheers in the same message aren't added. | L106; [downloader L250–L254][td-dl-body] |
  | `embeddedData.thirdParty[].name` | third-party emotes in `n_emotes`: whitespace-separated tokens of non-emote fragments that equal a name | L231, L263; [downloader L561–L576][td-dl-embed] |

- **Risks:** relies on Twitch's undocumented internal API and can break without warning. Pin the version in the catalog (`tool` column) and fail loudly on schema surprises.
- **Hashing:** raw output contains usernames. The parser hashes `commenter._id`, deletes the raw file after a successful parse and redacts text: `@` mentions become `@user`, and any word equal to a commenter's login or display name, or a viewer named in a gift-sub notice, becomes `user`. Its module docstring states the exact rules and what they miss.

[td-root]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/TwitchObjects/ChatRoot.cs
[td-info]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/TwitchObjects/ChatRootInfo.cs#L5-L16
[td-banner]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCLI/Program.cs#L79-L94
[td-args]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCLI/Modes/Arguments/ChatDownloadArgs.cs#L7-L26
[td-collision]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCLI/Modes/Arguments/IFileCollisionArgs.cs#L8
[td-dl]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/ChatDownloader.cs
[td-dl-vid]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/ChatDownloader.cs#L456
[td-dl-comment]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/ChatDownloader.cs#L164-L177
[td-dl-body]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/ChatDownloader.cs#L196-L254
[td-dl-embed]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/ChatDownloader.cs#L561-L576
[td-gql]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/TwitchObjects/Gql/GqlCommentResponse.cs#L8-L13
[td-bits]: https://github.com/lay295/TwitchDownloader/blob/1.56.5/TwitchDownloaderCore/Tools/TwitchRegex.cs#L10-L11

## 3. VOD media: yt-dlp or TwitchDownloader (unofficial)

- **Repos:** <https://github.com/yt-dlp/yt-dlp>; TwitchDownloader (above) has an equivalent video download mode. The commands below are yt-dlp's (the audio download, #19, uses yt-dlp). The catalog `tool` column records which tool and version fetched each file.
- **Audio only** for feature extraction. Twitch VODs usually expose an audio-only format. `autoclipper.ingest.media` downloads it through yt-dlp's Python API with the selector `bestaudio` to `data/raw/audio/<video_id>.<ext>`. There is no fallback to formats with video: a VOD without an audio-only format fails with `NoAudioOnlyFormatError`. A comparable CLI call:

  ```bash
  yt-dlp -f "bestaudio" --downloader native --fixup never -o "data/raw/audio/<video_id>.%(ext)s" https://www.twitch.tv/videos/<video_id>
  ```

  Don't use `%(id)s` in the file name: for Twitch VODs yt-dlp's `id` is `v<video_id>`.
- **No FFmpeg inside yt-dlp.** yt-dlp would otherwise run FFmpeg/FFprobe itself (an availability check, a remux of HLS downloads), outside `autoclipper.ffmpeg` and without a timeout. The download uses yt-dlp's native HLS downloader with fix-ups off, so the raw file is the HLS segments as served: MPEG-TS for Twitch, which yt-dlp still calls `mp4`. The file is renamed by the container ffprobe finds (`.ts`).
- **While the chat downloads.** A Twitch VOD's audio downloads at the same time as its chat (§ 2), when the drive has room for both at once; otherwise after it. The chat takes minutes and mostly waits for Twitch, so the audio is usually ready when it ends. The steps are still recorded and reported in order, the audio step after the chat step, and a YouTube video's downloads run one after another.
- **Several pieces at once.** Twitch serves the audio as ten-second pieces (fragments), so one at a time is mostly waiting. Eight download at once (yt-dlp's `concurrent_fragment_downloads`; `TWITCH_CONCURRENT_FRAGMENTS`) and are joined in order, so the file is byte for byte the same. Pieces of a VOD nobody had fetched lately came at 5 a second with one at a time, 20 with four, 33 with eight and 46 with sixteen: eight saves about 95 % of the time sixteen would with half the connections. `autoclipper.ingest.hls` keeps this safe where yt-dlp alone isn't: the `.ytdl` file names only pieces already joined and how many bytes they take (yt-dlp could name later ones, and a resumed download would skip audio), so a download continues exactly where it stopped, even if the app closed mid-write; and an error or Ctrl+C stops the other downloads instead of waiting for their retries. Recheck it when upgrading yt-dlp. YouTube downloads don't use it.
- **Resuming and checks.** yt-dlp resumes an HLS download from its `.ytdl` file; pieces that finished ahead of a failed one stay on disk and aren't fetched again, while half-downloaded ones always are (one that only lacked its final name would make every later run ask Twitch for bytes past its end); a `.part` file without a readable `.ytdl` is deleted first, because yt-dlp would restart and append to it, duplicating audio. A finished download must play for the duration the source reports (within the larger of 2 s and 0.2 %), measured by reading the stream with FFmpeg rather than from ffprobe's container duration (which for MPEG-TS comes from the first and last timestamps and misses repeated segments); otherwise it is deleted.
- **Free space:** before a download starts, the drive holding the target folder must have room for a conservative estimate plus a 256 MiB safety margin (`autoclipper.disk_space`, using `shutil.disk_usage`): VOD audio and its WAV (256 kbit/s audio plus 32 kB/s PCM, 1 GB when the length is unknown; the WAV conversion is checked again before writing), video segments (12 Mbit/s for the requested range), and YouTube video downloads (§ 3a). When there isn't enough, nothing is downloaded and the failure message gives the needed and free space in GB (`insufficient_disk_space` for a job).
- **Errors:** yt-dlp has no error codes. `autoclipper.ingest.media.classify_download_error` sorts its failures into unavailable VOD, subscriber-only/login, no audio-only format, network and other tool errors by exception type and message wording, which can change between yt-dlp versions. Recheck those patterns when upgrading.

- **Segments** for preview/export reduce download cost (⚠️ verify the tool's segment accuracy in the pilot). Implemented in `autoclipper.ingest.media.download_video_segment` (#46) with TwitchDownloaderCLI `videodownload --beginning --ending` (the pinned tool the chat replay already uses, run through the shared bounded runner; ranges are whole-second TimeSpans). yt-dlp's `--download-sections` needs FFmpeg inside yt-dlp, which this package never allows, so it stays the documented alternative only:

  ```bash
  yt-dlp --download-sections "*<start>-<end>" -f "best[height<=1080]" -o "…" https://www.twitch.tv/videos/<video_id>
  ```

  Segments are cached by range under `data/raw/video/<video_id>/segment-<begin>-<end>.<ext>` (delete to fetch again); a kept segment must have both streams and play for roughly the requested length (a much shorter file is a broken download; a much longer one means the range was ignored, so the file's VOD time would be unknown).

- Audio is then normalized with FFmpeg to 16 kHz mono 16-bit PCM WAV (`data/interim/audio/<video_id>.wav`) for analysis. Many Twitch VODs come as MP4 fragments whose clock starts late (about 62 s); the first sample is still the VOD's start, and the length check allows for it. Gaps in the audio's timestamps become silence (`aresample=async=1:first_pts=0`, and `-dts_delta_threshold 86400` so FFmpeg doesn't close MPEG-TS gaps over 10 s), so WAV time is VOD time; timestamp resets, which jump back (HLS `EXT-X-DISCONTINUITY`), are joined. Normalization fails if more than 1 % of the audio is damaged, because FFmpeg would quietly turn it into silence. Damage is counted three ways: frames that fail to decode (ffprobe's decoded frames against packets read, since FFmpeg 6.1 ignores `-max_error_rate` for audio), bytes outside intact MPEG-TS packets, and bytes of the AAC stream outside intact ADTS frames (a frame is intact when the next frame's header follows where its length says it ends). The WAV's duration must also match how long the source plays (and, for MP4, its index). The download check applies the same limits, so a damaged download is deleted and fetched again.
- **Already-downloaded VOD:** a user who already has the VOD file passes its absolute path as the optional `video_path` when creating a job, together with the VOD link ([API contract § 3.1](../architecture/api-contract.md#31-create-a-job)). Preview and export read video from that file instead of downloading it, and the pipeline may take the audio from it too (#44). Metadata, viewer clips and chat still come from the link.
- **Risks:** unofficial, and Twitch changes can break old versions. Keep yt-dlp up to date and record its version in the catalog.

## 3a. YouTube videos: yt-dlp (unofficial, #376)

A YouTube video link (`watch?v=`, `youtu.be/`, `/live/`; [API contract § 3.1](../architecture/api-contract.md#31-create-a-job)) is analyzed with what yt-dlp reads from YouTube. There is no official API call and no viewer clips. `autoclipper.ingest.youtube` holds the details, curve and video; `autoclipper.ingest.youtube_chat` holds the live chat replay.

- **Details** come from yt-dlp's info for the page (`extract_info` without downloading): `title`, `channel`, `channel_id`, `uploader_id` (the `@handle`), `duration`, `timestamp` or `upload_date`, `thumbnail`, `live_status` and `heatmap`. They're saved as a `vods` and `broadcasters` row like a Twitch VOD's (`video_id` `yt-<id>`, `broadcaster_id` the channel's `UC…` ID, `login` the handle in lower case), plus `data/processed/youtube/<key>.json` with the curve. A video whose `live_status` is `is_live`, `is_upcoming` or `post_live`, a premiere or scheduled stream that hasn't started, or a video without a length, can't be analyzed yet (`vod_unsupported`, tried again on the next analysis).
- **File names.** YouTube IDs are case-sensitive and Windows and macOS file names aren't, so every file named after a YouTube video uses its path key (`video_path_key`): `yt-`, the ID in lower case, `-` and three hex digits marking which characters were upper case (`yt-AbC…` → `yt-abc…-005`). Twitch IDs are digits and keep their names.
- **"Most replayed"** is yt-dlp's `heatmap`: about 100 points of `start_time`, `end_time` and `value` (0–1, the most replayed point is 1). YouTube shows it only once a video has enough views, so it's often missing on small videos; then moments are ranked by `chat_loudness` plus the ranking rules when a chat replay arrived, else by loudness, and the result says so (`most_replayed_missing`), as they are when the curve doesn't reach the chosen range. A saved "no curve" is asked about again once it's over an hour old; the media isn't downloaded again. Each 10 s window's score is the curve's mean over the window, weighted by how much of the window each point covers, so uneven points and a curve that ends before or after the video are handled (windows it doesn't cover score 0). Everyone watches the opening, so the first point is capped at the second point's value. With a curve, the curve ranks the video even when chat arrived; chat still feeds the Chat grade, explanations, the timeline and the AI helper. The app's model was trained on Twitch chat and isn't measured on YouTube yet, so a YouTube video never uses it.
- **Live chat replay.** A live-stream replay may have YouTube's chat replay. Messages sent in the waiting room before the stream began all carry offset 0 and a negative shown time, so they are left out. yt-dlp fetches it as the `live_chat` subtitle without downloading the video again (`--skip-download --write-subs --sub-langs live_chat --sub-format json`; Python API: `skip_download=True, writesubtitles=True, subtitleslangs=["live_chat"], subtitlesformat="json"`): a JSON-lines file of `replayChatItemAction` entries with `videoOffsetTimeMsec` and actions. `autoclipper.ingest.youtube_chat` reads `liveChatTextMessageRenderer` (messages), `liveChatPaidMessageRenderer` (Super Chats) and `liveChatMembershipItemRenderer` (membership notices) as `chat_messages` rows; tickers, banners, deletions, stickers and other renderers are skipped and counted in the log. Offsets become float seconds from video start (`videoOffsetTimeMsec / 1000`). Privacy follows Twitch chat (§ 2): each author's `authorExternalChannelId` is HMAC-hashed (`user_hash`), and `@` mentions and known author names are redacted with the same rules; the raw JSON-lines file goes to `data/raw/chat/<key>.live_chat.json` and is deleted after parsing and on failure. Text runs join as they are; standard Unicode emoji runs become their emoji character in `text`; custom channel emoji runs become their shortcut text and add `emote_ids` / `n_emotes`. Paid messages and membership notices count as messages like Twitch cheers and sub notices (`bits` is 0; membership rows have `is_subscriber` True; Member and Moderator badges map to `is_subscriber` and `is_moderator`). A video without a live chat replay records the chat step `unavailable` and is analyzed without chat (no warning); YouTube can take a while to publish a stream's chat, so an analysis more than an hour later asks again (not for a video that was never live), and the saved answer stands if YouTube can't be reached; a failed fetch records `failed` and the analysis warns `chat_missing` with reason `download_failed`. The pseudonymized table is `data/interim/chat/<key>.parquet`. Checked end to end on one real live replay (28 minutes, 629 messages). How well chat ranks YouTube moments isn't measured yet.
- **Media.** The audio download is the Twitch one (`bestaudio`, AAC preferred, § 3), and then the video-only stream (`bestvideo[height<=1080][vcodec^=avc1]/bestvideo[height<=1080]/bestvideo`), which FFmpeg joins with the audio (stream copy) into `data/raw/video/<key>/full.mp4`. Previews, exports and highlights read that file, so nothing else is downloaded. A long video is large: a 1080p hour is roughly 1–3 GB. The drive's free space is checked before the download (assuming about 0.6 MB per second of video, for the download and the joined copy, plus 256 MiB) and before the join (the real sizes; a finished picture left by an earlier run needs only this check); when there isn't room, found then or while the download or join runs, the job fails with `insufficient_disk_space` and a message giving the needed and free space in GB. The picture and the joined file must each play YouTube's length (within the larger of 3 s and 1 %), measured per stream, since the container's length can come from the audio alone; a finished picture is checked before it is reused, and a short or unreadable one, or one FFmpeg can't join, is deleted so the next run downloads it again (the audio is kept). A 404 from YouTube's media servers is a failed transfer, not a removed video (YouTube says that on the watch page). If the video doesn't download or join, the job fails (`upstream_unavailable`) instead of finishing without clips; the next analysis resumes it, and posting the link again never reuses a finished job whose downloaded video is gone. Deleting the last job of the video with its exports deletes this file too (API contract § 3.8).
- **JavaScript runtime.** yt-dlp (2026.11.23 or later) needs one to answer YouTube's player challenges: Deno 2.3 or later (`autoclipper setup-tools --tool deno`, or `AUTOCLIPPER_DENO_PATH`; an older Deno doesn't count) or Node.js 22+ on `PATH`. yt-dlp gets the runtime preflight reports. The challenge solver isn't bundled with yt-dlp's wheel for every runtime, so its `ejs:github` remote component fetches it once from yt-dlp's GitHub release (checked against the hash yt-dlp pins) and caches it in the managed tools folder (`yt-dlp-cache`).
- **Errors** are read from yt-dlp's message wording (`_lookup_error`): private, removed, members-only, age-restricted or region-blocked videos are unavailable (`vod_unavailable`); "Premieres in …" and "This live event will begin …" are `vod_unsupported` (not yet); "Sign in to confirm you're not a bot" and network failures are `upstream_unavailable`. Recheck the patterns when upgrading yt-dlp.
- **Terms.** Downloading from YouTube is subject to YouTube's terms of service. AutoClipper downloads a video only when its user asks to analyze it, keeps it in their own data folder and never shares it; the user is responsible for having the right to use the video and the clips made from it.
- **A channel's list** (the Channels page, `autoclipper.ingest.youtube_channel`; [API contract § 9.7](../architecture/api-contract.md#97-channel-vods)) is yt-dlp's flat list of the first page (30 entries) of the channel's `/videos` and `/streams` tabs, both read at once: no video is opened, and no Google API key or JavaScript runtime is needed. A channel without either tab costs a third request for its name and picture. The list gives `id`, `title`, `duration`, `view_count`, `live_status`, `availability` and thumbnails, but **no dates**, only "3 weeks ago", which yt-dlp (`approximate_date`) turns into an estimated time; the real date is known once a video is looked up or analyzed. Shorts have their own tab, which isn't read; entries that are live, upcoming, members-only or without a length are dropped. The server keeps a list for 3 minutes.
- **Seek pictures** (YouTube and Twitch): the small pictures both sites show over their seek bar are "storyboard" formats in yt-dlp's info, sheets of them in a grid. The setup page's range strip shows a few (`autoclipper.ingest.storyboard`, [API contract § 3.10a](../architecture/api-contract.md#310a-pictures-of-a-video)). Only the sheets it needs are read, and nothing is saved.
- **Not supported:** YouTube Shorts (already short clips), playlist and search pages, and live streams in progress.

## 4. Live chat: official Twitch chat (backup and live mode)

The replay tool can break, so a backup logger records chat **live** for target channels:

- **Twitch IRC** over WebSocket (`wss://irc-ws.chat.twitch.tv:443`): <https://dev.twitch.tv/docs/chat/>
- **EventSub** `channel.chat.message`: <https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/>. Requires a user token with the right scopes.

Live offsets must be aligned to VOD time: `offset_s = message_time - vod.created_at`. Validate the alignment on a VOD where we also have replay chat. ⚠️ The stream-start to VOD-start offset may not be exactly zero.

This is a provisional alignment estimate, not proof that API `created_at` is an exact live-clock origin. Validate against stream metadata and known source events, store the alignment basis and apply it once. Do not mix live wall-clock time with replay offsets without that check.

## 5. Third-party emotes (optional)

Chat in many communities is dominated by 7TV/BTTV/FFZ emotes, which appear as plain text in messages. Their public APIs list a channel's emote set, so we can count them as emotes rather than words. Optional for v1.

## 6. External short-form engagement data (stretch)

To predict performance **on short-form platforms** rather than on Twitch, we'd need short-form clip accounts' videos and view counts, for example from a third-party account-export tool a team member already uses (it has a monthly account-scan limit, so it would target high-volume accounts). **Out of scope this semester** ([PRD scope](../product/prd.md#scope-at-a-glance)).

## 7. Related public datasets (for context, not required)

- *Video Highlight Prediction Using Audience Chat Reactions* (Fu et al., EMNLP 2017) studied highlight prediction from live-stream chat and video for esports broadcasts. Use it as related work and a reference for chat-based signals.
