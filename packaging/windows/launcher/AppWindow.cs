using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// What the launcher calls (through reflection) in AutoClipper.Window.dll. The DLL is the only
    /// part of the launcher built against the WebView2 SDK, so AutoClipper.exe still starts, and
    /// falls back to the browser's app window, when the DLL or the WebView2 runtime is missing.
    /// </summary>
    public static class AppWindowHost
    {
        /// <summary>The installed WebView2 runtime's version, or null when there is none.</summary>
        public static string RuntimeVersion()
        {
            try
            {
                return CoreWebView2Environment.GetAvailableBrowserVersionString();
            }
            catch (WebView2RuntimeNotFoundException)
            {
                return null;
            }
        }

        /// <summary>
        /// AutoClipper's main window, starting at <paramref name="url"/> (the launcher's sign-in
        /// handoff file, which posts to the backend and lands on the app). It closes itself when
        /// <paramref name="serverStopped"/> turns true, and calls <paramref name="initFailed"/>
        /// (then closes) when WebView2 can't show the app, so the launcher can fall back.
        /// </summary>
        public static Form CreateWindow(
            string url,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed)
        {
            return new AppWindow(url, userDataDir, placementPath, icon, serverStopped, log, initFailed, null);
        }

        /// <summary>
        /// The same window for a setup: it starts on the local setup page, shows what the launcher
        /// sends it, and goes on to the app when told (<see cref="ISetupWindow"/>).
        /// <paramref name="onWord"/> gets each word the page sends, on the window's thread.
        /// </summary>
        public static Form CreateSetupWindow(
            string setupPageUrl,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed,
            Action<string> onWord)
        {
            return new AppWindow(setupPageUrl, userDataDir, placementPath, icon, serverStopped, log, initFailed, onWord);
        }

        /// <summary>
        /// Start WebView2's browser process ahead of the window, which then opens on it. Runs on
        /// the calling (STA) thread until <see cref="StopEarly"/> or the window has its own view;
        /// nothing is shown, and a failure only means the window starts WebView2 itself.
        /// </summary>
        public static void RunEarly(string userDataDir, Action<string> log)
        {
            EarlyWebView.Run(userDataDir, log);
        }

        /// <summary>End <see cref="RunEarly"/>. Safe to call more than once, or without it.</summary>
        public static void StopEarly()
        {
            EarlyWebView.Stop();
        }
    }

    /// <summary>A WebView2 on no window, kept only until the app window has one of its own.</summary>
    internal static class EarlyWebView
    {
        private static readonly IntPtr MessageOnlyWindow = new IntPtr(-3); // HWND_MESSAGE
        private static readonly object Gate = new object();
        private static WindowsFormsSynchronizationContext _loop;
        private static bool _stopped;
        private static bool _starting; // This and _controller: only on the thread in Run.
        private static CoreWebView2Controller _controller;

        public static void Run(string userDataDir, Action<string> log)
        {
            WindowsFormsSynchronizationContext loop = new WindowsFormsSynchronizationContext();
            System.Threading.SynchronizationContext.SetSynchronizationContext(loop);
            lock (Gate)
            {
                if (_stopped)
                {
                    return;
                }
                _loop = loop;
            }
            _starting = true;
            loop.Post(delegate { Start(userDataDir, log); }, null);
            Application.Run();
        }

        public static void Stop()
        {
            lock (Gate)
            {
                _stopped = true;
                if (_loop != null)
                {
                    _loop.Post(delegate { End(); }, null);
                    _loop = null;
                }
            }
        }

        private static async void Start(string userDataDir, Action<string> log)
        {
            try
            {
                Directory.CreateDirectory(userDataDir);
                // The same options as the window's: WebView2 shares a browser process only then.
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userDataDir, null);
                _controller = await env.CreateCoreWebView2ControllerAsync(MessageOnlyWindow);
            }
            catch (Exception ex)
            {
                log("WebView2 didn't start early: " + ex.GetType().Name + ": " + ex.Message);
            }
            _starting = false;
            bool stopped;
            lock (Gate)
            {
                stopped = _stopped;
            }
            if (stopped)
            {
                End();
            }
        }

        private static void End()
        {
            if (_starting)
            {
                return; // Start ends it, once there is a view to close.
            }
            try
            {
                if (_controller != null)
                {
                    _controller.Close();
                }
            }
            catch { }
            _controller = null;
            Application.ExitThread();
        }
    }

    internal sealed class AppWindow : Form, ISetupWindow
    {
        private static readonly Color Canvas = Color.FromArgb(14, 14, 16);
        private const string OpeningText = "Opening AutoClipper...";
        private const string GaveUpText = "This page keeps closing.\nClose the window and open AutoClipper again.";

        private string _url; // The local file it starts on: the setup page or the sign-in handoff.
        private readonly string _userDataDir;
        private readonly string _placementPath;
        private readonly Func<bool> _serverStopped;
        private readonly Action<string> _log;
        private readonly Action<string> _initFailed;
        private readonly WebView2 _webView;
        private readonly Timer _healthTimer;
        private readonly Timer _loadTimer;
        private readonly Timer _openingTimer;
        private readonly Timer _recoveryTimer;
        private readonly PageRecovery _recovery = new PageRecovery();
        private CoreWebView2Cookie _session; // What signs the window in, to put back when WebView2 loses it.
        private readonly Label _opening;
        private readonly Action<string> _onWord;
        private readonly object _eventLock = new object();
        private string _event; // The setup page's latest state, sent once the page can show it.
        private bool _setupPage; // Showing the setup page, or about to.
        private bool _setupPageShown;
        private string _firstRunScript;
        private string _firstRunScriptId;
        private bool _closing;
        private bool _failed;
        private bool _ready;
        private bool _fullScreen;
        private bool _maximizedBeforeFullScreen;
        private Rectangle _boundsBeforeFullScreen;
        private bool _noTitleBar = true; // The page reaches the window's top edge (WindowFrame).
        private bool _pageHasButtons;
        private bool _keepBounds;
        private bool _wasBigOrSmall; // Maximized or minimized, as Windows last said.
        private bool? _maximizedShown;
        private string _appOrigin; // Set once the app shows; its pages may press the window's buttons.
        private readonly TopEdge _topEdge;
        private readonly StandInBar _bar;

        protected override bool ShowWithoutActivation
        {
            get { return LauncherLogic.Quiet || base.ShowWithoutActivation; }
        }

        public AppWindow(
            string url,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed,
            Action<string> onWord)
        {
            _onWord = onWord;
            _setupPage = onWord != null;
            _url = url;
            _userDataDir = userDataDir;
            _placementPath = placementPath;
            _serverStopped = serverStopped;
            _log = log ?? delegate { };
            _initFailed = initFailed ?? delegate { };

            Text = AppWindowLogic.AppName;
            BackColor = Canvas;
            if (icon != null)
            {
                Icon = icon;
            }
            KeyPreview = false;
            if (LauncherLogic.Quiet)
            {
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                Location = new Point(-32000, -32000);
            }
            PlaceWindow();

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Canvas;
            _webView.BackColor = Canvas;
            Controls.Add(_webView);

            // Covers the empty view until the app shows, so a slow start doesn't look broken.
            _opening = new Label();
            _opening.Dock = DockStyle.Fill;
            _opening.BackColor = Canvas;
            _opening.ForeColor = Color.FromArgb(161, 161, 170);
            _opening.Font = new Font("Segoe UI", 12f);
            _opening.TextAlign = ContentAlignment.MiddleCenter;
            _opening.Text = _setupPage ? string.Empty : OpeningText;
            Controls.Add(_opening);
            _opening.BringToFront();
            // The setup page is up in a second or two: an empty window until then, not a flash of
            // text. A slow PC gets the words.
            _openingTimer = new Timer();
            _openingTimer.Interval = AppWindowLogic.QuietOpeningMs;
            _openingTimer.Tick += delegate
            {
                _openingTimer.Stop();
                _opening.Text = OpeningText;
            };

            _recoveryTimer = new Timer();
            _recoveryTimer.Interval = PageRecovery.WaitMs;
            _recoveryTimer.Tick += delegate
            {
                _recoveryTimer.Stop();
                Recover();
            };

            _bar = new StandInBar(this, Canvas);
            _topEdge = new TopEdge(this);
            Controls.Add(_bar);
            Controls.Add(_topEdge);
            _bar.BringToFront();
            _topEdge.BringToFront();

            // A server that stops closes the window; the launcher then says what happened.
            _healthTimer = new Timer();
            _healthTimer.Interval = 500;
            _healthTimer.Tick += delegate
            {
                bool stopped;
                try { stopped = _serverStopped != null && _serverStopped(); }
                catch { stopped = false; }
                if (stopped)
                {
                    _healthTimer.Stop();
                    Close();
                }
            };
            _healthTimer.Start();

            // A WebView2 that never shows the app (stuck starting, or the sign-in page blocked)
            // hands over to the browser window instead of leaving an empty window.
            _loadTimer = new Timer();
            _loadTimer.Interval = _setupPage ? AppWindowLogic.SetupPageTimeoutMs : AppWindowLogic.LoadTimeoutMs;
            _loadTimer.Tick += delegate
            {
                _loadTimer.Stop();
                if (!_ready)
                {
                    Fail("WebView2 didn't show the " + (_setupPage ? "setup page" : "app") + " within "
                        + (_loadTimer.Interval / 1000) + " seconds");
                }
            };
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            DarkFrame.Apply(Handle);
            WindowFrame.Refresh(Handle);
        }

        protected override void OnLayout(LayoutEventArgs e)
        {
            base.OnLayout(e);
            if (_bar == null || !IsHandleCreated)
            {
                return;
            }
            float scale = Math.Max(96, Win32.WindowDpi(Handle)) / 96f;
            _bar.SetBounds(0, 0, ClientSize.Width, (int)Math.Round(AppWindowLogic.TopRowHeight * scale));
            _topEdge.SetBounds(0, 0, ClientSize.Width, (int)Math.Round(AppWindowLogic.TopEdgeHeight * scale));
            ShowTopRow();
        }

        /// <summary>Who draws the window's top row now: the page, or the bar that stands in for it.</summary>
        private void ShowTopRow()
        {
            _bar.Visible = _noTitleBar && !_fullScreen && !_pageHasButtons;
            _topEdge.Visible = _noTitleBar && !_fullScreen && WindowState == FormWindowState.Normal;
            bool maximized = WindowState == FormWindowState.Maximized;
            if (WindowState != FormWindowState.Minimized && _maximizedShown != maximized)
            {
                _maximizedShown = maximized;
                _bar.Invalidate(true);
                TellMaximized();
            }
        }

        private async void TellMaximized()
        {
            try
            {
                if (_noTitleBar && _webView != null && _webView.CoreWebView2 != null)
                {
                    await _webView.CoreWebView2.ExecuteScriptAsync(
                        AppWindowLogic.MaximizedScript(WindowState == FormWindowState.Maximized));
                }
            }
            catch (Exception ex)
            {
                _log("Couldn't tell the page the window's size changed: " + ex.GetType().Name);
            }
        }

        /// <summary>
        /// A page is up, or isn't: unless it drew the window's buttons, the bar shows them. A page
        /// that hangs answers once it's back.
        /// </summary>
        private async void CheckButtons()
        {
            bool drawn = false;
            try
            {
                drawn = await _webView.CoreWebView2.ExecuteScriptAsync(AppWindowLogic.HasButtonsScript) == "true";
            }
            catch (Exception ex)
            {
                _log("Couldn't look for the page's window buttons: " + ex.GetType().Name);
            }
            if (!IsDisposed)
            {
                SetPageHasButtons(drawn);
            }
        }

        private void SetPageHasButtons(bool drawn)
        {
            if (_pageHasButtons != drawn)
            {
                _pageHasButtons = drawn;
                ShowTopRow();
            }
        }

        /// <summary>This WebView2 can't let a page move the window: keep Windows' title bar.</summary>
        private void KeepTitleBar(string why)
        {
            _log("The window keeps its title bar: " + why);
            _noTitleBar = false;
            WindowFrame.Refresh(Handle);
            ShowTopRow();
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            _loadTimer.Start();
            _openingTimer.Start();
            StartWebView();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Win32.WM_DPICHANGED)
            {
                // Per-monitor aware: moving to a monitor with another scale gets Windows'
                // suggested size for it (WinForms on .NET Framework doesn't apply it itself).
                int dpi = (int)((long)m.WParam & 0xFFFF);
                Win32.RECT r = (Win32.RECT)Marshal.PtrToStructure(m.LParam, typeof(Win32.RECT));
                MinimumSize = AppWindowLogic.ScaleToScreen(AppWindowLogic.MinimumSize, dpi, Rectangle.Empty);
                Win32.SetWindowPos(Handle, IntPtr.Zero, r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top,
                    Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE);
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == WindowFrame.WM_NCCALCSIZE && m.WParam != IntPtr.Zero && _noTitleBar && !_fullScreen
                && !WindowFrame.IsMinimized(m.HWnd))
            {
                int top = ((Win32.RECT)Marshal.PtrToStructure(m.LParam, typeof(Win32.RECT))).Top;
                base.WndProc(ref m);
                WindowFrame.GiveTopToPage(m.HWnd, m.LParam, top);
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == WindowFrame.WM_WINDOWPOSCHANGED && _noTitleBar)
            {
                // Back from maximized or minimized, Windows gives the window its old place and
                // WinForms then sizes it again, as if it still had a title bar: keep Windows'.
                _keepBounds = _wasBigOrSmall;
                _wasBigOrSmall = WindowFrame.IsMaximized(m.HWnd) || WindowFrame.IsMinimized(m.HWnd);
                try { base.WndProc(ref m); }
                finally { _keepBounds = false; }
                return;
            }
            base.WndProc(ref m);
        }

        protected override void SetBoundsCore(int x, int y, int width, int height, BoundsSpecified specified)
        {
            if (!_keepBounds)
            {
                base.SetBoundsCore(x, y, width, height, specified);
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            _closing = true;
            AppWindowHost.StopEarly();
            SavePlacement();
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _healthTimer.Stop();
            _healthTimer.Dispose();
            _loadTimer.Stop();
            _loadTimer.Dispose();
            _openingTimer.Dispose();
            _recoveryTimer.Dispose();
            base.OnFormClosed(e);
        }

        private async void StartWebView()
        {
            CoreWebView2 core;
            try
            {
                Directory.CreateDirectory(_userDataDir);
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, _userDataDir, null);
                await _webView.EnsureCoreWebView2Async(env);
                AppWindowHost.StopEarly();
                core = _webView.CoreWebView2;
                _log("WebView2 " + env.BrowserVersionString + " started; user data in " + _userDataDir);
            }
            catch (Exception ex)
            {
                Fail("WebView2 couldn't start: " + ex.GetType().Name + ": " + ex.Message);
                return;
            }
            if (IsDisposed)
            {
                return;
            }

            try
            {
                CoreWebView2Settings settings = core.Settings;
                settings.IsStatusBarEnabled = false;
                settings.IsPasswordAutosaveEnabled = false;
                // Right-click stays (paste a VOD link); Inspect and F12 only for debugging.
                bool devTools = AppWindowLogic.DevToolsAllowed(Environment.GetEnvironmentVariable("AUTOCLIPPER_WINDOW"));
                settings.AreDevToolsEnabled = devTools;
                if (devTools)
                {
                    _log("DevTools are on (AUTOCLIPPER_WINDOW=devtools).");
                }
                else
                {
                    core.ContextMenuRequested += OnContextMenuRequested;
                }
                try
                {
                    // Lets the page's top row move the window (CSS app-region). From WebView2 120 on.
                    settings.IsNonClientRegionSupportEnabled = true;
                }
                catch (Exception ex)
                {
                    KeepTitleBar("WebView2 " + _webView.CoreWebView2.Environment.BrowserVersionString + " is too old ("
                        + ex.GetType().Name + ")");
                }
                SetPageRights(settings);

                core.NavigationStarting += OnNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.NavigationCompleted += OnNavigationCompleted;
                core.DocumentTitleChanged += delegate { Text = AppWindowLogic.WindowTitle(core.DocumentTitle); };
                core.ContainsFullScreenElementChanged += delegate { SetFullScreen(core.ContainsFullScreenElement); };
                core.ProcessFailed += OnProcessFailed;
                core.WebMessageReceived += OnWebMessageReceived;
                if (_noTitleBar)
                {
                    core.DOMContentLoaded += delegate { TellMaximized(); };
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(AppWindowLogic.PageScript);
                }
                if (_firstRunScript != null)
                {
                    _firstRunScriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(_firstRunScript);
                }
                core.Navigate(_url);
            }
            catch (Exception ex)
            {
                // An async void method would otherwise surface this as .NET's error dialog.
                Fail("WebView2 couldn't open AutoClipper: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        /// <summary>
        /// The setup page talks to the launcher, and has nothing to reload, print or right-click.
        /// The app only presses the window's buttons. Counts from the next navigation on.
        /// </summary>
        private void SetPageRights(CoreWebView2Settings settings)
        {
            settings.IsWebMessageEnabled = _setupPage || _noTitleBar;
            settings.AreBrowserAcceleratorKeysEnabled = !_setupPage;
            settings.AreDefaultContextMenusEnabled = !_setupPage;
            settings.IsZoomControlEnabled = !_setupPage;
        }

        // --- The setup page (ISetupWindow) ---------------------------------------------------------

        public void Send(string eventJson)
        {
            if (eventJson == SetupLogic.SetupEvent("copied"))
            {
                Post(delegate { SendToSetupPage(eventJson); }); // Only a button's text, not a state.
                return;
            }
            lock (_eventLock)
            {
                _event = eventJson;
            }
            Post(SendLatest);
        }

        public void OpenApp(Func<string> url, string intro)
        {
            Post(delegate { LeaveSetupPage(url, intro); });
        }

        /// <summary>Run something on the window's thread; nothing when the window isn't open.</summary>
        private void Post(Action action)
        {
            try
            {
                if (!IsDisposed && IsHandleCreated)
                {
                    BeginInvoke(action);
                }
            }
            catch (InvalidOperationException)
            {
                // It closed just now.
            }
        }

        private void SendLatest()
        {
            string json;
            lock (_eventLock)
            {
                json = _event;
            }
            SendToSetupPage(json);
        }

        private void SendToSetupPage(string json)
        {
            if (!_setupPage || !_setupPageShown || json == null)
            {
                return;
            }
            try
            {
                _webView.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch (Exception ex)
            {
                _log("Couldn't update the setup page: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        /// <summary>
        /// What the app's welcome screen should know about the setup page's welcome, or null. Kept
        /// in the app's own storage, so it survives a reload and goes nowhere else.
        /// </summary>
        public void TellApp(string intro)
        {
            if (intro != null)
            {
                _firstRunScript = "if (window === top && location.protocol === 'http:') "
                    + "try { localStorage.setItem('autoclipper.first-run', '" + intro + "'); } catch (e) {}";
            }
        }

        private async void LeaveSetupPage(Func<string> url, string intro)
        {
            if (!_setupPage || _failed || _closing)
            {
                return;
            }
            try
            {
                _setupPage = false;
                _loadTimer.Stop();
                _loadTimer.Interval = AppWindowLogic.LoadTimeoutMs;
                _loadTimer.Start();
                TellApp(intro);
                _url = url();
                CoreWebView2 core = _webView.CoreWebView2;
                if (core == null)
                {
                    return; // Still starting: StartWebView opens the new address.
                }
                SetPageRights(core.Settings);
                if (_firstRunScript != null)
                {
                    _firstRunScriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(_firstRunScript);
                }
                SetPageHasButtons(false);
                core.Navigate(_url);
            }
            catch (Exception ex)
            {
                Fail("The window couldn't go from setup to the app: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            bool setupPage = _setupPage && AppWindowLogic.IsSameFile(e.Source, _url);
            if (!setupPage && (_appOrigin == null || AppWindowLogic.AppOrigin(e.Source) != _appOrigin))
            {
                return;
            }
            string word;
            try { word = e.TryGetWebMessageAsString(); }
            catch (ArgumentException) { return; }
            if (AppWindowLogic.IsWindowWord(word))
            {
                // Not from inside WebView2's event: closing takes the view down.
                Post(delegate { WindowFrame.Do(this, word); });
            }
            else if (setupPage)
            {
                _onWord(word);
            }
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            // The start page is a local file of the launcher's; no other file: page opens.
            if (AppWindowLogic.IsSameFile(e.Uri, _url))
            {
                return;
            }
            NavigationAction action = _setupPage ? NavigationAction.Block : AppWindowLogic.ClassifyNavigation(e.Uri);
            if (action == NavigationAction.Allow)
            {
                return;
            }
            e.Cancel = true;
            if (action == NavigationAction.OpenOutside)
            {
                OpenOutside(e.Uri);
            }
            else
            {
                _log("Blocked a navigation in the app window: " + Shorten(e.Uri));
            }
        }

        private static void OnContextMenuRequested(object sender, CoreWebView2ContextMenuRequestedEventArgs e)
        {
            IList<CoreWebView2ContextMenuItem> items = e.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--)
            {
                if (string.Equals(items[i].Name, "inspectElement", StringComparison.OrdinalIgnoreCase))
                {
                    items.RemoveAt(i);
                }
            }
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (AppWindowLogic.ClassifyNewWindow(e.Uri) == NavigationAction.OpenOutside)
            {
                OpenOutside(e.Uri);
            }
            else
            {
                _log("Blocked a new window from the app: " + Shorten(e.Uri));
            }
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            string source = _webView.CoreWebView2 != null ? _webView.CoreWebView2.Source : null;
            // The sign-in file is never on screen for long and draws none: the bar shows until the app does.
            if (_noTitleBar && (!AppWindowLogic.IsSameFile(source, _url) || _setupPage))
            {
                CheckButtons();
            }
            if (_ready)
            {
                return;
            }
            int status = e.HttpStatusCode;
            if (_setupPage)
            {
                if (!e.IsSuccess)
                {
                    Fail("The setup page didn't load: " + e.WebErrorStatus);
                }
                else if (AppWindowLogic.IsSameFile(source, _url))
                {
                    _loadTimer.Stop();
                    _setupPageShown = true;
                    _opening.Visible = false;
                    SendLatest();
                    _webView.Focus();
                    _log("Setup page shown (WebView2) hwnd=" + Handle.ToInt64());
                }
                return;
            }
            if (!e.IsSuccess)
            {
                _log("The app window couldn't load AutoClipper yet: " + e.WebErrorStatus);
            }
            else if (AppWindowLogic.IsAppPageLoaded(source, status))
            {
                // Ready means signed in and showing one of AutoClipper's own pages.
                _ready = true;
                _appOrigin = AppWindowLogic.AppOrigin(source);
                RememberSession();
                _loadTimer.Stop();
                _opening.Visible = false;
                if (_firstRunScriptId != null)
                {
                    _webView.CoreWebView2.RemoveScriptToExecuteOnDocumentCreated(_firstRunScriptId);
                }
                try
                {
                    LauncherLogic.AppWindowOpened(_userDataDir);
                }
                catch (Exception ex)
                {
                    _log("Couldn't note that the app window opened: " + ex.Message);
                }
                _log("App window ready (WebView2) hwnd=" + Handle.ToInt64()
                    + " dpi=" + Win32.WindowDpi(Handle)
                    + " perMonitorV2=" + (Win32.IsPerMonitorV2(Handle) ? "yes" : "no"));
            }
            else if (status >= 400)
            {
                _log("The app window got HTTP " + status + " opening AutoClipper.");
            }
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            _log("WebView2 process failed: " + e.ProcessFailedKind
                + (string.IsNullOrEmpty(e.ProcessDescription) ? string.Empty : ", " + e.ProcessDescription)
                + " (" + e.Reason + ", exit " + e.ExitCode + ")");
            ProcessFailure failure = PageRecovery.Meaning(e.ProcessFailedKind.ToString());
            switch (failure)
            {
                case ProcessFailure.EverythingGone:
                    Fail("WebView2's browser process stopped");
                    break;
                case ProcessFailure.PageHangs:
                    SetPageHasButtons(false);
                    CheckButtons();
                    break;
                case ProcessFailure.PageGone:
                case ProcessFailure.MaybeSignedOut:
                    if (failure == ProcessFailure.PageGone)
                    {
                        SetPageHasButtons(false);
                    }
                    if (_recovery.Add(failure))
                    {
                        _recoveryTimer.Start();
                    }
                    break;
            }
        }

        /// <summary>
        /// Keep the cookie the sign-in left, in memory only. It's good for as long as the servers
        /// run, but WebView2 forgets it when its network process ends.
        /// </summary>
        private async void RememberSession()
        {
            try
            {
                _session = await FindSession();
            }
            catch (Exception ex)
            {
                _log("Couldn't read the window's session: " + ex.GetType().Name);
            }
        }

        private async Task<CoreWebView2Cookie> FindSession()
        {
            foreach (CoreWebView2Cookie cookie in
                await _webView.CoreWebView2.CookieManager.GetCookiesAsync(_appOrigin + AppWindowLogic.SessionPath))
            {
                if (cookie.Name == AppWindowLogic.SessionCookie)
                {
                    return cookie;
                }
            }
            return null;
        }

        /// <summary>
        /// Show the same page again after WebView2 lost processes, signed in: the cookie goes back
        /// first if it was lost. The page stays where it was, and the sign-in file isn't needed.
        /// </summary>
        private async void Recover()
        {
            try
            {
                bool signedOut = false;
                try
                {
                    signedOut = _session != null && await FindSession() == null;
                    if (signedOut && !_closing && !IsDisposed)
                    {
                        _webView.CoreWebView2.CookieManager.AddOrUpdateCookie(_session);
                        await FindSession(); // It's there once this answers.
                    }
                }
                catch (Exception ex)
                {
                    // A page that's gone still has to come back.
                    _log("Couldn't check the window's session: " + ex.GetType().Name);
                }
                if (_closing || _failed || IsDisposed)
                {
                    return;
                }
                bool pageGone = _recovery.PageGone;
                switch (_recovery.Next(signedOut, DateTime.UtcNow))
                {
                    case RecoveryStep.Reload:
                        _log((pageGone ? "The page stopped" : "WebView2 lost its connection")
                            + (signedOut ? ": signed the window in again and reloaded the page." : ": reloaded it."));
                        _webView.CoreWebView2.Reload();
                        break;
                    case RecoveryStep.GiveUp:
                        if (!_ready)
                        {
                            Fail("The page stopped " + (PageRecovery.Limit + 1) + " times in a minute");
                        }
                        else
                        {
                            _log("The page stopped too often to reload it again.");
                            _opening.Text = GaveUpText;
                            _opening.Visible = pageGone;
                        }
                        break;
                }
            }
            catch (Exception ex)
            {
                _log("Couldn't bring the page back: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        private void Fail(string reason)
        {
            // Closing the window stops a WebView2 that is still starting: that isn't a failure.
            if (_failed || _closing)
            {
                return;
            }
            _failed = true;
            _log(reason);
            _initFailed(reason);
            if (!IsDisposed)
            {
                BeginInvoke(new Action(Close));
            }
        }

        private void OpenOutside(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                _log("Couldn't open " + Shorten(url) + " in the browser: " + ex.Message);
            }
        }

        private static string Shorten(string url)
        {
            if (string.IsNullOrEmpty(url))
            {
                return "(empty)";
            }
            return url.Length > 120 ? url.Substring(0, 120) + "..." : url;
        }

        /// <summary>A video's full-screen button fills the screen, with no title bar or borders.</summary>
        private void SetFullScreen(bool fullScreen)
        {
            if (fullScreen == _fullScreen)
            {
                return;
            }
            _fullScreen = fullScreen;
            if (fullScreen)
            {
                _maximizedBeforeFullScreen = WindowState == FormWindowState.Maximized;
                WindowState = FormWindowState.Normal;
                _boundsBeforeFullScreen = Bounds;
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Maximized;
            }
            else
            {
                WindowState = FormWindowState.Normal;
                FormBorderStyle = FormBorderStyle.Sizable;
                // WinForms works out the size as if the title bar were there.
                Bounds = _boundsBeforeFullScreen;
                if (_maximizedBeforeFullScreen)
                {
                    WindowState = FormWindowState.Maximized;
                }
                DarkFrame.Apply(Handle);
                WindowFrame.Refresh(Handle);
            }
            ShowTopRow();
        }

        /// <summary>Where the window was last time, or the old app window's size in the middle of the screen.</summary>
        /// <remarks>
        /// The window is per-monitor DPI aware, so sizes are physical pixels: the default size is
        /// scaled by the primary monitor's own scale, and saved bounds come back as they were.
        /// </remarks>
        private void PlaceWindow()
        {
            if (LauncherLogic.Quiet)
            {
                Size = AppWindowLogic.DefaultClientSize;
                return;
            }
            Win32.MonitorArea primary;
            Win32.MonitorArea[] monitors = Win32.Monitors(out primary);
            MinimumSize = AppWindowLogic.ScaleToScreen(AppWindowLogic.MinimumSize, primary.Dpi, primary.WorkArea);

            Rectangle saved;
            bool maximized;
            string text = null;
            try
            {
                if (File.Exists(_placementPath))
                {
                    text = File.ReadAllText(_placementPath, Encoding.UTF8);
                }
            }
            catch
            {
                // Start in the default place.
            }
            if (AppWindowLogic.TryParsePlacement(text, out saved, out maximized))
            {
                Rectangle[] areas = new Rectangle[monitors.Length];
                for (int i = 0; i < monitors.Length; i++)
                {
                    areas[i] = monitors[i].WorkArea;
                }
                Rectangle fitted = AppWindowLogic.FitPlacement(saved, areas, MinimumSize);
                if (fitted != Rectangle.Empty)
                {
                    StartPosition = FormStartPosition.Manual;
                    Bounds = fitted;
                    if (maximized)
                    {
                        WindowState = FormWindowState.Maximized;
                    }
                    return;
                }
            }

            Rectangle area = primary.WorkArea;
            Size size = AppWindowLogic.ScaleToScreen(AppWindowLogic.DefaultClientSize, primary.Dpi, area);
            StartPosition = FormStartPosition.Manual;
            Bounds = new Rectangle(
                area.Left + (area.Width - size.Width) / 2,
                area.Top + (area.Height - size.Height) / 2,
                size.Width,
                size.Height);
        }

        private void SavePlacement()
        {
            if (string.IsNullOrEmpty(_placementPath))
            {
                return;
            }
            try
            {
                bool maximized = _fullScreen ? _maximizedBeforeFullScreen : WindowState == FormWindowState.Maximized;
                Rectangle bounds = _fullScreen ? _boundsBeforeFullScreen
                    : WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                if (bounds.Width <= 0 || bounds.Height <= 0)
                {
                    return;
                }
                string dir = Path.GetDirectoryName(_placementPath);
                if (!string.IsNullOrEmpty(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                File.WriteAllText(_placementPath, AppWindowLogic.FormatPlacement(bounds, maximized), new UTF8Encoding(false));
            }
            catch (Exception ex)
            {
                _log("Couldn't save the window's position: " + ex.Message);
            }
        }
    }

    /// <summary>
    /// Per-monitor Win32 values. WinForms' Screen caches what the launcher's (system DPI aware)
    /// thread saw first, so the per-monitor window asks Windows directly.
    /// </summary>
    internal static class Win32
    {
        public const int WM_DPICHANGED = 0x02E0;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        private const uint MONITOR_DEFAULTTOPRIMARY = 1;
        private const int MDT_EFFECTIVE_DPI = 0;
        private const int MONITORINFOF_PRIMARY = 1;
        private static readonly IntPtr PerMonitorV2 = new IntPtr(-4);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public int dwFlags;
        }

        public struct MonitorArea
        {
            public Rectangle WorkArea;
            public int Dpi;
        }

        private delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, IntPtr rect, IntPtr data);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc callback, IntPtr data);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromPoint(POINT pt, uint flags);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);

        [DllImport("shcore.dll")]
        private static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);

        /// <summary>The window's DPI (96 = 100%), or 0 when Windows can't say.</summary>
        public static int WindowDpi(IntPtr hwnd)
        {
            try { return (int)GetDpiForWindow(hwnd); }
            catch (EntryPointNotFoundException) { return 0; }
        }

        public static bool IsPerMonitorV2(IntPtr hwnd)
        {
            try { return AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(hwnd), PerMonitorV2); }
            catch (EntryPointNotFoundException) { return false; }
        }

        /// <summary>Every monitor's working area and DPI in the calling thread's coordinates.</summary>
        public static MonitorArea[] Monitors(out MonitorArea primary)
        {
            List<MonitorArea> found = new List<MonitorArea>();
            MonitorArea first = new MonitorArea();
            bool havePrimary = false;
            try
            {
                MonitorEnumProc callback = delegate(IntPtr monitor, IntPtr hdc, IntPtr rect, IntPtr data)
                {
                    MonitorArea area;
                    bool isPrimary;
                    if (TryDescribe(monitor, out area, out isPrimary))
                    {
                        found.Add(area);
                        if (isPrimary && !havePrimary)
                        {
                            first = area;
                            havePrimary = true;
                        }
                    }
                    return true;
                };
                EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
                GC.KeepAlive(callback);
                if (!havePrimary)
                {
                    bool ignored;
                    havePrimary = TryDescribe(MonitorFromPoint(new POINT(), MONITOR_DEFAULTTOPRIMARY), out first, out ignored);
                }
            }
            catch (Exception)
            {
                found.Clear();
                havePrimary = false;
            }
            if (!havePrimary || found.Count == 0)
            {
                // Windows without these APIs: WinForms' view of the screens, at 96 DPI.
                found.Clear();
                foreach (Screen screen in Screen.AllScreens)
                {
                    MonitorArea area = new MonitorArea();
                    area.WorkArea = screen.WorkingArea;
                    area.Dpi = 96;
                    found.Add(area);
                }
                first = new MonitorArea();
                first.WorkArea = Screen.PrimaryScreen.WorkingArea;
                first.Dpi = 96;
            }
            primary = first;
            return found.ToArray();
        }

        /// <summary>A monitor's whole area, taskbar included.</summary>
        public static bool TryScreen(IntPtr monitor, out RECT screen)
        {
            MONITORINFO info = new MONITORINFO();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            bool found = monitor != IntPtr.Zero && GetMonitorInfo(monitor, ref info);
            screen = info.rcMonitor;
            return found;
        }

        private static bool TryDescribe(IntPtr monitor, out MonitorArea area, out bool isPrimary)
        {
            area = new MonitorArea();
            isPrimary = false;
            if (monitor == IntPtr.Zero)
            {
                return false;
            }
            MONITORINFO info = new MONITORINFO();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (!GetMonitorInfo(monitor, ref info))
            {
                return false;
            }
            area.WorkArea = Rectangle.FromLTRB(info.rcWork.Left, info.rcWork.Top, info.rcWork.Right, info.rcWork.Bottom);
            area.Dpi = 96;
            try
            {
                uint dpiX;
                uint dpiY;
                if (GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, out dpiX, out dpiY) == 0 && dpiX > 0)
                {
                    area.Dpi = (int)dpiX;
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            isPrimary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
            return true;
        }
    }

    /// <summary>The same dark Windows 11 caption the launcher's other windows use.</summary>
    internal static class DarkFrame
    {
        // COLORREFs (0x00BBGGRR) of the web app's tokens: --surface-canvas #0e0e10 (its top bar),
        // --surface-control #232327 and --ink-primary #fafafa. Keep in step with NativeMethods.
        private const int CaptionColor = 0x00100E0E;
        private const int BorderColor = 0x00272323;
        private const int CaptionTextColor = 0x00FAFAFA;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        public static void Apply(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero)
            {
                return;
            }
            try
            {
                int enabled = 1;
                // 20 = DWMWA_USE_IMMERSIVE_DARK_MODE (Windows 10 20H1+ / 11); 19 on older Windows 10.
                if (DwmSetWindowAttribute(hWnd, 20, ref enabled, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hWnd, 19, ref enabled, sizeof(int));
                }
                // 34/35/36 = DWMWA_BORDER_COLOR / CAPTION_COLOR / TEXT_COLOR (Windows 11 only).
                int border = BorderColor;
                int caption = CaptionColor;
                int text = CaptionTextColor;
                DwmSetWindowAttribute(hWnd, 34, ref border, sizeof(int));
                DwmSetWindowAttribute(hWnd, 35, ref caption, sizeof(int));
                DwmSetWindowAttribute(hWnd, 36, ref text, sizeof(int));
            }
            catch
            {
                // Older Windows keeps its default title bar.
            }
        }
    }
}
