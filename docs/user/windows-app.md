# AutoClipper for Windows

AutoClipper finds the best moments in a long Twitch stream and turns them into vertical clips or one highlights video. It runs on Windows 10 or 11 (64-bit).

## Download and install

1. Download **`AutoClipper-Setup.exe`** from [GitHub Releases](https://github.com/adillpickles/AutoClipper/releases).
2. Open it. If your browser asks, choose **Keep**.
3. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway**. The installer isn't signed yet, so Windows doesn't recognize it.
4. Click through the installer. It installs for your account only (in `%LOCALAPPDATA%\Programs\AutoClipper`) and doesn't need an admin password.

To open AutoClipper again, use its **AutoClipper** entry in the Start menu. Setup also puts an **AutoClipper** shortcut on your desktop unless you clear **Create a desktop shortcut** (it's ticked by default). To uninstall, open Windows **Settings > Apps > Installed apps**, find **AutoClipper** and choose **Uninstall**.

## First launch

The first time you open AutoClipper, a small window downloads its components (about 280 MB, once). This takes a minute or two on a good connection. After that, AutoClipper opens in its own window in a few seconds. It remembers the window's size and position, and works with Windows' snap layouts like any other app.

AutoClipper's window uses Microsoft Edge WebView2, which comes with Windows 11. If your PC doesn't have it, AutoClipper opens in an Edge or Chrome window instead. Links to other websites open in your usual browser.

If the download fails, check your internet connection and choose **Try again**.

Closing the AutoClipper window quits it.

## The welcome screen

The first time AutoClipper opens, a short welcome screen walks you through setup:

1. **What it does:** paste a stream link, it finds the best moments, you get ready-to-post clips.
2. **Tools:** one click downloads the free tools AutoClipper uses to cut clips and read chat, with a progress bar for each.
3. **Twitch keys** (optional, see below): paste them and AutoClipper checks them with Twitch.
4. **Where things are:** Home for a link, Channels for a streamer's latest streams, Library for your clips.

You can skip any step or close the screen. To see it again, open **Settings > Help > Show the welcome screen again**.

## Add your Twitch keys

AutoClipper needs a free Twitch app's keys to read streams from Twitch.

1. Sign in at [dev.twitch.tv/console](https://dev.twitch.tv/console/apps). Twitch asks you to turn on two-factor sign-in first.
2. Click **Register Your Application**:
   - **Name:** anything, for example `My AutoClipper`.
   - **OAuth Redirect URLs:** `http://localhost`
   - **Category:** Analytics Tool
   - **Client Type:** Confidential
3. Click **Manage** on your new app. Copy the **Client ID**, then click **New Secret** and copy the secret.
4. In AutoClipper, open **Settings > Twitch keys** (or the welcome screen's Twitch step), paste both and click **Save and check**. AutoClipper asks Twitch whether they work and saves them only if they do. No restart needed.

Keep the secret private. If it leaks, click **New Secret** on Twitch and paste the new one in Settings.

## Tools for clips

Exporting clips needs FFmpeg, and chat needs TwitchDownloaderCLI. The welcome screen downloads both. If either is missing later, AutoClipper shows a red or orange mark at the top right. Click it, then the download button.

## Something isn't working

- **Repair** (also brings back missing captions): close AutoClipper first. Then open Windows **Settings > Apps > Installed apps**, find **AutoClipper**, click **...** and choose **Modify**. AutoClipper downloads its components again. If AutoClipper is still open, it asks you to close it and try again.
- **Logs:** they're in `%LOCALAPPDATA%\AutoClipper\logs`. Attach them when you [report a problem](https://github.com/adillpickles/AutoClipper/issues).

## Uninstall

Open Windows **Settings > Apps > Installed apps**, find **AutoClipper** and choose **Uninstall**.

Your clips, settings and keys stay in `%LOCALAPPDATA%\AutoClipper`. Delete that folder if you want them gone too.
