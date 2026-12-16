# AutoClipper for Windows

AutoClipper finds the best moments in a long Twitch stream and turns them into vertical clips or one highlights video. It runs on Windows 10 or 11 (64-bit).

## Download and install

1. Download **`AutoClipper-Setup.exe`** from [GitHub Releases](https://github.com/adillpickles/AutoClipper/releases).
2. Open it. If your browser asks, choose **Keep**.
3. If Windows shows **"Windows protected your PC"**, click **More info**, then **Run anyway**. The installer isn't signed yet, so Windows doesn't recognize it.
4. Click through the installer. It installs for your account only (in `%LOCALAPPDATA%\Programs\AutoClipper`) and doesn't need an admin password.

## First launch

The first time you open AutoClipper, a small window downloads its components (about 280 MB, once). This takes a minute or two on a good connection. After that, AutoClipper opens in its own window in a few seconds. It remembers the window's size and position, and works with Windows' snap layouts like any other app.

AutoClipper's window uses Microsoft Edge WebView2, which comes with Windows 11. If your PC doesn't have it, AutoClipper opens in an Edge or Chrome window instead. Links to other websites open in your usual browser.

If the download fails, check your internet connection and choose **Try again**.

Closing the AutoClipper window quits it.

## Add your Twitch keys

AutoClipper needs a free Twitch app's keys to read streams from Twitch.

1. Sign in at [dev.twitch.tv/console](https://dev.twitch.tv/console/apps). Twitch asks you to turn on two-factor sign-in first.
2. Click **Register Your Application**:
   - **Name:** anything, for example `My AutoClipper`.
   - **OAuth Redirect URLs:** `http://localhost`
   - **Category:** Analytics Tool
   - **Client Type:** Confidential
3. Click **Manage** on your new app. Copy the **Client ID**, then click **New Secret** and copy the secret.
4. Open File Explorer, paste `%LOCALAPPDATA%\AutoClipper` into the address bar and press Enter.
5. Open the file named **`.env`** with Notepad. Paste the two keys after the `=` signs:

   ```text
   TWITCH_CLIENT_ID=your client id
   TWITCH_CLIENT_SECRET=your secret
   ```

6. Save the file, then close AutoClipper and open it again.

Keep the secret private. If it leaks, click **New Secret** on Twitch and paste the new one.

## Tools for clips

Exporting clips needs FFmpeg, and chat needs TwitchDownloaderCLI. If either is missing, AutoClipper shows a red or orange mark at the top right. Click it, then the download button.

## Something isn't working

- **Repair** (also brings back missing captions): close AutoClipper first. Then open Windows **Settings > Apps > Installed apps**, find **AutoClipper**, click **...** and choose **Modify**. AutoClipper downloads its components again. If AutoClipper is still open, it asks you to close it and try again.
- **Logs:** they're in `%LOCALAPPDATA%\AutoClipper\logs`. Attach them when you [report a problem](https://github.com/adillpickles/AutoClipper/issues).

## Uninstall

Open Windows **Settings > Apps > Installed apps**, find **AutoClipper** and choose **Uninstall**.

Your clips, settings and keys stay in `%LOCALAPPDATA%\AutoClipper`. Delete that folder if you want them gone too.
