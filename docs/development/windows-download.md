# Windows installer

## Install and run AutoClipper

Once the first public release is published on [GitHub Releases](https://github.com/adillpickles/AutoClipper/releases), download **`AutoClipper-Setup.exe`** and double-click it on Windows 10 or 11 (x64).

- **Windows SmartScreen:** `AutoClipper-Setup.exe` is currently unsigned. When Windows shows **"Windows protected your PC"**, click **More info** → **Run anyway**.
- **Per-user install (no admin rights):** installs to `%LOCALAPPDATA%\Programs\AutoClipper` with **AutoClipper** and **Repair AutoClipper** Start Menu shortcuts, an optional Desktop shortcut, and a standard Windows uninstaller. Nothing external needs to be installed ahead of time (`uv.exe`, a portable Node.js 24 runtime, and the prebuilt standalone web app are bundled).
- **First launch:** opening **AutoClipper** shows a small native **"Setting up AutoClipper..."** progress window while Python 3.12 and the locked Python dependencies (including speech-to-text captions) install once (~1–2 minutes, internet access required). Setup writes a verified stamp recording both the lockfile hash and installed extras, so later launches skip setup and open in a few seconds while upgrades with updated dependencies re-sync automatically. If optional captions fail to install, setup warns you and you can retry anytime via **Repair AutoClipper** in the Start Menu (or `AutoClipper.exe --repair`).
- **Native app window:** AutoClipper opens in its own window using Microsoft Edge's app mode (with Chrome app mode and default browser fallbacks) and never shows console windows. Minimizing and restoring the window keeps the local servers running; closing the app window stops both servers cleanly. If neither Edge nor Chrome is installed, AutoClipper opens in your default browser alongside a small control window — closing the browser tab doesn't stop the local servers, so use **Quit AutoClipper** (or close that control window) when you're done. Launching AutoClipper again while it is already running focuses the existing window via a current-user, session-scoped named pipe instead of starting a second copy.
- **Ports and local storage:** AutoClipper defaults to loopback ports **`47300`** (web) and **`47301`** (API) so the browser storage origin stays consistent across launches (preserving tracked channels, queue history, and saved clip trims). If either port is occupied by another program, the launcher falls back to free local ports automatically (note that browser-side local storage is per port). The desktop backend checks `Host` headers (`127.0.0.1:<port>` / `localhost:<port>`, returning `421` otherwise); isolating the loopback API from other Windows accounts signed in to the same PC with a per-launch session token is tracked in #364.
- **Missing tools or Twitch keys:** the app still opens without waiting on FFmpeg and surfaces missing prerequisites in the top bar's preflight menu (where FFmpeg/FFprobe and TwitchDownloaderCLI can be downloaded in one click). Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` from the [Twitch Developer Console](https://dev.twitch.tv/console) to `%LOCALAPPDATA%\AutoClipper\.env` (protected with a current-user-only ACL) and reopen AutoClipper to analyze real VODs.

### Where user data lives

All user data stays outside the install folder under `%LOCALAPPDATA%\AutoClipper\`:

- `.env` — settings and Twitch API keys (created atomically with a current-user-only ACL and a random `AUTOCLIPPER_CHAT_HASH_SALT`)
- `data/` — downloaded VOD chat, audio and video segments
- `artifacts/` — analysis library (`library.db`), exports, highlights and caches
- `tools/` — managed FFmpeg, FFprobe and TwitchDownloaderCLI
- `logs/` — `launcher.log`, `setup.log`, `backend.log`, `web.log`
- `edge-profile/` — isolated app-window browser profile

Upgrading AutoClipper clears stale files from the previous version's managed `app/`, `runtime/uv/`, and `runtime/node/` directories before installing the new build while preserving `.venv`, runtime caches, and everything in `%LOCALAPPDATA%\AutoClipper\`.

### Uninstalling

Uninstall **AutoClipper** from **Windows Settings → Apps → Installed apps**. Uninstalling removes the program files, shortcuts, and the `.venv` / Python runtime created inside the install folder, while preserving `%LOCALAPPDATA%\AutoClipper\`. Delete that folder manually if you also want to remove your clips, data and settings.

### Optional launcher flags

For custom ports, isolated testing, repair, or mock mode, `AutoClipper.exe` accepts:

```powershell
& "$env:LOCALAPPDATA\Programs\AutoClipper\AutoClipper.exe" --web-port 3810 --api-port 3811 --data-dir C:\Temp\ac-data --mock
```

Supported flags: `--web-port`, `--api-port`, `--strict-ports`, `--data-dir`, `--browser`, `--no-browser`, `--mock`, and `--repair`.

## Build and release

The installer is built from the committed files at `HEAD` using `scripts/package_windows.py`, Windows' built-in `.NET Framework` C# compiler (`csc.exe`), Node.js 24 LTS, and [Inno Setup 6](https://jrsoftware.org/isinfo.php):

```powershell
uv run --no-project --python 3.12 python scripts/package_windows.py --version v0.1.0 --output-dir dist
```

This writes `dist/AutoClipper-Setup.exe` (target < 150 MB). The script:

1. Exports committed Python sources, configs, `.env.example` (verifying secret fields are empty), `README.txt` and `AutoClipper.ico` via `git archive HEAD`.
2. Downloads and SHA-256-verifies pinned `uv.exe` and portable Node.js 24 LTS (`node.exe`), cached between local runs (pass `--uv-exe` / `--node-exe` to override locally).
3. Exports committed `web/` sources to a clean temporary directory, runs `npm ci` and plain `npm run build` (`next build`) with `AUTOCLIPPER_STANDALONE=1` (with sample/dev env vars stripped), and copies `.next/standalone`, `.next/static` and `public` without symlinks or junction points.
4. Compiles `packaging/windows/launcher/*.cs` into `AutoClipper.exe` (`/target:winexe`, x64, embedded icon).
5. Runs Inno Setup (`ISCC.exe`, or pass `--iscc <path>`) on `packaging/windows/AutoClipper.iss`.

### Release workflow

`.github/workflows/release.yml` runs on `windows-latest`:

- **Pull requests (packaging and web build inputs) and `workflow_dispatch`:** runs the packaging and C# launcher tests, builds `AutoClipper-Setup.exe`, checks that it stays under 150 MB, runs the headless installer smoke test (`scripts/smoke_windows_installer.py`: install, `/health`, `421` Host check, `/runtime-config.js`, second-launch IPC, process-tree cleanup, upgrade, and uninstall), and uploads `AutoClipper-Setup.exe` as a workflow artifact without creating or publishing a release (even when `workflow_dispatch` is triggered on a tag).
- **Version tag pushes (`push` to `refs/tags/v*`, e.g. `v0.1.0`):** runs the same checks, build, and smoke test, then attaches `AutoClipper-Setup.exe` to a **draft** GitHub release for the owner to review and publish. Tags with a hyphen (such as `v0.1.0-rc.1`) are marked `--prerelease`.
