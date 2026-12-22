# Mac app: build and test

**The app hasn't run on a Mac yet.** It was written and tested on Windows and Linux. The window, signing and disk image are the parts to watch.

## 1. Build it

You need macOS 14 or newer, about 5 GB of free space and Apple's free Command Line Tools. No Xcode, Homebrew, Node.js or Python.

```bash
xcode-select --install          # once; skip it if it says they're already installed
git clone https://github.com/adillpickles/AutoClipper.git && cd AutoClipper
git switch feat/mac-app         # until it's merged
bash scripts/build_mac_app.sh
```

It takes a few minutes and makes `dist/AutoClipper.app` and `dist/AutoClipper.dmg`, for this Mac's chip only. It builds what's committed, so commit a fix before you build again.

## 2. Open it

```bash
open dist/AutoClipper.app
```

An app you built yourself opens without a warning. One you downloaded or got by AirDrop doesn't: see [If macOS won't open it](../user/mac-app.md#if-macos-wont-open-it).

## 3. Try these

1. The first launch shows a progress bar, then the welcome screen, in AutoClipper's own window.
2. The welcome screen's tools download works, and pasting your Twitch keys with Cmd+V does too.
3. Home > **+** > upload a video file. Then drag one onto the page.
4. Analyze a short Twitch VOD (choose about 20 minutes of it) until its clips show.
5. A clip has captions. Download it: it's in Downloads with a sensible name.
6. Results > **Timeline**: the Twitch player plays. Full screen works on a clip.
7. A Twitch link opens in your normal browser, not in the app.
8. Open AutoClipper again while it's open: the same window comes to the front.
9. Press Cmd+Q. After 10 seconds, `pgrep -fl 'AutoClipper|next-server'` prints nothing.
10. Open it again: it's ready in a few seconds, without a download.

## 4. When something fails

Logs are in `~/Library/Logs/AutoClipper` (menu: **AutoClipper > Open Logs**). Start with `launcher.log`, then `setup.log`, `backend.log` and `web.log`. `launcher-errors.log` is for a launcher that couldn't start.

Most likely first:

| What you see | Why, and what to do |
|---|---|
| `swiftc` errors while building | The Swift was only checked against stand-ins for Apple's frameworks. Fix the line it names in `packaging/macos/AutoClipperApp.swift`, commit and build again. |
| `this SDK is not supported by the compiler` | The Command Line Tools are half updated. Run `sudo rm -rf /Library/Developer/CommandLineTools`, then `xcode-select --install`. |
| "The components didn't load" with `libomp.dylib` in `setup.log` | LightGBM can't find OpenMP. `python_environment` in `mac_launcher.py` points macOS at scikit-learn's copy, `runtime/venv/lib/python3.12/site-packages/sklearn/.dylibs/libomp.dylib` in the app's data folder. Check that the file is there, and look for the paths macOS tried in `setup.log`. |
| `OMP: Error #15` on an Intel Mac | Two OpenMP libraries loaded. See `share_openmp` in `mac_launcher.py`. |
| The window stays black after the progress bar | The sign-in or plain HTTP was blocked. Start it with `AUTOCLIPPER_WINDOW=devtools dist/AutoClipper.app/Contents/MacOS/AutoClipper`, then use Safari's **Develop** menu (turn it on in Safari's Advanced settings) and read the console. |
| "python3.12 can't be opened", or "is damaged and can't be opened" | macOS marked a downloaded copy. Run the `xattr` line in the [user guide](../user/mac-app.md#if-macos-wont-open-it). |

To start over as a new user, quit AutoClipper and delete `~/Library/Application Support/AutoClipper`. That also deletes its clips and settings.

## How it works

- `packaging/macos/AutoClipperApp.swift` is the window: one web view, the menus, downloads and dialogs. It starts `mac_launcher.py` with the Python inside the app and talks to it over pipes.
- `packaging/macos/mac_launcher.py` does the rest: first setup, repairs, ports, both servers and cleaning up. It uses only Python's standard library, so its tests (`tests/scripts/test_mac_launcher.py`) run on Windows and Linux.
- `packaging/macos/launcher.html` is the progress and error page.
- `scripts/build_mac_app.sh` downloads a pinned uv and runs `scripts/package_macos.py`, which puts the app together, signs it without an Apple account and makes the disk image.

The app never writes inside itself. Setup copies Python and the sources to `~/Library/Application Support/AutoClipper/runtime` and installs the packages there. Deleting `runtime` only costs another setup.

Useful options: `dist/AutoClipper.app/Contents/MacOS/AutoClipper --mock --data-dir /tmp/ac --web-port 3950 --api-port 8950` runs with sample jobs, a separate data folder and other ports.
