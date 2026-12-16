using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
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
            return new AppWindow(url, userDataDir, placementPath, icon, serverStopped, log, initFailed);
        }
    }

    internal sealed class AppWindow : Form
    {
        private static readonly Color Canvas = Color.FromArgb(14, 14, 16);

        private readonly string _url;
        private readonly string _userDataDir;
        private readonly string _placementPath;
        private readonly Func<bool> _serverStopped;
        private readonly Action<string> _log;
        private readonly Action<string> _initFailed;
        private readonly WebView2 _webView;
        private readonly Timer _healthTimer;
        private bool _failed;
        private bool _ready;
        private bool _fullScreen;
        private bool _maximizedBeforeFullScreen;

        public AppWindow(
            string url,
            string userDataDir,
            string placementPath,
            Icon icon,
            Func<bool> serverStopped,
            Action<string> log,
            Action<string> initFailed)
        {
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
            PlaceWindow();

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Canvas;
            _webView.BackColor = Canvas;
            Controls.Add(_webView);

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
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            DarkFrame.Apply(Handle);
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            StartWebView();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            SavePlacement();
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _healthTimer.Stop();
            _healthTimer.Dispose();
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

                core.NavigationStarting += OnNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.NavigationCompleted += OnNavigationCompleted;
                core.DocumentTitleChanged += delegate { Text = AppWindowLogic.WindowTitle(core.DocumentTitle); };
                core.ContainsFullScreenElementChanged += delegate { SetFullScreen(core.ContainsFullScreenElement); };
                core.ProcessFailed += OnProcessFailed;
                core.Navigate(_url);
            }
            catch (Exception ex)
            {
                // An async void method would otherwise surface this as .NET's error dialog.
                Fail("WebView2 couldn't open AutoClipper: " + ex.GetType().Name + ": " + ex.Message);
            }
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            // The start page is the launcher's local handoff file; no other file: page opens.
            if (string.Equals(e.Uri, _url, StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            NavigationAction action = AppWindowLogic.ClassifyNavigation(e.Uri);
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
            if (_ready)
            {
                return;
            }
            string source = _webView.CoreWebView2 != null ? _webView.CoreWebView2.Source : null;
            int status = e.HttpStatusCode;
            if (!e.IsSuccess)
            {
                _log("The app window couldn't load AutoClipper yet: " + e.WebErrorStatus);
            }
            else if (AppWindowLogic.IsAppPageLoaded(source, status))
            {
                // Ready means signed in and showing one of AutoClipper's own pages.
                _ready = true;
                _log("App window ready (WebView2) hwnd=" + Handle.ToInt64());
            }
            else if (status >= 400)
            {
                _log("The app window got HTTP " + status + " opening AutoClipper.");
            }
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            _log("WebView2 process failed: " + e.ProcessFailedKind + " (" + e.Reason + ", exit " + e.ExitCode + ")");
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                Fail("WebView2's browser process stopped.");
            }
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
            {
                try { _webView.CoreWebView2.Reload(); }
                catch { }
            }
        }

        private void Fail(string reason)
        {
            if (_failed)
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
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Maximized;
            }
            else
            {
                WindowState = FormWindowState.Normal;
                FormBorderStyle = FormBorderStyle.Sizable;
                if (_maximizedBeforeFullScreen)
                {
                    WindowState = FormWindowState.Maximized;
                }
                DarkFrame.Apply(Handle);
            }
        }

        /// <summary>Where the window was last time, or the old app window's size in the middle of the screen.</summary>
        private void PlaceWindow()
        {
            float dpi = 96f;
            try
            {
                using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    dpi = g.DpiX;
                }
            }
            catch
            {
                // Keep 96 DPI.
            }
            Rectangle primary = Screen.PrimaryScreen.WorkingArea;
            MinimumSize = AppWindowLogic.ScaleToScreen(AppWindowLogic.MinimumSize, dpi, primary);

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
                Screen[] screens = Screen.AllScreens;
                Rectangle[] areas = new Rectangle[screens.Length];
                for (int i = 0; i < screens.Length; i++)
                {
                    areas[i] = screens[i].WorkingArea;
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

            Size size = AppWindowLogic.ScaleToScreen(AppWindowLogic.DefaultClientSize, dpi, primary);
            StartPosition = FormStartPosition.Manual;
            Bounds = new Rectangle(
                primary.Left + (primary.Width - size.Width) / 2,
                primary.Top + (primary.Height - size.Height) / 2,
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
                Rectangle bounds = WindowState == FormWindowState.Normal && !_fullScreen ? Bounds : RestoreBounds;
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
