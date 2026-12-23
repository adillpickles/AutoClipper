AutoClipper for Windows
=======================

AutoClipper finds the best moments in long Twitch streams and turns them into
vertical clips or one highlights video.

First launch
------------
Open AutoClipper from the Start menu or your desktop. The first time, it
downloads the rest of the app (about 280 MB, once) and then helps you set up.
After that, AutoClipper opens in a few seconds. Closing its window quits
AutoClipper.

If it can't open, do what the message says. If it fails again, choose Copy
details and paste them into your report.

Add your Twitch keys
--------------------
AutoClipper needs a free Twitch app's keys to read streams:

1. Sign in at https://dev.twitch.tv/console/apps and register an
   application (OAuth Redirect URL: http://localhost, Category: Analytics
   Tool, Client Type: Confidential).
2. Copy its Client ID and a new Client Secret.
3. In AutoClipper, open Settings > Twitch keys, paste the Client ID and
   Secret, and click Save and check. They are checked with Twitch and used
   at once (the first launch asks for them too, when you add a Twitch streamer).

Advanced: you can instead put them in %LOCALAPPDATA%\AutoClipper\.env after
TWITCH_CLIENT_ID= and TWITCH_CLIENT_SECRET=, then restart AutoClipper.

Keep the secret private.

Repair
------
Close AutoClipper first. Then Windows Settings > Apps > Installed apps >
AutoClipper > Modify downloads AutoClipper's components again (this also
brings back missing captions).

Your data
---------
Clips, settings, keys and logs live in %LOCALAPPDATA%\AutoClipper.
Uninstalling AutoClipper (Settings > Apps > Installed apps) keeps that
folder; delete it yourself if you want everything gone.

Full guide:
https://github.com/adillpickles/AutoClipper/blob/main/docs/user/windows-app.md
