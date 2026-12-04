AutoClipper for Windows

AutoClipper finds highlights in Twitch recordings and turns them into clips.

1. Extract the entire ZIP into a folder you can write to, such as Documents.
2. Double-click AutoClipper.cmd. Windows 10 or 11 and internet access are required.
3. If uv or Node.js 24 LTS is missing, the launcher offers to install it through
   winget. It shows each command before asking you to approve it.
4. For real Twitch recordings, enter your Twitch app's Client ID and Client
   Secret from https://dev.twitch.tv/console. Press Enter to try sample mode.
5. Wait for setup to finish and the app to open in your browser. The first run
   can take several minutes to download dependencies and build the web app.
   Later launches reuse the installs and build. In sample mode, try this link:
   https://www.twitch.tv/videos/9000000001

Press Enter in the AutoClipper window to stop the app. Open AutoClipper.cmd
again to restart. To add credentials later, edit .env in the extracted folder
and restart. Treat .env as private.

By default, downloaded VOD data goes in data, and jobs and exports go in
artifacts, both inside the extracted folder. The pinned video tools are stored
under %LOCALAPPDATA%\AutoClipper\tools for your Windows account.

To uninstall, stop AutoClipper, save any clips or data you want to keep, and
delete the extracted folder. Remove the managed tools folder if you don't
use it with another copy. uv and Node.js can be removed separately.
