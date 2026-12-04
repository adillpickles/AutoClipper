# Landing page

The public landing page at <https://adillpickles.github.io/AutoClipper/>. Plain HTML, CSS and a few lines of JavaScript; no build step. [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) publishes this folder to GitHub Pages on every push to `main` that touches it.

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
| `styles.css` | Styles; tokens copied from `web/src/app/globals.css` |
| `main.js` | The hero's rotating phrase, the scroll motion, copy buttons for the setup commands, and the demo video's play-when-visible (the page works without it) |
| `assets/shot-*.webp` | App screenshots from a 1440×900 window at 2× (`shot-results-crop.webp` is the phone crop of the hero; `shot-try.webp` is the sample app with its tour, for **Try it yourself**) |
| `vercel.json` | Vercel settings when the page is deployed there: clean URLs, a week's cache for `assets/` ([deploy](../docs/development/deploy.md)) |
| `assets/clip-*.webp`, `assets/step-clip.webp` | Frames from rendered 9:16 clips |
| `assets/step-*.webp` | Crops of the app for the "How it works" steps |
| `assets/demo.mp4`, `assets/demo.webm`, `assets/demo-poster.webp` | The silent 30-second walkthrough (H.264 and VP9) and its poster; `.gitignore` allows exactly these two video files |
| `assets/og.png` | 1200×630 social preview image |
| `assets/fonts/` | The Latin subset of Inter (SIL Open Font License 1.1, from `@fontsource-variable/inter`, the font the app uses) |

## Motion

Subtle and opt-in. The inline script in `<head>` adds `motion` to `<html>` only when JavaScript runs, `IntersectionObserver` exists and the visitor hasn't asked for reduced motion; every animated style in `styles.css` is keyed on it, so without JavaScript or with reduced motion the page is static and fully visible.

- **Hero phrase:** the headline's last words cycle every 2.5 s ("clips worth posting.", "a week of posts.", "your best moments.", "a highlights reel."). All phrases sit in one grid cell, so the headline keeps the size of the largest and never shifts; on screens up to 420px the headline scales so the longest phrase stays on one line. Only the first phrase is in the accessible name (the others are `aria-hidden`). It pauses while it's off screen, while the tab is in the background and while the mouse is over the headline. To change a phrase, edit the `.rotator-word` spans in `index.html` and check the longest one still fits on one line at 320px.
- **Scroll reveals:** section headings, the clips, the steps, the Try it yourself picture, the demo, the screens and the download cards fade and rise in (480 ms, 40 ms stagger when several arrive together, 600 ms at most). Blocks already on screen when the page loads are never hidden. The list of selectors is `REVEAL` in `main.js`.
- **Hero shot:** starts slightly smaller and tilted back, and settles flat over the first half-screen of scrolling; it then stays flat.

## Updating

The current pictures come from the app running on real data: Jynxzi's VOD 2948173299 (results, pop-up, editor, highlights and two of the clips), his VOD 2947333912 (the word-game clip) and jasontheween's VOD 2944714058 (the step 4 clip).

- **Screenshots:** run the app on real data, capture the dark UI in a 1440×900 window at device scale 2, and save WebP (`quality` about 80) under ~250 KB each. Pick clips whose captions are fine to publish. When a picture's size changes, update its `width` and `height` in `index.html`.
- **"Ranked moments" chart:** an inline SVG drawn from one analysis result's `activity` arrays (chat and loudness per window) and its top 10 candidates. Regenerate it from `GET /api/v1/jobs/{job_id}/result` if the pictured stream changes.
- **Demo video:** record the path start page → paste a VOD link → setup → results → clip pop-up (play it) → editor → export with Playwright's video recording at 1440×900, keep it 20–30 s, and encode it silent as H.264 MP4 (`-movflags +faststart`) and VP9 WebM, each under ~4 MB, plus a WebP poster frame. The two video files are over the 500 KB `check-added-large-files` hook limit, so a commit that replaces them needs `SKIP=check-added-large-files`. The `<video>` has no `autoplay` attribute and `preload="none"`: `main.js` plays it while it's on screen and leaves it paused for visitors who prefer reduced motion.
- **Download link:** both "Download for Windows" buttons point at `https://github.com/adillpickles/AutoClipper/releases/latest`.
- **Try it yourself** (#347): the section after "How it works" (and the hero's "Try the sample") opens the web app in sample mode with its guided tour, `https://autoclipper-sample.vercel.app/jobs/<job_id>/results?tour=1` for Kai Cenat's and caseoh_'s streams. If the Vercel project gets another name, change the three links in that section. Its picture is the sample app's clip pop-up with the tour's "Why it was picked" step, taken from the sample build (`docs/development/deploy.md` § Checking a sample build locally).
- Keep the page free of frameworks and third-party scripts, and its total weight (with the video) under ~8 MB.
