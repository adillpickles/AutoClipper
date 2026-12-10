# Windows installer: how it works, build and release

For installing and using the app, see the user guide: [AutoClipper for Windows](../user/windows-app.md). This page is for people changing or shipping the installer.

## What gets installed

`AutoClipper-Setup.exe` (Inno Setup, per-user, no admin) installs to `%LOCALAPPDATA%\Programs\AutoClipper`:

- `AutoClipper.exe`: the native C# launcher (`packaging/windows/launcher/*.cs`).
- `runtime/uv/uv.exe` (pinned) and `runtime/node/node.exe` (portable Node.js 24).
- `app/`: the Python sources, configs, `uv.lock`, `setup-size.txt` (the first launch's download size) and the prebuilt Next.js standalone app.

The wizard is dark with the purple mark (artwork rendered at build time for 100–200% scaling), uses short plain text (`[Messages]` in the script), has no license gate, folder page or ready page, and ticks the desktop shortcut by default. AutoClipper always installs to `%LOCALAPPDATA%\Programs\AutoClipper`. A `/DIR=` pointing at a folder with someone else's files is refused before anything is deleted or copied (exit code 7, folder untouched): setup only uses a folder that is new, empty, holds its `autoclipper-install.marker`, or is the folder of the AutoClipper install Windows has on record. Upgrades and uninstall only clear `app`, `runtime` and `.venv` in such a folder. Redirected installs aren't supported: if the install folder or a folder that Setup, uninstall or the launcher's setup and repair delete or hand to uv (`app`, `runtime`, `runtime\uv`, `runtime\node`, `runtime\python`, `runtime\uv-cache`, `.venv`, and anything inside the payload folders) is a junction or symlink, each one refuses before touching a file: Setup with exit code 7 (Inno's fixed code for `PrepareToInstall`; the log says `Refusing: <path>`), uninstall before it replays its file log (`Uninstall refused`), and the launcher with exit code 8 (`Setup refused` in `launcher.log`). The launcher also refuses to set up a folder without the marker. Setup reserves about 1 GB more than the payload (`ExtraDiskSpaceRequired`) because the first launch fills `.venv` and the uv cache. The Start Menu has one shortcut; **Repair** is Windows' **Modify** button for the app (`ModifyPath` = `AutoClipper.exe --repair`). A repair waits up to 20 seconds for an open AutoClipper to close; if it stays open, the repair stops and says "Close AutoClipper first" (exit code 1, `Repair blocked` in `launcher.log`).

Upgrades clear `app/`, `runtime/uv/` and `runtime/node/` first and keep `.venv`, the caches and the user data. Uninstall removes the program files, `.venv` and `runtime/`, plus any `HKCU\Software\Python\Astral` entry that points into the install folder (left by test builds before setup passed `--no-registry`). User data in `%LOCALAPPDATA%\AutoClipper` stays.

## What the launcher does

- **First launch:** a small dark window runs `uv python install 3.12 --no-bin --no-registry` (Python stays inside the install folder: no `python3.12.exe` on `PATH`, no registry entry) and `uv sync --locked --no-dev --extra captions` into `.venv`. The bar and its one line ("Downloading AutoClipper's components: 120 of 276 MB") follow the bytes uv unpacks into its cache, measured against Python's size plus `setup-size.txt`, which `scripts/package_windows.py` computes from `uv.lock` (64-bit Windows wheels of the runtime dependencies and the captions extra). The components fill 8–76% of the bar. If captions fail, setup retries without them and asks once to try again; that retry has its own stretch (76–84%) and line ("Downloading captions: 35 of 70 MB"), counted against `captions_download_bytes` in `setup-size.txt`, so the bar never moves back. A stamp (lockfile hash plus installed extras) lets later launches skip setup.
- **Settings:** creates `%LOCALAPPDATA%\AutoClipper\.env` from a short template (the two Twitch keys and a generated chat salt) with a current-user-only ACL.
- **Servers:** starts `autoclipper serve --desktop` and the Next.js server on `47300` (web) and `47301` (API), falling back to free ports when those are taken (`--strict-ports` turns that off). The backend only answers its own `Host` (`421` otherwise) and echoes an instance marker. `--desktop` makes the setup checks give app steps ("Add your Twitch keys to `%LOCALAPPDATA%\AutoClipper\.env`...") instead of uv commands.
- **Window:** Edge, then Chrome, in app mode with an isolated profile. If no app-mode window opens, the launcher passes the handoff's file URL to the browser Windows uses for `http` links and shows a small control window. Closing the app or control window stops both servers. A second launch focuses the open window over a session-scoped named pipe.
- **Desktop API session (#364):** each backend start gets a fresh token through its process environment. The launcher verifies the backend's signed response to a readiness challenge, then opens a current-user-only handoff file under `%LOCALAPPDATA%\AutoClipper\state`. The file submits a ticket that expires after 90 seconds and can be used once. The backend issues an HttpOnly cookie and opens the app. Reopening from the fallback control window creates a fresh ticket. The launcher removes the handoff file on exit. The session token stays out of browser arguments, logs and `/runtime-config.js`.
- **Title bars:** the launcher's own windows (setup, errors, control window) set dark mode and, on Windows 11, the DWM caption colour to `--surface-canvas` (#0e0e10) with a #232327 border, so the bar blends into the window. The browser draws its own app-mode frame and ignores DWM colours, theme-color and the manifest outside an installed web app; `--force-dark-mode` keeps that frame dark (#1f2020 active) whatever the Windows theme. A seamless main window needs a native host such as WebView2.
- **Errors:** a dark error window with one plain sentence (no paths or traces; **Open logs folder** shows the logs). Setup failures offer **Try again**, server failures **Repair**.

User data in `%LOCALAPPDATA%\AutoClipper\`: `.env`, `data/`, `artifacts/`, `tools/` (FFmpeg, TwitchDownloaderCLI), `logs/` (`launcher.log`, `setup.log`, `backend.log`, `web.log`) and `edge-profile/`.

Launcher flags, for testing: `--web-port`, `--api-port`, `--strict-ports`, `--data-dir` (or `AUTOCLIPPER_APP_DATA_DIR`), `--browser`, `--no-browser`, `--mock` and `--repair`.

```powershell
& "$env:LOCALAPPDATA\Programs\AutoClipper\AutoClipper.exe" --web-port 3810 --api-port 3811 --data-dir C:\Temp\ac-data --mock
```

## Build

The installer is built from the committed files at `HEAD` with `scripts/package_windows.py`, Windows' built-in .NET Framework C# compiler (`csc.exe`), Node.js 24 LTS and [Inno Setup 6](https://jrsoftware.org/isinfo.php):

```powershell
uv run --no-project --python 3.12 python scripts/package_windows.py --version v0.1.0 --output-dir dist
```

This writes `dist/AutoClipper-Setup.exe` (target under 150 MB). The script:

1. Exports the committed Python sources, configs, `.env.example` (checking its secrets are empty), `README.txt` and `AutoClipper.ico` with `git archive HEAD`, and writes `version.txt` and `setup-size.txt`.
2. Downloads and SHA-256-checks the pinned `uv.exe` and portable `node.exe`, cached between runs (`--uv-exe` / `--node-exe` override them).
3. Exports the committed `web/` sources, runs `npm ci` and `npm run build` with `AUTOCLIPPER_STANDALONE=1` (dev and sample variables stripped), and copies `.next/standalone`, `.next/static` and `public` without links.
4. Compiles the launcher (`/target:winexe`, x64, embedded icon).
5. Renders the wizard artwork and runs `ISCC.exe` (or `--iscc <path>`) on `packaging/windows/AutoClipper.iss`.

## Release workflow

`.github/workflows/release.yml` runs on `windows-latest`. Each run runs the packaging and launcher tests, builds the installer, checks its size, runs the headless smoke test (`scripts/smoke_windows_installer.py`: install, `401` for unauthenticated health, jobs and preflight requests, the `421` Host check, `/runtime-config.js`, second-launch focus, the refused foreign folder, the blocked repair, `runtime` and then `.venv` as junctions to a sentinel folder outside the install (upgrade, repair and uninstall each refuse and the sentinel stays byte-for-byte the same), process cleanup, upgrade and uninstall; a failing Setup or uninstall step prints the end of its `/LOG`) and uploads `AutoClipper-Setup.exe` as a workflow artifact.

- **Pull requests** run it only when packaging inputs change: `packaging/**`, the packaging scripts and their tests, the workflow, `.python-version`, `pyproject.toml`, `uv.lock`, the web build config and lockfile, and the two desktop web files.
- **Nightly** (06:17 UTC) and **`workflow_dispatch`** run it on the branch, so backend and web changes still get a Windows build within a day. Neither creates a release.
- **Version tags** (`v*`, such as `v0.1.0`) also attach the installer to a **draft** GitHub release for the owner to check and publish. Tags with a hyphen (`v0.1.0-rc.1`) are marked as prereleases.
