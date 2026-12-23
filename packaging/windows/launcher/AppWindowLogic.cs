using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Net;

namespace AutoClipper.Launcher
{
    /// <summary>What AutoClipper's own window does with a navigation.</summary>
    internal enum NavigationAction
    {
        /// <summary>One of AutoClipper's own pages (a loopback server): show it in the window.</summary>
        Allow,

        /// <summary>A web link (Twitch's developer console, GitHub): open it in the default browser.</summary>
        OpenOutside,

        /// <summary>Anything else (file:, javascript:, custom schemes): ignore it.</summary>
        Block
    }

    /// <summary>What one of WebView2's processes ending means for the window.</summary>
    internal enum ProcessFailure
    {
        /// <summary>WebView2 starts it again by itself, and the page doesn't notice.</summary>
        Harmless,

        /// <summary>The whole of WebView2 is gone: only a new window helps.</summary>
        EverythingGone,

        /// <summary>The page doesn't answer, but may come back.</summary>
        PageHangs,

        /// <summary>The page is gone.</summary>
        PageGone,

        /// <summary>
        /// Maybe the one that keeps the session cookie, which is only in memory: the page is
        /// still there, but can't load anything anymore.
        /// </summary>
        MaybeSignedOut
    }

    /// <summary>How the window gets its page back.</summary>
    internal enum RecoveryStep
    {
        Nothing,
        Reload,
        GiveUp
    }

    /// <summary>
    /// Brings the page back after WebView2 lost processes. They often go together, so the window
    /// waits a moment and then reloads once for all of them. When it keeps happening, it stops
    /// reloading. Only on the window's thread.
    /// </summary>
    internal sealed class PageRecovery
    {
        /// <summary>How long to wait for more processes to end.</summary>
        public const int WaitMs = 300;

        /// <summary>This many reloads within <see cref="Within"/>, and then no more.</summary>
        public const int Limit = 3;

        public static readonly TimeSpan Within = TimeSpan.FromMinutes(1);

        private readonly Queue<DateTime> _reloads = new Queue<DateTime>();
        private bool _waiting;

        /// <summary>The page is gone and hasn't been reloaded yet.</summary>
        public bool PageGone { get; private set; }

        /// <summary>
        /// What a failure means, by the name of its CoreWebView2ProcessFailedKind. All helper
        /// processes have the same kind, and only the cookie itself says whether it was the one
        /// that kept it.
        /// </summary>
        public static ProcessFailure Meaning(string failedKind)
        {
            switch (failedKind)
            {
                case "BrowserProcessExited":
                    return ProcessFailure.EverythingGone;
                case "RenderProcessUnresponsive":
                    return ProcessFailure.PageHangs;
                case "RenderProcessExited":
                    return ProcessFailure.PageGone;
                case "UtilityProcessExited":
                case "UnknownProcessExited":
                    return ProcessFailure.MaybeSignedOut;
                default:
                    return ProcessFailure.Harmless;
            }
        }

        /// <summary>
        /// A process ended. True for the first of a burst: call <see cref="Next"/> after
        /// <see cref="WaitMs"/>. The others are then part of it.
        /// </summary>
        public bool Add(ProcessFailure failure)
        {
            PageGone |= failure == ProcessFailure.PageGone;
            if (_waiting)
            {
                return false;
            }
            _waiting = true;
            return true;
        }

        /// <summary>What to do now, at <paramref name="now"/>, for everything that ended until now.</summary>
        public RecoveryStep Next(bool signedOut, DateTime now)
        {
            _waiting = false;
            if (!PageGone && !signedOut)
            {
                return RecoveryStep.Nothing;
            }
            while (_reloads.Count > 0 && now - _reloads.Peek() > Within)
            {
                _reloads.Dequeue();
            }
            if (_reloads.Count >= Limit)
            {
                return RecoveryStep.GiveUp;
            }
            _reloads.Enqueue(now);
            PageGone = false;
            return RecoveryStep.Reload;
        }
    }

    /// <summary>
    /// The window logic that doesn't need WebView2: which navigations stay in the window, the
    /// window's title and its saved size and position. Compiled into AutoClipper.Window.dll and
    /// the launcher tests.
    /// </summary>
    internal static class AppWindowLogic
    {
        public const string AppName = "AutoClipper";

        /// <summary>The window's size the first time, in 96-DPI pixels (the old app window's size).</summary>
        public static readonly Size DefaultClientSize = new Size(1360, 860);

        /// <summary>The smallest window the app's layout still works in, in 96-DPI pixels.</summary>
        public static readonly Size MinimumSize = new Size(760, 520);

        /// <summary>
        /// How long WebView2 gets to show the app before the launcher opens the browser instead. A
        /// slow PC can need more than half a minute the first time. The sign-in ticket, written
        /// before WebView2 starts, lasts 90 seconds, so this stays below it.
        /// </summary>
        public const int LoadTimeoutMs = 75000;

        /// <summary>
        /// How long WebView2 gets to show the setup page before the small setup box takes over and
        /// the app opens in the browser. The page needs no server, but a slow PC's first WebView2
        /// needs its time here too.
        /// </summary>
        public const int SetupPageTimeoutMs = LoadTimeoutMs;

        /// <summary>How long the window may be empty before it says that it's opening.</summary>
        public const int QuietOpeningMs = 3000;

        /// <summary>
        /// DevTools (F12, Inspect) only with <c>AUTOCLIPPER_WINDOW=devtools</c>: the page holds the
        /// signed-in session, and people using the app never need them.
        /// </summary>
        public static bool DevToolsAllowed(string windowSetting)
        {
            return string.Equals((windowSetting ?? string.Empty).Trim(), "devtools", StringComparison.OrdinalIgnoreCase);
        }

        // What the page's window buttons say (web/src/lib/app-window.ts, packaging/setup.html).
        public const string MinimizeWord = "minimize";
        public const string MaximizeWord = "maximize";
        public const string CloseWord = "close";

        /// <summary>The window's top row, with its buttons, in 96-DPI pixels (--window-top in the web app).</summary>
        public const int TopRowHeight = 32;

        /// <summary>How deep the top edge resizes the window, in 96-DPI pixels.</summary>
        public const int TopEdgeHeight = 5;

        /// <summary>
        /// Tells every page, before it paints, that it has no title bar and draws the window's
        /// buttons itself.
        /// </summary>
        public const string PageScript =
            "(function(){if(window!==top)return;"
            + "var set=function(){document.documentElement.setAttribute('data-window','windows')};"
            + "if(document.documentElement)set();"
            + "else new MutationObserver(function(_,o){if(document.documentElement){o.disconnect();set()}})"
            + ".observe(document,{childList:true})})()";

        /// <summary>Whether the page drew the window's buttons.</summary>
        public const string HasButtonsScript = "!!document.querySelector('[data-window-controls]')";

        /// <summary>
        /// Has the page show the maximize or the restore picture, and note it for the page that
        /// takes over after an error (restoreAppWindow in web/src/lib/app-window.ts).
        /// </summary>
        public static string MaximizedScript(bool maximized)
        {
            return "document.documentElement.toggleAttribute('data-maximized',window.autoclipperMaximized="
                + (maximized ? "true" : "false") + ")";
        }

        /// <summary>
        /// The cookie that signs the window in (SESSION_COOKIE in autoclipper.api.desktop_session),
        /// and the part of the server it is for.
        /// </summary>
        public const string SessionCookie = "autoclipper_desktop_session";
        public const string SessionPath = "/api/v1";

        public static bool IsWindowWord(string word)
        {
            return word == MinimizeWord || word == MaximizeWord || word == CloseWord;
        }

        /// <summary>
        /// The server a page came from (<c>http://127.0.0.1:47300</c>), or null for anything that
        /// isn't one of AutoClipper's own pages.
        /// </summary>
        public static string AppOrigin(string url)
        {
            Uri uri;
            return IsAppPageLoaded(url, 0) && Uri.TryCreate(url, UriKind.Absolute, out uri)
                ? uri.GetLeftPart(UriPartial.Authority)
                : null;
        }

        /// <summary>
        /// Which part of the frame <paramref name="x"/> on the window's top edge stands for: the
        /// edge, or a corner within <paramref name="corner"/> of an end (Windows' HT values).
        /// </summary>
        public static int TopEdgeHit(int x, int width, int corner)
        {
            const int Top = 12;
            const int TopLeft = 13;
            const int TopRight = 14;
            return x < corner ? TopLeft : x >= width - corner ? TopRight : Top;
        }

        /// <summary>How much of a saved window must be on a screen to put it back there.</summary>
        public static readonly Size MinimumVisible = new Size(160, 80);

        /// <summary>
        /// Whether two addresses are the same local file, however each one escapes its characters.
        /// </summary>
        public static bool IsSameFile(string url, string fileUrl)
        {
            if (string.Equals(url, fileUrl, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            Uri a;
            Uri b;
            return Uri.TryCreate(url, UriKind.Absolute, out a)
                && Uri.TryCreate(fileUrl, UriKind.Absolute, out b)
                && a.IsFile
                && b.IsFile
                && string.Equals(a.LocalPath, b.LocalPath, StringComparison.OrdinalIgnoreCase);
        }

        public static NavigationAction ClassifyNavigation(string url)
        {
            Uri uri;
            if (string.IsNullOrEmpty(url) || !Uri.TryCreate(url.Trim(), UriKind.Absolute, out uri))
            {
                return NavigationAction.Block;
            }
            string scheme = uri.Scheme.ToLowerInvariant();
            if (scheme == "about")
            {
                return string.Equals(uri.OriginalString.Trim(), "about:blank", StringComparison.OrdinalIgnoreCase)
                    ? NavigationAction.Allow
                    : NavigationAction.Block;
            }
            if (scheme == "blob")
            {
                // A download the page made itself: blob:http://127.0.0.1:47300/<id>.
                string inner = url.Trim().Substring("blob:".Length);
                return inner.StartsWith("http:", StringComparison.OrdinalIgnoreCase)
                    && ClassifyNavigation(inner) == NavigationAction.Allow
                    ? NavigationAction.Allow
                    : NavigationAction.Block;
            }
            if (scheme == "http" && IsLoopbackHost(uri))
            {
                return NavigationAction.Allow;
            }
            if (scheme == "http" || scheme == "https" || scheme == "mailto")
            {
                return NavigationAction.OpenOutside;
            }
            return NavigationAction.Block;
        }

        /// <summary>
        /// Links the page opens in a new window (<c>target="_blank"</c>) never get a second
        /// app window: web links open in the default browser and the rest are ignored.
        /// </summary>
        public static NavigationAction ClassifyNewWindow(string url)
        {
            NavigationAction action = ClassifyNavigation(url);
            if (action == NavigationAction.Allow)
            {
                Uri uri;
                if (Uri.TryCreate(url.Trim(), UriKind.Absolute, out uri)
                    && string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase))
                {
                    return NavigationAction.OpenOutside;
                }
                return NavigationAction.Block;
            }
            return action;
        }

        private static bool IsLoopbackHost(Uri uri)
        {
            string host = uri.DnsSafeHost;
            if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            IPAddress address;
            return IPAddress.TryParse(host, out address) && IPAddress.IsLoopback(address);
        }

        /// <summary>
        /// Whether a finished navigation shows one of AutoClipper's own pages: a loopback
        /// <c>http</c> page that answered 2xx or 3xx (0 when WebView2 doesn't know the status).
        /// The handoff file and error responses don't count.
        /// </summary>
        public static bool IsAppPageLoaded(string url, int httpStatus)
        {
            if (string.IsNullOrEmpty(url) || !url.StartsWith("http:", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            if (ClassifyNavigation(url) != NavigationAction.Allow)
            {
                return false;
            }
            return httpStatus == 0 || (httpStatus >= 200 && httpStatus < 400);
        }

        /// <summary>The page's title, or AutoClipper while the page has none (or shows its address).</summary>
        public static string WindowTitle(string documentTitle)
        {
            string title = (documentTitle ?? string.Empty).Trim();
            if (title.Length == 0
                || title.StartsWith("http:", StringComparison.OrdinalIgnoreCase)
                || title.StartsWith("127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || title.StartsWith("localhost", StringComparison.OrdinalIgnoreCase)
                || string.Equals(title, "about:blank", StringComparison.OrdinalIgnoreCase))
            {
                return AppName;
            }
            return title;
        }

        /// <summary>"x,y,width,height,maximized" for the window's normal (restored) bounds.</summary>
        public static string FormatPlacement(Rectangle bounds, bool maximized)
        {
            return string.Format(
                CultureInfo.InvariantCulture,
                "{0},{1},{2},{3},{4}",
                bounds.X,
                bounds.Y,
                bounds.Width,
                bounds.Height,
                maximized ? 1 : 0);
        }

        public static bool TryParsePlacement(string text, out Rectangle bounds, out bool maximized)
        {
            bounds = Rectangle.Empty;
            maximized = false;
            if (string.IsNullOrEmpty(text))
            {
                return false;
            }
            string[] parts = text.Trim().Split(',');
            if (parts.Length != 5)
            {
                return false;
            }
            int[] values = new int[5];
            for (int i = 0; i < 5; i++)
            {
                if (!int.TryParse(parts[i].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out values[i]))
                {
                    return false;
                }
            }
            if (values[2] <= 0 || values[3] <= 0 || (values[4] != 0 && values[4] != 1))
            {
                return false;
            }
            bounds = new Rectangle(values[0], values[1], values[2], values[3]);
            maximized = values[4] == 1;
            return true;
        }

        /// <summary>
        /// Where to put a saved window: its bounds, at least <paramref name="minimum"/> big and no
        /// bigger than the screen it is on, or <see cref="Rectangle.Empty"/> when too little of it
        /// would be on any of <paramref name="workingAreas"/> to grab its title bar (a monitor
        /// was unplugged or the resolution changed).
        /// </summary>
        public static Rectangle FitPlacement(Rectangle saved, Rectangle[] workingAreas, Size minimum)
        {
            if (saved.Width <= 0 || saved.Height <= 0 || workingAreas == null)
            {
                return Rectangle.Empty;
            }
            foreach (Rectangle area in workingAreas)
            {
                // The top strip (the title bar) must be reachable, not just any corner.
                Rectangle titleStrip = new Rectangle(saved.X, saved.Y, saved.Width, Math.Min(saved.Height, 40));
                Rectangle visible = Rectangle.Intersect(titleStrip, area);
                if (visible.Width < MinimumVisible.Width || visible.Height < Math.Min(MinimumVisible.Height, titleStrip.Height))
                {
                    continue;
                }
                int width = Math.Min(Math.Max(saved.Width, minimum.Width), area.Width);
                int height = Math.Min(Math.Max(saved.Height, minimum.Height), area.Height);
                int x = Math.Max(area.Left, Math.Min(saved.X, area.Right - width));
                int y = Math.Max(area.Top, Math.Min(saved.Y, area.Bottom - height));
                return new Rectangle(x, y, width, height);
            }
            return Rectangle.Empty;
        }

        /// <summary>A 96-DPI size at <paramref name="dpi"/>, kept inside <paramref name="area"/>.</summary>
        public static Size ScaleToScreen(Size size96, float dpi, Rectangle area)
        {
            float scale = dpi > 0 ? dpi / 96f : 1f;
            int width = (int)Math.Round(size96.Width * scale);
            int height = (int)Math.Round(size96.Height * scale);
            if (area.Width > 0 && area.Height > 0)
            {
                width = Math.Min(width, area.Width);
                height = Math.Min(height, area.Height);
            }
            return new Size(width, height);
        }
    }
}
