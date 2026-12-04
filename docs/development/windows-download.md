# Windows download

## Run AutoClipper

Download `AutoClipper-<version>-windows.zip`, extract it into a writable folder on Windows 10 or 11, and double-click `AutoClipper.cmd`. The first launch needs internet access and can take several minutes. [Latest release](https://github.com/adillpickles/AutoClipper/releases/latest)

- The launcher checks for uv and Node.js 24 LTS with npm. If either is missing, it shows the exact winget command and asks before running it. If winget is unavailable, install the missing tools manually and reopen AutoClipper.
- The launcher creates `.env` and generates a chat hash salt. Enter a Twitch app Client ID and Client Secret to analyze real VODs, or press Enter to skip and try the sample at `https://www.twitch.tv/videos/9000000001`. You can add credentials to the extracted folder's `.env` later. Credentials supplied in the process environment take precedence and stay in the environment. [Twitch developer console](https://dev.twitch.tv/console)
- The shared Windows demo script installs locked Python and web dependencies and downloads the pinned media tools. The first launch also builds the production web app. Later launches check the installs and reuse the build. A backend port change triggers a rebuild.

The browser opens when both servers are ready. Press Enter in the AutoClipper window to stop them. If launch fails, check `.launcher/` in the extracted folder for server logs.

The web app and API listen on this computer only. Their default ports are 3000 and 8000. To pick free ports, open a terminal in the extracted folder and run:

```powershell
.\AutoClipper.cmd -WebPort 3851 -ApiPort 3852
```

By default, VOD data goes in `data/` and jobs, caches and exports go in `artifacts/` in the extracted folder. The pinned video tools are shared by copies of AutoClipper under `%LOCALAPPDATA%\AutoClipper\tools`. To uninstall, stop AutoClipper, back up the clips and data you want to keep, and delete the extracted folder. You can remove the shared tools folder, uv and Node.js separately if you no longer need them.

## Build and release

Build a ZIP locally from a checkout with the packaging changes committed. The packager reads the committed runtime files at `HEAD`.

```powershell
uv run --no-project --python 3.12 python scripts/package_windows.py --version v0.1.0 --output-dir dist
```

Extract the ZIP outside the checkout and launch it in sample mode. Confirm the browser opens, the sample returns ranked clips, and pressing Enter frees both ports. Repeat with Twitch credentials supplied through the environment and check a real VOD lookup.

For a release, tag the tested commit on `main` with a version like `v0.1.0` and push that tag. The Windows release workflow builds the ZIP for that version on `windows-latest` and attaches it to a draft release. Review the draft and its ZIP, then publish it as the latest release so the download link resolves to it.
