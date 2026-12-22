# Demo runbook

How to run the live AutoClipper demo from start to finish on one page.

## Before the demo

- **App ready:** the installed Windows app ([Windows guide](user/windows-app.md); the first launch downloads its components, about 280 MB, once), or the source setup from [README Getting started](../README.md#getting-started) (install Git, uv and Node.js 24, then clone the repository).
- **Twitch keys saved:** in the Windows app open **Settings > Twitch keys**, paste both keys and click **Save and check** (or use the welcome screen's Twitch step). From source, use the same page, or set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` in `.env`. The keys are free: [how to get them](user/windows-app.md#add-your-twitch-keys).
- **Tools installed:** the Windows app's welcome screen downloads FFmpeg and TwitchDownloaderCLI. From source, run `uv run autoclipper setup-tools` (the demo scripts do this, and the app's setup icon installs missing tools).
- **One analysis already finished:** Twitch VOD `2941757172` is the VOD the whole demo path ran on end to end. Analyze it the day before, so its clips are ready ([what to open](#what-to-open)).

## Start the app

| How | Start | Address it opens | Stop |
|---|---|---|---|
| Windows app | Open **AutoClipper** from the Start menu (or desktop) | Its own window, serving `http://127.0.0.1:47300` by default (API `47301`); a free port if taken | Close the AutoClipper window |
| Windows, from source | Double-click `scripts/demo.cmd` (or `powershell -ExecutionPolicy Bypass -File scripts/demo.ps1`) | Browser opens `http://localhost:3000`; API docs at `http://127.0.0.1:8000/docs` | Close the two AutoClipper windows |
| macOS / Linux | `bash scripts/demo.sh` | Browser opens `http://localhost:3000`; API docs at `http://127.0.0.1:8000/docs` | Press Ctrl+C in the terminal |

The scripts also copy `https://www.twitch.tv/videos/2941757172` to the clipboard. Re-running either script is safe: finished setup steps are skipped.

## What to open

A finished analysis of Twitch VOD 2941757172. If it isn't in the **Library** yet, paste `https://www.twitch.tv/videos/2941757172` into **Stream, video or channel link** on **Home** ahead of time, click **Continue**, then **Find moments**, and wait until the analysis shows **Done** and its clips have finished rendering.

## Click path

1. Open **Library** in the sidebar. Finished analyses show **Done**; narrow the list with the **Done** chip or **Search analyses**.
2. Click the analysis to open its results: the top clips (5 to 20, by the stream's length) in **Grid**, with **List** and **Timeline** views beside it.
3. Click a clip's cover to open its pop-up, then click the play button on the video to play the captioned clip.
4. Click **Edit clip** in the pop-up to open the editor.
5. Nudge the start and end on the timeline: drag the **Clip start** and **Clip end** handles, or focus one and press ←/→ (0.1 s; Shift: 1 s). Or move the playhead to a spot and click **Set start to playhead** (I) or **Set end to playhead** (O). **Play selection** (Space) plays the trimmed range; **Reset** puts the clip's own trim, layout, captions and framing back.
6. Click **Export**. The button shows **Exporting** with its percentage while the clip renders; when it finishes, **Download** and Share replace it. Click **Download** to save the clip.
7. Click **Back to results** (the arrow in the editor's top bar), close the clip's pop-up, then click **Highlights video**.
8. In the dialog, tick the **Moments** to include, pick **Stream order** or **Best first** (or drag the clips under **Play order** into your own), then click **Make highlights video**. When it is ready, play it in the dialog and click **Download**.

## If something goes wrong

| Problem | What to do |
|---|---|
| The analysis fails or is slow | Open an already finished analysis (marked **Done**) from the **Library**. Start any new analysis well before the demo. |
| The app won't start | Stop it and run the start command again (finished setup steps are skipped). Check the address: `http://localhost:3000` for the scripts (`http://127.0.0.1:8000/docs` for the API), or the AutoClipper window for the Windows app. If a port is taken, the scripts stop or offer to stop the other server; choose another port with `-ApiPort` / `-WebPort` (Windows) or `--api-port` / `--web-port` (macOS/Linux). Windows app: close the window and open AutoClipper again; if it still fails, run **Repair** (Windows **Settings > Apps > Installed apps**, **AutoClipper** > **Modify**). |
| Twitch links need keys | The scripts print `Twitch links need keys` when the keys are missing from `.env`. Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` and run the start command again, or open **Settings > Twitch keys** and click **Save and check**. |
| No network or Twitch is down | Open the sample app: <https://tryautoclipper.vercel.app/?tour=1> |
