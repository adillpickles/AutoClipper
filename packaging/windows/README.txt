AutoClipper for Windows
=======================

AutoClipper finds the best moments in long Twitch VODs and turns them into
ready-to-post vertical clips or a 16:9 highlights video.

Installing (Windows SmartScreen)
--------------------------------
AutoClipper-Setup.exe is not code-signed yet, so Windows SmartScreen may show
"Windows protected your PC" when you run it. Click "More info", then "Run
anyway". The installer installs for your Windows account only under
%LOCALAPPDATA%\Programs\AutoClipper — no administrator privileges are required.

First launch
------------
Open AutoClipper from the Start Menu (or the optional Desktop shortcut).
On first launch, a small "Setting up AutoClipper..." window downloads Python
3.12 and the locked Python packages once (typically 1-2 minutes, internet
access required). After setup completes, AutoClipper opens in its own app
window on loopback ports 47300/47301 (falling back to free local ports if
those are already in use). Later launches skip setup and open in a few
seconds.

Minimizing the AutoClipper window keeps it running. Closing the AutoClipper
window stops the local backend and web servers automatically. If neither
Microsoft Edge nor Google Chrome is installed, AutoClipper opens in your
default browser with a small control window; closing the browser tab doesn't
stop the servers, so use "Quit AutoClipper" (or close that control window)
when you are done. Launching AutoClipper again while it is already open
focuses the running window instead of starting a second copy.

If Python setup or speech-to-text captions need to be reinstalled later, run
"Repair AutoClipper" from the Start Menu.

Tools and Twitch credentials
----------------------------
If FFmpeg, TwitchDownloaderCLI, or Twitch API keys are missing, AutoClipper
still opens and shows what is needed in the top bar's setup menu (where you
can download FFmpeg and TwitchDownloaderCLI in one click).

To analyze real Twitch VODs, create an app at https://dev.twitch.tv/console
and add your TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET to:

  %LOCALAPPDATA%\AutoClipper\.env

Then close and reopen AutoClipper. Treat .env as private (AutoClipper locks
its Windows file permissions to your user account).

Where your data lives
---------------------
All user data is stored outside the install folder under:

  %LOCALAPPDATA%\AutoClipper\

  - .env           Your settings and Twitch API keys
  - data\          Downloaded VOD chat, audio and video segments
  - artifacts\     Analysis library, exports, highlights and caches
  - tools\         Managed FFmpeg, FFprobe and TwitchDownloaderCLI
  - logs\          Launcher, setup and server logs
  - edge-profile\  Isolated app window profile

Updating or reinstalling AutoClipper replaces the program files cleanly while
keeping everything in this folder intact.

Uninstalling
------------
Uninstall AutoClipper from Windows Settings -> Apps -> Installed apps.
Uninstalling removes the program files, Start Menu/Desktop shortcuts and
Python runtime, while preserving your user data in %LOCALAPPDATA%\AutoClipper.
Delete that folder manually if you also want to remove your clips, data and
settings.
