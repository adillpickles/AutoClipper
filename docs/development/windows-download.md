# Windows installer: how it works, build and release

For installing and using the app, see the user guide: [AutoClipper for Windows](../user/windows-app.md). This page is for people changing or shipping the installer.

## What gets installed

`AutoClipper-Setup.exe` (Inno Setup, per-user, no admin) installs to `%LOCALAPPDATA%\Programs\AutoClipper`:

- `AutoClipper.exe`: the native C# launcher (`packaging/windows/launcher/*.cs`).
- `AutoClipper.Window.dll`: AutoClipper's own main window (`AppWindow.cs`, `AppWindowLogic.cs`, `WindowFrame.cs`), with the pinned WebView2 SDK files it needs (`Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll`, the x64 `WebView2Loader.dll` and the SDK's license and notice).
- `setup.html` (`packaging/setup.html`): the page that window shows while the first launch downloads.
- `runtime/uv/uv.exe` (pinned) and `runtime/node/node.exe` (portable Node.js 24).
- `app/`: the Python sources, configs, `uv.lock`, `setup-size.txt` (the first launch's download size) and the prebuilt Next.js standalone app.

The wizard is dark with the purple mark (artwork rendered at build time for 100–200% scaling), uses short plain text (`[Messages]` in the script), has no license gate, folder page or ready page, and ticks the desktop shortcut by default. AutoClipper always installs to `%LOCALAPPDATA%\Programs\AutoClipper`. A `/DIR=` pointing at a folder with someone else's files is refused before anything is deleted or copied (exit code 7, folder untouched): setup only uses a folder that is new, empty, holds its `autoclipper-install.marker`, or is the folder of the AutoClipper install Windows has on record. Upgrades and uninstall only clear `app`, `runtime` and `.venv` in such a folder. Redirected installs aren't supported: if the install folder or a folder that Setup, uninstall or the launcher's setup and repair delete or hand to uv (`app`, `runtime`, `runtime\uv`, `runtime\node`, `runtime\python`, `runtime\uv-cache`, `.venv`, and anything inside the payload folders) is a junction or symlink, each one refuses before touching a file: Setup with exit code 7 (Inno's fixed code for `PrepareToInstall`; the log says `Refusing: <path>`), uninstall before it replays its file log (`Uninstall refused`), and the launcher with exit code 8 (`Setup refused` in `launcher.log`). The launcher also refuses to set up a folder without the marker. Setup needs 64-bit Windows 10 version 1809 (build 17763) or newer. It reserves about 1 GB more than the payload (`ExtraDiskSpaceRequired`) because the first launch fills `.venv` and the uv cache. The Start Menu has one shortcut; **Repair** is Windows' **Modify** button for the app (`ModifyPath` = `AutoClipper.exe --repair`). A repair waits up to 20 seconds for an open AutoClipper to close; if it stays open, the repair stops and says "Close AutoClipper first" (exit code 1, `Repair blocked` in `launcher.log`).

Upgrades clear `app/`, `runtime/uv/` and `runtime/node/` first and keep `.venv`, the caches and the user data. Uninstall removes the program files, `.venv` and `runtime/`, plus any `HKCU\Software\Python\Astral` entry that points into the install folder (left by test builds before setup passed `--no-registry`). User data in `%LOCALAPPDATA%\AutoClipper` stays.

## What the launcher does

- **First launch:** AutoClipper's own window opens at once on [the setup page](#the-setup-page), while the launcher runs `uv python install 3.12 --no-bin --no-registry` (Python stays inside the install folder: no `python3.12.exe` on `PATH`, no registry entry) and `uv sync --locked --no-dev --extra captions` into `.venv`. The bar and its one line ("Downloading AutoClipper: 120 of 276 MB") follow the bytes uv unpacks into its cache, measured against Python's size plus `setup-size.txt`, which `scripts/package_windows.py` computes from `uv.lock` (64-bit Windows wheels of the runtime dependencies and the captions extra). The components fill 8–76% of the bar. If captions fail, setup retries without them and asks once to try again; that retry has its own stretch (76–84%) and line ("Downloading captions: 35 of 70 MB"), counted against `captions_download_bytes` in `setup-size.txt`, so the bar never moves back. A stamp (lockfile hash plus installed extras) lets later launches skip setup, and these never load the setup page. When WebView2 is missing or the window fails, the small dark setup box (`SetupForm.cs`) shows the same progress, errors and buttons, and the app opens in a browser as below. A start that turns out to need a setup only later (a backend that won't start with broken components) moves from the box to the window.
- **When the first launch goes wrong** (`SetupLogic.cs`):
  - *Filtered networks:* uv gets `UV_SYSTEM_CERTS=1`, so it trusts the certificates Windows trusts. The Python side does the same through `truststore` (`cli.py`), for the tools, model and stream downloads. The Node.js server downloads nothing.
  - *Dropped connection:* uv retries for about half a minute (a minute and a half when the network never answers), then the launcher runs it once more unless less than 1 MB arrived in over a minute. Finished packages stay in uv's cache.
  - *Interrupted or damaged setup:* setup always starts from an empty `.venv`, because uv takes a half-written one for a finished one. It then imports the native packages. If uv fails for no known reason or an import fails, it deletes `.venv`, uv's cache and Python and downloads everything once more.
  - *Files held by antivirus:* deleting, swapping and starting files is retried for about four seconds, and components that don't load are tried again after five. Captions that stay blocked don't stop the app from opening; it then makes clips without them.
  - *Disk space:* setup needs 4 bytes free per byte downloaded (about 1.1 GB; measured 861 MB), less what an earlier try left, and says so before it changes anything.
- **C++ runtime:** LightGBM, CTranslate2 and ONNX Runtime need `msvcp140.dll`, `msvcp140_1.dll` and `vcomp140.dll`, which a clean Windows lacks and the wheels don't carry. The `msvc-runtime` package installs Microsoft's redistributable copies into `.venv`, and `autoclipper/__init__.py` adds that folder to the DLL search. `scripts/check_windows_runtime.py` imports each native package and fails if one of these DLLs came from the PC; the smoke test runs it on the installed app.
- **Settings:** creates `%LOCALAPPDATA%\AutoClipper\.env` from a short template (the two Twitch keys and a generated chat salt) with a current-user-only ACL.
- **Servers:** starts `autoclipper serve --desktop` and the Next.js server on `47300` (web) and `47301` (API), falling back to free ports when those are taken (`--strict-ports` turns that off). A backend that stops as it starts gets its Python components checked, and repaired when they're broken, then one more try; a normal launch doesn't wait for that check. The backend only answers its own `Host` (`421` otherwise) and echoes an instance marker. `--desktop` makes the setup checks give app steps ("Add your Twitch keys to `%LOCALAPPDATA%\AutoClipper\.env`...") instead of uv commands.
- **Window:** AutoClipper's own window, a WinForms window hosting WebView2 (the Edge runtime Windows 11 ships). The launcher loads `AutoClipper.Window.dll` by reflection and never references WebView2 itself, so a missing DLL, a missing WebView2 runtime, WebView2 failing to start (or its browser process dying), or the window not showing the app within 75 seconds (it says "Opening AutoClipper..." until then) falls back to the old window: Edge, then Chrome, in app mode with an isolated profile, and, if no app-mode window opens, the handoff's file URL in the browser Windows uses for `http` links plus a small control window. `launcher.log` says which window opened and why. WebView2 starts while the servers do, on a hidden view that closes once the window has its own. Closing the app or control window stops both servers. A second launch focuses the open window over a session-scoped named pipe. The window keeps AutoClipper's own pages (loopback `http`); web links, including `target="_blank"` ones, open in the default browser, and other schemes are ignored. Its size, position and maximized state are saved in `app-window/placement.txt` and put back on the next launch if that spot is still on a screen (otherwise 1360 x 860 at 100%, scaled to the primary monitor and centred). The window is per-monitor DPI aware (Per-Monitor V2, set with `SetThreadDpiAwarenessContext` on the window's thread only), so it stays sharp at 125%, 150% and on mixed-scale monitors and resizes when dragged to a monitor with another scale; the launcher's setup, error and control windows stay system DPI aware with their fixed layouts. A video's full-screen button fills the screen. DevTools and the right-click menu's Inspect are off; the rest of the right-click menu stays (copy, paste a VOD link). The app window signs in the same way as the browser: it opens a fresh handoff file (below), the only `file:` page it allows, and counts as ready once a loopback app page loads with a 2xx or 3xx status.
- **Desktop API session (#364):** each backend start gets a fresh token through its process environment. The launcher verifies the backend's signed response to a readiness challenge, then opens a current-user-only handoff file under `%LOCALAPPDATA%\AutoClipper\state`. The file submits a ticket that expires after 90 seconds and can be used once. The backend issues an HttpOnly cookie and opens the app. Reopening from the fallback control window creates a fresh ticket. The launcher removes the handoff file on exit. The session token stays out of browser arguments, logs and `/runtime-config.js`.
- **Main window's frame:** the page reaches the window's top edge and draws its minimize, maximize and close buttons ([below](#the-window-without-a-title-bar)).
- **Title bars:** the launcher's other windows use the native Windows title bar with dark mode and, on Windows 11, the DWM caption colour set to `--surface-canvas` (#0e0e10) with a #232327 border and #fafafa text, so they match the app. Windows 10 ignores the caption colour and shows its standard dark title bar. The browser fallback draws its own frame and ignores DWM colours, theme-color and the manifest outside an installed web app; `--force-dark-mode` keeps that frame dark (#1f2020 active).
- **Errors:** a dark error window that says what to do in one or two plain sentences (no paths or traces). **Open logs** shows the logs folder. **Copy details** copies the app and Windows versions, the step, free space and the error, with the user's folder shown as `~` and keys, tokens and proxy logins hidden; the same text is in `launcher.log` for headless runs. Setup failures offer **Try again**, server failures **Repair**. During a setup in AutoClipper's window the error shows on the setup page with the same text and buttons, and Try again or Repair runs in the same window; the small box starts AutoClipper again for it (`--repair`).

User data in `%LOCALAPPDATA%\AutoClipper\`: `.env`, `data/`, `artifacts/`, `tools/` (FFmpeg, TwitchDownloaderCLI), `logs/` (`launcher.log`, `setup.log`, `backend.log`, `web.log`), `app-window/` (the main window's WebView2 profile and saved position) and `edge-profile/` (the browser fallback's profile). Both profile folders hold the signed-in session cookie, so the launcher gives each a current-user-only ACL before using it. Until the WebView2 window has shown the app once (`app-window/never-opened` is there), the launcher copies the browser profile's `Default\Local Storage` (per-job trims and exports, layout, sidebar) into it, so upgrading from the browser window keeps that page data; after that the two profiles are separate.

### The window without a title bar

The main window keeps Windows' own frame (`WS_CAPTION` and the rest), so snapping, the shadow, rounded corners, Alt+F4 and the taskbar's menu are Windows' own. `WindowFrame.cs` answers `WM_NCCALCSIZE` so that the page also gets the title bar's part. Maximized, that ends at the screen's edge and leaves a sliver for a taskbar that hides itself.

- **Moving it:** the page's top row has the CSS `app-region: drag`; dragging, double-clicking and right-clicking it do what a title bar does. That needs WebView2 120 or newer (`IsNonClientRegionSupportEnabled`). With an older one the window keeps its title bar, the page isn't told about the window, and `launcher.log` says so.
- **Resizing from the top:** the page covers Windows' own top edge, so a 5 px strip that draws nothing (`TopEdge`) lies over it and passes the mouse on. It's gone while the window is maximized.
- **The buttons:** the window sets `<html data-window="windows">` before a page's first paint, and `data-maximized` while it's maximized. The page draws the buttons (`web/src/components/window/`, or the setup page's own) and sends `minimize`, `maximize` (also restores) or `close` as a web message. The window takes only these three words from the app, and only from the app's own address.
- **A page without them:** while the window opens, and when a page failed to load, crashed or hangs, the window draws the same three buttons itself (`StandInBar`). It asks every page that finished loading whether it has `[data-window-controls]`.
- **WinForms** still thinks there's a title bar and would make the window 31 px taller each time it comes back from maximized, minimized or full screen. `AppWindow` keeps the size Windows gives it instead.
- Windows 11's snap layouts don't pop up over the maximize button, because the page draws it. Win+Z and dragging to an edge work.

**A window on another system** uses the same pages. On a Mac (`<html data-window="mac">`) they draw no buttons and leave 78 x 32 px free at the top left. The host has to:

1. Make the page fill the window under a transparent title bar, with the system's three buttons inside those 78 x 32 px.
2. Set `data-window="mac"` on `<html>` when the document starts, for the setup page and the app.
3. Move the window itself, because WKWebView ignores `app-region`: on a mouse press inside `.window-drag` that isn't on a link, button, field, `[tabindex]`, `.window-no-drag`, `[role="dialog"]` or `[data-floating-panel]`, start a window drag, and zoom on a double-click.

### The setup page

`packaging/setup.html` is one self-contained file (its styles, font and pictures are inside it) and asks for nothing from the network. It knows nothing about Windows: the launcher sends it events and it sends single words back, so a launcher for another system can use the same file. `SetupScreen.cs` is the Windows side of it, and shows the same state in the small box when the window can't open.

Events are JSON objects. On Windows they arrive as WebView2 messages; elsewhere a launcher calls `show(event)` on the page, and words go to a `launcher` message handler (WKWebView):

| `event` | Fields | The page shows |
|---|---|---|
| `progress` | `heading`, `status`, `percent` (0-100), `intro` | the bar and its line; with `intro` true on the first one, the welcome too |
| `error` | `heading`, `message`, `action` (`"retry"`, `"repair"` or `null`), `details`, `logs` (whether those buttons show) | the error and its buttons |
| `question` | `heading`, `message` | the question with Yes and No |
| `copied` | | "Copied" on the Copy details button |
| `ready` | | the rest of the welcome, then it fades out and answers `continue` |

The page answers with one word: `skip` or `seen` (the welcome was skipped or is over), `continue` (it has faded out; open the app), `retry`, `repair`, `copy`, `logs`, `close`, `yes` or `no`. In a window without a title bar it also sends the [window's buttons](#the-window-without-a-title-bar): `minimize`, `maximize` and `close`. The launcher opens the app after 40 seconds even without a `continue`. A double-click on Try again or Repair counts once. Text from the launcher is only ever set as text.

WebView2 gets 75 seconds to show the page, as long as the app gets. After 3 seconds the window says "Opening AutoClipper..." by itself. When the time is up the small setup box takes over, and the app opens in the browser this time.

The window allows the setup page's own `file:` address and nothing else until the app opens, and listens to its words only while it's showing. Whether the welcome was seen or skipped is kept in `app-window/intro.txt`, so someone who closes the window after it isn't greeted twice, not even when setup was over and only the app hadn't shown yet. The first app page then finds it as `autoclipper.first-run` (`intro` or `skipped`) in its `localStorage`: the web app's welcome screen (`web/src/components/onboarding/`) starts at its first step instead of greeting again, and holds Home back until it has decided (`web/src/lib/onboarding.ts`). It's removed when the welcome screen is over and never leaves the PC. Only a first setup greets: anything that was opened before says "Updating AutoClipper".

### Flags

Launcher flags, for testing: `--web-port`, `--api-port`, `--strict-ports`, `--data-dir` (or `AUTOCLIPPER_APP_DATA_DIR`), `--browser` (the fallback browser), `--no-browser`, `--mock` and `--repair`. `AUTOCLIPPER_WINDOW=browser` skips AutoClipper's own window and opens the browser's app window, to try the fallback; `AUTOCLIPPER_WINDOW=devtools` keeps AutoClipper's window and turns DevTools on, for debugging. `AUTOCLIPPER_LAUNCHER_QUIET=1` (or `true`) is for automated tests only: every launcher window opens off-screen, without a taskbar button and without taking focus, and the "AutoClipper is open" flag the installer looks for stays off; never set it in normal use.

```powershell
& "$env:LOCALAPPDATA\Programs\AutoClipper\AutoClipper.exe" --web-port 3810 --api-port 3811 --data-dir C:\Temp\ac-data --mock
```

## Build

The installer is built from the committed files at `HEAD` with `scripts/package_windows.py`, Windows' built-in .NET Framework C# compiler (`csc.exe`), Node.js 24 LTS and [Inno Setup 6](https://jrsoftware.org/isinfo.php):

```powershell
uv run --no-project --python 3.12 python scripts/package_windows.py --version v0.1.0 --output-dir dist
```

This writes `dist/AutoClipper-Setup.exe` (target under 150 MB). The script:

1. Exports the committed Python sources, configs, `.env.example` (checking its secrets are empty), `README.txt`, `setup.html` and `AutoClipper.ico` with `git archive HEAD`, and writes `version.txt` and `setup-size.txt`.
2. Downloads and SHA-256-checks the pinned `uv.exe`, portable `node.exe` and the `Microsoft.Web.WebView2` NuGet package (from nuget.org), cached between runs (`--uv-exe` / `--node-exe` / `--webview2-nupkg` override them).
3. Exports the committed `web/` sources, runs `npm ci` and `npm run build` with `AUTOCLIPPER_STANDALONE=1` (dev and sample variables stripped), and copies `.next/standalone`, `.next/static` and `public` without links or `.map` source maps.
4. Compiles the launcher (`/target:winexe`, x64, embedded icon), then stages the WebView2 SDK files and compiles `AutoClipper.Window.dll` (`/target:library`) against them and the launcher. Only that DLL references WebView2.
5. Renders the wizard artwork and runs `ISCC.exe` (or `--iscc <path>`) on `packaging/windows/AutoClipper.iss`.

## Release workflow

`.github/workflows/release.yml` runs on `windows-latest`. Each run runs the packaging and launcher tests, builds the installer, checks its size, runs the headless smoke test (`scripts/smoke_windows_installer.py`: install, `401` for unauthenticated health, jobs and preflight requests, the `421` Host check, `/runtime-config.js`, the C++ runtime check, second-launch focus, the refused foreign folder, the blocked repair, `runtime` and then `.venv` as junctions to a sentinel folder outside the install (upgrade, repair and uninstall each refuse and the sentinel stays byte-for-byte the same), process cleanup, the app window's files, then `--check-window`: AutoClipper opens once with its own WebView2 window, which must sign in through the handoff and show the app without falling back, and stop everything when closed, then upgrade and uninstall; a failing Setup or uninstall step prints the end of its `/LOG`) and uploads `AutoClipper-Setup.exe` as a workflow artifact.

- **Pull requests** run it only when packaging inputs change: `packaging/**`, the packaging scripts and their tests, the workflow, `.python-version`, `pyproject.toml`, `uv.lock`, the web build config and lockfile, and the two desktop web files.
- **Nightly** (06:17 UTC) and **`workflow_dispatch`** run it on the branch, so backend and web changes still get a Windows build within a day. Neither creates a release.
- **Version tags** (`v*`, such as `v0.1.0`) also attach the installer to a **draft** GitHub release for the owner to check and publish. Tags with a hyphen (`v0.1.0-rc.1`) are marked as prereleases.
