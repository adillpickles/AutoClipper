# AutoClipper web app

The Next.js frontend for AutoClipper ([app stack](../docs/decisions/0007-web-application-stack.md)). Every page sits in the [app shell](#app-shell). It has the start page (`/`), the setup page (`/new`), the channels page (`/channels`), the library (`/library`), settings (`/settings`), the results screen (`/jobs/<job_id>/results`, which also shows a running analysis's progress; `/jobs/<job_id>` redirects there), and the clip editor (`/jobs/<job_id>/results/<candidate_id>`). By default it runs in **mock mode** inside the browser so no backend is needed; set `NEXT_PUBLIC_API_ORIGIN` (e.g. `http://127.0.0.1:8000` in `web/.env.local`, see `web/.env.example`) to talk to a running `autoclipper serve` backend (#33).

The Library (`components/library-view.tsx`, its pieces in `components/library/`, its logic in `lib/library.ts`) shows analyses as a gallery of thumbnails (the default), compact rows, or channel cards. The chosen view is kept in `localStorage` (`autoclipper.library-view`); the status filter and channel are in the URL (`/library?state=running&channel=<login>`: the channel's login, else its broadcaster ID, or `none` for analyses without a channel), and `/library?highlight=<job_id>` outlines a job and scrolls to it, and drops out of the URL when the outline ends. The gallery and rows load 20 analyses at a time with a cursor, and more as you scroll. By channel, and the gallery narrowed to one channel, load the whole library once (100 per request), since the API filters only by text and state; filters, search and the chips' counts then work on it in the browser, and the jobs still show 20 at a time (a server-side channel filter is #283). Otherwise the status chips' counts are one `limit=1` request per state. A tile's or row's status is drawn on the cover or in the row and given to screen readers as its link's description. While loaded analyses or renders are active, it checks those jobs together in one request per poll, and it refreshes when the app creates, re-analyzes or deletes a job.

The Channels page keeps the tracked channels (at most 12) in `localStorage` (`autoclipper.tracked-channels`, `src/lib/tracked-channels.ts`), with the VODs each one showed at earlier visits, which drive the "New" marks. A per-tab record sits in `sessionStorage`: the seen VODs as they were when the tab first listed each channel, so the marks survive opening a VOD and coming back; a channel the tab lists for the first time (one just tracked) starts it from that listing, so VODs a later refresh finds are marked new. Only a link that asks for it tracks a channel: the start page links to `/channels?channel=<login>&track=1` (`trackChannelHref`), and the page drops `&track=1` from the URL as soon as it reads it. Its own `?channel=` URLs, such as Back to a channel untracked here or in another tab, show the field filled in and track nothing until "Track" is pressed. A missing Twitch app's credentials show in plain words with the same "How to set them up" link as the setup page, the setting names behind an (i). The page lists the channels at most three at a time, the selected one first, again on window focus and every 10 minutes while visible, and checks queued and running tiles together with `POST /api/v1/jobs/status`. "Select" mode queues the chosen VODs with the default profile's options (`GET /api/v1/profiles`), leaving out a layout or caption style that `/health` doesn't list and any option an `invalid_request` names in `details.fields`, with one quiet line saying so.

Stack: Next.js 16 (App Router, Turbopack), React 19, TypeScript (strict), Tailwind CSS 4, ESLint 9 and Prettier 3. npm is the package manager.

## Run it

You need Node.js 24 (LTS). The version is pinned in [`.nvmrc`](.nvmrc) and in `engines` in `package.json`; `nvm use` or `fnm use` in this folder picks it up.

```bash
cd web
npm ci          # install the exact versions in package-lock.json
npm run dev     # dev server at http://localhost:3000
```

The same commands work in PowerShell. Full setup steps are in [docs/development/setup.md](../docs/development/setup.md#frontend-web).

Clip downloads include the channel, UTC VOD date, moment title or rank, and start time in the filename. Highlights downloads include the channel, VOD date, and `highlights`. When names collide within a job, later downloads get a numeric suffix.

## Scripts

| Script                 | What it does                                                            |
| ---------------------- | ----------------------------------------------------------------------- |
| `npm run dev`          | Dev server with hot reload (Turbopack)                                  |
| `npm run build`        | Production build                                                        |
| `npm run start`        | Serve the production build (run `build` first)                          |
| `npm run lint`         | ESLint (Next.js core-web-vitals + TypeScript rules). Any warning fails. |
| `npm run typecheck`    | `next typegen` (route types, `next-env.d.ts`), then `tsc --noEmit`      |
| `npm run format`       | Prettier: format every file, sorting Tailwind classes                   |
| `npm run format:check` | Prettier: report unformatted files without changing them (what CI runs) |
| `npm test`             | Vitest unit tests (`src/**/*.test.ts`)                                  |
| `npm run test:e2e`     | Playwright browser tests of the demo path (`e2e/`, builds the app)      |
| `npm run mock-media`   | Generate the sample videos mock mode plays (needs FFmpeg)               |

Before you push, run what CI runs ([`.github/workflows/web.yml`](../.github/workflows/web.yml)):

```bash
npm run lint && npm run typecheck && npm run format:check && npm test && npm run build
```

## End-to-end tests

`npm run test:e2e` walks the demo path in headless Chromium with [Playwright](https://playwright.dev): start page → a VOD link → setup page → library → results (progress, then the clips) → clip pop-up → highlights dialog → clip editor → back to a working start page (#184), plus the setup page's options and phone layout, the library (its views, Details and filters), the channels page (track a channel, select mode, bulk analyze), settings (a profile made there persists and becomes a start-page preset), the results page (the VOD named once, Re-analyze, the pop-up centred as one card or full screen on a phone with Tab reaching its actions, and opening on the grid rather than the timeline) and the app shell (sidebar state, mobile drawer). Playwright builds the app and serves it on port 3197 in mock mode, so no backend is needed. Install the browser once per Playwright version first:

```bash
npx playwright install chromium
npm run test:e2e
E2E_API_ORIGIN=http://127.0.0.1:8000 npm run test:e2e   # also starts autoclipper serve --jobs mock
npx playwright show-report                               # HTML report of the last run
```

Selectors live in `e2e/selectors/`, one module per page (`e2e/selectors.ts` re-exports them for the specs), and go by role and accessible name; when a screen changes, update its module. Outside CI an already running server on the port is reused, so stop it after changing app code. Details: [testing § End-to-end tests](../docs/development/testing.md#end-to-end-tests-web).

## Layout

```text
web/
├── src/
│   ├── app/                     # App Router: routes, layouts, global styles
│   │   ├── layout.tsx           # root layout: document, font, page metadata, skip link
│   │   ├── (app)/               # pages with the sidebar (route group; not in the URL)
│   │   │   ├── layout.tsx       # the app shell: sidebar, top bar, page
│   │   │   ├── page.tsx         # start page: the link composer, presets and recent analyses
│   │   │   ├── channels/ library/ settings/
│   │   │   └── jobs/[jobId]/results/   # results screen (and a running job's progress)
│   │   ├── (focus)/             # focus pages without the sidebar (route group)
│   │   │   ├── layout.tsx
│   │   │   ├── new/             # the setup page: range, layout, outputs, captions, summary
│   │   │   └── jobs/[jobId]/results/[candidateId]/   # the clip editor
│   │   ├── icon.svg             # favicon
│   │   └── globals.css          # Tailwind entry point, design tokens and keyframes
│   ├── components/              # start page, setup page, results screen, highlights dialog, …
│   │   ├── library/             # library tiles, rows, channel cards, toolbar and dialogs
│   │   ├── start/               # start page: composer, attached file chip, presets, recent row
│   │   ├── setup/               # setup page: range strip, layout picker, summary
│   │   ├── pickers/             # layout and caption-style thumbnail pickers (setup page, settings, editor)
│   │   ├── settings/            # settings: profile list and editor, auto-save, output folder
│   │   ├── results/             # results header, grid, list, clip pop-up, toolbar, running state
│   │   ├── editor/              # clip editor: canvas, crop frame, toolbar, tool strip, timeline/
│   │   ├── shell/               # app shell: sidebar, top bar, drawer, focus top bar, setup status
│   │   └── ui/                  # shared primitives (see Design system)
│   └── lib/                     # helpers; lib/api/ is the typed API client: types, mock mode, fixtures
├── e2e/                         # Playwright specs and the shared selectors (npm run test:e2e)
├── AGENTS.md                    # maintained by Next.js; see below
├── eslint.config.mjs
├── next.config.ts
├── playwright.config.ts
├── .prettierrc.json
└── tsconfig.json
```

New code follows the frontend conventions in [docs/development/conventions.md § 10](../docs/development/conventions.md#10-frontend). That's where components and the typed API client will live.

## App shell

Every page renders inside one of two layouts, picked by its [route group](https://nextjs.org/docs/app/api-reference/file-conventions/route-groups) (the folder in parentheses doesn't appear in the URL):

- **`app/(app)/`** gets `AppShell` (`components/shell/app-shell.tsx`):
  - a **left sidebar**: 56px icon rail with tooltips on the right, or 200px with labels. It starts collapsed and remembers the choice in `localStorage` (`autoclipper.sidebar`). An inline script in the root layout copies that onto `<html data-sidebar>` before the first paint, so CSS (`.app-sidebar` and the `sidebar-expanded:` variant) sizes it with no flash. One toggle button collapses and expands it and keeps keyboard focus. It holds the logo, a white "New" button (`/`), Home, Channels, Library, Settings and an **active-jobs indicator** ("2 running", "1 queued", linking to the library filtered to them). On the rail it's a dot and the count that dot stands for (running, else queued), named in full ("2 running · 5 queued"). The shell polls `GET /api/v1/jobs?state=running` and `?state=queued` once for the sidebar and the drawer: every 10 s while nothing is active, every 4 s while something is, only while the page is visible, whenever the API client fires `autoclipper:jobs-changed` (`JOBS_CHANGED_EVENT` in `src/lib/api/events.ts`, sent after `createJob`, `reanalyzeJob` and `deleteJob` succeed), and after a navigation unless a check started in the last 2 s (so creating a job and opening the library asks once). A failed check retries after 2 s, doubling up to 10 s.
  - Below 768px the sidebar is a **drawer** opened from the top bar's menu button.
  - a **48px top bar**: a breadcrumb slot on the left, and on the right the mock-data chip (browser mock mode or a `--jobs mock` server; a quiet status, not a Tab stop, explained on hover and to screen readers) and the **setup status** (an icon when `GET /api/v1/preflight` reports a problem; it opens the checks and the one-click tool download).
- **`app/(focus)/`** gets `FocusShell`: no sidebar, for the setup page and the clip editor. A focus page renders `FocusTopBar` first, with a back arrow, the title and its main action:

  ```tsx
  <FocusTopBar back={{ href: `/jobs/${jobId}/results`, label: "Back to results" }} title={clip.title} actions={<Button>Export</Button>} />
  ```

  On a phone the focus top bar shrinks the mock-data chip to a dot, so the title keeps its room. To add a focus page, put it under `app/(focus)/`; everything else goes under `app/(app)/`. A URL may only exist in one group.

**Kept pages.** With `cacheComponents`, Next keeps a page you leave mounted in a hidden `<Activity>` and shows the same instance on Back (#184). Hidden pages keep their DOM, and `usePathname`/`useSearchParams` follow the page now showing. So a page renders its `<main>` with `MainContent` (`components/shell/main-content.tsx`), which holds `id="main-content"` (the skip link's target) only while its page shows, and a page that reads its query should keep its own while hidden (the setup page's `useSetupParams`).

**Toasts.** `ToastProvider` (`components/ui/toast.tsx`, mounted in the root layout) shows short confirmations from `useToast().show("Caption copied.", { tone: "done" })`: one stack at the bottom (centred on phones), a polite live region, gone after about 3 s (5 s for a failure), no shadow, and no motion under reduced motion. Use them for confirmations that would otherwise push a row's layout around.

**Page width.** Every `(app)` page's content sits in one column, `mx-auto w-full max-w-7xl` with `px-4 sm:px-8`, so headings line up across pages.

**Top-bar title.** A page under the app shell fills the top bar's left side with `TopBarTitle` (a portal, so it can sit anywhere in the page's tree and use its data):

```tsx
<TopBarTitle>
  <Breadcrumbs
    items={[
      { label: "Library", href: "/library" },
      { label: vodTitle, icon: <Avatar src={avatarUrl} name={channel} size="xs" decorative /> },
    ]}
  />
</TopBarTitle>
```

Pages don't restate their own name there (the nav already shows it); the browser tab does, through each page's `metadata.title` and the root layout's `"%s · AutoClipper"` template.

The setup status (`components/shell/preflight-status.tsx`, logic in `use-preflight-setup.ts`) replaced the start page's full-width banner; its tests cover the checks, the download, polling and backoff. Unknown URLs get `app/not-found.tsx`, which renders inside the app shell.

## Starting an analysis

The **start page** (`components/start/`) is one composer: the link box (a `+` menu attaches the video by upload or by its path on this computer, and the whole card takes a dropped file), the presets from `GET /api/v1/profiles` (a row that scrolls sideways with an edge fade when the profiles don't fit, with "Edit" always in view), and Continue, which looks the VOD up (`lib/vod-lookup.ts`, a short cache so the next page opens at once) and opens the setup page. Under it, "Recent" shows the newest analyses with their progress.

An attached file starts uploading at once. **`lib/upload-store.ts`** keeps uploads in a module-level store (read with `useUpload(key)`), so they keep going when the page changes; the setup page gets the store's key in its URL, shows the progress and waits for the upload before creating the job. A finished upload's server ID is kept in `sessionStorage`, so a reload of the setup page can still use it.

The **setup page** (`/new?vod=<id>&profile=<id>[&upload=<key>|&path=<path>]`, `components/setup/`) is a focus page: the VOD with its range strip (two slider handles, editable times, the chat activity of an earlier analysis) and layout picker, the outputs (clips with their length, captions with a style picker, the highlights video), and a summary with the preset menu and "Find moments" (a bar at the bottom below 900px). It posts the job with its options (`setup-options.ts` builds the request) and opens `/library?highlight=<job_id>`, or `/jobs/<job_id>/results?reused=1` when a finished analysis came back (its clips keep the layout and captions they were made with). After that, the start page shows an empty form again (`lib/start-session.ts`), while going back from the setup page keeps the link and file.

**`lib/profiles.ts`** loads the profiles (the built-ins when the server can't answer), picks one, names layouts, caption styles and clip lengths, sums a profile up in one line, and works out which captions, caption styles and layouts the server offers from `GET /api/v1/health` (`serverCapabilities`; a job or profile with anything else is refused). `saveProfiles` saves the list (`PUT /profiles` goes out with `keepalive`, so a save sent as the page unloads isn't cancelled), and a `loadProfiles` that starts meanwhile waits for it and for any save chained onto it (`profileSavesSettled`), so a page opened right after an edit in Settings sees it. The layout and caption-style thumbnails (`components/pickers/`) are the same on the setup page and in Settings.

## Settings

The **settings page** (`/settings`, `components/settings/`) has no title or help paragraphs, only (i) tips:

- **Profiles:** a list (name, a one-line summary such as "Clips · Split facecam · Classic captions · Auto", cut short with the full text on hover when it doesn't fit, a "Default" chip, a ⋯ menu to rename in place, duplicate, delete after a confirmation or make default, and "+ New profile") and an editor for the selected profile beside it (below the selected row under 1024px, where the row stays flat and the editor sits between dividers, and a selected row scrolls clear of the top bar): the Clips and Highlights video switches, the compact layout and caption-style pickers with only what `/health` lists (the style picker is off with an (i) when the server can't caption), and the clip length. The built-ins can be edited but not deleted; deleting the default makes the first built-in the default. At 8 profiles "+ New profile" and Duplicate are off, with the reason beside the button and in the menu.
- **Saving:** `ProfileAutosaver` (`profile-autosave.ts`) shows every edit at once and sends the whole list with `PUT /api/v1/profiles` after a 600ms pause (list changes like a new profile go at once), one save at a time, with a quiet "Saved" tick. A failed save keeps the edits and shows the server's reason with Retry in the header, where the tick goes, so nothing moves. Anything still waiting is saved at once when the tab is hidden, the page unloads (`pagehide`, a reload or closing the tab; the request uses `keepalive`) or Settings is left. If the save on leaving Settings fails, the edits stay in this tab (a reload drops them) and come back with the failure and Retry the next time Settings opens. The list operations are pure functions in `profile-edits.ts`.
- **Output folder:** the path field with Save and Clear, the server's reason when a folder can't be used, and the last copy as a quiet status line. The in-browser mock can't copy files, so the field is off there.
- A server older than 1.2 has no `/profiles`; then only the output folder shows.

## Results screen

`components/results-screen.tsx` follows one job (`use-job-result.ts`): while it's queued or running, the VOD's thumbnail with a `ProgressPill`, the current step and ten skeleton tiles; a failed job shows where it stopped, with "Try again" as the main button only for failures trying again can fix (`running-state.tsx`); once it's done, the page uses the window's width (up to 140rem, #308). A header (`results/results-header.tsx`) names the VOD once: its thumbnail, big, with its length (a pointer-only link to the VOD on Twitch; the length is also screen-reader text), the title as the page's only `h1`, the channel (a link to `/library?channel=<login>`, plain text without a login), the stream's date, Re-analyze (`ReanalyzeDialog`: a confirm, then a fresh analysis) and a Twitch button, over a faint blur of the thumbnail; the top bar shows only ← Library (`/library?highlight=<job_id>`). Then the toolbar (Grid / List / Timeline, "Top 10 · 7 ready", the warnings icon, Highlights video and Download ▾; the two buttons are icon-only below `sm`) over the chosen view. Only Grid or List is remembered in `localStorage` (`autoclipper.results-view`); picking the Timeline isn't saved and an older saved `timeline` is dropped, so a finished analysis opens on its clips. The grid has 2 columns, 3 from `sm`, 4 from `lg` and 5 from `2xl`; the list has two columns from `xl`. Grid covers are square (`MediaTile` `aspect="1/1"`): the clip's 9:16 poster at full height over a blurred copy, or the VOD's thumbnail, blurred and dimmed, under the render's pill until then; the score is a `ScoreRing` in the cover's corner (under the tile's open area, so a click on it opens the clip; it fills in when it appears, a Web Animation skipped under reduced motion), and the title sits under the cover with round download, share and edit buttons (`ClipIconActions`) beside it, or under it on a narrow tile (`MediaTile actionsWrap`). A list row (`results/clip-row.tsx`) puts the ring on the player, then the title (a link to the moment on Twitch, "Watch on Twitch from 1:58" as its description), the grades as chips with their notes in tooltips (`GradeList variant="chips"`), the summary, the signal details behind a `<details>` "Details", and the round actions. A tile or the timeline opens the clip pop-up (`Dialog variant="media"`: one card as wide as its content and centred from 1024px, the whole screen below): the same pieces with the player as tall as the card, "Clip N of M" and round ↑ ↓ ✕ at the top, the score ring beside the grades with their notes (`GradeList`; a "–" grade reads as not available, with its reason), Details leaving out any line a grade's note already says (`detailsBeyondGrades`), a finished clip's `layout_note`, and the actions pinned at the bottom (sticky on a phone); the open clip is `?clip=<candidate_id>`. Opening it calls `history.pushState` with a marker and stepping calls `replaceState`, both with state that isn't Next's own, so Next syncs `useSearchParams` without a navigation; closing goes `history.back()` over the marked entry, so Back closes the pop-up too. The top 10 render by themselves (`use-clip-exports.ts`); a moment past them renders when it's opened from the timeline or a `?clip=` link, and stepping to one shows "Render this clip" instead. The list and pop-up players (`PosterVideo controls="on-play"`) show one play button until the video plays or takes focus. `?reused=1` (from the setup page, when the server reused an earlier finished analysis) adds a line in the header ("These are the clips from your earlier analysis of this VOD.") and makes Re-analyze the main button; dismissing it drops the parameter. The warnings popover names clips whose layout fell back in plain words (`results/results-notes.ts`): "No facecam was found in clips 2–10, so they use a center crop." (or "…show the whole frame.") from the export's `effective_layout`, and any other fallback grouped by the server's note, "Clips 2 and 5: <note>", without guessing a cause. Scores and grades come from `lib/score.ts`: the 0–100 score is scaled within the result, `50 + 49 × √p` with `p = (score − low) / (best − low)` clamped to 0–1 over all its candidates, where `low` is the lower of the median and the 11th-best score (the best gets 99, `low` and below 50), never a percentage; the Chat and Audio grades come from `signal_strength` (A ≥ 3, A- ≥ 2.5, B ≥ 2, C ≥ 1, else D), Viewer clips from the clip count, with a fallback for results saved before `signal_strength` that uses the result's warnings for a signal that never arrived.

## Clip editor

The clip editor (`/jobs/<job_id>/results/<candidate_id>`, `components/editor/`) is a focus page. Its top bar has the back arrow (to the results with `?clip=<candidate_id>`), `#rank` and the clip's title with the reason behind an (i), Reset (the trim, layout, captions and boxes, as its tooltip says), and the white **Export** button, which turns into a filling pill ("Exporting 40%") while the clip renders and is followed by a download button and Share once it's done. Export is one button throughout (`aria-disabled` while it renders), so keyboard focus stays on it; the status line under the canvas says "Clip ready." when the render is done.

- **Canvas** (`editor-canvas.tsx`): the 9:16 output preview, drawn from the preview video in CSS for each layout: Fill (`center_crop`), Split facecam (`stacked`, the facecam on top at `Framing.stacked_facecam_fraction`), Gameplay (`fit`, the frame fit to width over a blurred copy) and ScreenShare (the frame on top, the facecam enlarged below), with a caption sample in the chosen style where the renderer puts captions: about 74 % down (`minimal` 370 px above the bottom), and on ScreenShare every style centred on the seam above the facecam. In Split facecam the gameplay box, until it's moved, sits where the server puts its own gameplay pane: off the facecam box, with the server's 0.005 clearance (`stackedGameplayCrop`, the same pixel rules as `export/reframe.py`). The main pane's `<video>` leads; the other panes are muted followers that play, pause and seek with it (`follower-video.tsx`).
- **Toolbar**: "Layout: Split facecam ▾" (a menu of the layouts both `/health` and the candidate's `export.layouts` list), the **Crop** toggle and "Captions: Bold ▾" (Off or a style `/health` lists; disabled with an (i) when the server can't caption).
- **Crop mode** (`crop-frame.tsx`): the whole source frame with the layout's boxes and the outside dimmed. The main box keeps its pane's shape (9:16 for Fill, the gameplay pane for Split facecam, the top pane for ScreenShare: the frame fit to width, at most 1248 px tall; Gameplay has none); the facecam box takes any shape from 1:2 to 3:1 and starts at `GET …/framing`'s facecam, or a bottom-left guess. Drag a box or its white corner handles with a mouse, a finger or a pen; with a box focused, arrows move it 1 % (5 % with Shift) and + and − resize it one step each way. The focused box's corner handles are drawn above the other box's, so they stay reachable where the boxes meet. "Reset framing" goes back to the server's framing. The geometry (clamping, shape locks, rounding for the request) is in `lib/crop.ts`.
- **Tool strip**: Layout and Captions on the right, each opening a 260px panel (the layout thumbnails; a Show captions switch and the style thumbnails). On a phone the strip is a bottom bar and the panels are sheets above it.
- **Export** sends `layout`, `captions`, `caption_style` (with captions on) and the trim, plus only the boxes the user moved from where they started: `crop` (not for Gameplay) and `facecam_crop` (Split facecam and ScreenShare). An untouched box leaves the framing to the server (its facecam detection, preset, fallback note and its own placement of the gameplay pane), and an untouched clip reuses its automatic export. In Split facecam a moved facecam box also sends the gameplay box as shown, so the render matches the canvas. A render's `layout_note` and a failed export (with Retry) show quietly under the canvas. On a phone a finished export's download and Share take Export's place until something changes, and focus moves from Export to the download.
- **Timeline** (`timeline/`, #272): under the canvas, over the span the trim handles can reach (`GET …/timeline` with the export bounds; the lanes are laid out from the `start_s`/`end_s` each response serves, at most 180 s). A toolbar has Set start / Set end at the playhead, play/pause with the time ("00:12.40 / 00:37.05": the playhead from the trimmed start, and the trimmed length), and a zoom slider with zoom buttons and **Fit**. Below it: a ruler in VOD time with the clip's original edges marked, the `#rank` and title chip over the trimmed range, the filmstrip (one sprite, each tile drawn with `background-position` and placed by its `frame_times_s`; placeholder tiles while it's `preparing`, polled every 2 s; when it's unavailable the lane stays dark and its `message` shows quietly under the lanes), the waveform (`--loudness`) and the chat lane (amber `--signal`, messages per second, gaps where nothing was measured). The trimmed range is a white rounded outline with grab bars inside both ends and the outside dimmed. Drag a handle (mouse, pen or touch) within the export bounds, 0.5 s to `max_duration_s`; it moves in tenths and snaps onto the clip's original edges, with a time bubble while dragging, and the canvas shows the frame at the dragged edge. A focused handle moves 0.1 s with ←/→ (1 s with Shift), Home and End go to its limits. Click or drag the ruler and lanes to move the playhead (a finger drags on the ruler and taps on the lanes, where a swipe scrolls); it follows the canvas while it plays. Keys anywhere but in a field, menu or tool panel: Space plays, ←/→ step a frame (1 s with Shift), I and O set the start and end at the playhead. It starts at Fit, or zoomed in to frame the clip when that leaves the trimmed range under 160 px (a phone), and scrolls sideways; every new layout (the first size, each span served, a resize) centres the trimmed range until you scroll, zoom or trim, and after that keeps the time in the middle of the view; on a phone the canvas is shorter so the canvas and the whole timeline fit above the tool strip, and the handles' hit areas widen for touch. The geometry (time ↔ x at a zoom, ticks, tile slots, span cuts, drags, snapping, I/O) is the pure `timeline/geometry.ts`, on top of `lib/trim.ts`.

The editor opens on the clip as it was rendered automatically (contract § 6.1a, #268): the job's `options.layout` when the clip's export offers it, else Fill, with the job's captions and caption style, so an untouched export reuses the automatic render. A `configured_region` job has no tile here, so it starts on Fill and its export renders again. The framing's `default_layout` doesn't pick the start. While the framing is `preparing`, a skeleton covers the canvas and the editor polls.

## Design system

One dark theme. Surfaces step up in gray (`surface-canvas` #0e0e10 → `sidebar` → `panel` → `control` → `elevated`, plus `surface-media` black behind video) and **there are no shadows**: depth comes from the gray steps and 1px borders (`border-subtle` 7 %, `border-strong` 14 % white). Text is `ink-primary` / `ink-secondary` / `ink-tertiary`.

- **The main action** on a screen is a white pill with black text (`bg-primary text-primary-ink`, `Button variant="primary"`). Every button is a pill.
- **Violet (`accent`)** is for selection only: the active nav item, selected outlines, timeline selections, the focus ring and the logo.
- **Amber (`signal`)** is data only: the chat-activity lane and curve. Loudness is `loudness` (blue at 70 %).
- **Status** colors are quiet: a 12–14 % tint, colored text and a 6px dot (`bg-status-running-soft text-status-running`, `StatusChip`, `StatusDot`) for neutral, running, queued, done, failed and warning. Scores use `score-high` (≥ 80), `score-mid` (60–79) and `score-low`.
- **Radii:** `rounded-control` 8px (inputs, chips), `rounded-card` 12px (cards, tiles, popovers), `rounded-large` 20px (big containers), `rounded-pill` (buttons, badges, toggles).
- **Type:** Inter Variable only. `text-2xs` 11px for chips, `text-sm` 13px body and controls (the body default), `text-label` 14px, `text-base` 16px section labels, `text-title` 20px for the rare page heading. Times, durations and scores use `tabular-nums` (the legacy `font-mono` class now means exactly that).
- **Motion:** 150–250ms with `ease-out` (`cubic-bezier(0.16, 1, 0.3, 1)`); `animate-rise-in`, `animate-pop-in`, `animate-sheen`, `animate-drawer-in`. Gate animations on `motion-safe:`; `prefers-reduced-motion` turns everything off.

Names from the previous system (`surface-subtle`, `border-control`, `signal-soft*`, `success*`, `danger*`, `source-*`, `rounded-panel`, `shadow-*`, `font-display`, `font-mono`, `text-display`) are **aliased** in `globals.css` so older screens keep working until their own redesign. Don't use them in new code.

### Primitives (`src/components/ui/`)

| Primitive                                                                                                                                          | What it is                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`, `ButtonLink`                                                                                                                             | Pills: `primary` (white, one per screen), `secondary`, `ghost`, `danger` (red text, never solid), plus legacy `subtle` and `media`. Sizes 32/36/40px.                                                                                                                                                                                                                                                |
| `IconButton`, `IconLink`                                                                                                                           | Round icon-only button or link (`ghost`, `strong` (primary ink at rest), `control`, `media`; sizes `sm` 28px, `md` 32px, `lg` 36px and `xl` 44px, the clip pop-up's actions); `label` is the accessible name and the tooltip.                                                                                                                                                                        |
| `Tooltip`                                                                                                                                          | Label on hover (after 350ms) and keyboard focus, Escape dismisses. `describe` links it as the trigger's description.                                                                                                                                                                                                                                                                                 |
| `InfoTip`                                                                                                                                          | An (i) button with a popover of explanation, instead of help paragraphs.                                                                                                                                                                                                                                                                                                                             |
| `Popover`, `usePopoverClose`                                                                                                                       | Non-modal panel anchored to a trigger: focus moves in, Escape, outside click or Tab out closes it, focus returns. Overlays stack: only the topmost (an InfoTip inside a popover) answers Escape and outside clicks.                                                                                                                                                                                  |
| `Menu`, `MenuItem`, `MenuSeparator`, `MenuLabel`                                                                                                   | Action menu: ↑/↓ wrap, Home/End, type-ahead, Enter/Space, Escape, Tab closes. `checked` items are radio choices with a check mark; `href` items navigate.                                                                                                                                                                                                                                            |
| `StatusChip`, `StatusDot`                                                                                                                          | Quiet status tint with a dot that pulses while running.                                                                                                                                                                                                                                                                                                                                              |
| `SegmentedToggle`                                                                                                                                  | Small single-choice switcher (text or `iconOnly` with tooltips); a radio group with arrow keys.                                                                                                                                                                                                                                                                                                      |
| `FilterChips`, `FilterTag`                                                                                                                         | Status-colored filter chips with counts and an animated active state (a radio group with arrow keys); `FilterTag` is a removable filter ("Jynxzi ✕") with an optional avatar.                                                                                                                                                                                                                        |
| `ThumbPicker`, `useEdgeFade`                                                                                                                       | Row or grid of selectable thumbnails (layouts, caption styles) with a white outline and check mark; `size` `sm`/`md`/`lg` (or `thumbClassName`), `pictureClassName` for a picture narrower than its label, `columns` for grids, `disabled` for the whole group. A row that doesn't fit fades on the side with more to scroll to (`useEdgeFade` in `edge-fade.ts`, also on the start page's presets). |
| `Switch`                                                                                                                                           | On/off `role="switch"` toggle.                                                                                                                                                                                                                                                                                                                                                                       |
| `Avatar`                                                                                                                                           | Round image with an initials fallback, `xs` to `2xl` (64px, the tracked-channels bar).                                                                                                                                                                                                                                                                                                               |
| `SearchField`                                                                                                                                      | Rounded search box: magnifier, clear button, no submit; Escape clears, `shortcut` binds `/`.                                                                                                                                                                                                                                                                                                         |
| `MediaTile`, `MediaChip`                                                                                                                           | 16:9, 9:16 or square cover with overlay slots (corners and center), a `belowCover` row, title (with an optional `titleTooltip`, e.g. the reason) and meta lines, `actions` beside the title (`actionsWrap` lets them drop under it on a narrow tile), optional checkbox, dimmed (70 %), highlighted and failed states, `id`/`ref` for scrolling to it; the whole tile opens `href` or `onOpen`.      |
| `ProgressPill`                                                                                                                                     | Over-the-thumbnail status: running ("56% · ~4 min left" or "Rendering 40%", with a sheen), queued ("Queued · 2nd", or "… in line" with `inLine`), a done check and failed; `size` `md` for 16:9 tiles, `sm` for 9:16 tiles.                                                                                                                                                                          |
| `Card`, `Badge`, `Input`/`Label`/`FieldMessage`, `Notice`, `Dialog`, `ProgressBar`/`Spinner`, `Skeleton`, `EmptyState`, `ErrorState`, `PageHeader` | The earlier primitives, restyled: no shadows or accent strips. `EmptyState` is an icon and a line with no box, and `ErrorState` is laid out the same way (icon, title, message, "Try again"), also with no box.                                                                                                                                                                                      |
| `icons.tsx`                                                                                                                                        | Inline SVG icons on a 24px grid (`HomeIcon`, `DownloadIcon`, `MoreIcon`, …) and the `BrandMark`. No icon dependency.                                                                                                                                                                                                                                                                                 |

`Dialog` has three variants: `panel` (the default: a panel, a bottom sheet on a phone), `bare` (no surface, the content floats on a darker scrim) and `media` (#308: one card for big media, as wide as its content and centred from 1024px, the whole screen below; the clip pop-up). Its focus trap counts a `<details>` element's summary as a Tab stop.

The chat-signal strip (`SignalStrip`) is no longer on any screen since the channels page's redesign (#267); it stays in `ui/` until a screen needs it again.

## Mock mode

`getApiClient()` in `src/lib/api/client.ts` is the only way components reach the API. In mock mode it simulates a server.

- **Timing:** a job is queued for one step (`MOCK_STEP_MS`, 2 s) and then runs the six stages. The audio download takes four steps and reports how far along it is; every other stage takes one. Jobs run one at a time, first in first out, as on the server.
- **Scenarios:** the VOD ID picks the outcome, as in the contract's § 11. For example, `9000000003` finishes with a chat warning, `9000000004` fails, `9000000006` finds nothing, and any other ID gets the example result.
- **Storage:** jobs are kept in `localStorage`, so a reload or a new tab finds them.
- **Fixtures:** the results are in `src/lib/api/fixtures/`.
- **Exports:** the results screen asks for the top 10 exports with the job's automatic settings (its layout, captions and caption style, contract § 6.1a) and remembers their IDs per job in `localStorage`, so coming back shows the same clips instead of rendering them again. Like the server, the mock queues those exports itself when a job finishes, and its highlights video when the job asked for one (#268), so the page gets them back. A job that made no clips gets none requested: each clip shows a frame from its preview video and renders when the user presses Render or Download. The mock renders one at a time, what a user asked for before the automatic ones, each stage taking `MOCK_RENDER_STEP_MS` (0.8 s), so the tiles fill in by rank.
- **Sample videos:** previews and clips play generated test-pattern MP4s from `public/mock-media/`. They're git-ignored and need FFmpeg; create them once with `npm run mock-media`.

## Notes

- **`AGENTS.md`** is written by `next dev` when it detects a coding agent, and points agents at the docs bundled in `node_modules/next/dist/docs/` for the installed version. Commit it if `next dev` updates it, and don't edit the marked block. The repo-wide agent rules are in the root [`AGENTS.md`](../AGENTS.md).
- **Telemetry:** Next.js collects anonymous usage data. CI turns it off with `NEXT_TELEMETRY_DISABLED=1`. To opt out locally, run `npx next telemetry disable`.
- **Generated files** (`.next/`, `next-env.d.ts`, `*.tsbuildinfo`) are git-ignored and recreated by `dev`, `build` and `typecheck`.
