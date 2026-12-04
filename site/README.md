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
| `main.js` | Copy buttons for the setup commands, and the demo video's play-when-visible (the page works without it) |
| `assets/shot-*.webp` | App screenshots from a 1440×900 window at 2× (`shot-results-crop.webp` is the phone crop of the hero) |
| `assets/clip-*.webp`, `assets/step-clip.webp` | Frames from rendered 9:16 clips |
| `assets/step-*.webp` | Crops of the app for the "How it works" steps |
| `assets/demo.mp4`, `assets/demo.webm`, `assets/demo-poster.webp` | The silent 30-second walkthrough (H.264 and VP9) and its poster; `.gitignore` allows exactly these two video files |
| `assets/og.png` | 1200×630 social preview image |
| `assets/fonts/` | The Latin subset of Inter (SIL Open Font License 1.1, from `@fontsource-variable/inter`, the font the app uses) |

## Updating

The current pictures come from the app running on real data: Jynxzi's VOD 2948173299 (results, pop-up, editor, highlights and two of the clips), his VOD 2947333912 (the word-game clip) and jasontheween's VOD 2944714058 (the step 4 clip).

- **Screenshots:** run the app on real data, capture the dark UI in a 1440×900 window at device scale 2, and save WebP (`quality` about 80) under ~250 KB each. Pick clips whose captions are fine to publish. When a picture's size changes, update its `width` and `height` in `index.html`.
- **"Ranked moments" chart:** an inline SVG drawn from one analysis result's `activity` arrays (chat and loudness per window) and its top 10 candidates. Regenerate it from `GET /api/v1/jobs/{job_id}/result` if the pictured stream changes.
- **Demo video:** record the path start page → paste a VOD link → setup → results → clip pop-up (play it) → editor → export with Playwright's video recording at 1440×900, keep it 20–30 s, and encode it silent as H.264 MP4 (`-movflags +faststart`) and VP9 WebM, each under ~4 MB, plus a WebP poster frame. The two video files are over the 500 KB `check-added-large-files` hook limit, so a commit that replaces them needs `SKIP=check-added-large-files`. The `<video>` has no `autoplay` attribute and `preload="none"`: `main.js` plays it while it's on screen and leaves it paused for visitors who prefer reduced motion.
- **Download link:** both "Download for Windows" buttons point at `https://github.com/adillpickles/AutoClipper/releases/latest`.
- Keep the page free of frameworks and third-party scripts, and its total weight (with the video) under ~8 MB.
