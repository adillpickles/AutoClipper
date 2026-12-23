# Landing page

The public landing page at <https://getautoclipper.vercel.app/> uses plain HTML, CSS and JavaScript. Its **Try it** button links to the [sample app](https://tryautoclipper.vercel.app/?tour=1), deployed as a separate Vercel project from the same repository.

## Deploy

The Vercel project is `autoclipper-site`, imported from `adillpickles/AutoClipper` with production branch `main`, root directory `site`, framework preset **Other** and output directory `.`, and `getautoclipper.vercel.app` added under **Settings → Domains**. The landing page requires no install command, build command or environment variables. Every push to `main` redeploys it. The [sample app deployment](../docs/development/deploy.md) uses the `web` root and its own project settings.

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) forwards visitors from the old GitHub Pages address to this page, so links shared before the move still work.

It uses the web app's design language: the tokens, Inter, radii and dark canvas from [`web/src/app/globals.css`](../web/src/app/globals.css), the white pill for the main action, the start page's pink and violet glow, and no shadows. Every picture on it is the real app or a real clip it made.

## Preview locally

```bash
python -m http.server 8765 --directory site   # then open http://127.0.0.1:8765
```

Opening `index.html` directly also works, but some browsers block the font over `file://`.

## Files

| Path | What it is |
| --- | --- |
| `index.html` | The page, including the Open Graph tags and the inline "ranked moments" chart |
| `config.js` | The outside URLs (the hosted sample app, the Windows and Mac downloads and the repository) and the clip loops; see [Links](#links) |
| `styles.css` | Styles; tokens copied from `web/src/app/globals.css` |
| `main.js` | Applies `config.js` to the links, the Mac download's pop-up, the hero's rotating phrase, the scroll motion, the clip loops, the Try it yourself walkthrough loop and the demo video's play-when-visible (the page works without it) |
| `assets/shot-*.webp` | App screenshots, most from a 1440×900 window at 2× (`shot-results-crop.webp` is the phone crop of the hero; `shot-try.webp` is the sample app with its tour on the "Why it was picked" step, the poster of **Try it yourself**) |
| `assets/clip-*.webp` | The three clip tiles' stills: the first frame of each tile's loop in `sample-data-v2`, 600×1067 WebP, under 50 KB each |
| `assets/step-clip.webp` | A frame from a rendered 9:16 clip |
| `assets/step-*.webp` | Crops of the app for the "How it works" steps |
| `assets/demo.mp4`, `assets/demo.webm`, `assets/demo-poster.webp` | The silent 30-second walkthrough (H.264 and VP9) and its poster |
| `assets/try-walkthrough.webm`, `assets/try-walkthrough.mp4` | The silent ~17-second loop of the sample for **Try it yourself** (VP9, and H.264 where VP9 can't play), 1440×900, under 500 KB each. `.gitignore` allows exactly these and the two demo files |
| `assets/og.png` | 1200×630 social preview image |
| `assets/fonts/` | The Latin subset of Inter (SIL Open Font License 1.1, from `@fontsource-variable/inter`, the font the app uses) |

## Motion

Subtle and opt-in. The inline script in `<head>` adds `motion` to `<html>` only when JavaScript runs, `IntersectionObserver` exists and the visitor hasn't asked for reduced motion; every animated style in `styles.css` is keyed on it, so without JavaScript or with reduced motion the page is static and fully visible.

- **Hero phrase:** the headline's last words cycle every 2.5 s ("clips worth posting.", "a week of posts.", "your best moments.", "a highlights reel."). All phrases sit in one grid cell, so the headline keeps the size of the largest and never shifts; on screens up to 420px the headline scales so the longest phrase stays on one line. Only the first phrase is in the accessible name (the others are `aria-hidden`). It pauses while it's off screen and while the tab is in the background (not on hover: a resting mouse made it look stuck). To change a phrase, edit the `.rotator-word` spans in `index.html` and check the longest one still fits on one line at 320px.
- **Scroll reveals:** section headings, the clips, the steps, the Try it yourself walkthrough, the demo, the screens and the download card fade and rise in (480 ms, 40 ms stagger when several arrive together, 600 ms at most). Blocks already on screen when the page loads are never hidden. The list of selectors is `REVEAL` in `main.js`.
- **Hero shot:** starts slightly smaller and tilted back, and settles flat over the first half-screen of scrolling; it then stays flat.
- **Clip loops:** each tile in "Clips, ready to post" plays a few muted seconds of its clip, streamed from the sample app, while at least a third of it is on screen and the tab is visible; it pauses otherwise. Nothing loads with reduced motion. The still stays underneath and the clip fades in once it's actually playing, so a slow, missing or blocked sample host just leaves the still. A round pause button beside the heading appears once a clip plays: it stops and restarts all three (Space or Enter work too), and the choice holds while scrolling and for the rest of the visit (session storage).
- **Try it yourself walkthrough:** the same rules for the sample walkthrough (`try-walkthrough.*`): it loops muted over `shot-try.webp` while on screen, never loads with reduced motion, leaves the picture if it can't play, and has its own pause button on the picture's corner.

## Links

Every outside URL lives in [`config.js`](config.js):

- `sampleApp`: the hosted sample app. Every "Try it" / "Try the sample" link opens `<sampleApp>/?tour=1`, which starts the sample's tour on its first stream (no job IDs in the link). "See the math on a real stream" (How it works) opens `<sampleApp>/how-it-works` (`data-link="math"`).
- `downloadWindows`: the Windows installer, `releases/latest/download/AutoClipper-Setup.exe`. Both "Download for Windows" buttons start the download, so a published release with that asset must exist before the page goes live.
- `downloadMac`: the Mac app, `releases/download/<tag>/AutoClipper.dmg`. It's [built and uploaded by hand](../docs/development/mac-app.md#5-release-it), so the link names the release that has it instead of the latest one.
- `repo`: the GitHub repository. The header GitHub icon and footer "Source on GitHub" open it; "Releases" and "All releases" open `<repo>/releases` (`data-link="releases"`), "run it from source" opens `<repo>#getting-started` (`data-link="source"`), and the two guides open `<repo>/blob/main/docs/user/windows-app.md` and `mac-app.md` (`data-link="guideWindows"` and `"guideMac"`).
- `loops`: the three clip tiles, in page order, as paths inside the sample app (`sample/media/<job_id>/<candidate>.mp4`) and the seconds to loop. No video goes into git.

The header's "Download" goes to the "Get AutoClipper" card on the page, which has both downloads.

`main.js` applies these to every link marked `data-link`. The same URLs sit in those links' `href`s for visitors without JavaScript. `uv run pytest tests/test_site.py` finds every call to action by section and name and fails if one lost its marker or its `href` drifted from `config.js`. [`site.yml`](../.github/workflows/site.yml) runs it, and a syntax check of the two scripts, on every pull request that touches `site/`.

## Mac steps

macOS stops AutoClipper the first time, because it isn't registered with Apple. So "Download for Mac" also opens a pop-up (`#mac-steps`) with the three steps, and "See the steps" on the download card opens it again. Its small pictures are drawn in `styles.css`. Without JavaScript the link still downloads, and the Mac guide next to it has the steps. When the steps change, change them in [the guide](../docs/user/mac-app.md) too.

## Updating

The current pictures come from the app running on real data: Jynxzi's VOD 2948173299 (results, pop-up, editor and highlights) and jasontheween's VOD 2944714058 (the step 4 clip). The clip tiles come from `sample-data-v2`: Kai Cenat's "KAI VS SPEED" VOD 2939504732 (`job_0bd9a900ca7519de`, clips 2 and 6) and caseoh_'s "LOSING MY MIND" VOD 2947692748 (`job_50749a851f9fa759`, clip 1). `shot-try.webp` is the sample app on `sample-data-v2`: Kai Cenat's clip 1 open in its pop-up at the tour's step 2 (open `<sample app>/?tour=1` in a fresh browser at 1440×900, device scale 2, click clip #1).

- **Screenshots:** run the app on real data, capture the dark UI in a 1440×900 window at device scale 2, and save WebP (`quality` about 80) under ~250 KB each. Wait until every clip is ready, and pick clips whose captions, and the chat shown on the stream, are fine to publish. No viewer's or other player's name may be readable, on the clip covers either: check on-stream chat, scoreboards and kill feeds at full size. That's why the highlights picture shows choosing the moments, not the finished video, and why `shot-results.webp` is a 1320×825 window saved 1800 px wide. When a picture's size changes, update its `width` and `height` in `index.html`.
- **"Ranked moments" chart:** an inline SVG drawn from one analysis result's `activity` arrays (chat and loudness per window) and its top 10 candidates. Regenerate it from `GET /api/v1/jobs/{job_id}/result` if the pictured stream changes.
- **Demo video:** record the path start page → paste a VOD link → setup → results → clip pop-up (play it) → editor → export with Playwright's video recording at 1440×900, keep it 20–30 s (cut the waits for the analysis and the export, and any stretch of the clip where a name is readable), and encode it silent as H.264 MP4 (`-movflags +faststart`) and VP9 WebM, each under ~4 MB, plus a WebP poster frame. The two video files are over the 500 KB `check-added-large-files` hook limit, so a commit that replaces them needs `SKIP=check-added-large-files`. The `<video>` has no `autoplay` attribute and `preload="none"`: `main.js` plays it while it's on screen and leaves it paused for visitors who prefer reduced motion.
- **Clip loops:** they point at `sample-data-v2`. A later sample set changes the job IDs, so redo the tiles with it:
  1. Unpack the set and read `index.json` for each job's `media/<job_id>/<candidate>.mp4`.
  2. Pick three clips with clean captions and a lively 7-second stretch where a caption is on screen (skip dark cutscenes), and write their paths and `from`/`to` seconds in `config.js`.
  3. Replace each `assets/clip-*.webp` with its clip's frame at `from`: `ffmpeg -ss <from> -i <clip>.mp4 -frames:v 1 -vf scale=600:1067 -c:v libwebp -quality 80 <still>.webp` (about 30–45 KB).
  4. Update the tiles' labels (the clip's title), streamer names and `alt` text in `index.html`, then run `uv run pytest tests/test_site.py`.
- **Try it yourself walkthrough:** record the sample app headlessly with Playwright's `recordVideo` at 1440×900, from a sample-mode build (`npm run build:sample`) on a spare port. Mark the tour as seen first (`localStorage["autoclipper.sample-tour.seen"] = "1"`) so no tour cards show. Show the pointer with a small DOM overlay (a cursor that glides to each target and pulses on click), and open the editor once before recording starts so it loads at once. The path: results → open a clip → play a few seconds → Edit clip → drag both trim handles → Export until "Clip ready" → back (close the reopened pop-up) → Highlights video → Keep exploring, ending where it started so the loop is seamless. Speed it up 2× and encode both formats under 500 KB each: `ffmpeg -ss <start> -t <length> -i rec.webm -vf "setpts=PTS/2,fps=25" -an -c:v libvpx-vp9 -b:v 0 -crf 50 -row-mt 1 try-walkthrough.webm` and `… -c:v libx264 -preset slow -crf 33 -pix_fmt yuv420p -movflags +faststart try-walkthrough.mp4`. Check that no profane captions are on screen.
- Keep the page free of frameworks and third-party scripts, and its total weight (with the videos) under ~8 MB.

## Used by the repository README

The [README](../README.md) shows `assets/shot-start.webp`, `shot-results.webp`, `shot-popup.webp`, `shot-editor.webp` and `shot-highlights.webp` by relative path, so renaming one breaks it. Its two other images live in `docs/img/`:

- `title-card.svg`: the hero's headline as an animated banner, one rotating phrase at a time (static under reduced motion). `uv run scripts/make_title_card.py` draws it from `assets/fonts/` with its own throwaway environment; the text is converted to outlines because GitHub blocks fonts in repo SVGs. Change the phrases there when they change in `index.html`.
- `walkthrough.gif`: `assets/demo.mp4` at 1.5× speed, 720 px wide, 12 fps (about 3 MB): `ffmpeg -i assets/demo.mp4 -filter_complex "setpts=PTS/1.5,fps=12,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" walkthrough.gif`.

The GIF is over the 500 KB hook limit, so a commit that replaces it needs `SKIP=check-added-large-files`. Keep the README's images under 10 MB in total.
