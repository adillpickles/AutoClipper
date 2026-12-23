# API Contract: Jobs, Candidates, Media, Exports and Highlights

| | |
|---|---|
| **Status** | Current (2026-11-04). The mock backend (#28) implements every endpoint: `autoclipper serve`, `autoclipper.api` and the FastAPI-free models in `autoclipper.schemas` / `autoclipper.analysis`. Update this contract and its examples alongside implementation changes; see [§ 10](#10-versioning). |
| **Last updated** | 2026-12-22 (Storage: videos added to the app are a group of their own, waiting copies count as busy and the demo server deletes nothing, § 9.13; a reuse keeps the clip count unless one is sent, § 3.1; the AI helper reads the clips shown, § 9.11; 2026-12-21: § 1 base-path wording and the § 2 note on routes outside the table; § 6.1's export parameter name; `clip_count`: automatic and chosen clip counts, § 3.1, § 4.1, § 6.1a, § 7.1, § 10.8; Storage use and safe cleanup, § 9.13, § 10.9) |
| **Related** | [Application stack](../decisions/0007-web-application-stack.md) · [Modeling plan](../ml/modeling-plan.md) · [Data sources and delivery defaults](../decisions/0011-data-sources-and-local-delivery.md) · [Data model § candidates](data-model.md#candidates-apicli-output-json) · [Overview § 4.6–4.7](overview.md#46-export) |

The shared contract between the FastAPI backend (`src/autoclipper/api/`) and the Next.js app (`web/`), and the JSON that `autoclipper analyze` writes. It lets the mock job API (#28), the screens (#29–#31), the export endpoint (#32), the highlights video (#71, #72) and the integration (#33) be built in parallel from this page alone, and gives real analysis and media (#44–#46) a fixed target.

The initial setup uses `autoclipper serve` on a development machine and the app in a browser ([delivery defaults](../decisions/0011-data-sources-and-local-delivery.md)). Shared collection/storage and hosted deployment can reuse the pipeline; deployment work extends authentication, persistence and media inputs as needed. How candidates are generated and which scorer ships are defined elsewhere (§ 12); this page defines the shapes, states and codes every scorer and media source produces.

## 1. Conventions

- **Base path:** every endpoint in § 2 is under `/api/v1` (the framework and internal routes outside it are listed after the table). Bodies are JSON (`application/json; charset=utf-8`), except media, export and highlights files.
- **Field names** are `snake_case` in JSON, matching the [data model](data-model.md) and the CLI output. The TypeScript client uses the same names (no camelCase mapping).
- **VOD positions and durations** are JSON numbers in **seconds from VOD start**, with names ending `_s` ([conventions § 3](../development/conventions.md#3-units-time-and-ids)). They are **source time**: already aligned, never chat-lag shifted again.
- **Wall-clock times** are **UTC ISO-8601 strings with a `Z` suffix**, with names ending `_at`, e.g. `"2026-10-19T15:00:00Z"`.
- **IDs are strings.** Twitch IDs (`video_id`, `broadcaster_id`) stay exactly as Twitch uses them (digits, never cast to a number). IDs that AutoClipper generates (`job_id`, `export_id`, `highlights_id`, `candidate_id`, and `media_id` in file URLs) are opaque, match `^[A-Za-z0-9_-]{1,64}$` and must not be parsed.
- **Job, export, highlights and media IDs are random and never reused**, including across server restarts: a short prefix plus at least 64 bits from a cryptographic random source (e.g. `"job_" + secrets.token_hex(8)`), never a counter or anything derived from the VOD. So a stale ID kept in a page URL from before a restart gets a `404`, never another VOD's job (§ 9.3). `candidate_id` only has to be unique within its result, because it's always used together with a `job_id`.
- **Returned URLs are root-relative** (`PreviewMedia.url`, `Export.download_url`, `HighlightsVideo.download_url`, `Location`), e.g. `/api/v1/exports/{export_id}/file`, so the server never needs to know its public address. Clients resolve them against the API origin they're configured with (e.g. `new URL(url, apiOrigin)`, § 9.4) and otherwise use them as given. If a later media route returns an absolute URL, the same resolution leaves it unchanged.
- **Every field is always present.** An optional value is `null`, never omitted; an empty list is `[]`. Numbers are finite (no `NaN` or `Infinity`).
- **Requests are strict, responses are tolerant.** The server rejects unknown request fields and invalid values (`422 invalid_request`). Request models use Pydantic strict mode with unknown fields forbidden (`ConfigDict(strict=True, extra="forbid")`): default (lax) mode would accept `"yes"` or `1` for a boolean and `"115.5"` for a number. Strict mode still accepts a JSON integer for a float field, so `115` is a valid `start_s`. Request enums are `Literal[...]`: FastAPI validates the parsed body as Python data, where strict mode rejects a plain string for a `StrEnum` field, so `"center_crop"` would fail. A request field with a default (e.g. `CreateJobRequest.video_path`, `CreateHighlightsRequest.count`) may be omitted. Clients ignore unknown response fields and give *open* enums a default branch (§ 10).
- **Messages are for people.** `message` fields are short English sentences that are safe to show in the UI: no secrets, tokens or file paths. Clients branch on `code`, never on `message`.
- **Initial API scope:** single-user operation with polling (§ 9) and no authentication. Deployment work can extend this setup ([PRD § Delivery](../product/prd.md#5-delivery)).

**Model mapping.** Response models live in one FastAPI-free module (e.g. `autoclipper.schemas`) so the CLI can use them too ([app stack](../decisions/0007-web-application-stack.md): Pydantic models are shared with the CLI output schema). TypeScript types are hand-written from this page, in one module the screens share (e.g. `web/src/lib/api/types.ts`), so #29–#31 don't wait for a backend. Generating them from FastAPI's OpenAPI document is an option once #28 exists; the hand-written types must then match it.

| JSON | Pydantic (Python 3.12) | TypeScript |
|---|---|---|
| string, ID | `str` | `string` |
| `*_s`, `score`, fractions | `float` | `number` |
| counts, `rank`, indexes | `int` | `number` |
| `*_at` | timezone-aware UTC `datetime` | `string` |
| nullable | `T \| None`, always serialized | `T \| null` |
| enum | `Literal[...]` (always in request models, § 1) or `StrEnum` | string-literal union |

Model names used below: `CreateJobRequest`, `VideoUpload`, `Job`, `JobRenderSummary`, `JobSummary`, `JobListResponse`, `DeleteJobResponse`, `Progress`, `AnalysisWarning`, `ApiError`, `ErrorResponse`, `AnalysisResult`, `VodSummary`, `ScorerInfo`, `Candidate`, `SignalDetail`, `CandidateMedia`, `PreviewMedia`, `ExportAvailability`, `CreateExportRequest`, `Export`, `CreateHighlightsRequest`, `HighlightsSegment`, `HighlightsVideo`, `Health`, `PreflightCheck`, `PreflightReport`, `ChannelInfo`, `ChannelVod`, `ChannelVodsResponse`, and from 1.2 (#259) `JobOptions`, `JobOutputs`, `VodInfo`, `SignalStrength`, `Rect`, `Framing`, `Filmstrip`, `ClipTimeline`, `Profile`, `ProfileSettings`, `UpdateProfilesRequest`, from #265 `AnalysisRange`, from #302 `CaptionOptions`, `JobRenderProgress`, `CandidateGrades` and `SignalGrade`, from #283 `JobChannel` and `JobChannelsResponse`, and from the storage section (§ 9.13) `StorageGroup`, `StorageVod`, `StorageUsage`, `StorageCleanupRequest` and `StorageCleanupResult`.

## 2. Endpoints

| Method | Path | Purpose | Success |
|---|---|---|---|
| `GET` | `/api/v1/health` | Liveness, active job runner and caption capability | `200` `Health` |
| `GET` | `/api/v1/preflight` | Local setup readiness checks (tools, optional extras, credentials presence) | `200` `PreflightReport` |
| `GET` | `/api/v1/channels/vods` | Resolve a Twitch or YouTube channel and list its recent past broadcasts or videos (§ 9.7) | `200` `ChannelVodsResponse` |
| `POST` | `/api/v1/tools/setup` | Start downloading pinned managed tools (`ffmpeg`, `twitch_downloader`, `deno`) in the background (§ 9.8) | `202` (or `200` if already running/up to date) `ToolSetupStatus` |
| `GET` | `/api/v1/tools/setup` | Current progress and result of managed tool setup (§ 9.8) | `200` `ToolSetupStatus` |
| `POST` | `/api/v1/uploads` | Stream an already-downloaded VOD video file to disk for a job (§ 3.1a) | `201` `VideoUpload` |
| `GET` | `/api/v1/settings` | App settings: the output folder and the latest copy into it (§ 9.9) | `200` `AppSettings` |
| `PUT` | `/api/v1/settings` | Set or clear the output folder finished renders are copied to (§ 9.9) | `200` `AppSettings` |
| `PUT` | `/api/v1/settings/twitch` | Check the Twitch app's keys with Twitch, then save them and use them at once (§ 9.12) | `200` `PreflightReport` |
| `GET` | `/api/v1/storage` | Disk use by group, per-VOD downloaded source media and free space (§ 9.13) | `200` `StorageUsage` |
| `POST` | `/api/v1/storage/cleanup` | Delete one safe group of app-owned files or one VOD's source media (§ 9.13) | `200` `StorageCleanupResult` |
| `GET` | `/api/v1/ai-helper` | The optional AI helper's settings, never the key (§ 9.11) | `200` `AiHelperSettings` |
| `PUT` | `/api/v1/ai-helper` | Turn the AI helper on or off and set, keep or remove its key (§ 9.11) | `200` `AiHelperSettings` |
| `POST` | `/api/v1/ai-helper/test` | Check a key with the provider; saves nothing (§ 9.11) | `200` `AiKeyCheck` |
| `GET` | `/api/v1/profiles` | Saved job option profiles, or the three built-ins (§ 9.10) | `200` `ProfileSettings` |
| `PUT` | `/api/v1/profiles` | Replace the profiles (§ 9.10) | `200` `ProfileSettings` |
| `GET` | `/api/v1/vods/lookup` | A VOD's title, channel, length and earlier analysis, before analyzing it (§ 3.10) | `200` `VodInfo` |
| `GET` | `/api/v1/vods/{video_id}/frames` | Pictures from the whole video side by side, for the setup page's range strip (§ 3.10a) | `200` `image/jpeg`, or `204` when there are none |
| `GET` | `/api/v1/jobs` | List analysis jobs (newest first, paginated, optional `q`, `state` and `channel` filters, § 3.7) | `200` `JobListResponse` |
| `GET` | `/api/v1/jobs/active-counts` | Count all running and queued analyses (§ 3.7) | `200` `JobCounts` |
| `GET` | `/api/v1/jobs/channels` | The Library's channels, with each one's analysis count and optionally its newest analyses (§ 3.7a) | `200` `JobChannelsResponse` |
| `POST` | `/api/v1/jobs/status` | Look up current library summaries for a batch of job IDs (§ 3.7) | `200` list of `JobSummary` |
| `POST` | `/api/v1/jobs` | Start analyzing a VOD | `201` new `Job`; `200` if a matching job is reusable (§ 3.1) |
| `POST` | `/api/v1/jobs/{job_id}/reanalyze` | Analyze a job's VOD and video source again from scratch (§ 3.9) | `201` new `Job`; `200` if a matching analysis is already queued/running |
| `GET` | `/api/v1/jobs/{job_id}` | Job status and progress (poll this) | `200` `Job` |
| `DELETE` | `/api/v1/jobs/{job_id}` | Remove a finished job's Library row (every analysis of that VOD, video source and options) and optionally its rendered files (§ 3.8) | `200` `DeleteJobResponse` |
| `GET` | `/api/v1/jobs/{job_id}/result` | Ranked candidates of a `done` job | `200` `AnalysisResult` |
| `GET` | `/api/v1/jobs/{job_id}/candidates/{candidate_id}/media` | Preview and export availability for one candidate | `200` `CandidateMedia` |
| `GET` | `/api/v1/jobs/{job_id}/candidates/{candidate_id}/framing` | Where the facecam is in the candidate's source frame (§ 6.7) | `200` `Framing` |
| `GET` | `/api/v1/jobs/{job_id}/candidates/{candidate_id}/timeline` | The clip editor's waveform, chat and filmstrip over a span (§ 6.8) | `200` `ClipTimeline` |
| `GET` | `/api/v1/jobs/{job_id}/candidates/{candidate_id}/captions` | The words burned into the candidate's newest captioned clip (§ 6.9) | `200` `ClipCaptions` |
| `GET` | `/api/v1/media/{media_id}` | Preview video or filmstrip sprite, reached only through `PreviewMedia.url` or `Filmstrip.url` (§ 5.1) | `200`/`206` `video/mp4` or `image/jpeg` |
| `POST` | `/api/v1/exports` | Start exporting a trimmed candidate | `201` new `Export`; `200` if an identical export is queued/running or finished with its file on disk |
| `GET` | `/api/v1/exports/{export_id}` | Export status (poll this) | `200` `Export` |
| `GET` | `/api/v1/exports/{export_id}/file` | Download the finished MP4 | `200` `video/mp4` |
| `POST` | `/api/v1/highlights` | Start rendering a highlights video from chosen candidates | `201` new `HighlightsVideo`; `200` if an identical one is queued/running or finished with its file on disk |
| `GET` | `/api/v1/highlights/{highlights_id}` | Highlights video status (poll this) | `200` `HighlightsVideo` |
| `GET` | `/api/v1/highlights/{highlights_id}/file` | Download the finished MP4 | `200` `video/mp4` |
| `GET` | `/api/v1/jobs/{job_id}/archives/{kind}` | What the job's ZIP of finished clips (`kind=clips`) or highlights videos (`kind=highlights`) would contain (§ 7.6) | `200` `ArchiveStatus` |
| `GET` | `/api/v1/jobs/{job_id}/archives/{kind}/file` | Download that ZIP, streamed (§ 7.6), reached only through `ArchiveStatus.download_url` | `200` `application/zip` |

Not in this table, by design: FastAPI's own documentation routes (`GET /docs`, `GET /docs/oauth2-redirect` and `GET /openapi.json`), and the Windows launcher's internal session handoff `POST /desktop-session`, which exists only when desktop authentication is enabled (§ 9.4) and is documented there rather than as a versioned API endpoint. A test (`tests/api/test_api_contract_routes.py`) guards this table against the app's routes, with exactly those routes allowlisted.

Clients never build media or file URLs; they use `PreviewMedia.url`, `Filmstrip.url`, `Export.download_url`, `HighlightsVideo.download_url` and `ArchiveStatus.download_url` as returned (§ 1). Errors for every endpoint are in § 8. There is no cancel endpoint in v1 (§ 9.3).

## 3. Jobs

### 3.1 Create a job

`POST /api/v1/jobs` with a `CreateJobRequest`:

| Field | Type | Notes |
|---|---|---|
| `vod` | str | A Twitch VOD link or bare video ID, or a YouTube video link (#376), as the user typed it. Always required: a Twitch VOD's chat and viewer clips come from Twitch, a YouTube video's details, "Most replayed" curve and live chat replay (when it has one) from YouTube. |
| `video_path` | str \| null | Optional, default `null`. Absolute path on the server machine to a video file of this VOD the user already downloaded. Mutually exclusive with `upload_id`. When given, preview and export read this file instead of downloading video (§ 5). |
| `upload_id` | str \| null | Optional, default `null`. Opaque upload ID returned by `POST /api/v1/uploads` (§ 3.1a). Mutually exclusive with `video_path`. Keeps `Job.video_path` as `null` so server paths are never exposed over HTTP. |
| `reanalyze` | bool | Optional, default `false`. `true` creates a fresh job unless a matching job is queued or running (#350). To re-analyze an existing job, including one from an upload, use § 3.9. |
| `range_start_s` | float \| null | Optional, default `null` (the VOD's start, #259). Analyze only from here (#265: only this part of the VOD is ranked, § 4.1 `analysis_range`). `0` is the same as `null`, and `Job.options` echoes it as `null`. |
| `range_end_s` | float \| null | Optional, default `null` (the VOD's end, #259). Analyze only up to here (#265). The worker clamps it to the VOD's `duration_s`; send `null` for "to the end" so equal analyses are reused. |
| `clip_length` | `auto` \| `short` \| `medium` \| `long` | Optional, default `auto` (#259). The length candidates aim for: `auto` 20–45 s (the behaviour before 1.2), `short` 15–30 s, `medium` 30–60 s, `long` 60–90 s, never longer than the 90 s export maximum (#265, [modeling plan § 3](../ml/modeling-plan.md#3-candidate-generation)). |
| `clip_count` | int \| null | Optional, default `null` (Auto). How many clips the analysis shows, auto-renders and puts in a default highlights video: a strict integer 1–20, or `null` for the automatic count for the analyzed length (`autoclipper.clip_count`: `clamp(floor(2 + 6*sqrt(hours) + 0.5), 5, 20)`, where `hours` is the clamped range's length or the VOD's; 15 min → 5, 1 h → 8, 3 h → 12, 6 h → 17, 10 h → 20). Any other value is `422 invalid_request` with `details.fields: ["clip_count"]`. It shapes what is shown and rendered, not the scoring, and is **not** part of the reuse key: a different count reuses the same analysis and updates the job's latest choice (§ 3.2), and a request that leaves the field out keeps that choice. |
| `outputs` | `JobOutputs` | Optional, default `{ "clips": true, "highlights": false }` (#259). What the job produces once it's done: the automatic top clips and/or a highlights video (§ 6.1a, #268). A field left out keeps its default. |
| `layout` | layout \| null | Optional, default `null` (the server's default, #259). The layout of the automatic exports (§ 6.1 values, § 6.1a); one of `Health.layouts` (§ 9.5), else `422 invalid_request`. |
| `caption_style` | str \| null | Optional, default `null` (classic, #259). The caption style of the automatic exports and highlights video (§ 6.1a); one of `Health.caption_styles` (§ 6.6), else `422 invalid_request`. |
| `captions` | bool \| null | Optional, default `null` (captions iff `Health.captions_available`, #259). Whether the automatic exports and highlights video burn in captions (§ 6.1a); `true` means "on when the server can caption", like `null`. |
| `caption_options` | `CaptionOptions` \| null | Optional, default `null` (the caption style's own look, #302). Colours and placement of the automatic exports' and highlights video's captions (§ 6.6a); a bad value is `422 invalid_request` naming it, e.g. `caption_options.text_color`. |

**Range.** The range must be at least a minute of the VOD: `range_start_s ≥ 0`, `range_start_s < range_end_s` when both are set, and `range_end_s − (range_start_s or 0) ≥ 60`; anything else is `422 invalid_range` with `details.min_range_s` (60) and no job is created. The handler doesn't know the VOD's length, so the worker checks the rest at `resolving_vod`, before anything is downloaded: it clamps the end to the VOD's `duration_s`, and a range that then leaves less than 60 s of the VOD (a start at or past its end included) fails the job with `invalid_range` (§ 3.5). A range covering the whole VOD is the whole VOD, however short the VOD is. Like every numeric field, the range must be a finite JSON number (`422 invalid_request` otherwise). The server rounds both ends to milliseconds, so `300` and `300.0000001` are the same range, and `Job.options` echoes the rounded values.

**What pipeline mode applies.** The range and `clip_length` shape the analysis (#265): ingest and the features still cover the whole VOD (cached and reused, so `activity` and the z-scores describe the whole stream), only the windows inside the range are scored and ranked, candidates stay inside it, viewer-clip moments outside it are dropped, the `chat_partly_missing`, `audio_partly_muted` and `audio_partly_silent` warnings (§ 3.5) count only the range, and the range's first and last 3 minutes count as the stream's start and end for the default ranking's rules ([modeling plan § 3](../ml/modeling-plan.md#3-candidate-generation)). The analysis keeps every ranked candidate (at most 200) and resolves `clip_count` from the requested count or the automatic formula on the analyzed length. `clip_count` decides how many clips the results page shows, how many the job auto-renders and the highlights default; it never changes scoring. The output options (`outputs`, `layout`, `caption_style`, `captions`, `caption_options`) decide what the job renders by itself once it's done, in both runners (§ 6.1a, #268). The new layouts and crops render on exports requested directly too (§ 6.1, #260), and every caption style on exports and highlights videos requested directly (§ 6.6, #261).

The request handler validates and normalizes `vod`, checks the options and then `video_path` or `upload_id`, in that order; it makes no Twitch calls. Whether the VOD exists, is a past broadcast and matches the video file is checked by the worker, and those problems arrive as job failures (§ 3.5). Passing both `video_path` and `upload_id` fails with `422 invalid_request`.

**Accepted inputs** (anything else is `422 invalid_vod_link`). Matching is case-insensitive, after trimming surrounding whitespace:

1. A **bare ID**: one or more ASCII digits, e.g. `9000000001`.
2. A **VOD URL**: optional `https://` or `http://` scheme (none means `https://`), host `twitch.tv`, `www.twitch.tv` or `m.twitch.tv`, path `/videos/<digits>` with an optional trailing `/`. A query string (e.g. `?t=1h2m3s`) or fragment is ignored.

3. A **YouTube video link** (#376): optional scheme, then `youtube.com/watch?v=<id>` (also `www.`, `m.` and `music.` hosts; `v` may be any query parameter), `youtu.be/<id>` or `youtube.com/live/<id>` (also `www.` and `m.`), where `<id>` is YouTube's 11-character ID (`A–Z`, `a–z`, `0–9`, `_`, `-`; its case is kept). Other query parameters (`t`, `si`, `list`) and a fragment are ignored. The stored form `yt-<id>` is accepted too.

The digits become `video_id`; a YouTube link's `video_id` is `yt-<id>` (e.g. `yt-AbCdEfGhIjK`), so the two never collide and stay strings. Not accepted in v1: clip links, channel pages, other Twitch URL shapes (channel-scoped video paths, player embeds), `v`-prefixed IDs, YouTube channel, playlist and search pages, and **YouTube Shorts** (`youtube.com/shorts/<id>`), which are already short clips: a Shorts link is `422 invalid_vod_link` with its own message (§ 3.6). Clients may pre-validate a Twitch link with this regex (case-insensitive; the ID is in group 1 or 2), but the server is authoritative:

```text
^(?:(?:https?://)?(?:www\.|m\.)?twitch\.tv/videos/([0-9]+)/?(?:[?#].*)?|([0-9]+))$
```

**A YouTube video (#376)** runs the same job, through the same stages, results, exports and highlights. What differs:

- **Its details come from yt-dlp, not Twitch** (title, channel, length, upload time, thumbnail and, when YouTube has one, the "Most replayed" curve). No Twitch credentials are needed. A YouTube video has no viewer clips: `fetching_clips` passes straight over (§ 3.4), with no `viewer_clips_missing` warning, and `n_viewer_clips_total` is `0`. A live-stream replay's chat replay is fetched during `downloading_chat` when the video has one (§ 3.4, [data sources § 3a](../data/data-sources.md#3a-youtube-videos-yt-dlp-unofficial-376)); a video without one records that step `unavailable` and gets no `chat_missing` warning, while a failed fetch warns `chat_missing` (`download_failed`, YouTube wording).
- **`downloading_audio` downloads the whole video**: its audio, then its video stream (H.264 up to 1080p when offered), joined into one file the server keeps, so previews, exports and highlights read it like a `video_path` file and download nothing more. Without that file no clip can be made, so a job whose video didn't download or join fails: `upstream_unavailable` (posting the same link again resumes it; what was downloaded is kept). The drive's free space is checked before the video download (an estimate from the length) and before the join (the real sizes); when there isn't room, the job fails before that step with `insufficient_disk_space` and a message giving the needed and free space in GB (the audio download and conversion are checked the same way). Moments end where the file's video and audio both end, which can be a fraction of a second before YouTube's whole-second length. `video_path` and `upload_id` still work, skip the video download and keep moments inside that file the same way.
- **Scoring** ranks the 10 s windows by the "Most replayed" curve (scorer `most_replayed`, § 4.6) through the usual candidate generation, without the default ranking's rules, even when a chat replay arrived (chat still feeds the Chat grade, explanations, the timeline and the AI helper). Without a curve, or when the curve doesn't reach the analyzed range, it ranks by `chat_loudness` plus the ranking rules when chat arrived, else by `loudness`, and warns `most_replayed_missing` (§ 3.5). The app's model was trained on Twitch chat and is never used for a YouTube video; it isn't measured on YouTube yet. A video saved without a curve is asked about again once its saved details are over an hour old (YouTube adds the curve as views come in). `--scorer` or `--model` on the CLI rank by that scorer instead.
- **Errors** use the same codes: a private, removed, members-only or age-restricted video is `vod_unavailable`; a stream still live or not started, a premiere that hasn't started, or a video with no length, is `vod_unsupported` (tried again on the next analysis); YouTube's bot check or the network failing is `upstream_unavailable`.
- yt-dlp needs a JavaScript runtime to read YouTube: Deno 2.3 or later (installed by `setup-tools`, § 9.8) or Node.js 22+ (preflight check `deno`, § 9.6).

**Local video file.** If `video_path` is not `null`, it must be an absolute path to an existing, readable file with a supported video extension (`.mp4`, `.mkv`, `.ts`, `.mts`, `.m2ts`, `.mov`, `.webm`, `.flv`, `.m4v`, `.avi`, `.mpg`, `.mpeg`, `.wmv`, `.ogv`) that the shared media probe (#51) reads as a video with a known duration; otherwise the request fails with `422 invalid_video_path` (without exposing local filesystem paths in `message`) and no job is created. If `upload_id` is not `null`, it must refer to a validated upload from `POST /api/v1/uploads`; otherwise the request fails with `422 invalid_video_upload`. Comparing the file with the VOD needs Twitch's duration, so the worker does it while resolving the VOD: if the file's duration differs from the VOD's `duration_s` by more than 2 s, the job fails with `video_mismatch` (§ 3.5). The pipeline may also take the VOD's audio from this file instead of downloading it (#44).

**Responses.** `201 Created` with the new `Job` (`queued`) and `Location: /api/v1/jobs/{job_id}`. Reuse returns `200 OK` (no `Location`). A matching input has the same `video_id`, `video_path`, `upload_id`, `range_start_s`, `range_end_s` and `clip_length`; `clip_count` is not in the key. Each new upload has a distinct `upload_id`.

- With `reanalyze: false` (the default), the server reuses the newest matching job that is queued, running or done with its saved result on disk (#186).
- With `reanalyze: true` or the endpoint in § 3.9, the server reuses a matching running job or, if none is running, the newest matching queued job (#350). Once there is no active match, it creates a new job so the VOD can be analyzed with the current scorer.

**Reuse and output options.** The output options (`outputs`, `layout`, `caption_style`, `captions`, `caption_options`) and the clip count don't change the analysis, so they never stop a reuse. On a `200` reuse the job's `options.outputs` becomes the union of its stored outputs and the request's (`clips` true if either asked for clips, `highlights` likewise); a `clip_count` in the request becomes the job's latest choice (including an explicit `null` for Auto), stored and echoed in `options.clip_count`; a request without the field keeps the job's choice. The server saves it. Any output newly requested on a finished job is then queued for it, as § 6.1a would have when it finished (#268): the highlights video, or the top clips if they were skipped. A changed `clip_count` on a finished job queues the automatic renders the new count needs too (matching existing renders are reused); a queued or running job makes all of its outputs when it finishes. When the result has a `clip_count`, it is updated to the new resolved count; older results without one keep the job's choice in `options.clip_count`, which clients read first. A request for the same outputs that a job already asked for isn't queued again, even if its automatic render was dropped (§ 6.1a's cap); the results page renders it then. `layout`, `caption_style`, `captions` and `caption_options` keep the job's stored values on a reuse: the clips already rendered with them, and a different look is a re-export (§ 6.1). A reused job that was missing its VOD's title, channel or thumbnail gets them from a VOD lookup made since (§ 3.10). A re-analysis (§ 3.9) copies the job's options as they are.

### 3.1a Upload a VOD video file

`POST /api/v1/uploads?filename=<basename>` streams a raw video file body (typically 5–20 GB for a 4–6 hour VOD) in chunks directly to disk under `<artifacts_dir>/uploads/` without buffering the whole request in memory.

- **Origin check:** when a browser `Origin` header is present outside `AUTOCLIPPER_CORS_ORIGINS` (default: the local Next.js dev server; empty or whitespace uses that default), the server rejects the request with `403 origin_not_allowed` before reading the body.
- **Early validation and cleanup.** The only query parameter is `filename`. Missing or unknown parameters return `422 invalid_request` before streaming. The server keeps only the basename and rejects unsupported extensions or a zero `Content-Length` with `422 invalid_video_upload`. FFprobe checks that the completed file has a video stream usable as footage and a known duration. An audio file with cover art alone fails with `422 invalid_video_upload`. The server removes partial uploads after cancellation, including during validation, and after truncated uploads, invalid video or disk I/O failures.
- **Response (`201 Created`, `Cache-Control: no-store`):** `VideoUpload`:

| Field | Type | Notes |
|---|---|---|
| `upload_id` | str | Opaque upload ID (`upl_<hex>`) to pass as `CreateJobRequest.upload_id` |
| `filename` | str | Sanitized basename of the uploaded file |
| `size_bytes` | int | Total bytes written to disk (`>= 1`) |
| `duration_s` | float \| null | Probed media duration in seconds (`null` only when a test double replaces FFprobe) |

### 3.2 The `Job` resource

| Field | Type | Notes |
|---|---|---|
| `job_id` | str | Server-generated, opaque, random, never reused (§ 1) |
| `video_id` | str | Normalized from the request |
| `video_path` | str \| null | As requested. `null` when the server uses a stored upload or downloads video. |
| `state` | `queued` \| `running` \| `done` \| `failed` | § 3.3 |
| `progress` | `Progress` \| null | § 3.4 |
| `warnings` | list<`AnalysisWarning`> | Degradations found so far (§ 3.5); `[]` if none |
| `error` | `ApiError` \| null | Non-null **iff** `state` is `failed`; codes in § 3.5 |
| `created_at` | timestamp | Job accepted |
| `started_at` | timestamp \| null | Entered `running` |
| `updated_at` | timestamp | Last change to any field, except `warnings` gaining `chat_partly_missing` when a saved result is read (§ 3.5, #302): that describes the saved result, not new work |
| `finished_at` | timestamp \| null | Entered `done` or `failed` |
| `options` | `JobOptions` | The options it was created with (§ 3.1, #259), normalized: an open start is `null`. Jobs saved before 1.2 load with the defaults. |
| `queue_position` | int \| null | 1-based place in the order the analysis workers will start the queued jobs while `queued` (1 starts next), `null` in every other state (#259). Jobs start first in, first out, except that a job waits while a worker analyzes its VOD, so a newer job for another VOD can come first (§ 9.3, #262). |
| `automatic_renders` | `JobRenderProgress` \| null | Once `done`: how far the renders the job makes by itself have got (§ 3.4 "The render step", § 6.1a, #302). `null` while `queued` or `running`, when `failed`, and for a job that finished before #302, whose renders weren't marked as its own: unknown, not "nothing to render". Such a job starts counting when a reuse adds outputs to it (§ 3.1), from the renders queued then on. A render another one replaced (§ 6.1, #313) isn't counted, and its replacement is. Older servers omit it. |
| `video_source` | `file` \| `upload` \| `download` | Where the job's video comes from (#299): its `video_path` (`file`), an uploaded file (`upload`, whose `video_path` stays `null`), or downloads from Twitch or YouTube (`download`; a YouTube video is downloaded whole during the analysis, #376). Derived from what the job was created with, so jobs saved before it answer too. A client plays a `file` or `upload` job's own video at once instead of looking the VOD up on Twitch. Older servers omit it (treat it as unknown). |

`JobOptions` has the request's option fields, always present: `range_start_s` and `range_end_s` (float \| null), `clip_length`, `clip_count` (int \| null; `null` is Auto; the latest choice on a reused job), `outputs` (`JobOutputs`: `clips` and `highlights`, both bool), `layout`, `caption_style`, `captions` and, from #302, `caption_options` (each nullable, `null` meaning the server's default; a `caption_options` object that sets nothing is stored and echoed as `null`).

`JobRenderProgress` (#302): `total` (int, the job's automatic renders on record: its top clips and, when it asked for one, its highlights video; renders the waiting cap of § 6.1a dropped aren't counted), `done` and `failed` (int, how many of them are in that state) and `queuing` (bool: `true` only in the moment between the job turning `done` and its renders being queued, when `total` isn't known yet).

### 3.3 States

```mermaid
stateDiagram-v2
    [*] --> queued: POST creates it
    queued --> running: worker starts it
    running --> done: result ready
    running --> failed: failure code
    queued --> failed: interrupted or internal_error
    done --> [*]
    failed --> [*]
```

`done` and `failed` are terminal. `done` means `GET …/result` returns a result. It does **not** mean every signal was available (check `warnings`) or that there's at least one candidate. Exports and highlights videos use the same four states (§ 6, § 7).

### 3.4 Progress

`Progress` describes the work in hand without claiming more precision than the server has:

| Field | Type | Notes |
|---|---|---|
| `stage` | str (open enum) | Analysis stages below; export stages in § 6.3, highlights stages in § 7.3 |
| `stage_index` | int | 1-based position of `stage` in its list |
| `stage_count` | int | Number of stages for this resource type: 6 for jobs, 3 for exports and highlights videos |
| `stage_fraction` | float \| null | Fraction of **the current stage** done, 0–1, only when actually measured (e.g. bytes downloaded of a known total, windows scored of the total). `null` when unknown. Pipeline jobs measure it during `downloading_audio` (#287, below); real renders measure it while FFmpeg encodes (§ 6.3, § 7.3). |
| `message` | str | Short status for display, e.g. "Downloading chat replay" |
| `overall_fraction` | float \| null | An **estimate** of the whole job or render done, 0–1 (#259). `null` when the server has no estimate. |
| `eta_s` | float \| null | An **estimate** of the seconds left (#259), ≥ 0. `null` when the server has no estimate. |

`overall_fraction` and `eta_s` are estimates, not measurements: show them as approximate ("56% · ~4 min left") and fall back to the stage ("Step 4 of 6") when they're `null`. In 1.2 the mock runner estimates its jobs (each stage takes the same time, so the fraction rises by a sixth per stage and the ETA counts down) and pipeline mode estimates them from measured stage durations (below, #262); for exports and highlights videos the mock backend estimates by stage (the share of the three render stages begun before the current one, no `eta_s`), the fixture mode by time, and pipeline mode reports `null`. Stage durations vary too much for an exact number, so show the current stage too ("Downloading audio · step 4 of 6"), with its share only when `stage_fraction` isn't `null`. The web app's results page does both while a job is queued or running (#264); a cached VOD can pass every stage between two polls, so the page may go straight from queued to the finished clips.

**The audio download's fraction (#287).** While a pipeline job downloads the VOD's audio, `stage_fraction` of `downloading_audio` rises as it goes: the HLS fragments downloaded of the playlist's count (bytes of the known or estimated total for other sources), times 0.6, the download's share of the stage (`autoclipper.analyze.AUDIO_DOWNLOAD_SHARE`: 15 s per VOD-hour to download, `AUDIO_DOWNLOAD_PER_HOUR_S`, measured with eight fragments at once, then 10 s per VOD-hour to check the downloaded file and convert it to WAV, `AUDIO_CHECK_PER_HOUR_S`). A YouTube video's downloads end at 0.83 of the stage (`YOUTUBE_DOWNLOAD_SHARE`), before its picture and audio are joined. It holds there while the file is checked and converted. Reports are throttled to about once a second (or each 1 % step), so a poll every 2 s sees it move. It stays `null` when the audio was already downloaded (the stage passes over at once), for a job with its own video file (a local conversion, not measured), and in every other stage except `downloading_chat` (below).

**The chat download's fraction (#333).** While a pipeline job downloads the chat replay, `stage_fraction` of `downloading_chat` rises with TwitchDownloaderCLI's own `Downloading N%` status (how far into the VOD the comments fetched so far reach), times 0.93, the download's share of the stage (`autoclipper.analyze.CHAT_DOWNLOAD_SHARE`; looking up the commenters and writing the file are the rest). It is reported once per new percent and never goes lower, even when the tool is tried again or a gappy replay is downloaded a second time. It stays `null` when the chat was already downloaded, when the tool prints no percentage (another version or format), and when the server runs with `AUTOCLIPPER_CHAT_PROGRESS=0`.

**The pipeline's estimate (#262, #287).** Each analysis stage has an expected duration: a fixed part plus a part per hour. The four ingest stages and `computing_features` scale with the whole VOD even for a job with a range (#265): ingest downloads and caches all of it, and the features cover the whole stream (§ 3.1). Only `ranking` scales with the part the job analyzes (its `range_start_s`–`range_end_s` clamped to the VOD when set, else the whole VOD), and it takes about a second whatever the length, so a range barely changes the estimate. The figures come from measured runs, the pilot ingest ([pilot report § 9](../data/pilot-report.md#9-ingestion-performance-and-memory), 103 VOD-hours) for the viewer clips, timed downloads of eight fragments at once for the audio, the single-thread chat download of #240 and the analysis profile of #252: per VOD-hour, about 7.6 s for the viewer clips, 76 s for the chat (more for a busy chat: it's bound by its message count), 25 s to download, check and convert the audio (5 s when the job has its own video file) and 1 s for the features (which cover the whole VOD even for a range), plus a few fixed seconds per stage (`autoclipper.api.estimate.STAGE_COSTS`). A stage whose ingest step the data directory already holds (its catalog row is done, so ingest passes over it) is expected to take no time. The audio downloads while the chat does, and its progress is only reported once its own stage begins, so `downloading_audio` can begin at any `stage_fraction` and is often over in moments; until then the estimate counts only the part of the audio's plan that would outlast the chat. A chat download that fails can't be foreseen, so the first estimate holds the chat's plan until the audio stage begins. While the job runs, the server refines this:

- A stage that has begun means every earlier one is done, however long it was expected to take.
- A stage that measures its `stage_fraction` (the audio and chat downloads) projects its own time left from the speed measured since its first report, with the plan counted as if the first 10 % of the stage had already been measured at the planned speed: seconds per unit = (seconds measured + 0.1 × planned seconds) / (fraction moved + 0.1). So the estimate starts at the plan and settles on the measured speed as the download goes (halfway there at 10 % done), without a jump when the download starts, and the first noisy seconds can't swing it far. The part of a resumed download that was already on disk doesn't count as fast, and the check and WAV conversion after the audio download, like the commenter lookup and file writing after the chat download, keep their planned length.
- One stage's speed says nothing about another's: the clips are a few API pages, the chat is bound by its message count and the audio by the connection. So the stages ahead keep their planned length until they run. (Until #287 the clips' and chat's speed scaled the audio's plan, by up to 5×, so a busy chat could add many minutes to the estimate just as a fast audio download began.)
- A stage without a measurement counts down to its expected end, but a stage still running is assumed to need at least a tenth of its expected length more, plus half of any time it has run past that length. So a stage on schedule counts down exactly until its last tenth, and an overrunning one makes `eta_s` grow instead of sitting at zero, without jumping. A measured projection that runs past its end (the conversion taking longer) is treated the same way, counted from the last report.
- **A stalled download holds both numbers.** When a running chat or audio download's reports stop (the connection is down), the time that passes doesn't count: `overall_fraction` and `eta_s` stay where they were until the next report. Reports are expected about every 1 % of the stage, so a download has stalled after three times that at its measured speed, and at least 5 s, without one. A stall longer than the stage's time left, and than a minute, makes `eta_s` `null`. The check and conversion after a download report nothing, and count down as planned.
- **No estimate rather than a wrong one.** Once the current stage has run past twice its expected length and at least a minute over it, the server can't tell when it will end: `eta_s` is `null` (show the stage, e.g. "Downloading chat · taking longer than usual") and `overall_fraction` holds the last value it had. The next stage, or a measured fraction, gives it a basis again.

`eta_s` is the time left, in whole seconds, and `overall_fraction` is elapsed / (elapsed + `eta_s`). Both are worked out when the job is read, so they move between stages. `overall_fraction` is never lower than a value reported before and at most 0.99 while `running`; once the job is `done`, `progress` is `null`. Both are `null` until the VOD's length is known, from a recent VOD lookup (§ 3.10), from Twitch when the job starts without one (§ 3.7 `thumbnail_url`), or from the VOD's saved metadata once `resolving_vod` ends.

**The render step (#302).** A page that shows a job's steps (fetch → chat → audio → analyze → render) reads the analysis steps from `progress` (`stage_index` 1–2 fetch, 3 chat, 4 audio with its `stage_fraction`, 5–6 analyze) and the last step from `automatic_renders` once the job is `done` (`GET /jobs/{job_id}` or the job's `JobSummary`; `null` for a job that finished before #302, so the page shows no render step for it): `queuing` true means the renders are about to be queued; otherwise the step is done when `done + failed == total`, and there is nothing to render when `total` is 0 (the job asked for no outputs, or no candidate was exportable). Each render's own `state` and `progress` (§ 6.3, § 7.3) are in `JobSummary.exports` and `JobSummary.highlights`, where `automatic` marks the job's own (§ 3.7); the full `Export` or `HighlightsVideo` gives its stage. A render a user asks for after the job is done isn't part of the step.

`progress` is `null` while `queued` and once `done`. While `running` it describes the current stage. When `failed` it keeps the last value (or `null` if the job never started), so the UI can say where it stopped.

Analysis stages, in order. Skipped stages (e.g. served from a cache) are passed over. If work overlaps, the server reports the earliest unfinished stage.

| # | `stage` | Pipeline step ([overview § 3](overview.md#3-pipeline)) |
|---|---|---|
| 1 | `resolving_vod` | Resolve VOD metadata (1a) |
| 2 | `fetching_clips` | Fetch viewer clips (1b) |
| 3 | `downloading_chat` | Chat replay and pseudonymization (1c) |
| 4 | `downloading_audio` | Audio (1d). For a job with its own video file (a `video_path` or an upload) nothing is downloaded: the file's audio is converted, the stage's `message` says `"Converting the video's audio"` instead of `"Downloading audio"` (#302), and it has no `stage_fraction` |
| 5 | `computing_features` | Windows and chat/audio features (2b, 3) |
| 6 | `ranking` | Scoring and candidate generation (4) |

A YouTube video (#376) reports the same six stages with its own messages: `resolving_vod` "Looking up the video", `fetching_clips` "Skipping viewer clips (YouTube has none)", `downloading_chat` "Downloading chat replay" (skipped when the video has no live chat replay, recorded as `unavailable` in the catalog), `downloading_audio` "Downloading the video" (its `stage_fraction`: the audio download's progress times 0.2, `autoclipper.ingest.youtube.AUDIO_SHARE`, then the video's for the rest) and `computing_features` "Computing audio features". The estimate (below) expects `fetching_clips` to take no time, the chat stage's standard cost when not cached (`unavailable` counts as cached) and the download about 240 s per video-hour (`YOUTUBE_DOWNLOAD_COST`).

### 3.5 Degraded results and failures

**A missing signal degrades the result instead of failing the job.** The PRD requires moments for VODs with no viewer clips and tolerance of missing chat, #44 asks the pipeline to *report* missing chat or audio clearly, and [overview § 4.6](overview.md#46-export) keeps analytical results usable when video is missing. So when one input can't be obtained, the job carries on with the rest, finishes `done` and records an `AnalysisWarning` (`{ "code": str, "message": str, "reason"?: str }`). The "missing chat" and "missing audio" codes that #13, #44 and #45 ask for are these warnings. `message` is one or two plain sentences for the user, with no tool, exception, exit code or folder in it (those go to the server log). `reason` (#299, open enum, omitted when unknown and by older servers) says why an input is missing: `download_failed` (a download was tried and failed: a tool crash, the network, Twitch answering badly; re-analyzing downloads it again) or `no_replay` (Twitch has no chat replay for the VOD). Clients read it defensively and show `message` either way. Warnings a server saved before #299, with the raw download errors and folder names, are read in today's sentences, with their `reason`, wherever they're served (a job, its result); the saved files aren't rewritten.

| Warning `code` | When |
|---|---|
| `chat_missing` | No chat replay could be obtained, for any reason (see **Precedence** below), or another program kept the saved chat file open (`reason` `download_failed`; the file is kept, and the next analysis reads it). Chat signals are absent. With `reason` `download_failed` the message is "The chat couldn't be downloaded from Twitch, so moments were ranked without it. Re-analyze to try again." (for a YouTube video: "The chat couldn't be downloaded from YouTube, …"); with `no_replay`, that Twitch has no chat replay for the VOD. A YouTube video without a live chat replay gets no `chat_missing` warning; a failed YouTube chat fetch gets `download_failed`. Ingest tries a Twitch chat download that failed within a minute again, a few seconds later, up to three tries (one that failed later, or timed out, fails at once), and stops trying when the server stops. |
| `chat_partly_missing` | The chat replay arrived, but even after ingest downloaded it a second time it has no messages for at least 15 minutes at a time while chat is busy (at least 10 messages per five minutes) right before and after, so the download most likely lost them ([data sources § 2](../data/data-sources.md#2-chat-replay-twitchdownloader-unofficial)). Chat signals are missing there: the timeline's `activity.chat` is `null` there (§ 4.1) and the Chat grade leaves those windows out (§ 4.2). The gaps are measured on the chat the features count (clip links left out), the same way for the warning, the timeline and a saved result. The message is one plain sentence naming how many minutes are missing and where, and what that did to the ranking, e.g. "Twitch's chat replay is missing about 70 minutes of this stream (5-30, 45-65 and 70-95 min), so moments there could only rank on their audio and viewer clips."; with a range, only the parts of the gaps inside it count ("...of the selected part of this stream..."). It offers no retry: ingest already downloaded the replay a second time, and analyzing again reuses it (the details are in the ingest log). A result saved before #304, whose activity drew lost chat as zeros with no warning, gets both when it's read (`autoclipper.features.activity.mark_missing_chat`): the zeros inside the gaps become `null`, the warning is added ending "This result is older than the check for lost chat. Re-analyze to update it.", and its job's `warnings` follow (§ 4.5). Analyzing again uses the chat replay already saved, unless that replay has gaps and was saved before #240's one-thread download (then ingest downloads it once more and keeps whichever covers more); deleting the VOD's saved chat file first downloads it again in any case. |
| `audio_missing` | No audio could be obtained, for any reason. Audio signals are absent. A failed download says so plainly, with `reason` `download_failed`. |
| `audio_partly_muted` | Twitch muted part of the analyzed range's audio (the whole VOD without a range), so audio signals are unreliable there. |
| `audio_partly_silent` | At least a minute of the analyzed range's audio (the whole VOD without a range) is digital silence (music muted out of the VOD without a Helix muted segment, or a starting screen), so audio signals are unreliable there. With the default ranking the message adds that moments there were ranked lower ([ranking rules](../ml/modeling-plan.md#3-candidate-generation)). |
| `viewer_clips_missing` | The viewer clip list couldn't be fetched (`reason` `download_failed`), or the saved one couldn't be read (ingest takes it again on the next analysis). No candidate is `viewer_clips` or `both`, and `n_viewer_clips_total` is `null` (unknown, not zero). |
| `most_replayed_missing` | A YouTube video (#376) without YouTube's "Most replayed" curve (it appears once a video has enough views), so moments were ranked without it: "YouTube has no Most replayed data for this video (it appears once a video has enough views), so moments were ranked by loudness instead." without chat, or "...by chat and loudness instead." when a chat replay arrived. Also when the curve doesn't reach the analyzed range, with the same loudness or chat-and-loudness wording: "YouTube's Most replayed data doesn't reach the part of the video you chose, so moments were ranked by ... instead." |
| `viewer_clips_incomplete` | Clip discovery hit a known query limit ([data sources](../data/data-sources.md), Get Clips), so some clips may be missing. |

Warning codes are an open enum: clients show `message` for any code, including ones they don't know. The server never fills a missing signal with placeholder values; how a scorer copes with a missing signal family is up to #44 and is visible in `scorer`. A VOD that genuinely has **zero viewer clips is not a warning**: `n_viewer_clips_total` is `0` and every candidate is `discovered`.

A job **fails** only when it can't produce a meaningful result. `Job.error.code` is then one of:

| Failure `code` | When | Typical stage |
|---|---|---|
| `vod_unavailable` | Twitch has no accessible video with this ID: not found, deleted or expired, or not publicly viewable (e.g. subscriber-only) | `resolving_vod` |
| `vod_unsupported` | The video exists but isn't a past broadcast (Helix `type` other than `archive`, e.g. a highlight or upload) | `resolving_vod` |
| `video_mismatch` | A file supplied via `upload_id` or `video_path` differs from the VOD's duration by more than 2 s | `resolving_vod` |
| `invalid_range` | The job's `range_start_s` leaves less than 60 s of the VOD once the end is clamped to `duration_s` (§ 3.1), e.g. a start at or past the VOD's end. Checked before anything is downloaded. | `resolving_vod` |
| `insufficient_disk_space` | The drive holding the data folder hasn't room for a download or conversion: the free-space check before writing VOD audio, its WAV, the chat replay or a YouTube video (and its joined copy) failed, so that step didn't download anything. Also when the drive was full while the video's details were saved. `message` gives the needed and free space in GB; analyzing again checks again. | `resolving_vod`, `downloading_chat` or `downloading_audio` |
| `no_usable_signals` | Nothing to rank (chat and audio both missing, no viewer clips with VOD offsets) and none of those inputs failed transiently, so trying again won't help | `downloading_audio` (after the last input) |
| `upstream_unavailable` | Twitch or a download tool kept failing after retries (network, rate limit, tool breakage) while resolving the VOD, or while fetching inputs that left nothing to rank. Trying again later may work. | `resolving_vod` or `downloading_audio` |
| `interrupted` | The server stopped while the job was queued or running (§ 9.3) | any |
| `internal_error` | A bug. Details go to the server log; `message` stays generic. | any |

**Precedence.** Every step first retries transient errors (network, rate limits, `5xx`; [overview § 6](overview.md#6-cross-cutting-concerns)). What remains is classified like this:

1. **Resolving the VOD is required.** Twitch says the video doesn't exist or isn't viewable → `vod_unavailable`; it isn't an archive → `vod_unsupported`; Twitch or the network keeps failing → `upstream_unavailable`; the job's range leaves under 60 s of the VOD once its end is clamped → `invalid_range`; a `video_path` file that doesn't match the VOD's duration → `video_mismatch`.
2. **A per-input step never fails the job on its own.** If viewer clips, chat or audio still can't be obtained, whatever the cause (the VOD has no chat or audio, TwitchDownloader or yt-dlp broke, the network dropped), the job records `viewer_clips_missing`, `chat_missing` or `audio_missing` and carries on (a YouTube video without a live chat replay gets no `chat_missing` warning). The warning's `message` says whether analyzing again later may help, and `reason` `download_failed` (#299) says it machine-readably. A clip list that was fetched and is empty isn't missing: that's the zero-clips case above, with no warning. A free-space check that fails before a download is not a missing input: the job fails at once with `insufficient_disk_space`.
3. **Nothing to rank fails the job** once all inputs have been tried: `upstream_unavailable` if any missing input failed transiently (tool and network errors count as transient; when unsure, treat as transient), otherwise `no_usable_signals`.
4. Anything unexpected is `internal_error`.

### 3.6 Examples

All IDs, names and timestamps are synthetic.

Create a job:

```http
POST /api/v1/jobs
Content-Type: application/json

{ "vod": "https://www.twitch.tv/videos/9000000001" }
```

`201 Created`, `Location: /api/v1/jobs/job_3f9c2b7a1d4e4c8b`:

```json
{
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "video_id": "9000000001",
  "video_path": null,
  "state": "queued",
  "progress": null,
  "warnings": [],
  "error": null,
  "created_at": "2026-10-19T15:00:00Z",
  "started_at": null,
  "updated_at": "2026-10-19T15:00:00Z",
  "finished_at": null,
  "options": {
    "range_start_s": null,
    "range_end_s": null,
    "clip_length": "auto",
    "clip_count": null,
    "outputs": { "clips": true, "highlights": false },
    "layout": null,
    "caption_style": null,
    "captions": null,
    "caption_options": null
  },
  "queue_position": 1,
  "automatic_renders": null
}
```

`GET /api/v1/jobs/job_3f9c2b7a1d4e4c8b` while running:

```json
{
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "video_id": "9000000001",
  "video_path": null,
  "state": "running",
  "progress": {
    "stage": "downloading_audio",
    "stage_index": 4,
    "stage_count": 6,
    "stage_fraction": 0.35,
    "message": "Downloading audio",
    "overall_fraction": 0.56,
    "eta_s": 240.0
  },
  "warnings": [],
  "error": null,
  "created_at": "2026-10-19T15:00:00Z",
  "started_at": "2026-10-19T15:00:01Z",
  "updated_at": "2026-10-19T15:01:30Z",
  "finished_at": null,
  "options": {
    "range_start_s": null,
    "range_end_s": null,
    "clip_length": "auto",
    "clip_count": null,
    "outputs": { "clips": true, "highlights": false },
    "layout": null,
    "caption_style": null,
    "captions": null,
    "caption_options": null
  },
  "queue_position": null,
  "automatic_renders": null
}
```

When it finishes, the same job has `"state": "done"`, `"progress": null`, `"finished_at": "2026-10-19T15:02:41Z"` and, once its top clips are queued, e.g. `"automatic_renders": { "total": 10, "done": 0, "failed": 0, "queuing": false }`. The examples below leave out `options`, `queue_position` and `automatic_renders`, which are the defaults above and `null`. A degraded job (another VOD) finishes `done` with warnings:

```json
{
  "job_id": "job_8d2e6f0a9b1c4d7e",
  "video_id": "9000000003",
  "video_path": null,
  "state": "done",
  "progress": null,
  "warnings": [
    {
      "code": "chat_missing",
      "message": "Chat replay isn't available for this VOD, so moments are ranked from audio and viewer clips only.",
      "reason": "no_replay"
    }
  ],
  "error": null,
  "created_at": "2026-10-19T15:08:00Z",
  "started_at": "2026-10-19T15:08:01Z",
  "updated_at": "2026-10-19T15:10:12Z",
  "finished_at": "2026-10-19T15:10:12Z"
}
```

A failed job:

```json
{
  "job_id": "job_c4b3a2918f7e4d6c",
  "video_id": "9000000004",
  "video_path": null,
  "state": "failed",
  "progress": {
    "stage": "resolving_vod",
    "stage_index": 1,
    "stage_count": 6,
    "stage_fraction": null,
    "message": "Looking up the VOD"
  },
  "warnings": [],
  "error": {
    "code": "vod_unavailable",
    "message": "This VOD isn't available on Twitch. It may have been deleted, expired or made private.",
    "details": null
  },
  "created_at": "2026-10-19T15:12:00Z",
  "started_at": "2026-10-19T15:12:01Z",
  "updated_at": "2026-10-19T15:12:03Z",
  "finished_at": "2026-10-19T15:12:03Z"
}
```

The other failure and warning codes, one object per line:

```jsonc
// Job.error
{ "code": "vod_unsupported", "message": "This video is a highlight or upload. AutoClipper analyzes past broadcasts only.", "details": null }
{ "code": "video_mismatch", "message": "The video file you chose doesn't match this VOD's length. Check that it's the right VOD and fully downloaded.", "details": null }
{ "code": "no_usable_signals", "message": "This VOD has no chat replay, no usable audio and no viewer clips, so there's nothing to rank.", "details": null }
{ "code": "upstream_unavailable", "message": "Twitch or a download tool isn't responding. Try again in a few minutes.", "details": null }
{ "code": "interrupted", "message": "The server stopped while this analysis was running. Analyze the VOD again.", "details": null }
{ "code": "internal_error", "message": "Something went wrong on the server. Try again.", "details": null }

// Job.warnings[] and AnalysisResult.warnings[]
{ "code": "chat_missing", "message": "The chat couldn't be downloaded from Twitch, so moments were ranked without it. Re-analyze to try again.", "reason": "download_failed" }
{ "code": "chat_missing", "message": "Twitch has no chat replay for this VOD, so moments were ranked without it.", "reason": "no_replay" }
{ "code": "chat_partly_missing", "message": "Twitch's chat replay is missing about 70 minutes of this stream (5-30, 45-65 and 70-95 min), so moments there could only rank on their audio and viewer clips." }
{ "code": "audio_missing", "message": "The audio couldn't be downloaded from Twitch, so moments were ranked without it. Re-analyze to try again.", "reason": "download_failed" }
{ "code": "audio_partly_muted", "message": "Twitch muted about 6 minutes of this stream's audio (12-18 min), so loudness couldn't help rank moments there." }
{ "code": "viewer_clips_missing", "message": "Twitch's viewer clips couldn't be fetched, so no moment comes from them. Re-analyze to try again.", "reason": "download_failed" }
{ "code": "viewer_clips_incomplete", "message": "Twitch returned only part of this VOD's viewer clips (its clip search has a limit), so some clipped moments may be missing." }
```

HTTP errors for jobs use the envelope from § 8:

```jsonc
// 422 from POST /api/v1/jobs with { "vod": "twitch.tv/user_001" }
{ "error": { "code": "invalid_vod_link", "message": "That isn't a stream or video link. Paste a Twitch VOD link (twitch.tv/videos/<id>) or a YouTube video link.", "details": null } }
{ "error": { "code": "invalid_vod_link", "message": "YouTube Shorts aren't supported: they're already short clips. Paste a longer YouTube video or a Twitch VOD.", "details": null } }

// 422 from POST /api/v1/jobs with a video_path that doesn't exist or isn't a video
{ "error": { "code": "invalid_video_path", "message": "That video file can't be opened. Check the path and that it's a complete video file.", "details": null } }

// 409 from GET /api/v1/jobs/job_3f9c2b7a1d4e4c8b/result before it's done
{ "error": { "code": "job_not_done", "message": "This analysis hasn't finished yet.", "details": { "state": "running" } } }

// 404 from GET /api/v1/jobs/job_0000000000000000
{ "error": { "code": "job_not_found", "message": "This analysis no longer exists. The server may have restarted; analyze the VOD again.", "details": null } }
```

(The `//` comments label the examples; real bodies are plain JSON.)

### 3.7 List jobs (Library)

`GET /api/v1/jobs` returns a paginated `JobListResponse` with `Cache-Control: no-store`, ordered by `created_at`, creation sequence, and `job_id`, all descending.

The list has **one row per VOD, video source and analysis** (`video_id`, `video_path`, `upload_id`, range and `clip_length`, § 3.1; `clip_count` is a latest-choice option, not part of the key). A running job represents its row, even when a newer duplicate is queued (#350). Otherwise the row shows the newest queued job or finished job with a result on disk, or the newest job if neither qualifies. A failed re-analysis can reveal the earlier finished analysis. Every job and its renders remain available by ID until the row is deleted (§ 3.8). Collapsing happens before the `q`, `state` and `channel` filters. For this list, `total` counts matching rows.

Query parameters (unknown or out-of-range values return `422 invalid_request`):

| Parameter | Type | Default | Notes |
|---|---|---|---|
| `limit` | int | `20` | Page size, `1..100` |
| `offset` | int | `0` | Non-negative number of matching jobs to skip |
| `before` | str \| null | `null` | Opaque `next_cursor` from a previous page with the same filters. Requires `offset=0`. |
| `q` | str \| null | `null` | Case-insensitive substring filter on `title`, `broadcaster_display_name` and `video_id` joined by spaces, so `q` can match across two of them ("Jynxzi 2941") |
| `state` | `queued` \| `running` \| `done` \| `failed` \| null | `null` | Optional job-state filter |
| `channel` | str \| null | `null` | Optional channel filter (#283), at most 128 characters; blank is no filter. An exact Twitch `broadcaster_id` lists that ID's channel's VODs (§ 3.7a `key`); otherwise a Twitch channel's `broadcaster_login` (any case) selects the channel (§ 3.7a `key`) of the newest row with that login and lists that channel's Twitch VODs, so a login Twitch reused for a newer account lists only that newer account. Every row of the selected channel is listed, so a renamed channel's rows under its older login, and its rows known only by ID, are listed with it. `login:<login>` lists a login-only job whose login is `none`; `yt:<channel ID>` lists a YouTube channel's videos (jobs whose `video_id` is `yt-<11 characters>`, #376), so a YouTube handle never matches a Twitch login; `none` lists the jobs whose channel isn't known yet (no ID and no login). A `JobChannel.channel` (§ 3.7a) is always a valid value. |

`JobListResponse`:

| Field | Type | Notes |
|---|---|---|
| `items` | list<`JobSummary`> | Matching jobs on this page, newest first |
| `total` | int | Total matching jobs across all pages |
| `limit` | int | Echoed page size |
| `offset` | int | Echoed offset |
| `has_more` | bool | True when more matching items follow this page |
| `next_cursor` | str \| null | Cursor for the next page, or `null` when there are no more matching jobs |

To continue browsing, pass the last page's `next_cursor` as `before`. The cursor marks an exclusive sort boundary and remains valid if the boundary job is deleted. Newer insertions and deletions leave the continuation point in place. `total` includes matching rows ahead of the cursor. The Library reloads its loaded range when pagination reveals a change in that count.

`GET /api/v1/jobs/active-counts` returns `JobCounts` with `Cache-Control: no-store`. Its `running` and `queued` fields are non-negative integers from the same snapshot and count all analysis jobs, including any hidden behind a Library row. The sidebar uses these counts (§ 9.1).

`POST /api/v1/jobs/status` accepts `{ "job_ids": ["job_…", "job_…"] }` and returns a JSON array of current `JobSummary` objects with `Cache-Control: no-store`. It returns each existing requested job once, in request order, and omits missing jobs. Summaries include terminal state and final render counts when work has just finished. A hidden job's summary names the job that now represents its Library row, so the Library can refresh when a row changes during polling. The operation is read-only. A JSON request body keeps large batches within the same request without a long URL.

`JobSummary`:

| Field | Type | Notes |
|---|---|---|
| `job_id` | str | |
| `library_row_job_id` | str \| null | On a status lookup, the current Library row's job ID when this job is hidden behind it. Otherwise `null`. Older servers omit it. |
| `video_id` | str | |
| `video_path` | str \| null | As requested |
| `state` | `queued` \| `running` \| `done` \| `failed` | |
| `progress` | `Progress` \| null | Current stage while `running`, last stage on `failed` (if started), `null` otherwise (§ 3.4) |
| `title` | str \| null | VOD title once known: from a VOD lookup of this server (§ 3.10) or the mock's scenario when the job is created, else when it finishes; `null` until then |
| `broadcaster_id` | str \| null | Channel ID once known |
| `broadcaster_display_name` | str \| null | Channel display name once known |
| `broadcaster_login` | str \| null | Channel login once known, like `title` (#259); a later lookup fills it in like `thumbnail_url`. A pipeline job created without a lookup or channel listing gets it when its analysis finishes, from the analysis's own Get Users call or, without Twitch, the channel row cached on disk (#265); a value already known is kept. |
| `profile_image_url` | str \| null | Channel avatar URL once known, like `broadcaster_login` (#259): a pipeline job without one gets it from the analysis's Get Users call (the cached channel row has no avatar, so it stays `null` without Twitch). |
| `duration_s` | float \| null | VOD duration in seconds once known |
| `thumbnail_url` | str \| null | VOD thumbnail URL (320×180) once known: from a VOD lookup or channel listing of this server (§ 3.10, § 9.7), or from an earlier job of the VOD, when the job is created or reused, or later for the jobs of that VOD missing one; a pipeline job started without any of these asks Twitch for it (one Get Videos call) when it starts (#302). `null` without Twitch (no credentials, or the call failed); the mock's scenarios always have one. |
| `candidate_count` | int \| null | Number of ranked candidates once `done` |
| `result_available` | bool | True iff `state` is `done` and the saved result JSON is present on disk |
| `export_count` | int | Number of `done` exports for this job whose file is still on disk |
| `missing_export_count` | int | Number of `done` exports for this job whose file is no longer on disk |
| `highlights_count` | int | Number of `done` highlights videos for this job whose file is still on disk |
| `missing_highlights_count` | int | Number of `done` highlights videos for this job whose file is no longer on disk |
| `exports` | list<`JobRenderSummary`> | Export records for this job, newest first |
| `highlights` | list<`JobRenderSummary`> | Highlights records for this job, newest first |
| `warning_count` | int | Number of `warnings` on the job |
| `error` | `ApiError` \| null | Non-null iff `state` is `failed` |
| `created_at` | timestamp | |
| `started_at` | timestamp \| null | |
| `updated_at` | timestamp | |
| `finished_at` | timestamp \| null | |
| `options` | `JobOptions` | As on `Job` (§ 3.2, #259) |
| `queue_position` | int \| null | As on `Job` (§ 3.2, #259) |
| `automatic_renders` | `JobRenderProgress` \| null | As on `Job` (§ 3.2, #302) |
| `video_source` | `file` \| `upload` \| `download` | As on `Job` (§ 3.2, #299) |

`JobRenderSummary`:

| Field | Type | Notes |
|---|---|---|
| `render_id` | str | `export_id` or `highlights_id` |
| `kind` | `export` \| `highlights` | |
| `candidate_id` | str \| null | Non-null for exports, `null` for highlights |
| `state` | `queued` \| `running` \| `done` \| `failed` | |
| `file_available` | bool | True iff `state` is `done` and the rendered MP4 still exists on disk |
| `download_url` | str \| null | Root-relative download URL when `file_available` is true, else `null` |
| `duration_s` | float \| null | Clip or finished highlights duration in seconds |
| `created_at` | timestamp | |
| `finished_at` | timestamp \| null | |
| `automatic` | bool | `true` for the renders the job queued by itself when it finished (§ 6.1a), also once a user's matching request reuses one; `false` for renders a user asked for (#302). Older servers omit it. |

### 3.7a The Library's channels

`GET /api/v1/jobs/channels` (#283) returns the Library's rows grouped by channel as a `JobChannelsResponse`, with `Cache-Control: no-store`, so the Library's "By channel" view needs one request instead of every job. Rows are the ones `GET /jobs` lists (collapsed the same way, § 3.7) after its `q` and `state` filters.

Query parameters (unknown or out-of-range values return `422 invalid_request`):

| Parameter | Type | Default | Notes |
|---|---|---|---|
| `q` | str \| null | `null` | As on `GET /jobs` |
| `state` | `queued` \| `running` \| `done` \| `failed` \| null | `null` | As on `GET /jobs` |
| `jobs_per_channel` | int | `0` | How many of each channel's newest rows to include as `jobs`, `0..20` |

`JobChannelsResponse`:

| Field | Type | Notes |
|---|---|---|
| `items` | list<`JobChannel`> | Every channel with a matching row, the one with the newest row first; the `none` channel (jobs whose channel isn't known) comes last |
| `total` | int | Matching rows across all channels (the sum of `vod_count`) |

`JobChannel`:

| Field | Type | Notes |
|---|---|---|
| `key` | str | Stable identity: the Twitch `broadcaster_id`, else the login while only that is known (a login-only job whose login is `none` gets the key `login:none`); `yt:<channel ID>` for a YouTube channel; `none` for jobs without a channel. A Twitch job known only by its login joins the channel of another row with that login and an ID (the newest such row's ID), looked for among all of the Library's rows, so a row's channel doesn't depend on `q` or `state`. |
| `channel` | str | The `channel` filter value that lists this channel's rows (§ 3.7): the newest Twitch login when known, else `key` (also when that login is `none`, which would name the unknown channel) |
| `broadcaster_id` | str \| null | From the newest row that has one |
| `broadcaster_login` | str \| null | From the newest row that has one |
| `broadcaster_display_name` | str \| null | From the newest row that has one; `null` for `none` |
| `profile_image_url` | str \| null | From the newest row that has one |
| `vod_count` | int | Matching rows of this channel, at least 1. `GET /jobs?channel=<channel>` with the same `q` and `state` reports this `total`. |
| `latest_created_at` | timestamp | `created_at` of its newest row |
| `jobs` | list<`JobSummary`> | Its newest `jobs_per_channel` rows, newest first; `[]` when `jobs_per_channel` is `0` |

### 3.8 Delete a job

`DELETE /api/v1/jobs/{job_id}` removes the job's whole **Library row** (§ 3.7, #302): the job and every other analysis of the same VOD, video source, range and `clip_length` (older analyses a re-analysis hid, and duplicates from before #186), each with its render records and its saved per-job analysis result JSON. So after deleting a row, neither the Library nor a new `POST /jobs` for that VOD brings an earlier analysis back: posting again creates a new job that analyzes the VOD afresh with the current scorer and renders new clips. Analyses of the same VOD with another source or options are other rows and stay. When no job of the VOD is left at all, the pipeline's own copy of the VOD's analysis (`<artifacts_dir>/analysis/<video_id>.json`, which the channel list reads as `analyzed`, § 9.7) is removed too.

What stays on disk:

- **The ingest cache** in the data directory: the VOD's metadata, viewer-clip snapshot, chat table and audio. They don't change for a finished VOD, so analyzing it again skips the downloads and only re-ranks (seconds instead of minutes). To download them again, delete the VOD's files from the data directory before analyzing.
- **Rendered MP4 files**, unless `?delete_exports=true` (default `false`), which deletes the finished exports and highlights videos of every removed job. A new analysis never reuses them either way: their records are gone.
- **Copies in the output folder** (§ 9.9), and a user-supplied `video_path`, never touched. An uploaded video file stays with its upload.
- **Downloaded video segments** (§ 5) in the data directory (`raw/video/<video_id>/`), so a new analysis's moments over the same span don't download them again.
- **A YouTube video's downloaded copy** (#376) stays too, unless `?delete_exports=true` and no other job of the video reads it: then it goes with the row, since it's the whole video and can be gigabytes. Analyzing the video again downloads it again.

Responses:

- Success: `200 OK` with `Cache-Control: no-store` and `DeleteJobResponse`: `{ "job_id": "...", "deleted": true, "deleted_files": <int>, "deleted_job_ids": ["...", ...] }`, where `deleted_files` counts rendered MP4 files removed from disk and `deleted_job_ids` lists every job removed, `job_id` first, then the rest newest first (#302; older servers omit it and removed only `job_id`).
- Renders of those jobs that are still `queued` (such as their automatic exports, § 6.1a) are cancelled and removed with them; they never start.
- Errors: `404 job_not_found`, `409 job_in_progress` (a job of the row is still `queued` or `running`, or one of their renders is `running`; nothing is removed), `422 invalid_request`, `500 delete_failed` (one or more files couldn't be removed from disk; the job records are kept intact so retrying `DELETE` can complete cleanup).

Clearing the Library is one `DELETE` per row; deleting many rows one after another (or at once) is safe, as each row is removed on its own.

### 3.9 Re-analyze a job

`POST /api/v1/jobs/{job_id}/reanalyze` (no body) re-analyzes the job's VOD using the same video source, including its `video_path` or its upload (#187). The original job can be in any state and remains available by ID with its result and renders (§ 3.7).

- `201 Created` with the new `Job` (`queued`) and `Location: /api/v1/jobs/{new_job_id}`. It is a normal job: it runs, finishes and queues its top exports (§ 6.1a) like any other.
- `200 OK` (no `Location`) with the matching running job or newest matching queued job, following the input matching rules in § 3.1.
- Errors: `404 job_not_found`, `403 origin_not_allowed` (a browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS`: a body-less POST is a simple cross-origin request, so the server checks it as for settings, § 9.9), and the source checks of § 3.1 (`422 invalid_video_path`, `invalid_video_upload`) if the file is gone.
- The new job has the same options (§ 3.1) as `job_id`.

### 3.10 Look up a VOD

`GET /api/v1/vods/lookup?vod=<link or ID>` (#259) returns `200` `VodInfo` with `Cache-Control: no-store`: what the setup page shows before a job exists. `vod` is required and takes the inputs of § 3.1; another query parameter is `422 invalid_request`. Pipeline mode asks Twitch (Helix Get Videos, then Get Streams to see whether the VOD is still being recorded, then Get Users for the channel); if the Get Streams check fails for any reason other than a rate limit, the VOD is treated as finished rather than failing the lookup. The mock serves its scenarios (§ 11). A successful pipeline lookup is remembered for a while, so a job created for that VOD right after it shows its title, channel, avatar and thumbnail in the Library from the start (§ 3.7); jobs of that VOD already in the library that lack any of them get them too (#302).

`VodInfo`:

| Field | Type | Notes |
|---|---|---|
| `video_id` | str | Twitch video ID |
| `title` | str | Broadcast title |
| `broadcaster_id` | str | Channel ID |
| `broadcaster_login` | str | Lowercase channel login |
| `broadcaster_display_name` | str | Channel display name |
| `profile_image_url` | str \| null | Channel avatar URL when Twitch has one |
| `created_at` | timestamp | Twitch's video creation time |
| `duration_s` | float | VOD length, greater than 0 |
| `thumbnail_url` | str \| null | Ready-to-display 320×180 thumbnail URL, or `null` |
| `existing_job_id` | str \| null | The newest job of this VOD that is `done` with its result on disk, whatever its video source or options, else `null`. The setup page uses it to offer "Open results" or "Analyze again" and to draw that result's `activity` (its chat, or its loudness without any) on the range strip. |
| `existing_job_finished_at` | timestamp \| null | When `existing_job_id` finished, so the page can say how long ago; `null` with it (#302). Older servers omit it. |
| `active_job_id` | str \| null | The newest `queued` or `running` job of this VOD, whatever its source or options, like `ChannelVod.active_job_id` (§ 9.7), so the page can open its progress instead of starting another; `null` when none (#302). Older servers omit it. |

A YouTube link (#376) is looked up with yt-dlp instead of Twitch (no Twitch credentials needed): `broadcaster_id` is the YouTube channel's ID, `broadcaster_login` its handle in lower case (without `@`), `profile_image_url` is `null`, `thumbnail_url` is YouTube's own, and its errors are `404 vod_unavailable` (private, removed, members-only, age-restricted), `422 vod_unsupported` (still live or not started, or no length) and `502 upstream_unavailable` (YouTube's bot check, the network, or no JavaScript runtime). The mock serves YouTube links from its scenarios like any other ID.

Errors: `422 invalid_vod_link` (not a VOD link or ID), `404 vod_unavailable` (Twitch has no viewable video with this ID), `422 vod_unsupported` (a highlight or upload, not a past broadcast, with `details: null`; or a VOD whose stream is still live, the one the channel list leaves out (§ 9.7), with `details: { "reason": "live" }`), `503 twitch_credentials_missing` (`details.missing` names the unset variables), `502 twitch_auth_failed`, `503 upstream_unavailable` (rate limit exhausted) and `502 upstream_unavailable` (other Twitch or network errors), as for § 9.7. Only `vod_unavailable` and `vod_unsupported` mean analyzing the VOD would fail; the others may pass on a retry.

```json
{
  "video_id": "9000000001",
  "title": "Synthetic stream 1",
  "broadcaster_id": "9100000001",
  "broadcaster_login": "user_001",
  "broadcaster_display_name": "user_001",
  "profile_image_url": "https://example.invalid/profile.png",
  "created_at": "2026-10-12T18:00:00Z",
  "duration_s": 360.0,
  "thumbnail_url": "https://example.invalid/thumb-320x180.jpg",
  "existing_job_id": "job_3f9c2b7a1d4e4c8b",
  "existing_job_finished_at": "2026-10-19T15:02:41Z",
  "active_job_id": null
}
```

### 3.10a Pictures of a video

`GET /api/v1/vods/{video_id}/frames?count=<1-24>` returns `200` `image/jpeg`: `count` (default 8) pictures of 160×90 side by side, each from the middle of its share of the whole video, for the setup page's range strip. They come from the small pictures Twitch and YouTube keep for their own seek bars, found with yt-dlp, so nothing of the video is downloaded, no Twitch credentials are needed and nothing is saved. A YouTube lookup (§ 3.10) already read the page they are listed on; a Twitch VOD's is read on the first request, which takes a few seconds.

`204` with no body means there are none (the site has none for this video, or it couldn't be reached); the strip is then plain. It isn't an error, because the page works without them. The mock always answers `204`. A `200` may be cached by the browser for an hour (`Cache-Control: private, max-age=3600`); a `204` isn't.

Errors: `422 invalid_vod_link` (`video_id` isn't one) and `422 invalid_request` (`count` out of range, or another query parameter).

## 4. Results and candidates

`GET /api/v1/jobs/{job_id}/result` returns an `AnalysisResult` once the job is `done` (otherwise `409 job_not_done`). It's the same model `autoclipper analyze` writes (§ 4.6).

### 4.1 `AnalysisResult`

| Field | Type | Notes |
|---|---|---|
| `schema_version` | str | `"1.1"` for this contract (§ 10); saved `"1.0"` files without candidate explanation fields remain loadable |
| `generated_at` | timestamp | When the analysis finished |
| `vod` | `VodSummary` | What the header and timeline need |
| `scorer` | `ScorerInfo` | What produced `score` |
| `n_viewer_clips_total` | int \| null | Distinct viewer clips linked to this VOD with a VOD offset, as retrieved. `null` when clips couldn't be fetched. |
| `clip_count` | int, optional | The resolved number of clips this analysis shows, auto-renders and puts in a default highlights video: the requested count, or the automatic count for the analyzed length (`autoclipper.clip_count`, 1–20; 5–20 automatic). Omitted on results saved before it existed. Clients prefer the job's latest explicit `options.clip_count` over this value when they differ after a reuse. |
| `warnings` | list<`AnalysisWarning`> | Same as the job's final `warnings` |
| `candidates` | list<`Candidate`> | In `rank` order; 0 to 200 items, more than the `clip_count` clips that are shown and rendered: the rest are the timeline's other moments |
| `n_chat_messages` | int, optional | Chat messages read from the replay (#188), Twitch or a YouTube live chat replay. Omitted when no chat replay arrived. The web app doesn't show it since its results page replaced the progress screen (#264). |
| `n_windows` | int, optional | 10 s windows scored ([labeling](../data/labeling.md)). Omitted when nothing was scored (no chat or audio, so viewer clips ranked alone). |
| `activity` | `Activity`, optional | Chat rate and loudness over the whole stream, downsampled for the results timeline (#213). Omitted when neither chat nor audio arrived, and in results saved before it existed; the timeline then draws no curve. |
| `analysis_range` | `AnalysisRange`, optional | The part of the VOD that was ranked, when the job (or `autoclipper analyze --range`) asked for one (#265): `start_s` and `end_s` (floats, `0 ≤ start_s < end_s ≤ vod.duration_s`), the end already clamped to the VOD's. Omitted for the whole VOD, including a range that covers all of it, and in results saved before it existed. Every candidate lies inside it; `activity`, `n_chat_messages` and `n_viewer_clips_total` still describe the whole VOD, while `n_windows` counts the windows inside the range. |
| `window_scores` | `WindowScores`, optional | Full-precision per-window rank scores and peak-selection trace inside the ranked span (#354): one score per 10 s window in `ranked_windows` (after the #192 ranking rules when `rules_applied` is true, and with the default ranking's viewer-clip points when `clip_points` is present), the recorded smoothed score series used for peak picking, every unique snapped peak window (`peak_indices`), the subset surviving `min_gap_s` non-max suppression (`kept_peak_indices`), and each returned candidate's peak window (`candidate_peaks`). Omitted when no windows were scored (`no_signals`), when window intervals do not match the uniform `[start_s + i * stride_s, min(start_s + i * stride_s + window_s, vod.duration_s))` grid, and in results saved before it existed. |
| `viewer_moments` | list<`ViewerMoment`>, optional | Merged Twitch viewer-clip moments across the whole VOD (#354), built by `merge_clips_into_moments` (overlapping clips or clips within 5 s merged, clamped to `[0, vod.duration_s]`, sorted by `start_s`, then `end_s`), independent of returned candidates, for consumers that need every viewer-clip moment, such as the public sample export (#361); the `/how-it-works` page doesn't read it. Contains only `{ "start_s", "end_s", "n_clips" }` (no raw clip IDs, URLs or creator names). Empty list `[]` when viewer clips were fetched and the VOD had none; omitted when viewer clips couldn't be fetched (`viewer_clips_missing`) and in results saved before it existed. |
| `display_score_is_model_rating` | bool, optional | `true` when every candidate's `display_score` is the trained model's rating within this VOD (#47, § 4.2), which follows the rank. Omitted otherwise: `display_score` is then the grade-based score (§ 4.2). This field, not `scorer.kind`, says which: a `trained_model` result can still carry grade-based numbers (a bundle without a display scale, a VOD whose window scores are flat). Clients key the number's wording on it. |
| `ai_helper` | `AiHelperInfo`, optional | Set when the optional AI helper (§ 9.11, #385) ran for this analysis, whether or not its calls worked. Omitted when it was off, so a result without it is exactly what it was before #385. |

`AiHelperInfo` (#385). It never holds the key, the endpoint or any text that was sent:

| Field | Type | Notes |
|---|---|---|
| `provider` | str | The provider's ID, e.g. `deepseek` |
| `model` | str | The model ID sent, e.g. `deepseek-flash` |
| `state` | `used` \| `failed` | `used` when at least one reply was applied; `failed` when nothing came back that could be used (the result is then the deterministic one) |
| `n_requests` | int | Requests made (at most 4) |
| `n_summaries` | int | Candidates that got an `ai_summary` |
| `n_nudged` | int | Candidates that got an `ai_nudge` |
| `message` | str, optional | A plain sentence when `state` is `failed`, or a later request failed after an earlier one worked, e.g. `"DeepSeek didn't accept the API key. Check it in Settings."` Names neither the key nor the URL. |

`WindowScores`:

| Field | Type | Notes |
|---|---|---|
| `start_s` | float | Start time in VOD seconds of window `0` (`≥ 0`, inside `analysis_range` when set) |
| `window_s` | float | Window length in seconds (default `10.0`) |
| `stride_s` | float | Stride between window starts in seconds (default `10.0`). Emitted only when every window `i` matches `[start_s + i * stride_s, min(start_s + i * stride_s + window_s, vod.duration_s))`. |
| `scores` | list<float> | Full-precision rank score per window entering candidate generation (length equals `n_windows` when set; round only for display) |
| `smoothed` | list<float> | Recorded full-precision centred rolling mean of `scores` over `smooth_windows` windows with partial edge windows (`min_samples=1`, e.g. 2 windows at each end when `smooth_windows = 3`; same length as `scores`, round only for display) |
| `smooth_windows` | int | Window count of the smoothing span (default `3`) |
| `min_gap_s` | float | Non-max suppression spacing between kept peak window starts in seconds (default `60.0`) |
| `rules_applied` | bool | Whether the #192 ranking rules adjusted `scores` before candidate generation |
| `peak_indices` | list<int> | Strictly increasing 0-based indices into `scores` of every unique snapped peak window (each local maximum of `smoothed` moved to the highest raw score in its smoothing span) before non-max suppression |
| `kept_peak_indices` | list<int> | Subset of `peak_indices` surviving `min_gap_s` non-max suppression (which visits peaks by raw score descending, ties to the earlier window), listed in ascending window index |
| `candidate_peaks` | list<`CandidatePeak`> | `{ "candidate_id": str, "window_index": int }` mapping each returned candidate to its peak window index |
| `base_scores` | list<float>, optional | The scorer's own score per window, before the ranking rules and viewer clips (same length as `scores`). Present when `rules_applied` is true or `clip_points` is present; otherwise `scores` are the scorer's. Omitted in results saved before it (#354). |
| `rules_median` | float, optional | The median of `base_scores` the rules measure a window's height from. Present when `rules_applied` is true. |
| `rule_adjustments` | list<`RuleAdjustment`>, optional | Every window the rules lowered, ascending by `window_index`: `{ "window_index": int, "flags": list<str>, "factor": float }`, where its score after the rules is `rules_median + factor × (base_scores[i] − rules_median)` and `flags` name the rules (§ 4.2 ranking flags, `0 ≤ factor < 1`). Present when `rules_applied` is true. |
| `clip_points` | list<float>, optional | What viewer clips added to each window's score, `≥ 0` (same length as `scores`; [modeling plan § 3](../ml/modeling-plan.md#viewer-clips-in-the-score)). `scores[i]` is the score after the rules (or `base_scores[i]` when no rule lowered it) plus `clip_points[i]`. Omitted when viewer clips added nothing (nobody clipped the VOD, a YouTube video, a scorer chosen by name) and in results saved before it. |
| `signals` | `WindowSignals`, optional | What each window was scored from (#354): `chat_rate` (messages per second) and `loudness` (loudest frame RMS, 0–1 full scale), one entry per window, with their z-scores `chat_z` and `loudness_z` against every window of the VOD and the VOD's `chat_mean`, `chat_std`, `loudness_mean` and `loudness_std` (population spread; `loudness_std` floored at the −60 dBFS silence level), so `z = (value − mean) / std`. A z is `null` where the scorer counted the signal as 0 (a Twitch-muted window, chat the replay lost); a family that didn't arrive is omitted. For the default scorer, `base_scores[i] = chat_z + loudness_z` (a `null` z counts as 0). Omitted in results saved before it. |

`ViewerMoment`:

| Field | Type | Notes |
|---|---|---|
| `start_s` | float | Start time of the merged viewer-clip moment in VOD seconds (`≥ 0`) |
| `end_s` | float | Exclusive end time in VOD seconds (`start_s < end_s ≤ vod.duration_s`) |
| `n_clips` | int | Distinct viewer clips merged into this moment (`≥ 1`) |

`Activity` (built by `autoclipper.features.activity` from the per-window `chat_msg_rate` and `audio_rms_mean` the pipeline already computed; no new signal):

| Field | Type | Notes |
|---|---|---|
| `step_s` | float | Seconds per point, greater than 0. The pipeline uses the smallest multiple of the 10 s window stride that keeps the series at most 300 points (10 s up to 50 minutes, 30 s for 2 hours, 80 s for 6 hours). Point `i` covers `[i * step_s, (i + 1) * step_s)`, the last one cut at `vod.duration_s`; a window belongs to the point holding its start. The series ends at the last point a window starts in, so the VOD's last few seconds (a tail shorter than half a window, which gets no window) have no point rather than a `null` one. |
| `chat` | list<float \| null> \| null | Mean chat messages per second of the point's windows (≥ 0, 3 decimals). `null` as a whole when no chat replay arrived (`chat_missing`), never a row of zeros. A quiet chat is a measured `0`; chat the download lost (a suspect gap of the replay, `chat_partly_missing`, § 3.5) is `null`, also in results saved before #304 once they're read (#316). |
| `loudness` | list<float \| null> \| null | Mean audio frame RMS of the point's measured windows in dBFS (1 decimal), clamped to `[-60, 0]`; `-60` is the features' silence level. `null` as a whole when no audio arrived (`audio_missing`). An entry is `null` where nothing was measured: windows Twitch muted, or past the end of the audio. |

At least one of `chat` and `loudness` is set, both have the same length, at most 400 points (the pipeline writes at most 300), and an entry is `null` when no window of the point was measured. Values are raw (rate and dBFS) so the client chooses the display scale: the web timeline scales chat from 0 to its 98th percentile and loudness from the 5th to the 98th percentile of its non-silent points (above -59.5 dBFS; silence is drawn at the baseline), clamping points outside, so a single spike or a few minutes of silence don't flatten the rest; it leaves gaps at `null` entries. It's a picture of the inputs, not of the score.

`VodSummary`:

| Field | Type | Notes |
|---|---|---|
| `video_id` | str | |
| `title` | str | Stream title |
| `broadcaster_id` | str | |
| `broadcaster_display_name` | str | Public channel display name |
| `duration_s` | float | Greater than 0. The timeline spans `[0, duration_s]`. |
| `created_at` | timestamp | Twitch's video creation time, not a verified stream-start clock ([data model § vods](data-model.md#vods)) |

`ScorerInfo`:

| Field | Type | Notes |
|---|---|---|
| `kind` | `heuristic` \| `trained_model` \| `mock` | `mock` marks synthetic output from the mock job. The UI should label it so fake results are never mistaken for analysis. What ranked the result; what `display_score` means is `AnalysisResult.display_score_is_model_rating`'s to say (§ 4.1), not this field's. |
| `name` | str | A baseline such as `chat_loudness` ([baselines](../ml/evaluation.md#2-baselines)), a model family such as `logreg`, the app's model `view_ranker` (`lightgbm_5seed` on results from before it), or `mock` |
| `run_id` | str \| null | The trained artifact: a run folder's ID for `--model`, or the app model's bundle ID (`view-ranker-v1`); `null` otherwise |

What the app ranks with by default (#47): the app's model, `{"kind": "trained_model", "name": "view_ranker", "run_id": "view-ranker-v1"}`, when it is available and the VOD has both chat and audio; otherwise `chat_loudness` with the ranking rules, `{"kind": "heuristic", "name": "chat_loudness", "run_id": null}`. `AUTOCLIPPER_SCORER=chat_loudness` always gives the latter ([setup](../development/setup.md#the-apps-scorer)). The model also isn't used when the run's chat or audio features aren't the versions it was trained on (a different chat lexicon, for example). A fallback is not a warning in `warnings`: the result is complete, and `scorer` says which ranked it. A YouTube video (#376) never uses the model: with a saved "Most replayed" curve it is ranked by `most_replayed`, even when chat arrived; without a curve it is ranked by `chat_loudness` plus the ranking rules when chat arrived, else by `loudness` with the `most_replayed_missing` warning. The model isn't measured on YouTube yet.

### 4.2 `Candidate`

| Field | Type | Notes |
|---|---|---|
| `candidate_id` | str | Opaque. Unique within this result and meaningful only within it. |
| `rank` | int | 1 = best; exactly `1..N` |
| `score` | float | § 4.3 |
| `start_s` | float | Start of the interval to review, source time |
| `end_s` | float | End of the interval (exclusive) |
| `source` | `viewer_clips` \| `discovered` \| `both` | How it was generated (§ 4.4) |
| `n_viewer_clips` | int | Distinct viewer clip IDs merged into this candidate |
| `top_signals` | list<str> | Feature names that contributed most, strongest first (names from [features](../ml/features.md), e.g. `chat_msg_rate_z`). Always present; empty only when no signal stands out (then a client without `reason` falls back to "Viewers clipped this moment" if `n_viewer_clips` > 0, else "Steady activity throughout"). An explanation aid, not evidence of quality. |
| `title` | str \| null | Short human title (2–5 words) summarizing the moment from aggregate signals, e.g. `"Loud audio & laughing chat"`. Never contains raw chat text or usernames. `null` only on older `"1.0"` results or raw pre-explanation candidates. |
| `reason` | str \| null | One short plain sentence on why this moment, from the same aggregate signals the grades read, with no numbers (they're in `signal_details`), e.g. `"Chat erupted in laughter while the stream hit its loudest point, and a few viewers clipped it"` or `"Nothing stood out much here"`. When the default ranking lowered the moment it ends with `"; ranked lower: …"` (#192). Never alters rank or score; never contains raw chat text or usernames. `null` only on older `"1.0"` results or raw pre-explanation candidates; results saved before #303 have a longer sentence with numbers in it. |
| `signal_details` | list<`SignalDetail`> | Structured contributing signals behind `reason`, for UI "why" tooltips/expanders. Always present; `[]` when no explanation details are attached. |
| `speech_features` | `SpeechFeatures` \| omitted | Optional Phase 2 shortlist Whisper features (`speech_word_rate`, `speech_exclaim_density`, `speech_question_density`, `speech_keyword_rate`, `speech_frac`, `speech_peak_loudness_align`; [features § Phase 2](../ml/features.md#phase-2-features-after-the-mvp-works), #64). Omitted from JSON when opt-in speech features were not computed for this candidate. |
| `signal_strength` | `SignalStrength` \| omitted | How strongly chat and audio peaked inside the candidate (#259): raw readings. Omitted on results saved before it; pipeline results carry it on every candidate (#265). |
| `display_score` | int \| omitted | 0–100, the number to show for the moment ([scores and grades § 3](../ml/scores-and-grades.md#3-the-display-score)). It never reorders anything (rank follows `score`, § 4.3). **When the result's `display_score_is_model_rating` is `true`** (the app's model, #47): the model's overall rating within this VOD, `score` mapped linearly from the 90th-percentile window score (0) to the top window score (100) and clamped, over the VOD's windows or, when the user chose a range, that range's. So it never decreases down the ranking and isn't comparable across VODs. **When YouTube's "Most replayed" curve ranked the video** (scorer `most_replayed`, #376): `score` × 100, how replayed the moment was, which follows the rank too. **Otherwise** (the field omitted, #303): on a fixed scale, the weighted mean of the available grades' points: how strong the moment's own signals were, not relative to the other candidates, so a result may have no moment above 80. Omitted when no signal could be graded and there is no model rating, and on results saved before #303. |
| `grades` | `CandidateGrades` \| omitted | A letter grade per signal family with one plain line each (#303): `chat`, `audio` and `viewer_clips`, all three always present when `grades` is, and `most_replayed` on a YouTube video ranked by its "Most replayed" curve (#376). Omitted on results saved before #303. |
| `ai_summary` | str \| omitted | The optional AI helper's one-line summary of the moment (§ 9.11, #385), 1–140 characters, one line, no links or markup. Clients show it in place of `reason` on the clip card; `reason` is still there (the clip's pop-up shows it beneath) and is the fallback whenever `ai_summary` is omitted: the helper was off, its call failed, or the moment wasn't among the ones it was sent (§ 9.11). Present only when `AnalysisResult.ai_helper` is set. |
| `ai_nudge` | float \| omitted | The AI helper's score nudge (#385), between −0.05 and 0.05, already applied to `score`: `score = score_before + ai_nudge × abs(score_before)`. Each moment moves by at most 5% of its own score, so two moments can only swap places when their scores were within about 10% of each other. Omitted when the helper didn't nudge this moment. Present only when `AnalysisResult.ai_helper` is set. |
| `title_source` | `"llm"` \| omitted | Omitted when `title` is the deterministic one. `"llm"` when the optional, off-by-default title polisher (`autoclipper.models.title_polish`, #65) reworded `title`; `reason`, `signal_details`, ranking and scores are never changed by it. Open enum: show an unknown value like an omitted one. |

`SignalDetail`:

| Field | Type | Notes |
|---|---|---|
| `kind` | str (open enum) | Stable signal category, e.g. `chat_rate`, `chat_laugh`, `chat_hype`, `chat_shock`, `chat_keyword`, `chat_unique`, `chat_events`, `chat_emotes`, `chat_caps`, `audio_loudness`, `audio_event`, `viewer_clips`, `most_replayed` (#376: where the moment sits on YouTube's "Most replayed" curve), `pause_snap`, `ranking_rule` (the default ranking lowered this candidate's score; `detail` says why). `audio_onset` is no longer emitted from #303; the enum stays open. |
| `label` | str | Short human-readable label, e.g. `"Chat rate"`, `"Audio loudness"`, `"Viewer clips"` |
| `detail` | str | Concrete aggregate summary, e.g. `"6× usual stream rate (z=3.4)"`, `"Loudest in the last 20 min (z=2.6)"`, `"3 viewer clips overlap this moment"` |

`CandidateGrades` (#303): `chat`, `audio` and `viewer_clips`, and from #376 the optional `most_replayed` (omitted unless the result was ranked by a YouTube video's "Most replayed" curve), each a `SignalGrade`: `grade` (`A` \| `B` \| `C` \| `D` \| null) and `note` (str). `grade` is `null` when that signal wasn't available (no chat replay, Twitch muted or silent audio, no viewer clips on the VOD yet); the note says why, and the signal is left out of `display_score`. Otherwise the note is one plain line on why it got that grade, e.g. `"Chat was clearly busier than usual"`. A: 80–100 points, B: 60–79, C: 40–59, D: 0–39; the bands, the points and the weights (chat 0.45, audio 0.30, viewer clips 0.25, Most replayed 0.45) are in [scores and grades](../ml/scores-and-grades.md). A YouTube video's `viewer_clips` grade is always `null` ("YouTube videos have no viewer clips."); its `chat` grade is graded when a live chat replay arrived and `null` otherwise ("YouTube videos have no chat replay here.", or the download-failed note). A client shows Most replayed (when present), Chat (when graded) and Audio for a YouTube video. Show `display_score` as the moment's score and the letters next to it; the statistics behind them are in `signal_details`, for an expander. When `display_score_is_model_rating` is `true` the letters still grade the signals on their own scales and don't add up to `display_score`, so call the number the model's rating.

`SignalStrength`: `chat_z` and `audio_z` (float \| null), the highest window z-score of the chat message rate and of the audio loudness among the windows inside the candidate (`chat_msg_rate_z` and `audio_rms_max_z`, [features](../ml/features.md); windows Twitch muted are skipped for audio), rounded to 2 decimals. Each is its own family's peak, which need not be the window holding `score`, and the same peak the chat and loudness `signal_details` quote. A family that didn't arrive (`chat_missing`, `audio_missing`) is `null`. `audio_z` is also `null` when audio arrived but none of the candidate's windows has usable audio, e.g. Twitch muted all of them (`audio_partly_muted`). Treat `null` as no reading, not as a weak one. Like `score`, they compare moments within one result, not across VODs.

`start_s` and `end_s` are the interval exactly as the candidate generator produced it, including any context padding it chose. They're already source time: a chat-time heuristic was converted once during generation ([labeling § 5](../data/labeling.md#5-chat-lag)). Preview, export and highlights use them as given; the server never shifts or pads them again.

### 4.3 Score, rank and ties

- **Higher score means a better candidate** according to `scorer`. `score` is the ranking's own number; the number to show people is `display_score` (§ 4.2, 0–100: the model's rating within the VOD for the app's model, a fixed scale otherwise) when the candidate has one. Scores are comparable **only within one result** (one VOD, one scorer). They aren't probabilities or percentages, can be negative (e.g. sums of z-scores for the chat + loudness baseline) and mean nothing across VODs or scorers. Show rank prominently. If a score is shown, show it as a plain number or as a bar scaled within this result, never as a "% chance".
- **Rank follows score.** Candidates are ordered by `score` descending, after any AI helper nudge (`ai_nudge`, § 9.11), so a nudge can reorder near-ties; when the result's `display_score_is_model_rating` is `true`, the same ratings are handed out again in the new order so they still follow the rank. Ties go to the earlier `start_s`, then to the smaller `candidate_id` (code-point order). `rank` is the 1-based position in that order, and the `candidates` array is in that order; clients don't re-sort it.
- **Not in this contract:** how viewer-clip and discovered candidates are put on one score scale, the candidate budget and the deduplication policy. Those are candidate generation rules (§ 12).

### 4.4 `source`

`source` says **how the candidate was generated**. It never says whether the moment is a "true" highlight or whether ground truth overlaps it ([glossary: candidate](../project/glossary.md)).

| Value | Meaning | `n_viewer_clips` |
|---|---|---|
| `viewer_clips` | Built only from one or more viewer clips Twitch returned for this VOD (merged when they overlap). Signal-based discovery didn't produce it. | ≥ 1 |
| `discovered` | Found only by signal-based discovery (chat/audio heuristics or a trained scorer) without clip information. No viewer clip was merged into it. | 0 |
| `both` | Discovery produced it **and** the generator merged it with one or more viewer clips under its deduplication policy | ≥ 1 |

So `source` is `discovered` exactly when `n_viewer_clips` is 0. With the default ranking, viewer clips also raise the scores discovery reads (`clip_points`, § 4.1), so a clipped moment is more likely to be `both` than `viewer_clips`. A `discovered` candidate doesn't prove nobody clipped that time: the clip list can be incomplete and overlap handling is the generator's policy. Suggested badge labels: "Viewer clip", "Discovered", "Both".

### 4.5 Invariants

The server checks every result against these before returning it, and the CLI before writing it (Pydantic validators):

1. `0 ≤ start_s < end_s ≤ vod.duration_s` for every candidate. Intervals are half-open, `[start_s, end_s)` ([labeling § 2](../data/labeling.md#2-from-clips-to-moments)).
2. `candidate_id` values are unique. `rank` values are exactly `1..N` in array order, and `score` never increases along the array, with ties ordered as in § 4.3.
3. `n_viewer_clips == 0` exactly when `source == "discovered"`.
4. `top_signals` is a list (possibly empty) of distinct strings.
5. At most 200 candidates. Zero is valid (e.g. a very short VOD) and the UI shows an empty state. When `clip_count` is present it is an integer from 1 to 20; the candidate list need not have that many items and is not truncated to it (the results page shows the first `clip_count`).
6. All numbers are finite.
7. `n_viewer_clips_total` is `null` exactly when `warnings` contains `viewer_clips_missing`, and then every candidate is `discovered`. Otherwise `n_viewer_clips ≤ n_viewer_clips_total` for every candidate.
8. When `activity` is present, its `n` points start inside the VOD and cover it except a tail shorter than half a window (5 s), which has no window: `(n - 1) * step_s < vod.duration_s ≤ n * step_s + 5`.
9. When `analysis_range` is present, `0 ≤ start_s < end_s ≤ vod.duration_s` and every candidate lies inside it: `analysis_range.start_s ≤ start_s` and `end_s ≤ analysis_range.end_s`.
10. When `window_scores` is present, `smoothed` matches `scores` in length (and matches `n_windows` when set), every window starts before `vod.duration_s` (and lies inside `analysis_range` when set), `kept_peak_indices` is a sorted unique subset of `peak_indices` within `0..len(scores)-1`, and every `candidate_peaks` entry references a valid candidate ID and window index; `base_scores`, `clip_points` and every `signals` series have one entry per window, and `rule_adjustments` indices are sorted, unique and in range.
11. When `viewer_moments` is present, `n_viewer_clips_total` is not `null`, every moment satisfies `0 ≤ start_s < end_s ≤ vod.duration_s` and `n_clips ≥ 1`, moments are sorted by `(start_s, end_s)`, and the sum of `n_clips` does not exceed `n_viewer_clips_total`.

Candidates may overlap each other; the timeline has to cope with overlapping markers.

**Across API responses** (checked by the server, not by the result model alone): `AnalysisResult.vod.video_id`, `CandidateMedia.video_id`, `Export.video_id` and `HighlightsVideo.video_id` equal the job's `video_id`; `CandidateMedia.job_id` and `candidate_id` echo the request path; and a `done` job's `warnings` equal its result's `warnings`.

### 4.6 Relation to the CLI

`autoclipper analyze <vod>` (#44) accepts the same inputs as `POST /jobs` (one shared normalization function; `--video <path>` is `video_path`, with the same checks) and writes one `AnalysisResult` as JSON: the same Pydantic model and `schema_version` the API returns, so a saved CLI result is also a valid frontend fixture. It goes to `<artifacts dir>/analysis/<video_id>.json` (or `--out <path>`) and records which scorer produced the scores (by default the app's model, `view_ranker`, falling back to `chat_loudness` degraded to the signal families that arrived, § 4.1; for a YouTube video `most_replayed` (`kind` `heuristic`) when its curve ranks it, even with chat, or `chat_loudness` when it has chat but no curve (`loudness` without chat), never the app's model (#376); a named baseline with `--scorer`; a trained run with `--model <artifacts/models/<run_id>>`; the last two are used exactly, without the app's model or a fallback). `--range START-END` (seconds or `h:mm:ss`, either side may be left out, e.g. `10:00-`), `--clip-length auto|short|medium|long` and `--clip-count N` (1–20; omit for Auto) are the job's range, `clip_length` and `clip_count` (§ 3.1, #265), with the same checks: a range shorter than 60 s is refused before anything runs. How long each stage took is logged. Warnings go into `warnings` and are also printed to stderr. If analysis fails, the CLI writes no result, prints the failure `code` and `message` to stderr and exits per [conventions § 7](../development/conventions.md#7-cli):

- `1` (this input can't be analyzed): `invalid_vod_link`, `invalid_video_path`, `invalid_range`, `vod_unavailable`, `vod_unsupported`, `video_mismatch`, `insufficient_disk_space` and `no_usable_signals`, which by the precedence in § 3.5 means the inputs are genuinely absent (or the drive needs space freed).
- `2` (external failure; trying again later may work): `upstream_unavailable`.
- `3` (a bug): `internal_error`.

`autoclipper highlights <result.json> --video <path>` (#71) renders a highlights video (§ 7) from a saved `AnalysisResult` and a local file of the VOD's video, with the same options as `CreateHighlightsRequest`: `--count` (optional 1–20; omitted uses the result's `clip_count`, or 10 for results saved without it), `--order chronological|rank|custom`, `--captions`, and optionally `--segments <file.json>` holding a `segments` list (with `--order custom`, in the order sent). It applies the same rules as § 7.1, with the whole VOD as every candidate's export bounds and the server's configured maximum clip and highlights lengths, and writes `autoclipper_<video_id>_highlights.mp4` to `artifacts/highlights/` (or to `--out <path>`). It exits `1` when the input can't be rendered (`invalid_highlights_bounds`, `invalid_video_path`, `video_mismatch`, `insufficient_disk_space`, `captioning_failed`, `render_failed`) and `3` for `internal_error`.

`interrupted` is API-only. Job, media, export and highlights records (and their IDs) exist only in the API.

### 4.7 Examples

`GET /api/v1/jobs/job_3f9c2b7a1d4e4c8b/result`, one candidate of each `source` (scores are made up by the mock and measure nothing):

```json
{
  "schema_version": "1.1",
  "generated_at": "2026-10-19T15:02:41Z",
  "vod": {
    "video_id": "9000000001",
    "title": "Synthetic stream 1",
    "broadcaster_id": "9100000001",
    "broadcaster_display_name": "user_001",
    "duration_s": 360.0,
    "created_at": "2026-10-12T18:00:00Z"
  },
  "scorer": { "kind": "mock", "name": "mock", "run_id": null },
  "n_viewer_clips_total": 4,
  "warnings": [],
  "candidates": [
    {
      "candidate_id": "c001",
      "rank": 1,
      "score": 3.42,
      "start_s": 118.0,
      "end_s": 148.0,
      "source": "both",
      "n_viewer_clips": 3,
      "top_signals": ["chat_msg_rate_z", "audio_rms_max_z"],
      "title": "Loud audio & laughing chat",
      "reason": "Chat erupted in laughter while the stream hit its loudest point, and a few viewers clipped it",
      "signal_details": [
        { "kind": "chat_rate", "label": "Chat rate", "detail": "6× usual stream rate (z=3.4)" },
        { "kind": "chat_laugh", "label": "Chat reaction", "detail": "High laugh-reaction activity" },
        { "kind": "audio_loudness", "label": "Audio loudness", "detail": "Loudest moment of the stream (z=2.6)" },
        { "kind": "viewer_clips", "label": "Viewer clips", "detail": "3 viewer clips overlap this moment" }
      ],
      "signal_strength": { "chat_z": 3.4, "audio_z": 2.6 },
      "display_score": 75,
      "grades": {
        "chat": { "grade": "A", "note": "Chat was far busier than usual" },
        "audio": { "grade": "B", "note": "Clearly louder than usual for this stream" },
        "viewer_clips": { "grade": "B", "note": "A few viewers clipped this moment" }
      }
    },
    {
      "candidate_id": "c002",
      "rank": 2,
      "score": 2.87,
      "start_s": 251.5,
      "end_s": 276.5,
      "source": "discovered",
      "n_viewer_clips": 0,
      "top_signals": ["audio_rms_max_z"],
      "title": "Loud audio spike",
      "reason": "The audio got loud",
      "signal_details": [
        { "kind": "audio_loudness", "label": "Audio loudness", "detail": "Sudden spike vs. last 5 min (rz=2.9)" },
        { "kind": "pause_snap", "label": "Speech boundaries", "detail": "Start and end aligned to speech pauses" }
      ],
      "signal_strength": { "chat_z": 0.8, "audio_z": 2.9 },
      "display_score": 44,
      "grades": {
        "chat": { "grade": "D", "note": "Chat stayed near its usual pace" },
        "audio": { "grade": "B", "note": "Clearly louder than usual for this stream" },
        "viewer_clips": { "grade": "D", "note": "Viewers clipped other moments of this stream, but not this one" }
      }
    },
    {
      "candidate_id": "c003",
      "rank": 3,
      "score": 1.05,
      "start_s": 40.0,
      "end_s": 62.0,
      "source": "viewer_clips",
      "n_viewer_clips": 1,
      "top_signals": [],
      "title": "Viewer-clipped moment",
      "reason": "A viewer clipped it",
      "signal_details": [
        { "kind": "viewer_clips", "label": "Viewer clips", "detail": "1 viewer clip overlaps this moment" }
      ],
      "signal_strength": { "chat_z": 0.6, "audio_z": 0.4 },
      "display_score": 33,
      "grades": {
        "chat": { "grade": "D", "note": "Chat stayed near its usual pace" },
        "audio": { "grade": null, "note": "The audio is silent here (often music muted out of the VOD), so the score leaves it out" },
        "viewer_clips": { "grade": "C", "note": "One viewer clipped this moment" }
      }
    }
  ],
  "n_chat_messages": 2418,
  "n_windows": 36,
  "activity": {
    "step_s": 10.0,
    "chat": [1.405, 2.069, 2.132, 3.35, 4.265, 4.284, 3.221, 2.057, 1.893, 1.472, 2.671, 4.691, 8.058, 7.875, 5.136, 2.742, 1.922, 2.057, 1.804, 2.196, 1.703, 2.108, 1.695, 1.832, 1.593, 1.514, 1.537, 1.302, 1.618, 1.26, 1.82, 1.553, 2.022, 1.904, 2.076, 2.072],
    "loudness": [-29.0, -29.8, -27.4, -25.1, -28.7, -27.4, -29.7, -31.9, -26.7, -28.5, -29.8, -25.5, -23.0, -16.2, -17.0, -25.6, -25.8, -29.3, -34.1, -32.0, -34.1, -31.6, -26.4, -27.8, -21.2, -14.1, -16.5, -19.9, -26.9, -29.3, -26.1, -31.1, -33.0, -32.2, -35.1, -30.0]
  }
}
```

Degraded result for `job_8d2e6f0a9b1c4d7e` (chat missing):

```json
{
  "schema_version": "1.1",
  "generated_at": "2026-10-19T15:10:12Z",
  "vod": {
    "video_id": "9000000003",
    "title": "Synthetic stream 3",
    "broadcaster_id": "9100000001",
    "broadcaster_display_name": "user_001",
    "duration_s": 300.0,
    "created_at": "2026-10-13T18:00:00Z"
  },
  "scorer": { "kind": "mock", "name": "mock", "run_id": null },
  "n_viewer_clips_total": 1,
  "warnings": [
    {
      "code": "chat_missing",
      "message": "Chat replay isn't available for this VOD, so moments are ranked from audio and viewer clips only.",
      "reason": "no_replay"
    }
  ],
  "candidates": [
    {
      "candidate_id": "c001",
      "rank": 1,
      "score": 2.1,
      "start_s": 75.0,
      "end_s": 100.0,
      "source": "discovered",
      "n_viewer_clips": 0,
      "top_signals": ["audio_rms_max_z"],
      "title": "Loudest moment of stream",
      "reason": "The stream hit its loudest point",
      "signal_details": [
        { "kind": "audio_loudness", "label": "Audio loudness", "detail": "Loudest moment of the stream (z=2.1)" }
      ],
      "signal_strength": { "chat_z": null, "audio_z": 2.1 },
      "display_score": 45,
      "grades": {
        "chat": { "grade": null, "note": "No chat replay was available for this VOD, so the score leaves chat out" },
        "audio": { "grade": "B", "note": "Clearly louder than usual for this stream" },
        "viewer_clips": { "grade": "D", "note": "Viewers clipped other moments of this stream, but not this one" }
      }
    },
    {
      "candidate_id": "c002",
      "rank": 2,
      "score": 1.3,
      "start_s": 190.0,
      "end_s": 215.0,
      "source": "viewer_clips",
      "n_viewer_clips": 1,
      "top_signals": [],
      "title": "Viewer-clipped moment",
      "reason": "1 viewer clip",
      "signal_details": [
        { "kind": "viewer_clips", "label": "Viewer clips", "detail": "1 viewer clip overlaps this moment" }
      ],
      "signal_strength": { "chat_z": null, "audio_z": 0.7 }
    }
  ],
  "n_windows": 30,
  "activity": {
    "step_s": 10.0,
    "chat": null,
    "loudness": [-29.0, -30.0, -28.3, -28.1, -34.2, -32.2, -28.6, -21.3, -9.0, -13.9, -24.2, -28.8, -35.3, -33.2, -29.5, -30.6, -26.7, -28.5, -30.4, -24.3, -25.4, -26.3, -24.9, -29.6, -29.4, -31.3, -35.9, -31.7, -30.8, -30.0]
  }
}
```

Its second candidate is shown as a result saved before #303 has it: no `display_score` or `grades`, and the older kind of `reason`. Clients handle both.

A VOD with no viewer clips has the same shape with `"n_viewer_clips_total": 0` and only `discovered` candidates, whose Viewer clips grade is unavailable (nobody has clipped the VOD yet), e.g. `{ "candidate_id": "c001", "rank": 1, "score": 1.8, "start_s": 12.0, "end_s": 40.0, "source": "discovered", "n_viewer_clips": 0, "top_signals": ["chat_msg_rate_z"], "title": "Hype chat surge", "reason": "Chat got hyped", "signal_details": [{ "kind": "chat_rate", "label": "Chat rate", "detail": "4× usual stream rate (z=2.4)" }, { "kind": "chat_hype", "label": "Chat reaction", "detail": "High hype-reaction activity" }], "signal_strength": { "chat_z": 2.4, "audio_z": 1.1 }, "display_score": 58, "grades": { "chat": { "grade": "B", "note": "Clearly more hype in chat than usual" }, "audio": { "grade": "C", "note": "A little louder than usual" }, "viewer_clips": { "grade": null, "note": "Nobody has clipped this VOD yet, so the score leaves viewer clips out" } } }`. A result with no candidates has `"candidates": []`.

## 5. Media (preview)

Preview, export and highlights all use the VOD's video. If the job was created with an `upload_id` or a `video_path` (§ 3.1), the server uses that file. Otherwise it downloads what it needs with TwitchDownloader or yt-dlp ([data sources](../data/data-sources.md), #46), either the whole VOD or a segment around a candidate. Media is unavailable only for technical reasons (the reasons below), and analysis never depends on it: a job is `done` even if nothing can be previewed.

When the user selects a candidate, the client calls `GET /api/v1/jobs/{job_id}/candidates/{candidate_id}/media` and gets a `CandidateMedia`. It says separately whether the candidate can be **previewed** and whether it can be **exported**, because the two can differ: preview may still be `preparing` while export is already `available` (an export obtains its own media in its first stage, § 6.3). Errors: `404 job_not_found`/`candidate_not_found`, `409 job_not_done`.

`CandidateMedia`:

| Field | Type | Notes |
|---|---|---|
| `job_id` | str | |
| `candidate_id` | str | |
| `video_id` | str | |
| `preview` | `PreviewMedia` | |
| `export` | `ExportAvailability` | Also governs highlights (§ 7.1) |

`PreviewMedia`:

| Field | Type | Notes |
|---|---|---|
| `status` | `available` \| `preparing` \| `unavailable` | `preparing`: the server is obtaining media (e.g. downloading the segment around the candidate); poll again (§ 9.1) |
| `kind` | `video_file` \| null | Non-null iff `available`. Open enum: treat an unknown kind as unavailable. |
| `url` | str \| null | Root-relative URL (§ 1) of an MP4 (H.264/AAC) that an HTML `<video>` element can play, with range support for seeking (§ 5.1). Non-null iff `kind` is `video_file`. |
| `media_start_s` | float \| null | VOD time at media time 0. Non-null iff `available`. |
| `media_end_s` | float \| null | End of the preview's usable video and audio coverage in VOD time, capped by the VOD duration. Non-null iff `available`. |
| `reason` | str \| null | `MediaUnavailableReason`; non-null iff `unavailable` |
| `message` | str \| null | Explanation for the user. Non-null when `unavailable`; optional while `preparing`. |

**`video_file`:** position *p* seconds into the file shows VOD time `media_start_s + p`, so to play a candidate, seek to `start_s - media_start_s`. The file may cover a segment around the candidate (`media_start_s > 0`) or the whole VOD. Another `kind` (e.g. Twitch's embedded player) can be added later as a minor change (§ 10) that older clients show as unavailable.

`ExportAvailability`:

| Field | Type | Notes |
|---|---|---|
| `status` | `available` \| `unavailable` | Whether `POST /exports` can succeed for this candidate now |
| `reason` | str \| null | `MediaUnavailableReason`; non-null iff `unavailable` |
| `message` | str \| null | Non-null iff `unavailable` |
| `min_start_s` | float \| null | Earliest export `start_s` allowed; non-null iff `available` |
| `max_end_s` | float \| null | Latest export `end_s` allowed; non-null iff `available` |
| `max_duration_s` | float \| null | Longest export allowed (`end_s - start_s`); non-null iff `available`. Server-configured; default 90 s, the export preset in [labeling § 2](../data/labeling.md#2-from-clips-to-moments). |
| `layouts` | list<str> | Layouts the server can render now (§ 6.1); `[]` iff `unavailable`. `configured_region` is listed only when `AUTOCLIPPER_EXPORT_REGION` is set; `stacked`, `fit` and `screenshare` are always listed: the server detects the facecam in the clip, falling back to the channel preset in `configs/channels.yaml`, or to a center crop (`stacked`) or `fit` (`screenshare`) without one (#68, #191, #260). Clients ignore values they don't know and hide layouts that aren't listed. |

`MediaUnavailableReason` (open enum):

| `reason` | Meaning |
|---|---|
| `source_unavailable` | Twitch doesn't serve this VOD's video for download: it was deleted or expired, or it's restricted (e.g. subscriber-only). Trying again won't help; analyzing again with an uploaded file or a `video_path` will. Only real evidence gives it (#299): Twitch refusing the VOD in words the downloader can't get wrong (subscriber-only, a VOD-level 403/404/410), or Helix no longer listing the VOD. TwitchDownloaderCLI's own "Invalid VOD, deleted/expired VOD possibly?" is its guess whenever Twitch answers its query with empty data, which happened for a while for public VODs; the server asks Helix (one Get Videos call) before calling that `source_unavailable`, and without Twitch credentials, or while Helix still lists the VOD, it is `fetch_failed`. The server remembers `source_unavailable` until it restarts. |
| `local_file_missing` | The job's uploaded or local VOD file is missing or can no longer be read (moved, deleted or on a disconnected drive). The server checks again on every request, so putting the file back works without a restart. |
| `fetch_failed` | The video download failed (the tool crashed, the network failed, or the tool found no video for a VOD Twitch still lists) or the preview could not be prepared; trying again later may work. The server tries a segment download that failed within a minute again, a few seconds later, up to three tries (none once it is stopping), and remembers nothing about the failure: the next preview request, and "Try again" on a failed export (a new `POST /exports`), fetch anew without a re-analysis. Also reported when the prepared file doesn't cover the requested moment (a local file a little shorter than `vod.duration_s`, or a downloaded segment whose measured span misses the candidate); retrying won't help then, and `message` says so. Export availability is reported separately. |

**Guarantees.** `0 ≤ media_start_s < media_end_s ≤ vod.duration_s` and `0 ≤ min_start_s < max_end_s ≤ vod.duration_s`. When available, preview coverage and export bounds both contain the candidate's own `[start_s, end_s)`.

**Client behavior.** "Media unavailable" is a normal, designed state, not an error page: disable preview and export independently and show the matching `message`. Playback stays within `[media_start_s, media_end_s]`. Trim controls clamp to `[export.min_start_s, export.max_end_s]` and to `export.max_duration_s`; "reset" restores the candidate's `start_s` and `end_s`. Whenever export isn't `available`, the client doesn't know these limits, so it keeps the trim controls disabled and says why: until the first candidate-media response arrives, while that request has failed (it then offers a retry) and while export is `unavailable`. It never saves a trim edited against made-up bounds. If a candidate is longer than `max_duration_s`, the UI asks the user to shorten it before enabling Export.

**Mock (#28):** every mock VOD except `9000000007` (§ 11) previews and exports one sample video as `video_file`. #28 generates that sample itself, as an FFmpeg test pattern with a tone (via the shared FFmpeg runner, #51), into a git-ignored directory, at least as long as the longest mock VOD (360 s in these examples), so it doesn't depend on the length of any other task's output (#15's synthetic video may be reused only if it meets that length). Preview coverage and export bounds are both `[0, vod.duration_s]`, so the guarantees above hold for every mock candidate.

### 5.1 Media files

`GET /api/v1/media/{media_id}` serves the file behind a `video_file` URL or a `Filmstrip.url` (§ 6.8). `media_id` is opaque and random (§ 1); the server looks it up in its own records. It returns `200`, or `206 Partial Content` for a `Range` request, with `Content-Type: video/mp4` (`image/jpeg` for a filmstrip sprite) and `Accept-Ranges: bytes`. An unknown or no longer available media ID gives `404 media_not_found`. This route and the export and highlights file routes (§ 6.4, § 7.4) resolve IDs only through server records and never join request text into a filesystem path. On all three file routes, a `Range` header that can't be satisfied gets `416` and a malformed one `400`, as plain responses from the file server (Starlette's `FileResponse` builds them inside the response, where error handlers can't wrap them); these are the only non-2xx responses without an `ErrorResponse` body (§ 8). Clients treat them as a failed load.

### 5.2 Examples

`GET /api/v1/jobs/job_3f9c2b7a1d4e4c8b/candidates/c001/media` (mock):

```json
{
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "candidate_id": "c001",
  "video_id": "9000000001",
  "preview": {
    "status": "available",
    "kind": "video_file",
    "url": "/api/v1/media/med_7b1e4c9a2f3d4e5a",
    "media_start_s": 0.0,
    "media_end_s": 360.0,
    "reason": null,
    "message": null
  },
  "export": {
    "status": "available",
    "reason": null,
    "message": null,
    "min_start_s": 0.0,
    "max_end_s": 360.0,
    "max_duration_s": 90.0,
    "layouts": ["center_crop", "configured_region", "stacked", "fit", "screenshare"]
  }
}
```

Preview still being prepared (e.g. while the segment around the candidate downloads; `preview` object only):

```json
{
  "status": "preparing",
  "kind": null,
  "url": null,
  "media_start_s": null,
  "media_end_s": null,
  "reason": null,
  "message": "Fetching the video for this moment…"
}
```

The VOD's video can't be downloaded (mock `9000000007`):

```json
{
  "job_id": "job_0e1f2a3b4c5d4e6f",
  "candidate_id": "c001",
  "video_id": "9000000007",
  "preview": {
    "status": "unavailable",
    "kind": null,
    "url": null,
    "media_start_s": null,
    "media_end_s": null,
    "reason": "source_unavailable",
    "message": "Preview isn't available: Twitch doesn't offer this VOD's video for download. It may have been deleted or be subscriber-only."
  },
  "export": {
    "status": "unavailable",
    "reason": "source_unavailable",
    "message": "Export isn't available: Twitch doesn't offer this VOD's video for download. If you have the video file, analyze the VOD again with it.",
    "min_start_s": null,
    "max_end_s": null,
    "max_duration_s": null,
    "layouts": []
  }
}
```

## 6. Exports

### 6.1 Create an export

`POST /api/v1/exports` with a `CreateExportRequest`:

| Field | Type | Notes |
|---|---|---|
| `job_id` | str | A `done` job |
| `candidate_id` | str | A candidate in that job's result |
| `start_s` | float | Trimmed start, source time |
| `end_s` | float | Trimmed end (exclusive) |
| `layout` | `center_crop` \| `configured_region` \| `stacked` \| `fit` \| `screenshare` | Must be in the candidate's `export.layouts` |
| `captions` | bool | Burn in speech-to-text captions |
| `crop` | `Rect` \| null | Optional, default `null` (#259). The source region the main pane shows: the 9:16 frame of `center_crop` and `configured_region` (which then renders like `center_crop`: the crop replaces the configured region), the gameplay pane of `stacked`, the top pane of `screenshare`. `fit` shows the whole frame and takes no crop: a non-null `crop` with `fit` is `422 invalid_request`. `null` lets the layout pick it, as before 1.2. Rendered from #260. |
| `facecam_crop` | `Rect` \| null | Optional, default `null` (#259). The facecam's source region for `stacked` and `screenshare`, overriding detection, `AUTOCLIPPER_EXPORT_FACECAM_REGION` and the channel preset; any other layout with a non-null `facecam_crop` is `422 invalid_request`. Rendered from #260. |
| `caption_style` | str \| null | Optional, default `null` (classic, #259). One of `Health.caption_styles` (§ 6.6), else `422 invalid_request`. Used only when `captions` is true. |
| `caption_options` | `CaptionOptions` \| null | Optional, default `null` (the style's own look, #302). Colours and placement of the captions (§ 6.6a). Used only when `captions` is true. |

`Rect` is a normalized source rectangle: `x`, `y`, `w`, `h`, fractions 0–1 of the source frame's width and height (§ 6.7 gives the frame's size), with `x`, `y` ≥ 0, `w`, `h` ≥ 0.05 and the rectangle inside the frame (`x + w ≤ 1`, `y + h ≤ 1`); anything else is `422 invalid_request` naming the field. The server keeps `crop` and `facecam_crop` to 4 decimals (#260), under 0.2 px of a 1920 px frame: each value is rounded half up (`floor(v · 10000 + 0.5) / 10000`), and a box that rounding pushes past the right or bottom edge moves back inside, keeping its rounded size. The `Export` echoes, renders and reuses that stored box, not the one sent, so a box nudged by a fraction of a pixel reuses the render. Clients compare a returned box with their own at 4 decimals.

**Pane shapes.** Every layout renders 1080×1920. A box shows its source region in one pane, which has this size (`f` is `Framing.stacked_facecam_fraction`, § 6.7, 0.35 today; `source_w` and `source_h` are the source frame's size):

| Layout | `crop` fills | `facecam_crop` fills |
|---|---|---|
| `center_crop`, `configured_region` (Fill) | 1080×1920 | — |
| `stacked` | the gameplay pane, 1080 × 1920·(1−f), below the facecam | the facecam pane, 1080 × 1920·f, on top |
| `screenshare` | the top pane, 1080 × `top_h` (the whole frame fit to width, at most 1248) | the rest below it, 1080 × (1920 − `top_h`), at least 672 (35 %) |
| `fit` | no crop | — |

For `screenshare`, `top_h = min(1248, 1080·source_h / source_w)`, rounded to the nearest pixel and then down to an even number: 608 for 16:9, 810 for 4:3, and 1248 for any source narrower than 1080:1248 (a portrait one), whose whole frame is then centered in the top pane over a blurred copy of its middle, as `fit` shows it. Clients lock the main box to its pane's aspect (in source pixels: `w·source_w / (h·source_h)` equals the pane's width over its height); for the `screenshare` top pane that is `1080 / top_h`, so a 16:9 box for a 16:9 source. The web editor lets the facecam box take other shapes (1:2 to 3:1) and previews it the way the server renders it, and sends a box only once the user has moved it, so an untouched export keeps the server's own framing. The server adjusts a box of any other aspect to its pane's aspect around the box's centre, using the largest rectangle of that aspect inside the box, so a locked box is used as is. A `stacked` export with a crop override uses the split `f` above, never a channel preset's, and an explicit gameplay `crop` on `stacked` is used as given: the server doesn't move it off the facecam as it does for its own crop (#229). A `screenshare` `crop` zooms the top pane, which keeps the frame's shape. A box reaching past the frame's edge (only possible from the CLI, § 4.6) is moved inside it first.

Layouts ([PRD § Export](../product/prd.md#export), #20, #68):

- `center_crop`: the central 9:16 region of the 16:9 source, scaled to 1080×1920.
- `configured_region`: one fixed 9:16 source region set in server configuration (e.g. where a streamer's layout puts the action). It isn't chosen per request in v1.
- `stacked`: facecam region stacked above gameplay inside 1080×1920 (#68), always listed. The facecam region is the `facecam_crop` when one is sent (#260), else `AUTOCLIPPER_EXPORT_FACECAM_REGION` when set, otherwise the webcam overlay detected in the clip, otherwise the channel's `stacked_layout` preset in `configs/channels.yaml`; a full-screen camera, or no facecam and no preset, renders a center crop instead (#191). The gameplay pane below is moved off the facecam when it would otherwise show part of it (#229). The export still succeeds in those cases; the fallback is logged on the server, and the finished `Export` reports it in `effective_layout` and `layout_note` (§ 6.2, #218).

  Detection remembers the streamer's facecam per VOD and per channel (#301, #313): the server passes the job's VOD and the channel's login with every render of the VOD's own video (a downloaded segment, the job's `video_path` or upload), so a facecam found in one clip is used for the VOD's other clips once it's confirmed in them. Without a `facecam_crop` or a crop override, the clip is framed part by part by what it shows: the facecam stacked over the gameplay while it's on screen, a 9:16 crop on the streamer while their camera fills the frame, and a 9:16 crop on the action otherwise. The finished `Export` reports the parts and whether the facecam was remembered (`parts`, `facecam_remembered`, § 6.2). [Overview § 4.6](overview.md#46-export) has the detector, the memory and the parts' rules.

  A clip of people talking to a camera (a podcast, an interview, a stream whose camera fills the frame) shows no facecam: without a `crop` or `facecam_crop`, its 9:16 crop moves to keep the person talking in frame ([overview § 4.6](overview.md#46-export)). A `crop` always wins and stays where it was put. `center_crop` doesn't follow anyone.

- `fit` (#259, rendered from #260): the whole frame fit to the 1080 px width, over a blurred, scaled-up copy of its middle that fills the rest of the 1080×1920 frame. For gameplay without a facecam.
- `screenshare` (#259, rendered from #260): the whole frame (or `crop`) fit to width at the top, and the facecam enlarged to fill the space below. For screen sharing, browsing or tutorials. The facecam is found as for `stacked`. Without one it renders as `fit` (without the `crop`) and says so in `effective_layout` and `layout_note`. Captions, in every style, are centered on the seam between the two panes, so they cover neither the middle of the screen nor the face (§ 6.6).

Further layouts would be added as new values (§ 10).

**Exact trim.** The export covers exactly `[start_s, end_s)` of the source as sent, to within one video frame. The server adds **no chat-lag shift and no padding**; a user who wants context trims wider ([overview § 4.6](overview.md#46-export), [labeling § 5](../data/labeling.md#5-chat-lag)). The interval may extend beyond the candidate's own bounds but must satisfy `export.min_start_s ≤ start_s < end_s ≤ export.max_end_s` and `0.5 s ≤ end_s - start_s ≤ export.max_duration_s` (matching the default cutter minimum in [overview § 4.6](overview.md#46-export); otherwise `422 invalid_export_bounds`). Output is always an MP4, H.264/AAC, 1080×1920 ([PRD § Export](../product/prd.md#export)).

**Responses.** `201 Created` with the new `Export` (`queued`) and `Location: /api/v1/exports/{export_id}`. If an export with the same request fields (the six above plus, from 1.2, `crop`, `facecam_crop` and `caption_style`, the style counting only when `captions` is true and `null` counting as `classic`, § 6.6, and from #302 `caption_options`, counting only when `captions` is true, § 6.6a) is `queued` or `running`, or `done` with its file still on disk, it comes back with `200 OK` instead, so opening a results page again never renders its clips twice (#186). The region its layout resolves from must also be unchanged: for `stacked` and `screenshare` the `AUTOCLIPPER_EXPORT_FACECAM_REGION`, the channel preset (for `screenshare` only its facecam region, the part it shows) and the facecam detector version unless a `facecam_crop` replaces all three (#260), for `configured_region` the `AUTOCLIPPER_EXPORT_REGION` unless a `crop` replaces it (#191), and the planner versions of `stacked` (#229), `fit`, `screenshare` and crop overrides (#260); otherwise a new export is rendered. The one exception is an export from another detector version, which also comes back when a new one would be framed exactly the same. With `captions` and `caption_options`, the version of the clip renderer's caption options counts too (#313), so an export saved with options before exports rendered them (they were stored, not applied) is rendered again. Only what a layout reads counts, so a new channel preset doesn't re-render a `center_crop` export or a `stacked` one with a `facecam_crop`. This fingerprint is saved with the render, so reuse survives a server restart; renders saved before #191 have none and are reused only for `center_crop`. A `stacked` or `screenshare` export whose facecam detection raised an error (rather than finding no facecam) is never reused.

**Reuse and the facecam memory (#313).** A `done` `stacked` or `screenshare` export whose facecam comes from detection (no `facecam_crop`, no `AUTOCLIPPER_EXPORT_FACECAM_REGION`) is reused only while the layout the request would get now is close to the one it was rendered with: every region (the face, the gameplay area, a crop's centre) within a hundredth of the frame, every edge of the facecam box within 8 % of the box's own size (it fills the facecam pane, so that's what a viewer sees; #299: the 1-2 % of the frame a remembered box settles by doesn't render a clip again, a box grown to show the whole webcam does), and every part boundary within half a second, so only a change a viewer could see renders again. A clip already framed on its own facecam keeps it against a facecam found in another place, unless its box was only a guess (estimated around a face, or the channel preset; saved with the render from #299): a facecam detected in the clip or remembered for the VOD then replaces it. A clip also keeps its facecam against a framing that finds none (no face, a gameplay crop), unless that framing sees the streamer's camera filling the frame for at least half the time the clip showed its facecam: that facecam pane was the camera misread, and the clip renders again as the camera. The remembered facecam moves as renders learn it, so a clip rendered before the VOD's facecam was known can differ by more; a job's own clips are settled once in the background (§ 6.1a), so its results page finds nothing to change. The server saves the layout each render encoded (with the render, so this survives a restart) and, for a new request, works out the layout from the video a render would cut, with detection's cache: instant unless the memory has learned since, then a second or two. That question only reads the memory: it never adds a sighting, so asking can't move the box. When the video isn't at hand without a download (a segment not fetched since the server started) or detection fails, the finished export is reused. A `queued` or `running` export is always reused: it renders with what the memory knows when it starts. A render saved before #313 has no saved layout and renders once more.

**Clips rendered before the crop followed people** keep their framing. A finished render is compared by how its clip is framed without following, so following alone never renders it again. While the newest finished `stacked` render of a trim (framed by the server, without a facecam) doesn't follow, a new export of that same trim, e.g. with other captions, doesn't either, and `GET …/framing` (§ 6.7) says so. Another trim, or a new analysis, follows.

**A clip rendered again replaces its render (#313).** When the framing moved, or the finished export's file was deleted (e.g. by a cleanup, § 9.13), the new export **replaces** the finished one: once it's `done`, the replaced export's ID answers with it (`GET /exports/{export_id}` and its file route return the new export, with its own `export_id`), the replaced file is removed, the clip keeps its download `filename`, and the replaced export leaves `JobSummary.exports`, the counts, `automatic_renders`, the ZIP and reuse. If the new export fails, its own ID answers with the export it was replacing, which stays; when that one's file was deleted, the new export stays as `failed` instead. Both are saved, so this holds after a restart. A replacement of one of the job's automatic clips counts as one of them. A `failed` export, or a `done` one whose file was removed, is never reused: posting again renders a new one. Asking for an automatic clip the job's clip count hides (§ 3.1) returns it and lists it again. Errors: `404 job_not_found` or `candidate_not_found`, `409 job_not_done`, `409 media_unavailable` (export isn't available now; `details.reason` holds the `MediaUnavailableReason`), `422 invalid_request` (including a layout not in `export.layouts`) or `invalid_export_bounds`. Checks run in this order and the first failure is returned: the body's shape and types (`422 invalid_request`, including a `Rect` outside the frame and a bad `caption_options` value), the job (`404 job_not_found`, then `409 job_not_done`), the candidate (`404 candidate_not_found`), export availability (`409 media_unavailable`), the layout, then `crop` and `facecam_crop` against the layout, then `caption_style` (each `422 invalid_request`), then the bounds (`422 invalid_export_bounds`). So when export is unavailable, an empty `export.layouts` and null bounds never produce a `422`.

### 6.1a Automatic exports when a job finishes

When a job enters `done`, the server itself renders what the job asked for (#187, #268, [PRD § Export](../product/prd.md#export)), so clips are ready before the results page is opened. Both runners do this, the same way.

- **Clips**, when `options.outputs.clips` is true (the default): an export of each of its top `clip_count` candidates (the job's latest choice; `result.clip_count` when the option is `null`, or 10 for older results without it).
- **A highlights video**, when `options.outputs.highlights` is true: one video of those same top moments, queued after the clips.

**The exact default requests.** Each automatic render is exactly the request the results page sends by default, so when the page asks for it, § 6.1 and § 7.1 return the render (`200`) and nothing renders twice. A client that wants to reuse them builds the same requests from the job's `options` and `/health` (§ 9.5):

- `captions` (both kinds): `true` unless `options.captions` is `false`, and only when `Health.captions_available` is true. `null` and `true` both mean "on when the server can caption".
- `caption_style` (both kinds): `options.caption_style` when `captions` is true and the style is in `Health.caption_styles`; otherwise left out (`null`, classic).
- `caption_options` (both kinds, #302): `options.caption_options` when `captions` is true; otherwise left out (`null`).
- **Clip** `POST /exports` body, for each of the result's first `clip_count` candidates whose media `export` is `available`:
  - `job_id`; `candidate_id`; `start_s` and `end_s` exactly as in the result;
  - `layout`: `options.layout` if the candidate's `export.layouts` lists it, else `center_crop`, else `configured_region`;
  - `captions`, `caption_style` and `caption_options` as above; no `crop` and no `facecam_crop`.

  A candidate is skipped when no layout is offered or it's longer than `export.max_duration_s`.
- **Highlights** `POST /highlights` body:
  - `job_id`;
  - `segments`: the same top `clip_count` candidates (skipping any whose export isn't available or whose own bounds aren't exportable, and any that would take the video past 900 s, lowest ranked first), each with its own `start_s` and `end_s`, in stream order (start, then end, then rank);
  - `order: "chronological"`; `captions`, `caption_style` and `caption_options` as above.

  The highlights dialog sends this when all of the job's clips are ticked with their own bounds, in stream order, with its captions switch untouched. That switch starts as the job's `captions`.

For example, a job created with `layout: "stacked"` and `caption_style: "bold"` on a server that can caption renders `{ "job_id": …, "candidate_id": "c001", "start_s": 118.0, "end_s": 148.0, "layout": "stacked", "captions": true, "caption_style": "bold" }` for its top candidate.

**A job without automatic clips** (`outputs.clips` false, e.g. the built-in Highlights profile) leaves the clips to the user. Clients don't request them by themselves either: a request made then would render at user priority, ahead of the highlights video the job asked for. The results page shows each moment unrendered, covered with a frame of the moment from its preview media (§ 5), and renders one only when the user asks (its Render or Download button), with the clip body above. Opening a moment, from the grid, the timeline or a link, renders nothing until then. An export the browser asked for earlier still shows.

**Fallbacks.** Job options are checked when the job is created (§ 3.1), but the server's lists can change before the job finishes, e.g. a restart without `AUTOCLIPPER_EXPORT_REGION`:

- A stored layout the candidate's export no longer offers renders with the default above (`center_crop`, else `configured_region`).
- A stored caption style `Health.caption_styles` no longer lists renders as classic.

The client does the same, so its requests still match. Each such export's `effective_layout` is its own `layout` and its `layout_note` says what fell back (§ 6.2). Both are shown once it's `done`, and a reuse returns them with the render. The results page shows a finished clip's `layout_note` (this one, or a facecam fallback's) in that clip's pop-up, and one entry in its warnings popover names the clips that have one. A highlights video has no layout and no note: a style that fell back renders as classic.

Candidates whose export isn't available, or that are longer than `export.max_duration_s`, are skipped. A job with no exportable candidate makes no highlights video. These renders are ordinary: they show in `JobSummary.exports` and `JobSummary.highlights`, download like any other, and once finished are copied into the output folder like every render (§ 9.9). A problem queuing them is logged and never changes the job's state.

- **Priority.** Automatic renders go after everything a user asked for: exports and highlights videos created through the API always go first (§ 9.3). A request that matches a waiting automatic render moves it up to user priority, behind the user requests already waiting. That happens, for example, when the results page opens, or when the highlights dialog finds the job's video still waiting and asks for it again.
- **Cap.** At most 63 automatic renders wait at a time, exports and highlights videos together (three jobs with 20 clips and a highlights video each). When more jobs finish (e.g. a channel queue), the oldest waiting ones are dropped: their records are removed and nothing was rendered. The results page renders a dropped clip when it's opened; a dropped highlights video renders when the dialog asks for it. Renders already running or finished are never dropped. Lowering a job's `clip_count` drops its automatic renders the new count hides that are still waiting, too; raising it queues them again.
- **Deleting the job** cancels its waiting renders (§ 3.8).
- **Settling (#313).** A job's first clips are rendered before the facecam memory has seen the VOD's other clips, so the facecam box they used can differ from the one the memory settles on. Once all of a job's automatic clips have finished, the server checks each `stacked` or `screenshare` one framed by detection, once, in the background (at automatic priority, after user work; reading the memory only), and renders again, as automatic renders that replace them (§ 6.1), the ones whose framing moved beyond § 6.1's tolerance. Those renders don't add to the memory, so the results page's default requests then find every clip as it would be rendered and start nothing. A job is settled at most once (saved with the job, so a restart doesn't settle it again, and one the server stopped before its pass settles when it starts); the pass's own renders don't start another. With an output folder set (§ 9.9), the job's automatic clips are copied there once the pass is over, each once, as it stands. Jobs finished before #313 aren't settled. While a clip renders again, the page's request for it returns that render, at user priority.

### 6.2 The `Export` resource

| Field | Type | Notes |
|---|---|---|
| `export_id` | str | Server-generated, opaque, random, never reused (§ 1) |
| `job_id` | str | |
| `candidate_id` | str | |
| `video_id` | str | |
| `start_s` | float | Exactly as requested |
| `end_s` | float | Exactly as requested |
| `layout` | str | As requested |
| `captions` | bool | As requested |
| `state` | `queued` \| `running` \| `done` \| `failed` | Same lifecycle as jobs (§ 3.3) |
| `progress` | `Progress` \| null | Export stages (§ 6.3); same rules as § 3.4 |
| `error` | `ApiError` \| null | Non-null iff `failed` |
| `download_url` | str \| null | Root-relative URL (§ 1) of the file endpoint. Non-null iff `done`. |
| `filename` | str \| null | Sanitized human download filename (`<channel>_<YYYY-MM-DD>_<moment>_<hh-mm-ss>.mp4`, deduplicated per job). Non-null iff `done`. |
| `effective_layout` | str \| null | Set only on a `done` `stacked` export that didn't use a detected facecam (#218): `center_crop` when it was rendered as a center crop (no facecam, a full-screen camera, or detection failed without a preset), `stacked` when it fell back to the channel preset or used an estimated facecam box (a preset chosen because the detected face is inside it counts as a detected facecam, so null). A `done` `screenshare` export likewise (#260): `fit` when it was rendered without a facecam, `screenshare` with the preset or an estimated box. A `stacked` export that shows the facecam for only part of the clip has its own `layout`, `stacked` (#313, `layout_note_kind` `facecam_part`). An automatic export whose job's layout or caption style fell back (§ 6.1a, #268) has its own `layout` here. Null otherwise, including while queued or running. Optional: older servers omit it. |
| `crop` | `Rect` \| null | As requested (#259) |
| `facecam_crop` | `Rect` \| null | As requested (#259) |
| `caption_style` | str \| null | As requested (#259); a reused render returns the style it was made with (§ 6.6) |
| `caption_options` | `CaptionOptions` \| null | As requested, normalized (§ 6.6a, #302); a reused render returns the options it was made with |
| `layout_note` | str \| null | One short sentence for the user saying why, set exactly when `effective_layout` is, e.g. `"No facecam found in this clip, so it's framed on the middle of the picture."`, `"The streamer's camera fills the screen in this clip, so it's framed on them."`, `"The camera fills the screen in this clip, so it follows the people in it."`, `"The facecam is shown while it's on screen; the rest of the clip is framed on the streamer's camera or the gameplay."` or `"Facecam position estimated from the streamer's face, since the webcam has no clear border."`, or for an automatic export whose job's layout fell back, `"The layout this analysis asked for isn't available on this server now, so this clip uses the default layout."`. Display text; don't parse it: `layout_note_kind` says what it's about. Optional, like `effective_layout`. Both are saved with the render and survive a restart. |
| `layout_note_kind` | str \| null | What `layout_note` is about (#313), set exactly when it is and the note has a kind; open enum: `no_facecam` (the clip shows no facecam: none was found, it was on screen only for moments, or only the streamer's camera and the gameplay are; `effective_layout` `center_crop`, or `fit` for `screenshare`), `full_camera` (the camera fills the frame, so the clip is framed on the streamer or follows the people in it; `center_crop`, or `fit` for `screenshare`), `facecam_part` (the facecam is shown while it's on screen and the rest of the clip is framed on the camera or the gameplay; `stacked`), `detection_failed` (detection raised; the preset or a center crop). `null` for other notes: a channel preset, an estimated facecam box, a job option that fell back. A clip that shows the facecam throughout, remembered or not, has no note. Clients that know a kind can word it themselves (e.g. one line for several clips); others show `layout_note`. Optional: older servers omit it. |
| `parts` | list<`FramedPart`> \| null | How a `done` `stacked` export without a `facecam_crop` was framed (#301, #313): its parts in order, covering `[start_s, end_s)` (one part when it's framed one way throughout). `null` for other layouts, a `facecam_crop`, `AUTOCLIPPER_EXPORT_FACECAM_REGION`, a channel preset with detection off, detection that raised, and while queued or running. Optional: older servers omit it. |
| `facecam_remembered` | `vod` \| `channel` \| null | When `parts` is set: `vod` when the facecam shown is the one remembered from this VOD's other clips, `channel` when it's the channel's from its other VODs, each confirmed in this clip; `null` when the clip found it itself, or showed none. Optional: older servers omit it. |
| `created_at` | timestamp | |
| `started_at` | timestamp \| null | |
| `updated_at` | timestamp | |
| `finished_at` | timestamp \| null | |

`FramedPart` (#313): `start_s` and `end_s` (float, VOD seconds; a part ends where the next starts) and `kind` (open enum): `facecam` (the facecam stacked over the gameplay), `full_camera` (a 9:16 crop centered on the streamer, whose camera fills the frame) or `gameplay` (a 9:16 crop centered on the action). Parts last at least 4 s. A clip has at most 6, or up to 12 when the streamer's camera cuts or moves too far for one crop.

A part also says what it shows of the source frame, exactly as the render cuts it, as regions like `Framing.facecam` (§ 6.7):

| Field | Type | Notes |
|---|---|---|
| `crop` | region \| null | The whole 9:16 picture, or the gameplay pane of a `facecam` part |
| `facecam_crop` | region \| null | The facecam pane of a `facecam` part; `null` for the others |
| `facecam_fraction` | float \| null | The facecam pane's share of the output's height; set iff `facecam_crop` is |

All three are `null` in a clip that follows people (its crop is `Framing.crop_path`), for an export with a `crop` of its own (the request says it), when the frame couldn't be measured, and for an export made before they were added. Optional: older servers omit them.

### 6.3 Export stages and failures

| # | `stage` | Work |
|---|---|---|
| 1 | `obtaining_media` | Open the job's `video_path` file, or download the needed segment (§ 5) |
| 2 | `transcribing` | Speech-to-text for captions; skipped when `captions` is false |
| 3 | `rendering` | Cut, reframe, burn in captions and encode |

`stage_count` is 3 whether or not captions are on. In pipeline mode `stage_fraction` of `rendering` is the share of the clip FFmpeg has encoded, updated twice a second; it's `null` while the clip waits for its turn to encode.

| Failure `code` | When |
|---|---|
| `media_unavailable` | Media couldn't be obtained after the export started; `details.reason` is a `MediaUnavailableReason`. For `fetch_failed` the message is "The video for this clip couldn't be fetched. Try again later."; the candidate's export stays `available` (§ 5), so posting the export again retries |
| `captioning_failed` | Captions were requested but transcription failed. The server never silently delivers an uncaptioned file; the user can retry with captions off. |
| `insufficient_disk_space` | The drive holding the export folder hasn't room for the estimated clip (duration × 12 Mbit/s, plus a 256 MiB margin), checked before rendering (and again if a media segment download needs room). `message` gives the needed and free space in GB; nothing is rendered. |
| `render_failed` | FFmpeg failed to cut, reframe or encode |
| `interrupted` | The server stopped mid-export (§ 9.3) |
| `internal_error` | A bug |

### 6.4 Download

`GET /api/v1/exports/{export_id}/file` returns `200` with `Content-Type: video/mp4` and `Content-Disposition: attachment` (sanitized filename `<channel>_<YYYY-MM-DD>_<moment>_<hh-mm-ss>.mp4`, deduplicated with `_2`, `_3`, ... on collision within a job). Resolve `download_url` against the API origin (§ 1); a plain link works cross-origin because the header forces a download. Errors: `404 export_not_found`, `409 export_not_done`, `404 export_file_missing` (the file is no longer on disk, e.g. the user cleaned the output folder; export again). The ID of an export another one replaced (§ 6.1, #313) downloads the replacement. Where files are stored on disk is up to the server, but each export gets its own file keyed by `export_id`, never by `candidate_id` (which repeats across results and trims). The server never deletes export files on its own in v1.

### 6.5 Examples

```http
POST /api/v1/exports
Content-Type: application/json

{
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "candidate_id": "c001",
  "start_s": 115.5,
  "end_s": 150.0,
  "layout": "center_crop",
  "captions": true
}
```

`201 Created`, `Location: /api/v1/exports/exp_5a6b7c8d9e0f4a1b`:

```json
{
  "export_id": "exp_5a6b7c8d9e0f4a1b",
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "candidate_id": "c001",
  "video_id": "9000000001",
  "start_s": 115.5,
  "end_s": 150.0,
  "layout": "center_crop",
  "captions": true,
  "state": "queued",
  "progress": null,
  "error": null,
  "download_url": null,
  "filename": null,
  "effective_layout": null,
  "layout_note": null,
  "created_at": "2026-10-19T15:05:00Z",
  "started_at": null,
  "updated_at": "2026-10-19T15:05:00Z",
  "finished_at": null,
  "crop": null,
  "facecam_crop": null,
  "caption_style": null
}
```

While running, `"state": "running"` and, for example, `"progress": { "stage": "transcribing", "stage_index": 2, "stage_count": 3, "stage_fraction": null, "message": "Generating captions" }`. When done:

```json
{
  "export_id": "exp_5a6b7c8d9e0f4a1b",
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "candidate_id": "c001",
  "video_id": "9000000001",
  "start_s": 115.5,
  "end_s": 150.0,
  "layout": "center_crop",
  "captions": true,
  "state": "done",
  "progress": null,
  "error": null,
  "download_url": "/api/v1/exports/exp_5a6b7c8d9e0f4a1b/file",
  "filename": "user_001_2026-10-12_Loud-audio-laughing-chat_00-01-55.mp4",
  "effective_layout": null,
  "layout_note": null,
  "created_at": "2026-10-19T15:05:00Z",
  "started_at": "2026-10-19T15:05:01Z",
  "updated_at": "2026-10-19T15:05:48Z",
  "finished_at": "2026-10-19T15:05:48Z",
  "crop": null,
  "facecam_crop": null,
  "caption_style": null
}
```

A `done` `stacked` export whose clip shows the remembered facecam and then the streamer's camera full screen (#313; the other fields as above):

```json
{
  "layout": "stacked",
  "state": "done",
  "effective_layout": "stacked",
  "layout_note": "The facecam is shown while it's on screen; the rest of the clip is framed on the streamer's camera or the gameplay.",
  "layout_note_kind": "facecam_part",
  "parts": [
    { "start_s": 115.5, "end_s": 136.2, "kind": "facecam" },
    { "start_s": 136.2, "end_s": 150.0, "kind": "full_camera" }
  ],
  "facecam_remembered": "vod"
}
```

A failed export has `"state": "failed"`, `"download_url": null` and an `error` such as:

```jsonc
// Export.error
{ "code": "captioning_failed", "message": "Captions couldn't be generated for this clip. Try again, or export without captions.", "details": null }
{ "code": "media_unavailable", "message": "The video for this clip couldn't be fetched. Try again later.", "details": { "reason": "fetch_failed" } }
{ "code": "render_failed", "message": "The clip couldn't be rendered. Try again, or pick another layout.", "details": null }
{ "code": "interrupted", "message": "The server stopped while this export was running. Export the clip again.", "details": null }
```

The download responds with:

```http
HTTP/1.1 200 OK
Content-Type: video/mp4
Content-Disposition: attachment; filename="user_001_2026-10-12_Loud-audio-laughing-chat_00-01-55.mp4"
```

HTTP errors for exports:

```jsonc
// 422 from POST /api/v1/exports with start_s 100.0 and end_s 200.0
{ "error": { "code": "invalid_export_bounds", "message": "Clips can be at most 90 seconds long. Shorten the selection and try again.", "details": { "min_start_s": 0.0, "max_end_s": 360.0, "max_duration_s": 90.0 } } }

// 409 from POST /api/v1/exports for a candidate of VOD 9000000007
{ "error": { "code": "media_unavailable", "message": "Export isn't available: Twitch doesn't offer this VOD's video for download. If you have the video file, analyze the VOD again with it.", "details": { "reason": "source_unavailable" } } }

// 409 from GET /api/v1/exports/exp_5a6b7c8d9e0f4a1b/file while it's running
{ "error": { "code": "export_not_done", "message": "This export hasn't finished yet.", "details": { "state": "running" } } }

// 404 from GET /api/v1/exports/exp_5a6b7c8d9e0f4a1b/file after the file was removed from disk
{ "error": { "code": "export_file_missing", "message": "This exported file is no longer on disk. Export the clip again.", "details": null } }
```

### 6.6 Caption styles

`caption_style` (on exports, highlights videos, job options and profiles, #259) is an open enum of looks for burned-in captions:

| Value | Look |
|---|---|
| `classic` | Today's captions: the default, used for `null` |
| `bold` | Large uppercase words with a heavy outline; the word being spoken in yellow |
| `karaoke` | Each word lights up as it's spoken |
| `boxed` | White text on a rounded dark box |
| `minimal` | Smaller text, lower on the frame, with a light shadow |

Each style has its own height above the frame's bottom on every layout but `screenshare`, whose enlarged facecam fills the lower part of the frame: there every style is centered on the seam between the frame on top and the facecam below (#260).

`Health.caption_styles` (§ 9.5) lists the styles a server renders, and a request with any other style is `422 invalid_request` (`details.fields: ["caption_style"]`), like a layout the server doesn't list. Both runners list and render all five (#261; [overview § 4.6](overview.md#46-export) gives each look's sizes and colours). A style only matters when captions are on. The reuse check (§ 6.1, § 7.1) ignores it when `captions` is false and otherwise counts `null` as `classic`, so a captioned render saved before #261 (which has no style) is reused for a `classic` or `null` request and never for another style. A new render echoes the style as sent. A reused render (`200`) returns the style it was made with, not the request's: a `classic` request can get back `null`, and an uncaptioned request for `minimal` can get back an uncaptioned render's `bold`. So clients compare styles treating `null` as `classic`, and ignore the style when `captions` is false. Clients show unknown styles by name and hide styles the server doesn't list.

### 6.6a Caption options

`caption_options` (#302; on exports, highlights videos, job options and profiles) changes a caption style's look. Each field is optional in a request; a field left out or `null` keeps the style's own value:

| Field | Type | Meaning |
|---|---|---|
| `text_color` | `#RRGGBB` \| null | The text (in `karaoke`, the words not spoken yet) |
| `stroke_color` | `#RRGGBB` \| null | The outline around the text (`minimal`'s soft halo; `boxed`, which has no outline of its own, gets a thin one around its text) |
| `highlight_color` | `#RRGGBB` \| null | The lit word, in every style: `bold`'s word being spoken and `karaoke`'s words already spoken; `classic`, `boxed` and `minimal` light the word being spoken in it when it's set |
| `placement` | `top` \| `center` \| null | Where captions sit on the frame, the same for every style; `null` keeps the style's own height (and `screenshare`'s seam, § 6.6). `bottom` is still accepted and read as `null` (#353, below). Wins over `placement_y` when both are set |
| `placement_y` | float \| null | The vertical centre of the caption block as a share of the frame's height from the top, `0` (top) to `1` (bottom), kept inside the frame; `null` (or absent, from an older server) keeps the style's own height (on the highlights video, near the bottom, § 7.1). Used only when `placement` is `null`. A number outside `0`–`1` is `422 invalid_request` |

What each option does in each style (the renderer's sizes, transparency and how a placed caption keeps clear of a split layout's seam) is in [overview § 4.6](overview.md#46-export) and `autoclipper.export.captions` (#305). On a clip framed part by part (§ 6.2 `parts`), a placed caption stays in one place for the whole clip, clear of the seam of its facecam parts (#313). `placement_y` is kept as picked: unlike `placement` it doesn't move clear of a seam. Colours are `#` and six hex digits, any case; the server stores and echoes them upper-case. A value that isn't one, a `placement` not listed, a `placement_y` outside `0`–`1`, or an unknown field is `422 invalid_request` with `details.fields` naming it, e.g. `["caption_options.text_color"]` (`["profiles.3.caption_options.placement"]` in a profile). An object whose fields are all `null` (`{}` included) changes nothing: it is the same request as `null` and is stored and echoed as `null`. `placement` is a closed enum; `placement_y` is a number.

**`bottom` was dropped (#353).** It stood captions 460 px above the frame's bottom, where four of the five styles already sit, so it looked like `null`. A request, a saved profile or a saved job with `"placement": "bottom"` is still accepted and read as `null` (the style's own height): it's echoed as `null`, or as `"placement": null` beside colours. That's a different place only for `minimal` (90 px lower) and on `screenshare` (the seam). So a download never looks unlike its preview, an export or highlights video rendered with `bottom` before #353 is never reused (§ 6.1, § 7.1): a request for the same look renders again. It's still listed and downloadable.

Like the style, the options matter only when captions are on: reuse (§ 6.1, § 7.1) compares them, after normalizing, only when `captions` is true, so a captioned render made with other colours renders again and an uncaptioned one is reused whatever options are sent. A reused render returns the options it was made with. Job options and profiles store them like the style (§ 3.1, § 9.10), and a job's automatic renders take them (§ 6.1a).

`Health.caption_options` (§ 9.5) says whether this server's renders apply them: `true` in both runners, which render them in clip exports (#313) and highlights videos (#305). Every server accepts, validates, stores, echoes and compares them. A server that omits the field doesn't render them, so clients can say a clip's look isn't rendered there.

### 6.7 Framing

`GET /api/v1/jobs/{job_id}/candidates/{candidate_id}/framing` (#259) returns `200` `Framing` with `Cache-Control: no-store`: the candidate's source frame and where the facecam sits in it, so the editor can start its crop boxes there. The optional `start_s` and `end_s` (floats, VOD time; each defaults to the candidate's own) ask how that trim is framed instead: the editor sends them once a trim has settled. Errors: `404 job_not_found`/`candidate_not_found`, `409 job_not_done`, `404 result_file_missing`, `422 invalid_export_bounds` for a trim that can't be exported (§ 6.1), `422 invalid_request` for a value that isn't a finite number or another query parameter.

| Field | Type | Notes |
|---|---|---|
| `status` | `ready` \| `preparing` \| `unavailable` | `preparing`: the server is still looking (e.g. getting the video); poll again (§ 9.1). `unavailable`: there's no framing; the editor falls back to its own guess (a bottom-left box). |
| `source_width` | int \| null | Width of the VOD's source frame in pixels; non-null iff `ready` |
| `source_height` | int \| null | Height in pixels; non-null iff `ready` |
| `facecam` | region \| null | The facecam's region in the source frame: `x`, `y`, `w`, `h` in 0–1 like a `Rect` (§ 6.1), but the server clamps a detected box into the frame and doesn't apply the request minimum, so it may be smaller than 0.05 or touch an edge. A client starting a crop box from it widens it to its own minimum. In a candidate framed part by part (`parts`), the box of its first `facecam` part (each part's box is grown to hold the faces seen in it, #301). `null` when there's none (a full-screen camera, no webcam, or one on screen only for moments: no part shows it) or the status isn't `ready`. |
| `facecam_source` | str \| null | Open enum: `detected` (found in this moment), `estimated` (from the streamer's face, the webcam has no clear border), `preset` (the channel's `stacked_layout` preset), `configured` (`AUTOCLIPPER_EXPORT_FACECAM_REGION`); `null` iff `facecam` is |
| `face` | region \| null | Where the streamer's face is in the source frame, when the facecam came with one (a detected or estimated webcam, or a preset picked because the estimate's face is inside it). A `stacked` or `screenshare` export without a `facecam_crop` trims the facecam region to its pane's shape around the face instead of around the region's centre (`_crop_to_aspect` in `export/reframe.py`), so the editor previews that pane the same way. A region like `facecam`, clamped into the frame. `null` without a facecam, for `configured` and plain `preset` facecams, and while not `ready`. Optional: older servers omit it. |
| `default_layout` | str | The layout that suits this moment: `stacked` with a facecam, else `center_crop`. The editor starts on the clip's automatic layout instead (§ 6.1a, #268), so an untouched export reuses the automatic render. |
| `stacked_facecam_fraction` | float | Share of the 1920 px output height the facecam pane gets in a `stacked` export with crop overrides (§ 6.1), between 0 and 1; always present. 0.35 today (a 672 px facecam over 1248 px of gameplay). |
| `message` | str \| null | Why it's `unavailable`, safe to show; `null` otherwise |
| `parts` | list<`FramedPart`> \| null | How a `stacked` export of the candidate (or of the trim asked for) is framed, part by part, in VOD seconds (§ 6.2, #313). `null` when the facecam is `configured`, when detection raised, and while not `ready`. A client previews `stacked` by showing the part at the playhead with its `crop` and `facecam_crop` (the first part before the clip, the last after it), until the user moves a box, which frames the whole clip one way; when a part has no `crop` it lays out `facecam` instead. A trim can change the parts, so ask again for a trim once it has settled. Optional: older servers omit it. |
| `facecam_remembered` | `vod` \| `channel` \| null | Whether that facecam is the one remembered from the VOD's other clips or the channel's other VODs (§ 6.2, #313). Optional: older servers omit it. |
| `crop_path` | list<`CropPathPoint`> \| null | Where the 9:16 crop of that `stacked` export is over the clip when it's one of people talking to a camera (§ 6.1), in order; the first point is the clip's start. One point when the crop stands still. `null` for every other clip and while not `ready`. A client draws `stacked` as this moving crop, without a facecam pane, until the user sets a box. Optional: older servers omit it. |

`CropPathPoint`: `at_s` (float, VOD seconds), `x` (the crop's middle, 0–1 of the frame's width) and `ease_s` (float). The crop starts moving to `x` at `at_s` and is there `ease_s` later, along `p²(3 − 2p)` for `p` from 0 to 1; `0` is a jump on that frame.

**Pipeline mode** (#260) frames the video an export of the candidate cuts: the job's own file, or the candidate's downloaded segment (§ 5; a framing request starts that download if a media request hasn't yet). The facecam is the one a `stacked` export without a `facecam_crop` would use (§ 6.1): `AUTOCLIPPER_EXPORT_FACECAM_REGION` (`configured`), else the webcam detected over the candidate's own interval (`detected`, or `estimated` for a webcam without a clear border), else the channel's preset (`preset`, also when the estimate's face is inside it), and none for a full-screen camera. A candidate whose untrimmed `stacked` export (no `crop` or `facecam_crop`) has finished, and would still be reused (the same detector, planner, configured region and channel preset), is framed from that render's saved framing (#356): the facecam box, face, `parts` and `facecam_source` it showed, with only the frame's size read from the video, so the answer is `ready` on the first request once the video is at hand, with no detection. Otherwise it's the framing a render makes (#313): detection uses the facecam the server remembers for the VOD and the channel, with the same keys as renders, and the candidate is split into the parts a render shows (`parts`), so the editor and the render agree. A framing request only reads the memory: it adds no sighting and runs no VOD-wide search, so asking never changes how clips are framed; a render that later gets the same detection from the cache saves the sighting then. Measuring the frame and looking for the facecam run on the server's background worker, so the answer is `preparing` until both are done; the result is kept, and detection shares the exports' facecam cache, so an export of the untrimmed candidate doesn't look again. `autoclipper serve` keeps that cache on disk too, in `<artifacts dir>/cache/facecam` like `autoclipper export` (#356), so after a restart framings and the reuse checks of finished renders (§ 6.1) read what the last run found instead of detecting every clip again. If detection fails, the answer uses the preset (or no facecam) and the next request looks again. `unavailable` when the job's file is missing or isn't a readable video, or the segment can't be downloaded; `message` says which. An unreadable file is reported once, like a failed preview (§ 5): the next request looks at the file again, so one replaced with a readable video is framed. A detected box reaching past the frame's edge with less than 16 source pixels of it inside the frame on a side counts as no detection, as it does in a render. `facecam` is built with `FrameRegion.clamped` (`autoclipper.schemas`), so a detected box past an edge is clamped, never a failed response. The mock reports a detected bottom-left facecam (§ 11).

```json
{
  "status": "ready",
  "source_width": 1920,
  "source_height": 1080,
  "facecam": { "x": 0.02, "y": 0.64, "w": 0.25, "h": 0.32 },
  "facecam_source": "detected",
  "face": { "x": 0.09, "y": 0.67, "w": 0.11, "h": 0.16 },
  "default_layout": "stacked",
  "stacked_facecam_fraction": 0.35,
  "message": null,
  "parts": [
    {
      "start_s": 118.0,
      "end_s": 148.0,
      "kind": "facecam",
      "crop": { "x": 0.275, "y": 0.0, "w": 0.4865, "h": 1.0 },
      "facecam_crop": { "x": 0.02, "y": 0.64, "w": 0.25, "h": 0.2759 },
      "facecam_fraction": 0.35
    }
  ],
  "facecam_remembered": null,
  "crop_path": null
}
```

### 6.8 Clip timeline

`GET /api/v1/jobs/{job_id}/candidates/{candidate_id}/timeline?start_s=&end_s=` (#259) returns `200` `ClipTimeline` with `Cache-Control: no-store`: the lanes under the clip editor's trim handles. `start_s` and `end_s` are optional floats, VOD time; without them the span is the candidate's own interval plus 30 s on each side, inside the VOD. The span must satisfy `0 ≤ start_s < end_s ≤ vod.duration_s` and be at most 600 s, else `422 invalid_timeline_bounds` (`details`: `duration_s`, `max_span_s`); a value that isn't a finite number (`nan` and `inf` included), or another query parameter, is `422 invalid_request`. Other errors as for § 6.7. The editor asks for the span its trim handles may cover (`export.min_start_s` to `export.max_end_s`), but the server serves at most 180 s of it, around the clip (the served span, below), so the editor is built for a span of at most 180 s and needn't ask for more.

**The served span (#269).** The response covers the part of that span the trim handles can reach, at most 180 s (twice the longest export): the server cuts the span to the candidate's export bounds (§ 5, while export is `available`), then, if it's still longer than 180 s, to the 180 s centred on the middle of the candidate's interval, or the 180 s at the end of the span nearest it when the span doesn't reach that far. A span that doesn't overlap the export bounds at all is `422 invalid_timeline_bounds` with `min_start_s` and `max_end_s` added to `details`. The response's `start_s` and `end_s` say which span it covers, so clients lay the lanes out from them, not from the request. The span can change between polls of the same request, because the export bounds can: while a candidate's segment is still downloading they're its planned span, and once it's ready they're the segment actually downloaded (its start rounded to whole seconds, its end probed from the file). So the editor lays the lanes out again from every response, and a `preparing` filmstrip's `frame_times_s` hold only for the span of the response they came in. Both mocks apply the same rule.

| Field | Type | Notes |
|---|---|---|
| `status` | `ready` \| `unavailable` | `unavailable`: no timeline data on this server; every lane below is empty |
| `message` | str \| null | Why it's `unavailable`; `null` otherwise |
| `start_s`, `end_s` | float | The span served: as requested or defaulted, cut as above |
| `step_s` | float | Seconds per waveform and chat point: the finest of 0.1, 0.25, 0.5 or 1 s that keeps the span at most 1000 points. Point `i` covers `[start_s + i·step_s, start_s + (i+1)·step_s)`; there are `ceil((end_s − start_s) / step_s)` points. |
| `waveform` | list<float> \| null | Audio peak per point, 0–1 (loudest in the span is not necessarily 1); `null` without audio |
| `chat` | list<float \| null> \| null | Chat messages per second per point; `null` without a chat replay, a `null` entry where nothing was measured |
| `filmstrip` | `Filmstrip` | Frame thumbnails across the span |

`Filmstrip`:

| Field | Type | Notes |
|---|---|---|
| `status` | `ready` \| `preparing` \| `unavailable` | `preparing`: the sprite is being built in the background, or the preview video it's made from is still being fetched or prepared (§ 5); poll again (§ 9.1). `unavailable`: there's no video, or building the sprite failed. |
| `url` | str \| null | Root-relative URL (§ 1) of one horizontal JPEG sprite (`image/jpeg` from the media route, § 5.1); non-null iff `ready`. Tile `k` is at `x = k · tile_width`. |
| `frame_count` | int | Tiles in the sprite: one per ~4 s of the span, 2–30. `0` when `unavailable`. |
| `frame_times_s` | list<float> | VOD time each tile shows, in order, one per equal slice of the span. While `preparing` they're the middles of the slices, so placeholders can be laid out; once `ready`, the time of the frame each tile holds: a video keyframe near the middle when the video has one in every slice (which is quicker to read) and they decode on their own, otherwise the first frame at or after the middle. That frame is inside its slice, except after a gap in the video or past its end, where it's the next frame after the gap or the last frame shown. `[]` when `unavailable`. |
| `tile_width`, `tile_height` | int \| null | One tile's size in pixels: 90 px high, as wide as the video's display aspect (160×90 for 16:9). While `preparing` the width assumes 16:9; once `ready` it's the sprite's own. `null` when `unavailable`. |
| `reason` | str \| null | Why it's `unavailable`: a `MediaUnavailableReason` (§ 5), the preview's own when there's no preview video, or `fetch_failed` when the sprite couldn't be built. `null` otherwise. Added in #269; older servers omit it. |
| `message` | str \| null | Explanation for the user; non-null when `unavailable` (the preview's message when there's no preview video). Added in #269; older servers omit it. |

**Pipeline mode (#269).** The waveform is read from the VOD's normalized 16 kHz WAV (`data/interim/audio/<video_id>.wav`): each point's peak sample, divided by the span's 99th-percentile point peak (at least −30 dBFS, so near-silence stays near 0) and capped at 1. The chat lane counts the messages of the pseudonymized chat table (`data/interim/chat/<video_id>.parquet`) in a 2 s window centred on each point (or the point itself, when longer), per second; a point inside a suspect gap of the replay (a long silence between busy chat that means the download lost messages, `autoclipper.ingest.chat_coverage`) is `null`. Without the WAV the waveform is `null`, and without the chat table the chat lane is; a file that can't be read leaves its lane out the same way. Both lanes come with every response, whatever the filmstrip's status. The filmstrip is built from the candidate's preview media (§ 5: the playable copy of the job's own file, or the downloaded segment around the candidate): a timeline request starts fetching or preparing that media exactly as a media request does, and the filmstrip is `preparing` until it's ready and `unavailable` with the preview's `reason` when there's none. The sprite is then built with FFmpeg on the background fetch worker (§ 9.3), never in the request, and cached on disk per media file, span, tile count and size; a sprite that failed is reported once, and the next request tries again. The mock makes the lanes up and builds a real sprite from its sample video (§ 11).

```json
{
  "status": "ready",
  "message": null,
  "start_s": 88.0,
  "end_s": 178.0,
  "step_s": 0.1,
  "waveform": [0.42, 0.38, 0.51, "…900 values"],
  "chat": [2.1, 1.84, null, "…900 values"],
  "filmstrip": {
    "status": "ready",
    "url": "/api/v1/media/med_4d2c9e1b7a3f5e60",
    "frame_count": 23,
    "frame_times_s": [89.957, 93.87, 97.783, "…23 values"],
    "tile_width": 160,
    "tile_height": 90,
    "reason": null,
    "message": null
  }
}
```

(The `"…"` strings stand for the rest of each list; real bodies have numbers only.)

### 6.9 Clip captions

`GET /api/v1/jobs/{job_id}/candidates/{candidate_id}/captions` returns `200` `ClipCaptions` with `Cache-Control: no-store`: the caption lines burned into the candidate's newest finished export that has captions, so the clip editor can draw the clip's own words over its preview, in sync with playback and in the chosen style, instead of a sample. Read-only; errors as for § 6.7.

The server picks the candidate's done, captioned, current (not superseded) export with its file on disk that finished last. **A captioned render saves the lines it burns in (#349)**: text, start and end of each line and its timed words, in clip time, written atomically beside the file as `<artifacts dir>/exports/<export_id>.captions.json` and keyed on the finished file's size and modification time. They're saved before the export reads as `done`, and the answer is exactly those lines, so the editor's words and timing match the clip and nothing is transcribed. The file goes when its render's file does (replaced, or the job deleted with its exports).

An export rendered before #349 (or whose saved lines can't be read) has none, so the first request for it falls back to transcribing the finished file's audio with the server's caption transcriber (faster-whisper, the clip's own audio, so the words its captions were made from) and groups the words into lines exactly as the renderer does; that takes a few seconds. Those lines are cached under `<artifacts dir>/cache/captions/<export_id>.json`, keyed the same way, and later requests read the cache. Two requests for one export at once transcribe it once.

Without such an export, the answer is `preparing` while a current captioned export of the candidate is `queued` or `running`, and `none` otherwise, also when the fallback can't read or transcribe the audio (never an error). For both the editor shows a sample caption labelled as one; on `preparing` it asks again every few seconds (`POLL_INTERVAL_MS`) until the answer is `ready` or `none`, so captions appear when the clip's render finishes, without a reload. A finished export wins over one still rendering: the answer is the finished one's lines.

| Field | Type | Notes |
|---|---|---|
| `status` | `ready` \| `preparing` \| `none` | `preparing` (#349): no finished captioned export yet, but one is queued or rendering, so ask again. `none`: neither, or its words couldn't be read. For both every field below is null or empty |
| `export_id` | str \| null | The export the words come from |
| `start_s`, `end_s` | float \| null | The export's interval, VOD time |
| `lines` | list<`CaptionLine`> | Each line on screen, in order: `text`, `start_s`, `end_s` (VOD time) and `words` (`text`, `start_s`, `end_s`, VOD time), the timed words the line was grouped from. An export without speech has none. |

The editor asks once it has the result, again when an export it started finishes, and every few seconds while the answer is `preparing`. The browser mock answers `preparing` while a captioned export of the candidate is queued or rendering and `none` otherwise (its renders have no speech).

```json
{
  "status": "ready",
  "export_id": "exp_69baac90588babd0",
  "start_s": 180.0,
  "end_s": 225.0,
  "lines": [
    {
      "text": "no way that happened",
      "start_s": 192.78,
      "end_s": 194.06,
      "words": [
        { "text": "no", "start_s": 192.78, "end_s": 192.9 },
        { "text": "way", "start_s": 192.9, "end_s": 193.2 },
        { "text": "that", "start_s": 193.2, "end_s": 193.42 },
        { "text": "happened", "start_s": 193.42, "end_s": 194.06 }
      ]
    }
  ]
}
```

## 7. Highlights video

The second product output, for someone who wants to watch the best of a stream: the chosen moments joined into one 16:9 video ([PRD § Export](../product/prd.md#export)). It's rendered when a job asks for one (`outputs.highlights`, rendered automatically once the analysis finishes, § 6.1a, #268) or from the "Make highlights video" button on the results screen (#72), which opens on the job's automatic video when there is one. The renderer is #71; the mock backend serves the same endpoints (#28, § 11).

### 7.1 Create a highlights video

`POST /api/v1/highlights` with a `CreateHighlightsRequest`:

| Field | Type | Notes |
|---|---|---|
| `job_id` | str | A `done` job |
| `segments` | list<`HighlightsSegment`> \| null | Default `null`. The moments to include, 1–20 items (`[]` is `422 invalid_request`). `null` means the top `count` candidates by rank, each with its own `start_s` and `end_s`. |
| `count` | int \| null | Default `null` (the job's clips), 1–20 when an integer. Used only when `segments` is `null`: `null` means the job's resolved clip count (its latest `options.clip_count`, else `result.clip_count`, else 10 for older results), capped by the 20-segment and 15-minute limits; if the result has fewer candidates, all of them are used. |
| `order` | `chronological` \| `rank` \| `custom` | Default `chronological` (stream order); `rank` puts the best first; `custom` keeps `segments` in the order sent |
| `captions` | bool | Default `false`. Burn in speech-to-text captions. |
| `caption_style` | str \| null | Default `null` (classic, #259). One of `Health.caption_styles` (§ 6.6), else `422 invalid_request`. Used only when `captions` is true. |
| `caption_options` | `CaptionOptions` \| null | Default `null` (the style's own look, #302). Colours and placement of the captions (§ 6.6a). Used only when `captions` is true. |

`HighlightsSegment`:

| Field | Type | Notes |
|---|---|---|
| `candidate_id` | str | A candidate in the job's result |
| `start_s` | float | Trimmed start, source time |
| `end_s` | float | Trimmed end (exclusive) |

The results screen sends `segments` explicitly: the ticked moments (all of the job's clips by default) with their current trims. `null` is the shortcut for "top `count` as generated".

**Order.** `chronological` sorts segments by `start_s`, then `end_s`, then the candidate's `rank`. `rank` sorts them by the candidate's `rank`, then `start_s`. `custom` keeps them in the order `segments` was sent. Segments may overlap or repeat a candidate (candidates can overlap, § 4.5); each is rendered as given.

**Output.** One MP4, H.264/AAC, 1920×1080 (16:9). Original framing: no 9:16 crop; a source that isn't 16:9 is scaled to fit and letterboxed. Each segment covers exactly `[start_s, end_s)` of the source, like an export (§ 6.1): no chat-lag shift, no padding. Consecutive segments are joined with a 0.5 s fade through black (the last 0.25 s of one segment fades out, the first 0.25 s of the next fades in, picture and sound together), so fades add no time and the video's duration is the sum of the segment durations. With `captions`, unplaced captions are burned in near the bottom of the frame (the block centred 90 % down, unlike the vertical clips' higher margin), or where `caption_options.placement` or `caption_options.placement_y` puts them (§ 6.6a).

**Bounds.** Every segment must satisfy its candidate's export bounds: `export.min_start_s ≤ start_s < end_s ≤ export.max_end_s` and `end_s - start_s ≤ export.max_duration_s` (§ 5). The total duration must not exceed a server-configured maximum, default 900 s (15 minutes). A violation, or `segments: null` on a result with no candidates, is `422 invalid_highlights_bounds`. Its `details` name the first offending segment (0-based index into the resolved, ordered list; `null` when the total or an empty result is the problem) and the limits.

**Responses.** `201 Created` with the new `HighlightsVideo` (`queued`) and `Location: /api/v1/highlights/{highlights_id}`. If one with the same `job_id`, resolved `segments` (the same moments in the same order with the same trims), `order`, `captions`, `caption_style` (counted only when `captions` is true, with `null` the same as `classic`) and `caption_options` (counted only when `captions` is true, § 6.6a) is `queued` or `running`, or `done` with its file still on disk, it comes back with `200 OK` instead (no `Location`), so pressing "Make highlights video" again renders nothing new and a `null` request and its explicit equivalent deduplicate (#230). A captioned render made before the near-bottom default height, with neither `placement` nor `placement_y` set, isn't reused: posting again renders a new one with the new height; one with an explicit `placement` is still reused. A `failed` highlights video, or a `done` one whose file was removed, is never reused: posting again renders a new one, which replaces the one whose file was removed (as in § 6.1). Checks run in this order and the first failure is returned: the body's shape and types (`422 invalid_request`, including a bad `caption_options` value), the job (`404 job_not_found`, then `409 job_not_done`), each segment's candidate (`404 candidate_not_found`), export availability for those candidates (`409 media_unavailable`), `caption_style` (`422 invalid_request`), then the bounds (`422 invalid_highlights_bounds`).

### 7.2 The `HighlightsVideo` resource

| Field | Type | Notes |
|---|---|---|
| `highlights_id` | str | Server-generated, opaque, random, never reused (§ 1) |
| `job_id` | str | |
| `video_id` | str | |
| `segments` | list<`HighlightsSegment`> | Resolved: explicit segments as sent, or the top `count` (or the job's clips when `count` is `null`) candidates' own bounds; in the order they appear in the video |
| `order` | `chronological` \| `rank` \| `custom` | As requested |
| `captions` | bool | As requested |
| `caption_style` | str \| null | As requested (#259); a reused render returns the style it was made with (§ 6.6) |
| `caption_options` | `CaptionOptions` \| null | As requested, normalized (§ 6.6a, #302); a reused render returns the options it was made with |
| `state` | `queued` \| `running` \| `done` \| `failed` | Same lifecycle as jobs (§ 3.3) |
| `progress` | `Progress` \| null | Highlights stages (§ 7.3); same rules as § 3.4 |
| `error` | `ApiError` \| null | Non-null iff `failed` |
| `download_url` | str \| null | Root-relative URL (§ 1) of the file endpoint. Non-null iff `done`. |
| `filename` | str \| null | Sanitized human download filename (`<channel>_<YYYY-MM-DD>_highlights.mp4`, deduplicated per job). Non-null iff `done`. |
| `duration_s` | float \| null | Duration of the finished file. Non-null iff `done`. |
| `created_at` | timestamp | |
| `started_at` | timestamp \| null | |
| `updated_at` | timestamp | |
| `finished_at` | timestamp \| null | |

### 7.3 Stages and failures

| # | `stage` | Work |
|---|---|---|
| 1 | `obtaining_media` | Open the job's `video_path` file, or download the needed segments (§ 5) |
| 2 | `transcribing` | Speech-to-text for captions; skipped when `captions` is false |
| 3 | `rendering` | Cut, scale, burn in captions, join with fades and encode |

`stage_count` is 3 whether or not captions are on. With captions, each segment is transcribed and then cut, so both happen during `transcribing` and only the join is left for `rendering`. In pipeline mode `stage_fraction` is the share of the segments cut so far, by their length, in the stage where they are cut (`rendering` without captions). Failure codes are the export ones (§ 6.3): `media_unavailable`, `captioning_failed`, `insufficient_disk_space`, `render_failed` (FFmpeg failed to cut, scale, join or encode), `interrupted` and `internal_error`. Highlights share the export workers and their queue (§ 9.3).

### 7.4 Download

`GET /api/v1/highlights/{highlights_id}/file` returns `200` with `Content-Type: video/mp4` and `Content-Disposition: attachment` (sanitized filename `<channel>_<YYYY-MM-DD>_highlights.mp4`, deduplicated on collision within a job). Errors: `404 highlights_not_found`, `409 highlights_not_done`, `404 highlights_file_missing` (the file is no longer on disk; make the video again). Each highlights video gets its own file keyed by `highlights_id`, and the server never deletes it on its own in v1.

### 7.5 Examples

```http
POST /api/v1/highlights
Content-Type: application/json

{
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "segments": [
    { "candidate_id": "c001", "start_s": 115.5, "end_s": 150.0 },
    { "candidate_id": "c002", "start_s": 251.5, "end_s": 276.5 },
    { "candidate_id": "c003", "start_s": 40.0, "end_s": 62.0 }
  ],
  "order": "chronological",
  "captions": false
}
```

`201 Created`, `Location: /api/v1/highlights/hl_2c3d4e5f6a7b4c8d`. When done:

```json
{
  "highlights_id": "hl_2c3d4e5f6a7b4c8d",
  "job_id": "job_3f9c2b7a1d4e4c8b",
  "video_id": "9000000001",
  "segments": [
    { "candidate_id": "c003", "start_s": 40.0, "end_s": 62.0 },
    { "candidate_id": "c001", "start_s": 115.5, "end_s": 150.0 },
    { "candidate_id": "c002", "start_s": 251.5, "end_s": 276.5 }
  ],
  "order": "chronological",
  "captions": false,
  "state": "done",
  "progress": null,
  "error": null,
  "download_url": "/api/v1/highlights/hl_2c3d4e5f6a7b4c8d/file",
  "filename": "user_001_2026-10-12_highlights.mp4",
  "duration_s": 81.5,
  "created_at": "2026-10-19T15:20:00Z",
  "started_at": "2026-10-19T15:20:01Z",
  "updated_at": "2026-10-19T15:21:10Z",
  "finished_at": "2026-10-19T15:21:10Z",
  "caption_style": null
}
```

HTTP errors for highlights:

```jsonc
// 422 from POST /api/v1/highlights where the second segment (after ordering) is 120 s long
{ "error": { "code": "invalid_highlights_bounds", "message": "Each moment can be at most 90 seconds long. Shorten it and try again.", "details": { "segment_index": 1, "max_duration_s": 90.0, "max_total_duration_s": 900.0 } } }

// 409 from GET /api/v1/highlights/hl_2c3d4e5f6a7b4c8d/file while it's running
{ "error": { "code": "highlights_not_done", "message": "This highlights video hasn't finished yet.", "details": { "state": "running" } } }
```

### 7.6 ZIP downloads

A job's finished renders download as one ZIP per kind: `clips` (vertical exports) or `highlights` (highlights videos). The client first asks what the ZIP would contain, shows what's left out, then follows `download_url` with a plain link.

`GET /api/v1/jobs/{job_id}/archives/{kind}` returns `200` `ArchiveStatus` (`Cache-Control: no-store`):

| Field | Type | Notes |
|---|---|---|
| `kind` | `"clips"` \| `"highlights"` | As requested |
| `ready_count` | int | Finished files the ZIP would contain |
| `omitted` | list of `ArchiveOmission` | Requested renders left out, in the ZIP's order |
| `filename` | str | The ZIP's download name: `<channel>_<YYYY-MM-DD>_clips.zip` or `<channel>_<YYYY-MM-DD>_highlights.zip` |
| `download_url` | str \| null | `null` when `ready_count` is 0 |

`ArchiveOmission` is `{ "render_id", "candidate_id" (null for highlights), "rank" (null for highlights or a candidate no longer in the result), "reason" }`, with `reason` one of `queued`, `running`, `failed` or `file_missing` (`done`, but the MP4 is no longer on disk).

Which renders count: for `clips`, each candidate's **newest finished** export (the one the results screen shows; the newest one when none has finished), so an earlier trim of the same moment is neither included nor listed, a clip being rendered again stays in the ZIP with its finished file until then, and an export another one replaced (§ 6.1, #313) is never in it; members are in rank order. For `highlights`, every highlights video requested for the job, oldest first.

`GET /api/v1/jobs/{job_id}/archives/{kind}/file` returns `200` `application/zip` with `Content-Disposition: attachment` (`filename` above) and `Cache-Control: no-store`. The server takes a fresh snapshot, so a render that finished since the status call is included. Each MP4 is stored uncompressed (`ZIP_STORED`) under its own download name (§ 6.4, § 7.4) and streamed in bounded chunks: no archive is built in memory or on disk, and there is no `Content-Length`. Members carry ZIP64 records only when a file needs them. If the client disconnects, the server stops at once and closes the file it was reading, so the job's MP4s can be deleted right away. When anything is left out, including a file removed while the ZIP is streaming, the ZIP ends with `missing.txt` listing each omission, e.g. `Clip 3 (exp_…): render failed`. Errors: `404 job_not_found`, `409 archive_empty` (nothing finished), `422 invalid_request` (unknown `kind`).

## 8. Errors

Every non-2xx response has the same body, `ErrorResponse`, except `Range` errors on the file routes (§ 5.1). `Job.error`, `Export.error` and `HighlightsVideo.error` use the same inner `ApiError`.

```json
{
  "error": {
    "code": "internal_error",
    "message": "Something went wrong on the server. Try again.",
    "details": null
  }
}
```

| Field | Type | Notes |
|---|---|---|
| `code` | str (open enum) | Stable and machine-readable |
| `message` | str | Safe to display |
| `details` | object \| null | Extras for specific codes (below). Never needed to display the error. |

FastAPI's default `{"detail": …}` bodies for validation errors, unknown routes and unhandled exceptions must be replaced by this envelope (#28).

| HTTP | `code` | Returned by | `details` |
|---|---|---|---|
| 401 | `desktop_session_required` | Any `/api/v1` request without valid credentials when desktop session authentication is enabled (§ 9.4) | `null` |
| `403` | `origin_not_allowed` | `POST /tools/setup`, `POST /uploads` (browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS`) | `null` |
| 404 | `not_found` | Unknown path | `null` |
| 421 | `host_not_allowed` | Any request whose `Host` header isn't one of `serve --allowed-hosts` (desktop app, § 9.4) | `null` |
| 404 | `job_not_found` | `/jobs/{job_id}…` (including ZIP downloads), `POST /exports`, `POST /highlights` | `null` |
| 404 | `result_file_missing` | `/jobs/{job_id}/result`, media, `POST /exports`, `POST /highlights` (saved result JSON removed from disk) | `null` |
| 404 | `candidate_not_found` | Media, framing and timeline endpoints, `POST /exports`, `POST /highlights` | `null` |
| 404 | `export_not_found` | `/exports/{export_id}…` | `null` |
| 404 | `export_file_missing` | Export file | `null` |
| 404 | `highlights_not_found` | `/highlights/{highlights_id}…` | `null` |
| 404 | `highlights_file_missing` | Highlights file | `null` |
| 404 | `media_not_found` | `/media/{media_id}` | `null` |
| 404 | `channel_not_found` | `GET /channels/vods` | `null` |
| 404 | `vod_unavailable` | `GET /vods/lookup` (Twitch has no viewable video with this ID; the same meaning as the job failure, § 3.5) | `null` |
| 403 | `origin_not_allowed` | `POST /tools/setup`, `PUT /settings`, `PUT /settings/twitch`, `PUT /profiles`, `PUT /ai-helper`, `POST /ai-helper/test`, `POST /jobs/{job_id}/reanalyze` from a browser origin outside `AUTOCLIPPER_CORS_ORIGINS` | `null` |
| 405 | `method_not_allowed` | Known path, wrong method | `null` |
| 409 | `job_not_done` | Result, media, framing, timeline, `POST /exports`, `POST /highlights` | `{ "state": "<job state>" }` |
| 409 | `job_in_progress` | `DELETE /jobs/{job_id}` (a job of its Library row is `queued` or `running`, or one of their renders is `running`, § 3.8) | `null` |
| 409 | `export_not_done` | Export file | `{ "state": "<export state>" }` |
| 409 | `highlights_not_done` | Highlights file | `{ "state": "<highlights state>" }` |
| 409 | `archive_empty` | ZIP download file (§ 7.6): no requested render has a finished file | `null` |
| 409 | `media_unavailable` | `POST /exports`, `POST /highlights` | `{ "reason": "<MediaUnavailableReason>" }` |
| 409 | `twitch_keys_in_environment` | `PUT /settings/twitch` (§ 9.12): a key is set in the server's environment, which would override the saved one | `null` |
| 422 | `invalid_request` | Any body or query: malformed JSON, missing or unknown field, wrong type, invalid or unavailable enum value | `{ "fields": ["<field>", …] }` |
| 422 | `invalid_channel` | `GET /channels/vods` | `null` |
| 422 | `invalid_vod_link` | `POST /jobs`, `GET /vods/lookup`, `GET /vods/{video_id}/frames` | `null` |
| 422 | `vod_unsupported` | `GET /vods/lookup` (a highlight or upload, not a past broadcast, as the job failure (§ 3.5); or a VOD that is still being recorded) | `null`, or `{ "reason": "live" }` for a VOD still being recorded |
| 422 | `invalid_range` | `POST /jobs` (§ 3.1) | `{ "min_range_s": 60.0 }` |
| 422 | `invalid_profiles` | `PUT /profiles` (§ 9.10) | `{ "reason": "duplicate_profile_id" \| "builtin_mismatch" \| "builtin_profile_missing" \| "unknown_default_profile" }` |
| 422 | `invalid_timeline_bounds` | `GET …/timeline` (§ 6.8) | `{ "duration_s": …, "max_span_s": 600.0 }` |
| 422 | `invalid_video_path` | `POST /jobs` | `null` |
| 422 | `invalid_video_upload` | `POST /uploads`, `POST /jobs` | `null` |
| 422 | `invalid_api_key` | `PUT /ai-helper`, `POST /ai-helper/test` (§ 9.11): not 8–512 printable characters without spaces. The message never repeats the key. | `null` |
| 422 | `ai_helper_key_missing` | `PUT /ai-helper` turning it on with no key given or saved (§ 9.11) | `null` |
| 422 | `invalid_output_folder` | `PUT /settings` (§ 9.9) | `{ "reason": "not_absolute" \| "not_a_directory" \| "not_creatable" \| "not_writable" }` |
| 422 | `twitch_keys_rejected` | `PUT /settings/twitch` (§ 9.12) | `{ "reason": "format" \| "rejected" }` |
| 422 | `invalid_export_bounds` | `POST /exports` | `{ "min_start_s": …, "max_end_s": …, "max_duration_s": … }` |
| 422 | `invalid_highlights_bounds` | `POST /highlights` | `{ "segment_index": <int or null>, "max_duration_s": …, "max_total_duration_s": … }` |
| 500 | `delete_failed` | `DELETE /jobs/{job_id}` (one or more files couldn't be removed from disk; record kept for retry) | `null` |
| 500 | `upload_failed` | `POST /uploads` (disk I/O failure saving upload) | `null` |
| 500 | `twitch_keys_not_saved` | `PUT /settings/twitch` (Twitch accepted the keys, but the settings file couldn't be written) | `null` |
| 500 | `internal_error` | Any | `null` |
| 502 | `twitch_auth_failed` | `GET /channels/vods`, `GET /vods/lookup` | `null` |
| 502 | `upstream_unavailable` | `GET /channels/vods`, `GET /vods/lookup`, `PUT /settings/twitch` (Twitch server, network or response error, or YouTube couldn't be read) | `null` |
| 503 | `twitch_credentials_missing` | `GET /channels/vods`, `GET /vods/lookup` | `{ "missing": ["TWITCH_CLIENT_ID", …] }` |
| 503 | `upstream_unavailable` | `GET /channels/vods`, `GET /vods/lookup` (Twitch rate limit exhausted) | `null` |

Job failure codes (§ 3.5, including `video_mismatch`), export failure codes (§ 6.3) and highlights failure codes (§ 7.3) are reported inside `Job.error`, `Export.error` or `HighlightsVideo.error` of a `200` status response, because fetching the status itself succeeded. Two codes are also HTTP errors and mean the same in both places: `media_unavailable` (`409` when `POST /exports` or `POST /highlights` can't start; a render failure when media is lost after it started) and `internal_error` (`500` for a request; a job, export or highlights failure for background work). Examples for each HTTP code are in § 3.6, § 6.5 and § 7.5; the rest are:

```jsonc
// 404, unknown path
{ "error": { "code": "not_found", "message": "There's nothing at this address.", "details": null } }

// 404 from the media endpoint, POST /api/v1/exports or POST /api/v1/highlights with an unknown candidate_id
{ "error": { "code": "candidate_not_found", "message": "This moment isn't part of the analysis.", "details": null } }

// 404 from GET /api/v1/exports/exp_0000000000000000
{ "error": { "code": "export_not_found", "message": "This export no longer exists. The server may have restarted; export the clip again.", "details": null } }

// 404 from GET /api/v1/highlights/hl_0000000000000000
{ "error": { "code": "highlights_not_found", "message": "This highlights video no longer exists. The server may have restarted; make it again.", "details": null } }

// 404 from GET /api/v1/highlights/hl_2c3d4e5f6a7b4c8d/file after the file was removed from disk
{ "error": { "code": "highlights_file_missing", "message": "This highlights video is no longer on disk. Make it again.", "details": null } }

// 404 from GET /api/v1/media/med_0000000000000000
{ "error": { "code": "media_not_found", "message": "This video is no longer available. Reload the moment to get a new link.", "details": null } }

// 405, e.g. DELETE /api/v1/health
{ "error": { "code": "method_not_allowed", "message": "This action isn't supported.", "details": null } }

// 422 from POST /api/v1/exports with "captions": "yes"
{ "error": { "code": "invalid_request", "message": "The request is invalid: captions must be true or false.", "details": { "fields": ["captions"] } } }
```

## 9. Operational behavior

### 9.1 Polling

- Poll `GET /jobs/{job_id}`, `GET /exports/{export_id}` and `GET /highlights/{highlights_id}` every 2 s while `queued` or `running`, and stop at `done` or `failed`. Then fetch the result (jobs) or offer the download (exports and highlights).
- The Library polls `POST /jobs/status` every 2 s with the IDs of loaded jobs that have a queued or running analysis or render. It updates those rows in place and reloads the loaded range if a tracked job disappears, leaves the current filter or is replaced as the Library row. If this reload fails, the loaded list stays visible and polling retries using the backoff below. Polling stops when the loaded list is idle.
- The sidebar polls `GET /jobs/active-counts` every 4 s with active jobs or 10 s when idle. It pauses when hidden and refreshes when jobs change in the app.
- Poll the media endpoint every 2 s while `preview.status` is `preparing`, the framing endpoint while its `status` is `preparing`, and the timeline endpoint while `filmstrip.status` is `preparing` (§ 6.7, § 6.8). The clip editor asks these three again sooner at first, after 0.5 s and then 1 s, before settling on every 2 s (#356): that work usually takes a second or two.
- In a hidden browser tab the web app polls these endpoints at most every 10 s, and polls again as soon as the tab is shown (#241). A network-error backoff (next point) is not cut short when the tab is shown: the retry runs when the backoff itself is over (#254).
- On network errors, back off (e.g. 2, 4, 8 s, capped at 10 s). A page with nothing loaded yet (the results page) says so after the first failure ("Couldn't load the results" with "Try again") and keeps retrying behind the message, so it recovers on its own when the server comes back. Background polls of a page already on screen (the Library's progress, a clip's render) say so after about a minute of failures, with "Try again".
- Status responses send `Cache-Control: no-store`.
- Keeping `job_id` in the page URL lets a reload resume polling.
- No WebSockets or server-sent events in v1: polling a local server every 2 s is cheap and easy to mock.

### 9.2 Duplicates

- `POST /jobs` for a `video_id`, `video_path`, `upload_id`, range and `clip_length` that already have a `done` job with its result, or a `queued` or `running` one, returns the newest such job (`200`, § 3.1); a different `clip_count` still reuses it and updates its latest choice. Failed jobs are retried. Both re-analysis routes reuse a matching running or queued job and create a new one after the active job finishes (§ 3.1, § 3.9).
- A finished job's automatic exports and highlights video (§ 6.1a) are the same requests the results page and highlights dialog send by default, so opening them returns those renders.
- `POST /exports` with the same request fields (§ 6.1) as an export that's `queued`, `running` or `done` with its file on disk returns it (`200`, § 6.1), unless the region its layout resolves from changed. Failed exports are retried.
- `POST /highlights` with the same `job_id`, resolved `segments`, `order`, `captions`, `caption_style` and `caption_options` as a highlights video that's `queued` or `running`, or `done` with its file on disk, returns it (`200`, § 7.1).
- `GET` requests are safe and idempotent. There's no `Idempotency-Key` header: matching on content is enough for one local user.

### 9.3 Worker, concurrency and restarts

- Long work runs on in-process background workers, never in the request handler ([overview § 4.7](overview.md#47-interfaces)).
- Up to `AUTOCLIPPER_ANALYSIS_WORKERS` analysis jobs run at once (1–4, default 2; #262). A free worker takes the oldest queued job whose VOD no other worker is analyzing. So jobs for different VODs run side by side, while two jobs for the same VOD (different video sources, § 3.1) run one after the other because they share the VOD's ingest files; a job for another VOD queued behind the waiting one goes ahead of it. With `1`, jobs run first in, first out. Others wait in `queued`.
- Analyses running at once share the data directory. Every file is the VOD's own except the tables shared across VODs (`catalog.parquet`, `processed/vods.parquet`, `processed/broadcasters.parquet`), which are read and rewritten under one process-wide lock. On Windows a read or rewrite of one that another process (an antivirus scanner, the search indexer) has open for a moment is retried for up to 0.75 s (#246). Running `autoclipper ingest` or `autoclipper analyze` in another process on the same data directory at the same time isn't supported.
- Up to `AUTOCLIPPER_RENDER_WORKERS` renders run at once (2 from 4 CPUs, else 1; #243); exports and highlights videos share the render queue, and each free worker takes its next item. On a CPU of up to 31 threads one of them encodes at a time while the others fetch, frame or caption theirs, so two `running` renders finish one after the other. Others wait in `queued`: exports and highlights videos a user asked for first in, first out, then the automatic exports and highlights videos of finished jobs (§ 6.1a), also first in, first out.
- There is no cancel endpoint in v1; a later cancel endpoint that fails a job with a new `cancelled` code would be a minor change (§ 10). Finished jobs can be listed via `GET /api/v1/jobs` (§ 3.7) and removed via `DELETE /api/v1/jobs/{job_id}` (§ 3.8).
- Job, export and highlights records are persisted in a SQLite index (`<artifacts_dir>/library.db` for `pipeline` jobs and `<artifacts_dir>/library-mock.db` for `mock` jobs, WAL mode) and each finished job's `AnalysisResult` is written atomically to `<artifacts_dir>/analysis/<job_id>.json`. On restart, past `done` and `failed` jobs, results, exports, highlights and downloads keep working without mixing mock and pipeline media sources.
- A render's download name is assigned when the render finishes and stored with the render. Older renders receive a name on first access. If their analysis JSON is unavailable, the server uses the saved channel or VOD ID, the job submission date and, for a clip, its saved start time.
- Any job, export or highlights render that was `queued` or `running` when the server stopped is marked `failed` with `code: "interrupted"` and a retryable message on the next startup; it is never left `running`.
- Temporary preview media IDs (`med_*`) remain session-scoped in memory: after a restart, calling `GET /api/v1/jobs/{job_id}/candidates/{candidate_id}/media` issues a fresh preview URL.
- Clip timeline sprites (§ 6.8) are built on the same background fetch worker as preview media, one at a time, and kept under `<artifacts_dir>/media/filmstrips/` (the newest 400, about 50 KB each). Their media IDs are session-scoped too: after a restart the timeline request finds the sprite on disk and issues a fresh URL without building it again, when the preview is the video file itself (a downloaded Twitch segment, or a job's own H.264/AAC MP4). A preview that had to be remuxed or transcoded is made again into a new file each session, so its sprites are built again too, and the old ones are removed with the oldest.
- If the database file is corrupt or truncated, startup quarantines it aside and starts fresh without crashing. If a saved result JSON or rendered MP4 was removed from disk, the job still loads and lists cleanly (`result_available: false` or `file_available: false`), and fetching the missing file returns `404 result_file_missing`, `export_file_missing` or `highlights_file_missing`.

### 9.4 CORS and local setup

- In the standard local development setup, the API allows cross-origin requests from a configured list of origins, by default the local Next.js dev server (`http://localhost:3000` and `http://127.0.0.1:3000`): methods `GET`, `POST`, `PUT` and `DELETE`, request header `Content-Type`, no credentials. It exposes the `Location` and `Content-Disposition` headers. Ports in this doc are examples; #28 and #33 set the real ones.
- The frontend reads the API origin (scheme, host and port, no path) from an environment variable (#33) and resolves every returned URL against it (§ 1). A Next.js rewrite of `/api/v1/*` to the API is an acceptable alternative: the API origin is then the app's own origin, and returned URLs still work because they're root-relative.
- **Host check (#70).** `autoclipper serve --allowed-hosts 127.0.0.1:47301,localhost:47301` returns `421 host_not_allowed` for other Host values before CORS or routing. Without the option the server answers any `Host`. `--instance-id <marker>` adds a public `X-AutoClipper-Instance` header to every response for launcher readiness checks.
- **Desktop authentication (#364).** The launcher gives each backend start a fresh random `AUTOCLIPPER_DESKTOP_SESSION_TOKEN` in the child process environment. The token enables authentication on loopback and protects every `/api/v1` route, including health and file downloads. Requests can use `Authorization: Bearer <token>` or the launcher-issued browser session cookie. A missing or invalid credential yields `401 desktop_session_required` with `WWW-Authenticate: Bearer`. The launcher checks a signed challenge response on that 401 to identify its backend while keeping the token out of the readiness request.
- The launcher opens a current-user-only HTML file that posts an expiring, single-use signed ticket to `POST /desktop-session`. A valid ticket yields a host-only HttpOnly, SameSite=Strict session cookie scoped to `/api/v1`, followed by a redirect to the launcher's web origin. The cookie also works for video ranges, filmstrips and direct MP4 and ZIP downloads. The app's video poster capture uses credentialed CORS for media on the configured desktop API origin. A new backend start invalidates cookies from the prior run. AutoClipper's own window keeps the cookie in memory too and puts it back when WebView2's network process, which holds it, crashed. Desktop CORS allows credentials from the configured web origin, and cookie-authenticated writes require that origin. Protected responses use `Cache-Control: no-store`. `/runtime-config.js` exposes the API origin, mode and a boolean that tells the client to send cookies.
- Cookie scope follows the host and path across ports. If the signed-in browser profile makes a same-site request to a matching `/api/v1` path on another `127.0.0.1` port, the service listening there can receive the cookie and reuse it during that backend launch. HttpOnly keeps the cookie out of page JavaScript. The app-mode window uses a dedicated browser profile. The fallback uses the default browser's profile, where normal browsing can also make same-site requests.
- With the token unset, `autoclipper serve` keeps the unauthenticated local development workflow and binds to `127.0.0.1` by default. See the [delivery defaults](../decisions/0011-data-sources-and-local-delivery.md) for hosted deployment.

### 9.5 Health

`GET /api/v1/health` returns `200`:

```json
{
  "status": "ok",
  "schema_version": "1.2",
  "job_runner": "mock",
  "captions_available": true,
  "caption_styles": ["classic", "bold", "karaoke", "boxed", "minimal"],
  "caption_options": true,
  "layouts": ["center_crop", "stacked", "fit", "screenshare"]
}
```

`job_runner` is `mock` (#28) or `pipeline` (#45), so the UI can show a "mock data" badge. Which runner is active is server configuration, not part of a job request; both produce the same shapes. `captions_available` reports whether the server can burn in speech-to-text captions (`faster-whisper` installed via `uv sync --extra captions` and FFmpeg built with the libass `subtitles` filter, or a configured transcriber), so clients can fall back to uncaptioned exports and disable caption toggles when captioning isn't available. `caption_styles` (#259, open enum) lists the caption styles the server renders (§ 6.6): all five, in both runners (#261). A server older than 1.2 omits it; treat that as `["classic"]`. `caption_options` (#302, bool) says whether the server's renders apply caption options (§ 6.6a): `true` in both runners, whose clip exports (#313) and highlights videos render them; a server that omits it doesn't. `layouts` (#259, open enum) lists the layouts the server renders (§ 6.1), the same as every available candidate's `export.layouts`: `center_crop`, `configured_region` when `AUTOCLIPPER_EXPORT_REGION` is set, `stacked`, `fit` and `screenshare` (the last two from #260 in pipeline mode). Job options and profiles must use one of them. A server older than 1.2 omits it; use a candidate's `export.layouts` then. `schema_version` `"1.2"` tells a client the server has the 1.2 endpoints (§ 10.1); an older backend reports `"1.1"`.

### 9.6 Preflight

`GET /api/v1/preflight` returns `200` with `Cache-Control: no-store` and a `PreflightReport` describing whether the local machine has the tools, optional extras and settings that AutoClipper needs. Checks make no network calls, load no ML models, and never include secret values or local file paths.

`PreflightReport`:

| Field | Type | Notes |
|---|---|---|
| `status` | `ok` \| `warn` \| `fail` | Worst status across `checks` (`fail` > `warn` > `ok`) |
| `checks` | list<`PreflightCheck`> | Individual checks in display order |

`PreflightCheck`:

| Field | Type | Notes |
|---|---|---|
| `name` | str (open enum) | Stable check identifier: `ffmpeg`, `twitch_downloader`, `deno` (a JavaScript runtime for YouTube links, #376: Deno 2.3+, or Node.js 22+ on `PATH`; `warn` when missing, as only YouTube links need it), `chat_hash_salt`, `captions`, `twitch_credentials` |
| `label` | str | Short human-readable label for display |
| `status` | `ok` \| `warn` \| `fail` | Readiness state for this check |
| `message` | str | Short English status sentence safe for the UI |
| `fix` | str \| null | Actionable fix (exact command or env var name) when `status` is `warn` or `fail`; `null` when `ok`. A server started with `serve --desktop` (the Windows app) gives app steps instead, such as "Add your Twitch keys in Settings > Twitch keys." (§ 9.12), and a plain one-line `message` for each item that isn't ready (tools set by hand through a path setting keep the developer text) |
| `source` | str \| null (open enum) | Which copy is in use for external tool checks: `config`, `managed`, `path`, `mixed`, or `null` when missing or not applicable (never a local file path) |

Example:

```json
{
  "status": "warn",
  "checks": [
    {
      "name": "ffmpeg",
      "label": "FFmpeg & FFprobe",
      "status": "ok",
      "message": "FFmpeg and FFprobe are available (managed tools folder).",
      "fix": null,
      "source": "managed"
    },
    {
      "name": "captions",
      "label": "Captions extra",
      "status": "warn",
      "message": "faster-whisper is not installed; exports and highlights work without captions, but burned-in captions are unavailable.",
      "fix": "Install the captions extra with: uv sync --extra captions",
      "source": null
    }
  ]
}
```

### 9.7 Channel VODs

`GET /api/v1/channels/vods?channel=<channel>&limit=<1..100>` lists a Twitch channel's past broadcasts or a YouTube channel's videos and finished live streams. For a Twitch channel it returns `200` with `Cache-Control: no-store` and a `ChannelVodsResponse` listing the channel's recent completed past broadcasts (`type=archive`, newest first; any in-progress live stream matching Helix `GET /streams?type=live` is excluded before applying `limit` and `truncated`). `limit` defaults to `20` and is capped at `100`; unknown query parameters, missing `channel`, non-integer `limit`, or `limit` outside `1..100` fail with `422 invalid_request`.

**Accepted `channel` inputs** (anything else is `422 invalid_channel`, case-insensitive after trimming whitespace, except YouTube channel IDs):

1. A **bare Twitch login**, without `@`: 1–25 ASCII letters, digits or underscores starting with a letter or digit, not all digits (bare numeric strings are VOD IDs).
2. A **Twitch channel URL**: optional `https://` or `http://` scheme, host `twitch.tv`, `www.twitch.tv` or `m.twitch.tv`, path `/<login>` optionally followed by `/videos`, `/home`, `/about`, `/schedule`, or `/clips` and an optional trailing `/`, query string or fragment. Reserved Twitch paths (`/videos/...`, `/directory`, `/search`, etc.) and clip links are rejected.
3. A **YouTube handle**, `@handle`. The `@` is what makes it YouTube's: a bare name is always a Twitch login. `@` before a reserved Twitch path (`@videos`, `@login`) is rejected; such a channel's full link works.
4. A **YouTube channel URL**: optional scheme, host `youtube.com`, `www.youtube.com` or `m.youtube.com`, path `/@handle`, `/channel/UC…`, `/c/<name>` or `/user/<name>`, optionally followed by a tab, query string or fragment.
5. A **YouTube channel's key**, `yt:<channel ID>`: `yt:` and `ChannelInfo.broadcaster_id`, the same value as the Library's `channel` filter (§ 3.7). Clients keep a YouTube channel by this key, so its handle never matches a Twitch login.

**A YouTube channel's list** needs no Twitch credentials. It comes from the first page of the channel's Videos and Live tabs (30 entries each; [data sources § 3a](../data/data-sources.md#3a-youtube-videos-yt-dlp-unofficial-376)), so it never holds more than 60 items whatever `limit` is. Half of `limit` goes to finished streams and half to videos, and one kind takes the places the other doesn't fill. Shorts, live streams in progress, upcoming and members-only videos are left out. The server keeps a channel's list for 3 minutes (`analyzed`, `last_job_id` and `active_job_id` are always current); a failure isn't kept.

`ChannelVodsResponse`:

| Field | Type | Notes |
|---|---|---|
| `channel` | `ChannelInfo` | Resolved Twitch or YouTube channel |
| `vods` | list<`ChannelVod`> | Completed archive VODs, or YouTube videos and finished streams, newest first; `[]` when the channel has none |
| `truncated` | bool | `true` if the channel may have more than the list holds |

`ChannelInfo`:

| Field | Type | Notes |
|---|---|---|
| `platform` | `twitch` \| `youtube` | Which site the channel is on. Older servers omit it (`twitch`). |
| `broadcaster_id` | str | Twitch user ID, or YouTube channel ID (`UC…`) |
| `login` | str | Lowercase login name; a YouTube channel's handle in lower case without `@` (its channel ID in lower case if it has none). Not unique across sites. |
| `display_name` | str | Public display name |
| `profile_image_url` | str \| null | Channel avatar URL when present |

`ChannelVod`:

| Field | Type | Notes |
|---|---|---|
| `video_id` | str | Twitch video ID, or `yt-<id>` |
| `title` | str | Broadcast or video title |
| `created_at` | timestamp \| null | Twitch's video creation time (UTC). For a YouTube video an estimate, or `null` when YouTube gives none. |
| `created_at_estimated` | bool | `true` when `created_at` is only as exact as YouTube's "3 weeks ago"; show it that way, not as a date. Older servers omit it (`false`). |
| `was_live` | bool | Whether it was a live stream; always `true` on Twitch. Older servers omit it (`true`). |
| `duration_s` | float | Broadcast duration in seconds |
| `thumbnail_url` | str \| null | Ready-to-display thumbnail URL (320×180 on Twitch), or `null` when unavailable |
| `url` | str | Canonical Twitch VOD URL (`https://www.twitch.tv/videos/<video_id>`) or YouTube link (`https://www.youtube.com/watch?v=<id>`) |
| `view_count` | int | View count reported by Twitch or YouTube (0 when YouTube hides it) |
| `analyzed` | bool | `true` if the VOD has a `done` job with its result on disk, or the pipeline's saved analysis of it exists (`artifacts/analysis/<video_id>.json`, also written by `autoclipper analyze`); deleting the VOD's last job removes that file (§ 3.8) |
| `last_job_id` | str \| null | The most recently finished job of this VOD that is `done` with its result on disk (any source or options; jobs from before a restart count), or `null`. A tile links to its results. It can be `null` while `analyzed` is `true` (a result written by the CLI). |
| `active_job_id` | str \| null | The newest `queued` or `running` job of this VOD (#259), so a tile can show its progress; `null` when none. Older servers omit it. |

The listed VODs are remembered like a lookup (§ 3.10), so jobs queued from the channel page show their title, channel, avatar and thumbnail in the Library while they wait.

Errors: `422 invalid_channel`, `422 invalid_request` (missing `channel`, unknown query parameter, or `limit` outside `1..100`), `404 channel_not_found`, `503 twitch_credentials_missing` (when `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` are unset in pipeline mode), `502 twitch_auth_failed` (Twitch rejected the app credentials), `503 upstream_unavailable` (rate limit exhausted), and `502 upstream_unavailable` (other Twitch or network errors). A YouTube channel gives only `404 channel_not_found` (no such channel, or it's gone) and `502 upstream_unavailable` (YouTube couldn't be reached or read, is limiting requests, or took over 25 seconds to answer).

Example:

```json
{
  "channel": {
    "platform": "twitch",
    "broadcaster_id": "9100000001",
    "login": "user_001",
    "display_name": "user_001",
    "profile_image_url": null
  },
  "vods": [
    {
      "video_id": "9000000003",
      "title": "Synthetic stream 3",
      "created_at": "2026-10-13T18:00:00Z",
      "created_at_estimated": false,
      "was_live": true,
      "duration_s": 300.0,
      "thumbnail_url": null,
      "url": "https://www.twitch.tv/videos/9000000003",
      "view_count": 2890,
      "analyzed": false,
      "last_job_id": null
    }
  ],
  "truncated": false
}
```

### 9.8 Managed tool setup

`POST /api/v1/tools/setup` starts a background installation of pinned, SHA-256-verified external tools (`ffmpeg`, `twitch_downloader` and/or `deno`, the JavaScript runtime yt-dlp needs for YouTube links, #376) into AutoClipper's per-user managed tools folder. Both `POST` and `GET /api/v1/tools/setup` return `Cache-Control: no-store` and never include local filesystem paths.

Request body for `POST /api/v1/tools/setup` (optional; an empty body or `{}` installs whichever of `ffmpeg`, `twitch_downloader` and `deno` are currently missing; `deno` counts as present when Node.js 22+ is on `PATH`, and isn't installed over an `AUTOCLIPPER_DENO_PATH` setting):

| Field | Type | Required | Notes |
|---|---|---|---|
| `tools` | list<`ffmpeg` \| `twitch_downloader` \| `deno`> \| null | no | Specific tool groups to install; `null` selects currently missing managed tools |
| `force` | bool | no (default `false`) | Re-download and reinstall even if pinned tools are already installed |

Responses:
- `202 Accepted` with `ToolSetupStatus` (`state: "running"`) when a new setup run starts.
- `200 OK` with `ToolSetupStatus` when a setup run is already in progress (idempotent) or no missing tools need installation.
- `403 Forbidden` (`origin_not_allowed`) when a browser `Origin` header is outside `AUTOCLIPPER_CORS_ORIGINS`.

`ToolSetupStatus`:

| Field | Type | Notes |
|---|---|---|
| `state` | `idle` \| `running` \| `done` \| `failed` | Overall setup status |
| `items` | list<`ToolSetupItem`> | Per-tool progress entries for the current or most recent run |
| `error` | `ApiError` \| null | Summary error when `state` is `failed`; `null` otherwise |
| `started_at` | UTC ISO-8601 \| null | When the current or most recent run started |
| `updated_at` | UTC ISO-8601 | Last status update time |
| `finished_at` | UTC ISO-8601 \| null | When the run completed or failed |

`ToolSetupItem`:

| Field | Type | Notes |
|---|---|---|
| `tool` | `ffmpeg` \| `twitch_downloader` \| `deno` | Tool group identifier |
| `label` | str | Human-readable label (`FFmpeg & FFprobe`, `TwitchDownloaderCLI`, `Deno`) |
| `stage` | str (open enum) | `queued`, `checking`, `downloading`, `verifying`, `extracting`, `done`, `skipped`, or `failed` |
| `message` | str | Path-free status message safe for the UI |
| `bytes_downloaded` | int \| null | Bytes downloaded so far when streaming |
| `bytes_total` | int \| null | Expected total archive bytes when known |
| `fraction` | float \| null | Progress in `[0, 1]` when known |
| `error` | `ApiError` \| null | Per-tool error when `stage` is `failed` |

When the managed tools folder's drive hasn't room for a tool's download and extracted binaries (twice the pinned archive size, 200 MB for an archive without a known size, plus a 256 MiB margin), the item and summary errors use code `insufficient_disk_space` with a message giving the needed and free space in GB; the check runs before anything is downloaded.

### 9.9 Settings and the output folder

The user can pick a folder on this computer where every finished render is also saved. Settings live in the server's library database (`autoclipper.api.store`, a `settings` table next to jobs and renders), so they survive restarts. The pipeline and mock runners use separate databases (§ 9.3), so each has its own settings.

`GET /api/v1/settings` returns `200` `AppSettings` (`Cache-Control: no-store`). `PUT /api/v1/settings` with `UpdateSettingsRequest` sets or clears the folder and returns the new `AppSettings`.

`UpdateSettingsRequest`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `output_folder` | str (≤ 4096 chars) \| null | yes | An absolute path (`~` is expanded). `null` or blank turns copying off |

The server validates the folder before saving: the path must be absolute, the folder must exist or be creatable (it's created, with parents), and a test file must be writable in it. Otherwise: `422 invalid_output_folder` with `details.reason` one of `not_absolute`, `not_a_directory`, `not_creatable`, `not_writable`; the message never contains the path (§ 1; the server logs it). A browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS` gets `403 origin_not_allowed`, as for tool setup (§ 9.8).

`AppSettings`:

| Field | Type | Notes |
|---|---|---|
| `output_folder` | str \| null | The saved absolute folder, as the user set it |
| `last_copy` | `OutputCopy` \| null | The most recent copy since the server started |

`OutputCopy`: `render_id`, `kind` (`export` \| `highlights`), `state` (`copied` \| `failed`), `filename` (the name the copy got in the folder, `null` if it failed), `message` (path-free reason when `failed`, else `null`), `finished_at`.

**Copying.** When an export or highlights video finishes (`done`), the server queues a copy of its MP4 into the folder set at that moment. One of a job's automatic clips that finishes before the job's settle pass (§ 6.1a) waits for the pass instead: once it's over, each clip that stands is copied into the folder set then, and a clip the pass renders again is copied when that render finishes (if it fails, the clip as it was is copied), so the folder gets each clip once, as it stands. Copies still waiting when the server stops are made when it starts again. A dedicated copy worker does the copying, so a large highlights video never delays the next render or a request. If the folder is cleared or changed before a queued copy starts, that copy is dropped. The copy keeps the download name (§ 6.4, § 7.4). It's written to a temporary `.autoclipper-*.part` file in the folder first and then linked or renamed into place, so a half-written MP4 never appears under its final name and an existing file is never replaced, except a clip's own earlier copy: a clip or highlights video that replaces an earlier render (§ 6.1, § 7.1) saves its copy over the copy of the render it replaces, keeping that file's name, when that copy was made into the same folder. If that file can't be replaced (on Windows, while a player has it open), the new copy gets a name of its own beside it. Any other name already in the folder (compared case-insensitively) gets `_2`, `_3`, ... A missing folder (for example an unplugged drive) is not recreated. When the server shuts down mid-copy, the copy stops and removes its `.part` file. A `.part` file left by a crash or power loss is deleted once it's an hour old, at the next server start or before the next copy into that folder. A failed copy never changes the render's state; it's logged and reported in `last_copy`. Renders that finished before a folder was set aren't copied, and deleting a job (§ 3.8) never touches the copies.

### 9.10 Profiles

Profiles (#259) are saved sets of job options (§ 3.1) the start and setup pages apply in one click. They live in the library database's `settings` table like the output folder (§ 9.9), so each runner has its own, and they survive restarts. Both runners implement them for real.

`GET /api/v1/profiles` returns `200` `ProfileSettings` (`Cache-Control: no-store`). `PUT /api/v1/profiles` with `UpdateProfilesRequest` replaces the whole list and returns the saved `ProfileSettings`. A browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS` gets `403 origin_not_allowed`, as for settings.

`ProfileSettings` (the request has the same two fields):

| Field | Type | Notes |
|---|---|---|
| `profiles` | list<`Profile`> | In display order; 1–8 profiles |
| `default_profile_id` | str | The profile the start page preselects; one of `profiles` |

`Profile`:

| Field | Type | Notes |
|---|---|---|
| `profile_id` | str | Matches `^[A-Za-z0-9_-]{1,64}$`; the client picks it for a new profile |
| `name` | str | Trimmed, then 1–40 characters |
| `builtin` | bool | `true` exactly for `clips`, `clips_highlights` and `highlights`. In a request it may be left out for a custom profile (default `false`). |
| `outputs` | `JobOutputs` | As in § 3.1; default `{ "clips": true, "highlights": false }` |
| `layout` | layout \| null | As in § 3.1: one of `Health.layouts` when saved |
| `caption_style` | caption style \| null | As in § 3.1: one of `Health.caption_styles` when saved |
| `captions` | bool \| null | As in § 3.1; `true` means "on when the server can caption" |
| `clip_length` | `auto` \| `short` \| `medium` \| `long` | As in § 3.1; default `auto` |
| `caption_options` | `CaptionOptions` \| null | As in § 3.1 and § 6.6a (#302); default `null`. A bad value is `422 invalid_request` naming it, e.g. `profiles.3.caption_options.text_color`. |

Profiles don't store a clip count: every analysis starts at Auto on the setup page, where the user can choose one for that job.

A fresh library has the three built-ins, with `clips` as the default; none has caption options:

| `profile_id` | `name` | `outputs` | `layout` | `caption_style` | `captions` | `clip_length` |
|---|---|---|---|---|---|---|
| `clips` | Clips | clips | `stacked` | `classic` | `true` | `auto` |
| `clips_highlights` | Clips + highlights | clips and highlights | `stacked` | `classic` | `true` | `auto` |
| `highlights` | Highlights | highlights | `stacked` | `classic` | `true` | `auto` |

**Rules.** The body's shape and types (unknown fields, a name that's blank or over 40 characters once trimmed, a bad ID or enum value, no profiles or more than 8) are `422 invalid_request`, and so is a `layout` or `caption_style` the server doesn't list (`details.fields` names it, e.g. `profiles.0.layout`), checked as for a job (§ 3.1). Then the list must keep every built-in (they can be edited, renamed included, but not deleted), mark exactly the built-ins `builtin`, have unique IDs, and name one of them as the default; otherwise `422 invalid_profiles` with `details.reason` one of `duplicate_profile_id`, `builtin_mismatch`, `builtin_profile_missing`, `unknown_default_profile`, and nothing is saved. Saved profiles that can't be read (a hand-edited database) are ignored and the built-ins come back. Saved profiles aren't checked against the server's lists again when read, so a profile saved before a layout went away still loads; the setup page shows the default layout for one the server no longer lists.

### 9.11 The AI helper (#385)

An optional helper, **off by default**, that uses a hosted model with the user's own API key to write a better one-line summary for each top clip and to nudge near-ties in the ranking. With it off, the server makes no call to any AI provider and results are unchanged. Both runners have the endpoints; only pipeline jobs run the helper (mock jobs return their fixed scenarios).

**Settings.** `GET /api/v1/ai-helper` returns `200` `AiHelperSettings` (`Cache-Control: no-store`). `PUT /api/v1/ai-helper` with `UpdateAiHelperRequest` saves and returns the new `AiHelperSettings`. They live in `ai-helper.json` next to the library database (the server's output folder; the downloaded app's data folder), readable only by its owner on POSIX, and are read again on restart; a missing or unreadable file means off with no key. The key is kept there only: never in the library database, results, exports, logs or any response. A browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS` gets `403 origin_not_allowed`, as for settings (§ 9.9).

`AiHelperSettings`:

| Field | Type | Notes |
|---|---|---|
| `enabled` | bool | Whether new analyses use it. `false` until the user turns it on. |
| `provider` | `deepseek` | The chosen provider |
| `key_saved` | bool | Whether a key is saved. The key itself is never returned. |
| `providers` | list<`AiProvider`> | What can be chosen: `provider`, `label` (`DeepSeek`) and `model_label` (`DeepSeek V4.1 Flash`) |

`UpdateAiHelperRequest`: `enabled` (bool, required), `provider` (`deepseek`, required) and `api_key` (str ≤ 1024, optional). Leaving `api_key` out (or `null`) keeps the saved key; a blank one removes it; anything else replaces it once trimmed, and must be 8–512 printable characters with no spaces (`422 invalid_api_key`, whose message never repeats the key). Turning it on with no key given or saved is `422 ai_helper_key_missing`, and nothing is saved.

**Key check.** `POST /api/v1/ai-helper/test` with `{ "provider": "deepseek", "api_key"?: str }` checks `api_key`, or the saved key when it's left out, by listing the provider's models (`GET https://api.deepseek.com/models`, which costs nothing), within 10 s. It saves nothing. `200` `AiKeyCheck`: `ok` (bool) and `message`, e.g. `"DeepSeek accepted the key."`, `"DeepSeek didn't accept the API key. Check it in Settings."`, `"The DeepSeek account for this key has no balance left."`, `"Couldn't reach DeepSeek. Check the internet connection."`, or `"Paste an API key first."` when there is no key. A refused key is an answer (`200`, `ok: false`), not an error.

**What it does in an analysis** (`autoclipper.models.ai_helper`). After the candidates are explained (and titles polished, if that is on), the clips the result shows (`clip_count`, § 3.1) are sent to DeepSeek's OpenAI-style `POST https://api.deepseek.com/chat/completions` (model `deepseek-flash`, thinking off, JSON output) in requests of 5, each within 20 s and all within 35 s; after a failed request the rest are skipped. The requests are filled up with the next moments in rank, at least one of them while the total stays within 20, so a clip that a nudge moves up into the ones shown has its summary too: 5 clips are 2 requests, 12 are 3, and 15 or more are 4. Per moment it sends a positional ID, the duration, the deterministic `title` and `reason`, up to 30 chat messages sent during it or up to 8 s after (at most 120 characters each and 1500 in all, links replaced by `[link]`, the channel's login and display name replaced by `[streamer]`; chat is already pseudonymized at parse time, so no usernames), and, when a transcript of the moment is already cached on this computer, up to 1200 characters of what was said. Never audio, video, file paths, the VOD's title or channel, chatter hashes, or the key anywhere but the `Authorization` header. Each reply item gives a `summary`, kept only when it is one plain line of at most 140 characters with no links or markup (`Candidate.ai_summary`), and a `nudge` from −1 to 1, applied as `ai_nudge` (§ 4.2) and re-ranked (§ 4.3). The outcome is recorded in `AnalysisResult.ai_helper` (§ 4.1). Any failure (timeout, refused key, no balance, rate limit, a reply that can't be read) keeps the deterministic result for those moments, and the results page says the usual reasons show and why.

### 9.12 Twitch keys

`PUT /api/v1/settings/twitch` (#355) lets the app's first-run screen and Settings add or change the Twitch app's keys without editing `.env` or restarting.

`SaveTwitchKeysRequest`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `client_id` | str (1–200 chars) | yes | The Twitch app's Client ID. Surrounding spaces are ignored |
| `client_secret` | str (1–200 chars) | yes | The Twitch app's Client Secret. Surrounding spaces are ignored |

The server first asks Twitch for an app access token with the keys (one request, one quick retry on a network or server error). Only when Twitch accepts them does it write `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` into the `.env` file the settings are read from (the working directory's; for the Windows app `%LOCALAPPDATA%\AutoClipper\.env`), keeping every other line, and use them from then on: VOD lookups, channel lists, new analyses and `GET /preflight` see the new keys at once. The answer is `200` with a fresh `PreflightReport` (§ 9.6, `Cache-Control: no-store`). The keys are never echoed, logged or put in an error.

Errors: `422 twitch_keys_rejected` (`details.reason` `format`: not only letters and digits, so Twitch wasn't asked; `rejected`: Twitch refused them), `502 upstream_unavailable` (Twitch couldn't be reached), `409 twitch_keys_in_environment` (the server's environment sets a key, which would win over `.env` on the next start), `500 twitch_keys_not_saved` (the file couldn't be written; the old keys stay in use), `422 invalid_request` (a field missing, blank or too long) and `403 origin_not_allowed` (a browser origin outside `AUTOCLIPPER_CORS_ORIGINS`, as in § 9.8). Nothing is saved on any error. Both runners do this for real; the browser mock pretends (keys containing `bad` are refused) and the sample refuses it.

### 9.13 Storage and cleanup

`GET /api/v1/storage` returns `200` `StorageUsage` (`Cache-Control: no-store`): AutoClipper's disk use by group, per-VOD downloaded source media and free space on the drive holding the artifacts folder (`free_bytes`, `null` if unreadable). Both runners implement it. The demo server (`--jobs mock`) reads the same real folders, so it shows their sizes but marks no group `deletable` and refuses every cleanup with `409 storage_read_only`; the browser mock returns empty usage and refuses cleanup with `409 settings_backend_required`, and the sample has no storage data.

`StorageGroup`:

| Field | Type | Notes |
|---|---|---|
| `id` | `source_media` \| `uploads` \| `renders` \| `working` \| `kept` \| `output_folder` | Fixed order as listed |
| `bytes` | int ≥ 0 | Current bytes in the group (regular files only; symlinks/junctions and unknown paths are ignored). For a deletable group these are the files its cleanup would delete, found by the same rule |
| `deletable` | bool | `true` only for `source_media`, `uploads`, `renders` and `working`, and never on the demo server; `kept` and `output_folder` are never cleaned |

`StorageVod` (one per video with downloaded source bytes, largest first):

| Field | Type | Notes |
|---|---|---|
| `video_id` | str | Twitch VOD ID or `yt-<id>` (decoded from the case-safe path key) |
| `title` | str \| null | Newest known job title for the video, if any |
| `channel` | str \| null | Newest known broadcaster display name or login, if any |
| `bytes` | int ≥ 0 | `data/raw/audio`, `data/raw/video` and `data/interim/audio` bytes for this video |
| `in_use` | bool | A queued/running job or render of this video, or a preview/framing fetch of its files, is active |

`StorageUsage`: `groups` (the six groups above, always all present), `vods` (list<`StorageVod`>), `free_bytes` (int ≥ 0 \| null) and `busy` (bool: any queued/running job, render, copy or media/framing fetch, including a finished render still waiting to be copied to the output folder).

`POST /api/v1/storage/cleanup` with `StorageCleanupRequest` returns `200` `StorageCleanupResult` (`Cache-Control: no-store`):

- Request fields: `target` (`source_media` \| `uploads` \| `renders` \| `working`, required) and `video_id` (str \| null, optional, default `null`; allowed only with `source_media` and must be a valid video ID).
- Result fields: `target`, `video_id`, `freed_bytes` (int ≥ 0), `deleted_files` (int ≥ 0), `failed_files` (int ≥ 0; files that couldn't be removed, e.g. open in another program) and `usage` (fresh `StorageUsage`).
- `source_media` deletes the files AutoClipper downloaded or converted under `data/raw/audio`, `data/raw/video` and `data/interim/audio` (the ones named after a video ID or in its folder) — all VODs, or only the `video_id`'s. A file with any other name there, and any job's own `video_path`, is the user's: it is neither counted nor deleted. Analysis results, `interim/chat`, processed tables, transcripts and uploads stay. Twitch previews/exports fetch deleted segments again on demand; a preview with a playable copy of its own keeps serving, and one that was the downloaded segment itself is fetched again; a YouTube video's `full.mp4` needs a re-analyze before exporting.
- `uploads` deletes the videos added to the app (§ 3.1a) with their sidecars: only files named after an upload directly in `artifacts/uploads` that finished uploading, and never one a job was also given by its path. The user's original files, results and finished clips stay. A job of a deleted upload answers previews and exports with `local_file_missing` (§ 5), and analyzing it again is `422 invalid_video_upload`. Adding the video again makes a new upload (§ 3.1a), which needs an analysis of its own; the earlier job's results and finished clips stay. If a video can't be removed, its sidecar stays, so it's still found after a restart. An unfinished upload or any other file there counts as `kept`.
- `renders` deletes all regular files under `artifacts/exports` and `artifacts/highlights` (renders, caption sidecars, CLI exports). Files inside the configured output folder are always excluded, even if that folder lies inside one of these directories. Library render records stay; a finished render whose file is gone answers `404 export_file_missing`/`highlights_file_missing`, for the render itself and for its file, until requested again, which renders a new one that replaces it (§ 6.1, § 7.1).
- `working` deletes regular files under `artifacts/media`, `artifacts/cache`, `artifacts/mock-media`, `data/interim/transcripts` and `data/raw/chat`; previews, filmstrips, transcripts and caches rebuild/download on demand. Remembered webcam positions (`artifacts/facecam`) are `kept`: nothing can rebuild the ones a person set. In-memory preview/filmstrip states are reset so they're rebuilt.
- Safety: only files are deleted (never directories themselves, though empty folders under cleaned roots are pruned); symlinks and junctions are never followed, including one a cleaned folder itself is reached through; unknown paths are neither counted nor removed. The output folder (and a group that lies inside it), `artifacts/analysis`, `artifacts/facecam`, `artifacts/library*.db*`, `artifacts/ai-helper.json`, `artifacts/models`, `artifacts/reports`, `artifacts/features`, `data/processed`, `data/splits`, `data/catalog.parquet`, `.env` and tools are never touched.
- Errors: `422 invalid_request` for a bad body/unknown target/`video_id` with another target or an invalid ID (`details.fields` names the field); `409 storage_in_use` with message `A job or clip render is still running. Wait for it to finish, then try again.` (global actions while `busy`, or `This video is being analyzed or rendered. Wait for it to finish, then try again.` for a `video_id` whose `in_use` is true; per-VOD cleanup of an idle video is allowed while another video runs); `409 storage_read_only` for any cleanup on the demo server; `403 origin_not_allowed` for a browser `Origin` outside `AUTOCLIPPER_CORS_ORIGINS`, as for settings (§ 9.8, § 9.9); `500 internal_error` otherwise. Failed per-file removals (a file open in another program is not waited for) return `200` with `failed_files` counted.

## 10. Versioning

- The path prefix `/api/v1` is the major version. `schema_version` (`"MAJOR.MINOR"`) appears in `AnalysisResult` (`"1.1"`, adding `title`, `reason`, and `signal_details` on `Candidate`; `"1.0"` files without those fields remain loadable; the optional `speech_features` and `title_source` fields, and the optional result counts `n_chat_messages` and `n_windows` (#188), and the optional timeline `activity` (#213), were added later as minor changes and are omitted when unset, so files without them load unchanged) and `Health` (`"1.2"`: `"1.1"` added `captions_available`, `"1.2"` the UI overhaul additions of § 10.1 and `caption_styles`). `AnalysisResult` stays `"1.1"`: its `signal_strength` (#259), `analysis_range` (#265), `display_score` and `grades` (#303), `window_scores` and `viewer_moments` (#354), and `display_score_is_model_rating` (#47) are optional and omitted when unset, like the other later fields. Because the Python `AnalysisResult` model validates with `extra="forbid"`, opening a newly written result JSON with an older Python server or CLI requires upgrading first (or exporting a downgraded copy with `AnalysisResult.without_walkthrough_fields()`, which strips `window_scores` and `viewer_moments`); the web client ignores unknown fields, and this version loads older files unchanged.
- **Minor change** (same path, `1.x`): a new endpoint, a new response field, an optional request field with a default, or a new value in an **open** enum. Clients must already ignore unknown fields and handle unknown open-enum values with a default branch.
- **Major change** (`/api/v2`): anything else, such as renaming or removing a field, changing a type, unit or meaning, adding a required request field, or adding a value to a **closed** enum.
- **Open enums:** error `code`, warning `code`, `progress.stage`, `MediaUnavailableReason` (also `Filmstrip.reason`), `PreviewMedia.kind`, `PreflightCheck.name`, `PreflightCheck.source`, `SignalDetail.kind`, `Candidate.title_source`, layouts listed in `export.layouts` (and so `Framing.default_layout`), `Health.layouts`, caption styles (`Health.caption_styles` and every `caption_style`), and `Framing.facecam_source`. **Closed enums:** job, export and highlights `state`, `source`, `preview.status`, `export.status`, `scorer.kind`, highlights `order` (`chronological`, `rank`, `custom`), preflight `status`, `clip_length`, `Framing.status`, `Filmstrip.status`, `ClipTimeline.status`, and from #302 `CaptionOptions.placement` and `SignalGrade.grade`. A request's `layout` must be one the server lists, and its `caption_style` one of `Health.caption_styles`. `CaptionOptions.placement_y` is an optional number from `0` to `1`.
- Update this doc, its examples and [data model § candidates](data-model.md#candidates-apicli-output-json) with the implementation in the same PR ([AGENTS.md § 6](../../AGENTS.md#6-engineering-basics), rule 4).

### 10.1 The 1.2 additions (#259)

Every 1.2 change is a minor change: new endpoints, new response fields and optional request fields whose defaults keep the 1.1 behaviour. Old clients keep working, and jobs, renders and results saved before 1.2 load with the defaults (`JobOptions()`, no `caption_style`, no `signal_strength`). The served-span rule of the clip timeline (§ 6.8, #269) is part of 1.2 too: it changed what `start_s` and `end_s` mean before any client read them, so it isn't a breaking change. The contract is complete in 1.2; what each server does with it is:

| Addition | Mock (`--jobs mock` and the fixture mode) | Pipeline mode in 1.2 | Made effective by |
|---|---|---|---|
| VOD lookup (§ 3.10) | Scenarios (§ 11) | Real (Helix) | — |
| Profiles (§ 9.10) | Real | Real | — |
| Job options stored, echoed, part of reuse; outputs merged on reuse (§ 3.1) | Yes | Yes | — |
| Queueing outputs newly requested on a reused finished job (§ 3.1) | Applied | Applied | #268 |
| `Health.layouts`, checked for job and profile layouts (§ 9.5) | All four (and `configured_region` when set) | All four (and `configured_region` when set) | #260 |
| `ChannelVod.active_job_id` (§ 9.7) | Real | Real | — |
| Range and `clip_length` in the analysis (§ 3.1, `analysis_range` § 4.1) | Not applied (scenario results) | Applied | #265 |
| Output options in the automatic exports and highlights video (§ 6.1a) | Applied | Applied | #268 |
| `Progress.overall_fraction`, `eta_s` (§ 3.4) | Estimated for jobs and renders | Estimated for jobs (#262); `null` for renders | — |
| `queue_position` (§ 3.2) | Real | Real, in the order the analysis workers will start the jobs (§ 9.3, #262) | — |
| `JobSummary.broadcaster_login`, `profile_image_url` (§ 3.7) | From the scenario | From a recent lookup or channel listing, else the analysis's Get Users call once it finishes | #265 |
| `Candidate.signal_strength` (§ 4.2) | On every scenario candidate | On every candidate | #265 |
| `fit`, `screenshare` layouts (§ 6.1) | Listed and rendered | Listed and rendered | #260 |
| Export `crop`, `facecam_crop` (§ 6.1) | Rendered, echoed, part of reuse | Rendered, echoed, part of reuse | #260 |
| Caption styles (§ 6.6) on exports and highlights videos | All five, rendered | All five, rendered | — (#261) |
| Framing (§ 6.7) | Bottom-left facecam, `stacked_facecam_fraction` 0.35 | The facecam detector, its cache and the channel presets | #260 |
| Clip timeline (§ 6.8) | Made-up lanes, real sprite from the sample | Real lanes from the WAV and chat table, sprite from the preview media | — (#269) |

### 10.2 The pass additions (#302, #313)

Minor changes too: optional request fields with defaults that keep the behaviour before them, and new response fields, all of which older clients ignore. `Health.schema_version` stays `"1.2"`; a client tells a server that has them by the fields themselves (e.g. `Health.caption_options` present). One behaviour changed: `DELETE /jobs/{job_id}` removes the job's whole Library row (§ 3.8) instead of only the job; a client that deletes the row it shows gets what it asked for either way.

| Addition | Mock (`--jobs mock` and the fixture mode) | Pipeline mode |
|---|---|---|
| `stage_fraction` of `downloading_audio` and the estimate's rules (§ 3.4, #287) | Fixed made-up fractions | Measured |
| `Job.automatic_renders`, `JobRenderSummary.automatic` (§ 3.2, § 3.7) | Real | Real |
| `caption_options` on jobs, exports, highlights videos and profiles (§ 6.6a) | Stored, echoed, part of reuse, rendered (the mock backend's renders; the fixture mode has no files); `Health.caption_options` `true` | Stored, echoed, part of reuse, rendered on exports (#313) and highlights videos; `Health.caption_options` `true` |
| `Export.layout_note_kind`, `parts`, `facecam_remembered` (§ 6.2, #313) | From the render of the sample (no facecam: one `gameplay` part, `no_facecam`); the fixture mode the same | From the render |
| `Framing.parts`, `facecam_remembered` (§ 6.7, #313) | One `facecam` part over the candidate, not remembered | From the render's framing |
| `VodInfo.existing_job_finished_at`, `active_job_id` (§ 3.10) | Real | Real |
| Deleting a Library row, `deleted_job_ids` (§ 3.8) | Real | Real, plus the VOD's saved analysis when no job of it is left |
| A job's thumbnail without a lookup (§ 3.7) | From the scenario | From Twitch when the job starts |
| `Candidate.display_score`, `grades` (§ 4.2) | On the scenario candidates, as in § 4.7 | Computed (#303), with the result's clip total and the chat replay's lost stretches |

### 10.3 The cleanup additions (#299)

Minor changes: new optional response fields that older clients ignore, and plainer messages.

| Addition | Mock (`--jobs mock` and the fixture mode) | Pipeline mode |
|---|---|---|
| `AnalysisWarning.reason` (§ 3.5) | `no_replay` on the `chat_missing` warnings of `9000000003` and `9000000005` | `download_failed` or `no_replay` by cause |
| `Job.video_source`, `JobSummary.video_source` (§ 3.2, § 3.7) | Real | Real |
| A failed segment download is `fetch_failed` unless Twitch really refused the VOD (§ 5) | — | Real |

### 10.4 Placement `bottom` dropped (#353)

`CaptionOptions.placement` lost `bottom` (§ 6.6a). Nothing a client sends is refused: `bottom` reads as `null`, also in saved profiles and jobs, so older clients keep working. A client that compares a reused render's echoed options with what it asked for gets `null` where it sent `bottom`. Both runners do this; the browser mock reads `bottom` as `null` too but doesn't keep older renders.

### 10.5 The AI helper additions (#385)

Minor changes: new endpoints (§ 9.11) and new optional result fields (`AnalysisResult.ai_helper`, `Candidate.ai_summary`, `ai_nudge`) that appear only when the user turned the helper on, so older clients see nothing new until then, and then ignore them. `AnalysisResult.schema_version` stays `"1.1"`. The Python `AnalysisResult` forbids unknown fields, so a result with them can't be read by a server from before #385. The browser mock keeps the settings in memory (it never calls a provider or keeps a key) and answers a key check with `ok: false`; the sample mode has the helper off and doesn't show it.

### 10.6 The Library's channels (#283)

Minor and additive: an optional query parameter and a new endpoint, so older clients keep working. A client can tell a server without them by a `422 invalid_request` for `channel` on `GET /jobs`, or a `404` for `GET /jobs/channels`.

| Addition | Mock (`--jobs mock` and the fixture mode) | Pipeline mode |
|---|---|---|
| `channel` on `GET /jobs` (§ 3.7) | Real | Real |
| `GET /jobs/channels` (§ 3.7a) | Real | Real |

### 10.7 YouTube videos (#376)

Additive, no `schema_version` change: `vod` and `GET /vods/lookup` accept YouTube video links (§ 3.1, `video_id` `yt-<id>`); a Shorts link is `invalid_vod_link` with its own message; the warning `most_replayed_missing` (§ 3.5); the scorer name `most_replayed`, `CandidateGrades.most_replayed` and the `SignalDetail` kind `most_replayed` (§ 4.2); the preflight check `deno` (§ 9.6) and the tool group `deno` (§ 9.8). Clients that don't know them show `message` and the three grades as before. Twitch VODs behave as before.

A YouTube live-stream replay also fetches its live chat replay during `downloading_chat` (§ 3.1, § 3.4; [data sources § 3a](../data/data-sources.md#3a-youtube-videos-yt-dlp-unofficial-376)). No new field: chat features feed the Chat grade, explanations, the timeline and the AI helper; the `most_replayed` curve still ranks a video that has one, and a video with chat but no curve is ranked by `chat_loudness` plus the ranking rules (the model isn't measured on YouTube yet).

### 10.8 Clip count (`clip_count`)

Additive, no `schema_version` change: `CreateJobRequest.clip_count` and `JobOptions.clip_count` (`int | null`, default `null` = Auto; 1–20), optional `AnalysisResult.clip_count` (`int`, 1–20; omitted on older results), `autoclipper analyze --clip-count` and `autoclipper highlights --count` (both optional 1–20), and `CreateHighlightsRequest.count` becoming `int | null` default `null` (the job's clips, 10 for older results). A result keeps every ranked candidate (at most 200) whatever the count is; the results page, automatic renders and the highlights default use the first `clip_count` of them. `clip_count` is not in the job reuse key. Profiles and settings are unchanged. A reuse without the field keeps the job's choice; an explicit `null` sets Auto. Clients that don't know the field ignore it; older Python result files without it load with the defaults (10 clips).

### 10.9 Storage cleanup

Minor and additive: two new endpoints (§ 9.13) and their response/request models, so older clients keep working and older servers simply fail `GET /storage` with `404`/`405` (the Settings page hides the Storage group). `Health.schema_version` stays `"1.2"`. Both API runners scan the same real folders when given the data and artifacts directories, but only the pipeline runner deletes from them; the `uploads` group and target, and `409 storage_read_only`, came later; the browser mock returns empty usage (no files) and the sample mode omits Storage. Source cleanup of Twitch segments relies on the existing on-demand segment fetch; YouTube's whole downloaded video is re-downloaded by re-analysis, not by an export. The render action deletes app-owned files under `artifacts/exports` and `artifacts/highlights`; copies in the configured output folder are never touched.

### 10.10 YouTube channels

No `schema_version` change. `GET /channels/vods` also takes YouTube channels (§ 9.7) and adds `ChannelInfo.platform`, `ChannelVod.created_at_estimated` and `ChannelVod.was_live`. Two things differ for older clients: `ChannelVod.created_at` can be `null`, only for a YouTube video, and a bare `@name`, which used to be read as a Twitch login, is now a YouTube handle (the name without `@` still is a Twitch login). Both runners and the browser mock support it.

### 10.11 Pictures of a video

Additive, no `schema_version` change: `GET /vods/{video_id}/frames` (§ 3.10a), real in pipeline mode and always `204` in the mock. A client that gets `404` from an older server shows the plain strip.

## 11. Mock scenarios (#28)

Fixed synthetic inputs let the frontend exercise every state against the mock backend. Unless its row says otherwise, a `done` scenario returns the first § 4.7 result (one candidate of each `source`) with `vod.video_id` set to the requested ID (§ 4.5), and its job has no warnings:

| `vod` | Mock outcome |
|---|---|
| `9000000001`, or any valid ID not listed below | `done` with that result |
| `9000000002` | `done`; no viewer clips: `n_viewer_clips_total` is 0 and `candidates` holds only the `discovered` candidate shown at the end of § 4.7 (`c001`, score 1.8, 12.0–40.0 s) |
| `9000000003` | `done` with a `chat_missing` warning (`reason` `no_replay`): the degraded job and result in § 3.6 and § 4.7, including their `vod` |
| `9000000004` | `failed` with `vod_unavailable` at `resolving_vod`: the failed job in § 3.6 |
| `9000000005` | `failed` with the § 3.6 `no_usable_signals` error; `progress` is that of the § 3.6 running job (`downloading_audio`) with `stage_fraction` `null`; `warnings` are `chat_missing` and `audio_missing` (the § 3.6 messages) |
| `9000000006` | `done` with zero candidates: `n_viewer_clips_total` is 0 and `candidates` is `[]` |
| `9000000007` | `done`; the media endpoint returns preview and export `unavailable` (`source_unavailable`), as in § 5.2, so `POST /exports` and `POST /highlights` return `409 media_unavailable`. With a `video_path` the job's media is available, as the message suggests |
| `twitch.tv/user_001` | `422 invalid_vod_link` (normal validation, not mock-specific) |

Mock channel scenarios for `GET /api/v1/channels/vods` (in `--jobs mock` mode, no credentials needed):

| `channel` | Mock outcome |
|---|---|
| `user_001`, or any valid Twitch channel URL/login not listed below | `200` with 5 synthetic archive VODs (`9000000003`, `9000000001`, `9000000002`, `9000000006`, `9000000007`) reusing each scenario's `vod` metadata, with `9000000002` pre-marked `analyzed: true` and finished session jobs updating `analyzed` and `last_job_id` |
| `empty_channel` | `200` with `vods: []`, `truncated: false` |
| `unknown_channel` | `404 channel_not_found` |
| `no_credentials` | `503 twitch_credentials_missing` |
| `twitch_error` | `502 upstream_unavailable` |
| `@mockvideos`, or any YouTube channel not listed below | `200` with the channel "Mock Videos" (`UCMockVideos000000000000`): 2 finished streams and 2 videos (`yt-MockStream2`, `yt-MockVideo02`, `yt-MockStream1`, `yt-MockVideo01`) with estimated dates |
| `@empty_channel` | `200` with `vods: []`, `truncated: false` |
| `@unknown_channel` | `404 channel_not_found` |
| `@youtube_error` | `502 upstream_unavailable` |

Each mock job should take a few seconds so `queued` and `running` are visible, and report `scorer.kind: "mock"`. The mock applies the normal `video_path` check (`422 invalid_video_path`), never reports `video_mismatch`, and always serves its own sample video. Exports are rendered for real (#32): the request validates exactly as in § 6, and a shared render worker cuts the requested interval from the job's `video_path`, or from the sample preview video when the job has none, with the export pipeline (exact interval, layout, captions if asked) and reports the § 6.3 stages. Highlights videos are rendered for real too (#72): a request validates exactly as in § 7, and the same worker joins the resolved segments from the job's `video_path`, or the sample preview video, with the highlights pipeline (exact cuts, the source's own framing at 1920×1080, fades, captions if asked) and reports the § 7.3 stages. So every scenario with candidates and available export can make a clip and a highlights video. The mock lists `configured_region` only when `AUTOCLIPPER_EXPORT_REGION` is set (§ 5); its examples above show a server with a region configured. A `stacked` export of the sample preview video without a `facecam_crop` finds no facecam, so it renders a center crop and reports `effective_layout` and `layout_note` (§ 6.2, #218), with `layout_note_kind` `no_facecam` and one `gameplay` part (#313), and a `screenshare` one renders `fit` the same way (#260), without `parts`; one with a `facecam_crop` renders it as asked. A mock job never reads or adds to the facecam memory, whatever its video (the sample stands in for every mock VOD, a mock VOD's ID may be a real one's, and its channel is made up), so its framing is the clip's own every time. The in-browser fixture mode does the same for every finished `stacked` and `screenshare` export without a `facecam_crop`. ZIP downloads (§ 7.6) work the same against the mock backend; the in-browser fixture mode has no files to zip, so its client answers `getArchiveStatus` with an `archive_backend_required` error that asks the user to connect the local backend.

**1.2 additions in the mock (#259).** Both mocks implement every 1.2 endpoint and field (§ 10.1) so the screens can be built against them:

- **Jobs** store and echo their options and reuse jobs like the server (§ 3.1); a mock job's analysis ignores the range, `clip_length` and `clip_count` (its scenario result is fixed, without a `clip_count`), but its options validate and echo `clip_count` and reuse updates the latest choice; automatic renders and implicit highlights use an explicit `clip_count` (else the mock's fallback of 10). While a job runs, `Progress.overall_fraction` rises and `eta_s` falls (the mock backend counts six equal stages of `--step-s` each; the fixture mode the job's whole run), queued jobs report `queue_position`, and a job's summary has the scenario's `title`, channel, `broadcaster_login`, avatar and thumbnail from the moment it's created (except `9000000004`, which Twitch doesn't have). A reuse merges the outputs as in § 3.1. A `range_start_s` that leaves under a minute of the scenario's VOD (e.g. `250` on the 300 s `9000000003`) fails the job with `invalid_range` at `resolving_vod`, as the worker check of § 3.5 will. Exports and highlights videos estimate `overall_fraction` too, and channel listings report `active_job_id`. The mock's avatars and thumbnails are small generated SVG `data:` URLs; clients use them like any image URL.
- **Candidates** of every scenario carry `signal_strength`, matching their `signal_details` (e.g. `c001` of the first § 4.7 result has `chat_z` 3.4 and `audio_z` 2.6; `9000000003` has `chat_z: null`). In both mocks they also carry the § 4.7 examples' `display_score`, `grades` and plain `reason` (#302, on the scale of [scores and grades](../ml/scores-and-grades.md)): a spread of scores, an unavailable audio grade (`c003` of the first result), an unavailable chat grade (`9000000003`) and an unavailable viewer-clips grade (`9000000002`), and `9000000003`'s second candidate as a result saved before them has it.
- **VOD lookup** (§ 3.10) returns the scenario's VOD for any valid ID, with `existing_job_id` set once a job of that VOD is done, and these lookup failures (the jobs of these IDs behave like any other ID's):

| `vod` | Lookup outcome |
|---|---|
| `9000000004` | `404 vod_unavailable` |
| `9000000090` | `503 twitch_credentials_missing` |
| `9000000091` | `502 upstream_unavailable` |
| `9000000092` | `422 vod_unsupported` (a highlight) |
| `9000000093` | `422 vod_unsupported` with `details: { "reason": "live" }` (still recording) |

- **Layouts and captions:** `export.layouts` and `Health.layouts` add `fit` and `screenshare` (`configured_region` only with `AUTOCLIPPER_EXPORT_REGION`), and `Health.caption_styles` lists all five styles. A mock export renders `fit`, `screenshare` (as `fit`, see above) and the crops for real (#260), and every caption style, as pipeline mode does (#261). `crop` and `facecam_crop` are validated, stored, echoed and part of reuse.
- **Framing** (§ 6.7) is `ready` with a 1920×1080 source and a detected facecam at `{ "x": 0.02, "y": 0.64, "w": 0.25, "h": 0.32 }` (bottom left) with the face in its upper middle at `{ "x": 0.09, "y": 0.67, "w": 0.11, "h": 0.16 }`, `default_layout` `stacked`, `stacked_facecam_fraction` 0.35, one `facecam` part over the candidate and `facecam_remembered` `null` (#313); for `9000000007` without a video file of its own it's `unavailable`.
- **Clip timeline** (§ 6.8): the waveform and chat lanes are made up from the result's `activity` (so they peak at its moments; `9000000003` has no chat lane). The served span follows the § 6.8 rule with the mock's export bounds (the whole VOD), so a request for all of a 360 s scenario VOD gets the 180 s around the candidate (`43`–`223` for `c001`). The mock backend builds a real JPEG sprite from its sample video (or the job's own file) on its background worker, `preparing` until it's done; the fixture mode reports `preparing` for one render step, then a generated SVG sprite with each tile's time on it. Both report each tile at its slice's middle. `9000000007` without a file has no filmstrip: `unavailable` with the preview's `source_unavailable` reason and message.
- **Profiles** (§ 9.10) work as on the server: the mock backend keeps them in its own library database, the fixture mode in the browser's storage.
- **Caption options, render progress, lookups and deletes (#302)** work as on the server in both mocks: `caption_options` are validated, normalized, echoed and part of reuse, and a job's automatic renders take them; `Health.caption_options` is `true`; a done job reports `automatic_renders`; the VOD lookup names the finished and the running job; and a delete removes the whole Library row. The fixture mode leaves `caption_options` out of a job's options, a profile and a render when it's `null` (clients read a missing one as `null`), and its renders are never still being queued (`queuing` is always `false`).
- **Automatic outputs** (§ 6.1a, #268) work as on the server in both mocks: a finished job queues its top clips and, when it asked for one, its highlights video, with its layout, captions and caption style. They render after user work, a matching request moves a waiting one up, at most 63 wait, and a reuse that adds an output to a finished job queues it. The fixture mode queues them at the job's finish time the next time the app calls it; its layouts and caption styles never change, so its renders never fall back.

**Fixture mode.** The frontend can also run without any backend, from static JSON fixtures (#29–#31). Fixtures follow the examples in this document and the scenarios above. Parity with the mock backend means the same shapes, states, codes and business values (`video_id`, `vod`, candidate fields and order, warnings, failure codes, availability and bounds). It does not cover volatile values, which differ per run and must never be hard-coded or compared: `job_id`, `export_id`, `highlights_id`, `media_id` and every URL containing them, the server-clock timestamps (`created_at`, `started_at`, `updated_at` and `finished_at` on jobs, exports and highlights videos, and `generated_at`; `vod.created_at` is a business value), progress timing (including `overall_fraction`, `eta_s` and `queue_position`), the generated `data:` images (avatars, thumbnails and the fixture mode's filmstrip), and the timeline's made-up `waveform` and `chat` values. A fixture's `PreviewMedia.url` is any root-relative URL the frontend's dev setup serves a locally generated, git-ignored MP4 from (or the mock backend's media route when it's running); media files are never committed. The table above and the examples it points to fix the business values of each scenario's job, result and media, with one exception: the `warnings` of `9000000005`'s failed job. So fixtures written by hand before #28 exists already match the mock. For that exception, and anything else this page leaves open, the mock's response is canonical: until #28 exists a fixture may use any value the field tables and § 4.5 allow, and it's updated to match the mock afterward.

## 12. Defined elsewhere

- **Candidate generation:** budget, smoothing and peaks, padding, deduplication, and how viewer clips and discovered candidates share one score scale are in the [modeling plan § 3](../ml/modeling-plan.md#3-candidate-generation) (#27).
- **Shipped scorer:** chosen by evaluation against the baselines (#47); `scorer` reports which one produced a result.
- **Media:** fetched with TwitchDownloader or yt-dlp, or read from the job's `video_path` (#46, § 5).
- **Initial defaults:** in-memory records and a single-user server (§ 9.3, § 9.4). Persistence, authentication and multi-user operation can be added with the deployment or feature that needs them, following § 10 versioning.
