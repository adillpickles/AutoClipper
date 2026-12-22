# AutoClipper for Windows

AutoClipper finds the best moments in a long Twitch stream and turns them into vertical clips or one highlights video. It runs on 64-bit Windows 11, or Windows 10 version 1809 or newer.

## Download and install

1. Download **`AutoClipper-Setup.exe`** from [GitHub Releases](https://github.com/adillpickles/AutoClipper/releases).
2. Open it. If your browser asks, choose **Keep**.
3. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway**. The installer isn't signed yet, so Windows doesn't recognize it. If there's no **Run anyway** button, see [Windows won't run it at all](#windows-wont-run-it-at-all).
4. Click through the installer. It installs for your account only (in `%LOCALAPPDATA%\Programs\AutoClipper`) and doesn't need an admin password.

To open AutoClipper again, use its **AutoClipper** entry in the Start menu. Setup also puts an **AutoClipper** shortcut on your desktop unless you clear **Create a desktop shortcut** (it's ticked by default). To uninstall, open Windows **Settings > Apps > Installed apps**, find **AutoClipper** and choose **Uninstall**.

## First launch

The first time you open AutoClipper, a small window downloads its components (about 280 MB, once; they take about 1.1 GB of disk space). This takes a few minutes, longer on a slow PC or connection. After that, AutoClipper opens in its own window in a few seconds. It remembers the window's size and position, and works with Windows' snap layouts like any other app.

AutoClipper's window uses Microsoft Edge WebView2, which comes with Windows 11. If your PC doesn't have it, AutoClipper opens in an Edge or Chrome window instead. Links to other websites open in your usual browser.

You can close the window or lose your connection partway: open AutoClipper again and it carries on. If something stops it, the window says what to do. See [Something isn't working](#something-isnt-working).

Closing the AutoClipper window quits it.

## The welcome screen

The first time AutoClipper opens, a short welcome screen walks you through setup:

1. **What it does:** paste a stream link, it finds the best moments, you get ready-to-post clips.
2. **Tools:** one click downloads the free tools AutoClipper uses to cut clips and read chat, with a progress bar for each.
3. **Twitch keys** (optional, see below): paste them and AutoClipper checks them with Twitch.
4. **Where things are:** Home for a link, Channels for the latest from the Twitch and YouTube channels you add (paste a link, or type a Twitch name or a YouTube @handle), Library for your clips.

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

- **An error when it opens:** do what the message says and choose **Try again**. If it fails again, choose **Copy details** and paste them into your message or [report](https://github.com/adillpickles/AutoClipper/issues). They say what failed, your Windows and app versions and your free space. Your user folder's name, keys and tokens are left out.
- **The download fails but websites open:** some school and work networks block it. Try another network, such as a phone hotspot, for this one download.
- **Antivirus is blocking it:** restart your PC and open AutoClipper again. If that doesn't help, allow the folder `%LOCALAPPDATA%\Programs\AutoClipper` in your antivirus.
- **Repair** (also brings back missing captions): close AutoClipper first. Then open Windows **Settings > Apps > Installed apps**, find **AutoClipper**, click **...** and choose **Modify**. AutoClipper downloads its components again. If AutoClipper is still open, it asks you to close it and try again.
- **Logs:** they're in `%LOCALAPPDATA%\AutoClipper\logs`. Attach them when you [report a problem](https://github.com/adillpickles/AutoClipper/issues).

### Windows won't run it at all

AutoClipper isn't signed yet, and some PCs only run signed apps. There, no button gets past the warning:

- **Smart App Control is on** (Windows 11): look in **Windows Security > App & browser control > Smart App Control settings**. Turning it off lowers your PC's protection, and some versions of Windows can't turn it back on without a reset, so we don't recommend doing it just for AutoClipper.
- **Windows is in S mode:** **Settings > System > About** says so. It only runs apps from the Microsoft Store.
- **A school or work PC** may block apps it doesn't know.

Use another PC, or try the [demo in your browser](https://tryautoclipper.vercel.app/).

## Uninstall

Open Windows **Settings > Apps > Installed apps**, find **AutoClipper** and choose **Uninstall**.

Your clips, settings and keys stay in `%LOCALAPPDATA%\AutoClipper`. Delete that folder if you want them gone too.
