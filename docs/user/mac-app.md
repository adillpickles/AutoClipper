# AutoClipper for Mac

AutoClipper finds the best moments in a long Twitch stream and turns them into vertical clips or one highlights video. It runs on Macs with an M1 chip or newer, on macOS 14 (Sonoma) or newer.

## Install

1. Download **`AutoClipper.dmg`** from the [AutoClipper website](https://getautoclipper.vercel.app/#get).
2. Open it and drag **AutoClipper** onto **Applications**.
3. Open AutoClipper from Applications. The first time, macOS stops it: the next part shows what to click.

## If macOS won't open it

AutoClipper isn't registered with Apple yet, so macOS stops it the first time. It may say Apple can't check it for malicious software, or couldn't verify that it's free of malware. Only do this if you got AutoClipper from [its website](https://getautoclipper.vercel.app/#get) or [its GitHub page](https://github.com/adillpickles/AutoClipper/releases), or built it yourself:

1. Click **Done**, not **Move to Trash**.
2. Open **System Settings > Privacy & Security** and scroll down. Next to the line about AutoClipper, click **Open Anyway**.
3. Click **Open** and enter your password if macOS asks.

You only do this once. If **Open Anyway** isn't there, open AutoClipper again and look right after that.

If macOS says AutoClipper **is damaged**, there is no Open Anyway button. Start with a fresh copy, because Terminal may not change an app you already tried to open:

1. Drag AutoClipper from Applications to the Trash.
2. Open `AutoClipper.dmg` and drag AutoClipper onto Applications again. Don't open it yet.
3. Open **Terminal**, paste this line and press Return:

   ```bash
   xattr -dr com.apple.quarantine /Applications/AutoClipper.app
   ```

4. Open AutoClipper.

If Terminal says **Operation not permitted**, the copy was already opened. Start again at step 1.

## First launch

The first time, AutoClipper downloads its components (about 230 MB, once). This takes a few minutes, with a short welcome that you can skip. If you close it or lose your connection, open it again and it carries on. After that, it opens in a few seconds.

Next, AutoClipper downloads its free tools and asks who you want to clip. For a Twitch streamer it also asks for your Twitch keys, as in the Windows app: [add your Twitch keys](windows-app.md#add-your-twitch-keys).

Clips you download go to your **Downloads** folder. The first time, macOS asks if AutoClipper may use it: click **Allow**. If you don't, AutoClipper asks where to save each clip instead. To also get a copy of every finished clip in a folder of yours, choose one in **AutoClipper > Settings > Output folder**.

Closing the window quits AutoClipper.

## Something isn't working

- **An error when it opens:** do what the message says. If it fails again, choose **Copy details** and paste them into a [report](https://github.com/adillpickles/AutoClipper/issues). Your user name, keys and tokens are left out.
- **The download fails but websites open:** some school and work networks block it. Try another network, such as a phone hotspot, for this one download.
- **How something works:** look in the **Help** menu.
- **Something is broken or captions are missing:** in the menu at the top of the screen, choose **AutoClipper > Repair AutoClipper**. Your clips and settings stay.
- **Logs:** choose **AutoClipper > Open Logs**.

## Uninstall

Quit AutoClipper and drag it from Applications to the Trash. To delete your clips, settings and its components too, also delete these two folders (in Finder, choose **Go > Go to Folder** and paste one):

- `~/Library/Application Support/AutoClipper`
- `~/Library/WebKit/io.github.adillpickles.autoclipper`
