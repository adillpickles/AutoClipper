# Windows installer

## Install and run AutoClipper

Download **`AutoClipper-Setup.exe`** from [the latest release](https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe) and double-click it on Windows 10 or 11 (x64).

- **Windows SmartScreen:** `AutoClipper-Setup.exe` is currently unsigned. When Windows shows **"Windows protected your PC"**, click **More info** → **Run anyway**.
- **Per-user install (no admin rights):** installs to `%LOCALAPPDATA%\Programs\AutoClipper` with a Start Menu shortcut, an optional Desktop shortcut, and a standard Windows uninstaller. Nothing external needs to be installed ahead of time (`uv.exe`, a portable Node.js 24 runtime, and the prebuilt standalone web app are bundled).
- **First launch:** opening **AutoClipper** shows a small native **"Setting up AutoClipper..."** progress window while Python 3.12 and the locked Python dependencies install once (~1–2 minutes, internet access required). Later launches skip setup and open in a few seconds.
- **Native app window:** AutoClipper opens in its own window using Microsoft Edge's app mode (with Chrome app mode and default browser fallbacks) and never shows console windows. Closing the app window stops both local servers automatically. Launching AutoClipper again while it is already running focuses the existing window instead of starting a second copy. If ports `3000` or `8000` are busy, free local ports are picked automatically.
- **Missing tools or Twitch keys:** the app still opens and surfaces missing prerequisites in the top bar's preflight menu (where FFmpeg/FFprobe and TwitchDownloaderCLI can be downloaded in one click). Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` from the [Twitch Developer Console](https://dev.twitch.tv/console) to `%LOCALAPPDATA%\AutoClipper\.env` and reopen AutoClipper to analyze real VODs.

### Where user data lives

All user data stays outside the install folder under `%LOCALAPPDATA%\AutoClipper\`:

- `.env` — settings and Twitch API keys (created automatically with a random `AUTOCLIPPER_CHAT_HASH_SALT`)
- `data/` — downloaded VOD chat, audio and video segments
- `artifacts/` — analysis library (`library.db`), exports, highlights and caches
- `tools/` — managed FFmpeg, FFprobe and TwitchDownloaderCLI
- `logs/` — `launcher.log`, `setup.log`, `backend.log`, `web.log`
- `edge-profile/` — isolated app-window browser profile

Updating or reinstalling AutoClipper keeps this folder intact.

### Uninstalling

Uninstall **AutoClipper** from **Windows Settings → Apps → Installed apps**. Uninstalling removes the program files, shortcuts, and the `.venv` / Python runtime created inside the install folder, while preserving `%LOCALAPPDATA%\AutoClipper\`. Delete that folder manually if you also want to remove your clips, data and settings.

### Optional launcher flags

For custom ports, isolated testing, or mock mode, `AutoClipper.exe` accepts:

```powershell
& "$env:LOCALAPPDATA\Programs\AutoClipper\AutoClipper.exe" --web-port 3810 --api-port 3811 --data-dir C:\Temp\ac-data --mock
```

## Build and release

The installer is built from the committed files at `HEAD` using `scripts/package_windows.py`, Windows' built-in `.NET Framework` C# compiler (`csc.exe`), Node.js 24 LTS, and [Inno Setup 6](https://jrsoftware.org/isinfo.php):

```powershell
uv run --no-project --python 3.12 python scripts/package_windows.py --version v0.1.0 --output-dir dist
```

This writes `dist/AutoClipper-Setup.exe` (target < 150 MB). The script:

1. Exports committed Python sources, configs, `.env.example` (verifying secret fields are empty), `README.txt` and `AutoClipper.ico` via `git archive HEAD`.
2. Downloads and SHA-256-verifies pinned `uv.exe` and portable Node.js 24 LTS (`node.exe`), cached between local runs (pass `--uv-exe` / `--node-exe` to override locally).
3. Exports committed `web/` sources to a clean temporary directory, builds Next.js with `AUTOCLIPPER_STANDALONE=1`, and copies `.next/standalone`, `.next/static` and `public` without symlinks or junction points.
4. Compiles `packaging/windows/launcher/*.cs` into `AutoClipper.exe` (`/target:winexe`, x64, embedded icon).
5. Runs Inno Setup (`ISCC.exe`, or pass `--iscc <path>`) on `packaging/windows/AutoClipper.iss`.

### Release workflow

`.github/workflows/release.yml` runs on `windows-latest`:

- **Pull requests (packaging paths) and `workflow_dispatch`:** runs the packaging and C# launcher tests, builds `AutoClipper-Setup.exe`, checks that it stays under 150 MB, and uploads it as a workflow artifact without creating or publishing a release.
- **Version tags (`v*`, e.g. `v0.1.0`):** runs the same checks and build, then attaches `AutoClipper-Setup.exe` to a **draft** GitHub release for the owner to review and publish.
