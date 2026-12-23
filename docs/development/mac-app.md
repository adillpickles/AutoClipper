# Mac app: build and test

**The app runs on Apple silicon.** It was built and tested on a MacBook Air (8 GB, macOS 27.0). Intel Macs and older versions of macOS haven't been tried. [What was checked](#what-was-checked) lists the rest.

## 1. Build it

You need macOS 14 or newer, about 5 GB of free space and Apple's free Command Line Tools. No Xcode, Homebrew, Node.js or Python.

```bash
xcode-select --install          # once; skip it if it says they're already installed
git clone https://github.com/adillpickles/AutoClipper.git && cd AutoClipper
bash scripts/build_mac_app.sh
```

It takes a few minutes and makes `dist/AutoClipper.app` and `dist/AutoClipper.dmg`, for this Mac's chip only. It builds what's committed, so commit a fix before you build again.

## 2. Open it

```bash
open dist/AutoClipper.app
```

From Terminal, `open` passes on your shell's settings, so AutoClipper finds your Homebrew programs. Someone who opens it from Finder doesn't have those. To test what they get:

```bash
env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL="$SHELL" TMPDIR="$TMPDIR" \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin open dist/AutoClipper.app
```

To keep your own clips and settings out of a test, add `--args --data-dir /tmp/ac --logs-dir /tmp/ac-logs`.

An app you built yourself opens without a warning. One you downloaded or got by AirDrop doesn't: see [If macOS won't open it](../user/mac-app.md#if-macos-wont-open-it).

## 3. Try these

1. The first launch says "Hi." while it sets itself up, then goes on to the tools, a first streamer and that streamer's page, all in one window. **Skip intro** works. Quit in the middle and open it again: it carries on without a second greeting.
2. Drag the window by its top row, double-click there, and resize it from every edge. macOS's three buttons are at the top left, with no title above the page.
3. Home > **+** > upload a video file. Then drag one onto the page.
4. Analyze a short Twitch VOD (choose about 20 minutes of it) until its clips show.
5. A clip has captions. Download it: macOS asks about your Downloads folder once, and the window keeps working while it asks. The page then says where the clip is, with **Show in Finder**. (Answer **Don't Allow** and it asks where to save instead.)
6. Results > **Timeline**: the Twitch player plays. Full screen works on a clip.
7. A Twitch link opens in your normal browser, not in the app.
8. Open AutoClipper again while it's open: the same window comes to the front.
9. Press Cmd+Q. After 10 seconds, `pgrep -fl 'AutoClipper|next-server'` prints nothing.
10. Open it again: it's ready in a few seconds, without a download.
11. Cmd+, opens Settings, where **Choose...** picks an output folder. The **Help** menu opens AutoClipper's own help.

## 4. When something fails

Logs are in `~/Library/Logs/AutoClipper` (menu: **AutoClipper > Open Logs**). Start with `launcher.log`, then `setup.log`, `backend.log` and `web.log`. `launcher-errors.log` is for a launcher that couldn't start.

Most likely first:

| What you see | Why, and what to do |
|---|---|
| `swiftc` errors while building | A newer Swift can be stricter. Fix the line it names in `packaging/macos/`, commit and build again. |
| `this SDK is not supported by the compiler` | The Command Line Tools are half updated. Run `sudo rm -rf /Library/Developer/CommandLineTools`, then `xcode-select --install`. |
| "The components didn't load" with `libomp.dylib` in `setup.log` | LightGBM can't find OpenMP. `python_environment` in `mac_launcher.py` points macOS at scikit-learn's copy, `runtime/venv/lib/python3.12/site-packages/sklearn/.dylibs/libomp.dylib` in the app's data folder. Check that the file is there, and look for the paths macOS tried in `setup.log`. |
| `OMP: Error #15` on an Intel Mac | Two OpenMP libraries loaded. See `share_openmp` in `mac_launcher.py`. |
| The window stays black after the progress bar | The sign-in or plain HTTP was blocked. Start it with `AUTOCLIPPER_WINDOW=devtools dist/AutoClipper.app/Contents/MacOS/AutoClipper`, then use Safari's **Develop** menu (turn it on in Safari's Advanced settings) and read the console. |
| "python3.12 can't be opened", or "is damaged and can't be opened" | macOS marked a downloaded copy. Follow the steps in the [user guide](../user/mac-app.md#if-macos-wont-open-it), in that order: once macOS has checked an app, it stops Terminal from changing it, and `xattr` says "Operation not permitted". |
| It opens but nothing happens, and there is no `launcher.log` | macOS is still waiting for an answer to an earlier message about AutoClipper. Look for it behind other windows and click **Done**. |
| The Twitch player stays on one picture | It only starts while AutoClipper is the window in front. Afterwards it keeps playing in the background. |

To start over as a new user, quit AutoClipper and delete `~/Library/Application Support/AutoClipper` and `~/Library/WebKit/io.github.adillpickles.autoclipper`. The first has the clips and settings. In the second, WebKit keeps what the page remembers: that the welcome is done, and the channels you follow.

## 5. Release it

The release workflow only builds the Windows installer, so the Mac app is added by hand. On an Apple silicon Mac, with everything committed:

```bash
bash scripts/build_mac_app.sh --version 0.3.0      # the version of the release it goes on
gh release upload v0.3.0 dist/AutoClipper.dmg
```

Then change the release in the Mac link in `site/config.js` and `site/index.html` (`releases/download/v0.3.0/AutoClipper.dmg`). The website's link names one release instead of the latest, so a Windows-only release doesn't break it. Do this after the upload, or the button leads nowhere.

## What was checked

On an 8 GB MacBook Air with macOS 27.0 (December 22, 2026), by clicking through the installed app:

- **First launch:** installed from the disk image, from "Hi." to the first streamer's page, with the real downloads. Setup took about 30 seconds on a fast connection. Later launches take 3 seconds, and quitting takes 1 to 5.
- **Memory:** about 0.55 GB when idle, and up to 1.1 GB while it renders clips.
- **First launches:** from the build folder, straight from the disk image, and from a folder with spaces and accents in its name.
- **Setup cut short:** the connection dropped partway, AutoClipper quit partway, and it was opened twice at once. Each time it finished on the next try.
- **Problems while running:** a page or a server that crashed, **Repair**, and a force quit. Nothing kept running.
- **Work:** a 14-minute YouTube video became five captioned clips and a highlights video in the window's own web view. Uploading, dropping a file, downloading, the timeline and a real Twitch video in its player worked too.
- **Window:** dragging, resizing from every edge, zoom, full screen, minimize, the saved place, and links that open in the browser. When WebKit's processes were ended, the page and the sign-in came back by themselves.
- **macOS's question about Downloads:** the window stays usable while it's open. Both answers work.
- **Downloads that go wrong:** two at once of the same clip, replacing a file, a ZIP cut off halfway, quitting halfway through one, and a clip whose file is gone.
- **A downloaded copy:** macOS shows its "not verified" message, as the [user guide](../user/mac-app.md#if-macos-wont-open-it) says.

Not checked: analyzing a Twitch stream (it needs Twitch keys), an Intel Mac, and **Open Anyway**, which needs a person's password.

## How it works

- `packaging/macos/AutoClipperApp.swift` is the app: it starts `mac_launcher.py` with the Python inside the app, talks to it over pipes, and has the menus.
- `packaging/macos/AppWindow.swift` is the window. The page fills it, under macOS's own three buttons.
- `packaging/macos/WebPage.swift` is what the page may ask for: links, downloads, dialogs and the folder picker.
- `packaging/macos/mac_launcher.py` does the rest: first setup, repairs, ports, both servers and cleaning up. It uses only Python's standard library, so its tests (`tests/scripts/test_mac_launcher.py`) run on Windows and Linux.
- `packaging/setup.html` is the welcome, progress and error page. Windows uses the same file; how a window talks to it and to the app's pages is in [Windows download](windows-download.md#the-setup-page).
- **Downloads:** WebKit writes a file in a temporary folder on the same disk, and it moves to its place when it's whole, so a download that breaks off leaves nothing behind. Quitting hides the window and waits for downloads, but not for one that has had no new data for ten seconds.
- **When WebKit loses processes:** WebKit keeps the session cookie in its network process and doesn't say when that ends, so the window looks every five seconds. If the cookie is gone, it puts it back and loads the page again. It does the same when the page itself crashes, up to three times a minute.
- `scripts/build_mac_app.sh` downloads a pinned uv and runs `scripts/package_macos.py`, which puts the app together, signs it without an Apple account and makes the disk image.

The app never writes inside itself. Setup copies Python and the sources to `~/Library/Application Support/AutoClipper/runtime` and installs the packages there. Deleting `runtime` only costs another setup.

Useful options: `dist/AutoClipper.app/Contents/MacOS/AutoClipper --mock --data-dir /tmp/ac --web-port 3950 --api-port 8950` runs with sample jobs, a separate data folder and other ports.
