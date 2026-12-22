using System;
using System.IO;
using System.Text;
using System.Threading;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// AutoClipper's window while it shows the setup page (<c>packaging/setup.html</c>). The window
    /// from AutoClipper.Window.dll implements it; both methods can be called from any thread.
    /// </summary>
    public interface ISetupWindow
    {
        /// <summary>Show an event on the page, or keep the latest one until the page has loaded.</summary>
        void Send(string eventJson);

        /// <summary>
        /// Leave the setup page for the app, at the address <paramref name="url"/> gives (the
        /// sign-in handoff). <paramref name="intro"/> tells the app's welcome screen what was seen
        /// here, or null.
        /// </summary>
        void OpenApp(Func<string> url, string intro);
    }

    /// <summary>
    /// Where setup shows itself: AutoClipper's own window, or the small box when that window can't
    /// open. The startup thread says what's going on, and whichever is open shows it. When one
    /// takes over from the other it starts from the latest state, so setup itself never notices.
    /// </summary>
    internal sealed class SetupScreen
    {
        /// <summary>The page's own welcome takes about 15 seconds; a page that hangs can't hold up the app.</summary>
        private const int LeavePageTimeoutMs = 40000;

        private readonly object _lock = new object();
        private readonly AutoResetEvent _retry = new AutoResetEvent(false);
        private readonly ManualResetEvent _leftPage = new ManualResetEvent(false);
        private readonly bool _firstSetup;
        private readonly string _introPath;
        private readonly Action<string> _log;

        private ISetupWindow _window;
        private SetupForm _box;
        private bool _finished;
        private bool _windowWanted;
        private string _event;
        private Action<SetupForm> _onBox = delegate { };
        private string _intro;
        private bool? _answer;
        private string _details;
        private string _logFolder;

        /// <param name="firstSetup">Whether to greet someone new, instead of saying it's an update.</param>
        /// <param name="introPath">Remembers across launches that the welcome was seen or skipped.</param>
        /// <param name="log">The launcher's log.</param>
        public SetupScreen(bool firstSetup, string introPath, Action<string> log)
        {
            _firstSetup = firstSetup;
            _introPath = introPath;
            _log = log;
            try
            {
                if (firstSetup && File.Exists(introPath))
                {
                    string saved = File.ReadAllText(introPath, Encoding.UTF8).Trim();
                    _intro = saved == SetupLogic.IntroSkipped ? saved : SetupLogic.IntroSeen;
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        /// <summary>The first setup's welcome: seen, skipped, or null (an update, or not over yet).</summary>
        public string Intro
        {
            get { lock (_lock) { return _intro; } }
        }

        /// <summary>An error is showing: closing the window is no longer a cancel.</summary>
        public bool ShowingError { get; private set; }

        /// <summary>Setup is over: whichever was open last has been told, and nothing should take over.</summary>
        public bool Finished
        {
            get { lock (_lock) { return _finished; } }
        }

        /// <summary>The small box closed itself because this start turned into a setup.</summary>
        public bool WindowWanted
        {
            get { lock (_lock) { return _windowWanted; } }
        }

        // --- The window or box that is open (UI thread) --------------------------------------------

        public void Attach(ISetupWindow window)
        {
            lock (_lock)
            {
                _windowWanted = false;
                _window = window;
                _leftPage.Reset();
                if (_event != null)
                {
                    window.Send(_event);
                }
            }
        }

        /// <summary>The small box is open. It takes over from a window that failed.</summary>
        public void Attach(SetupForm box)
        {
            Action<SetupForm> show;
            lock (_lock)
            {
                _windowWanted = false;
                _window = null;
                _box = box;
                show = _onBox;
                _leftPage.Set();
                Monitor.PulseAll(_lock);
            }
            show(box);
        }

        /// <summary>A button (or the end of the welcome) on the setup page. "close" is the window's.</summary>
        public void OnWord(string word)
        {
            switch (word)
            {
                case "seen":
                    IntroOver(SetupLogic.IntroSeen);
                    break;
                case "skip":
                    IntroOver(SetupLogic.IntroSkipped);
                    break;
                case "continue":
                    _leftPage.Set();
                    break;
                case "retry":
                case "repair":
                    ShowingError = false;
                    _retry.Set();
                    break;
                case "copy":
                    ISetupWindow window = _window;
                    if (_details != null && SetupForm.TryCopy(_details) && window != null)
                    {
                        window.Send(SetupLogic.SetupEvent("copied"));
                    }
                    break;
                case "logs":
                    SetupForm.OpenFolder(_logFolder);
                    break;
                case "yes":
                case "no":
                    lock (_lock)
                    {
                        _answer = word == "yes";
                        Monitor.PulseAll(_lock);
                    }
                    break;
            }
        }

        private void IntroOver(string how)
        {
            lock (_lock)
            {
                _intro = how;
            }
            try
            {
                File.WriteAllText(_introPath, how, new UTF8Encoding(false));
            }
            catch (Exception ex)
            {
                _log("Couldn't note that the welcome was shown: " + ex.Message);
            }
        }

        // --- What the startup thread says ----------------------------------------------------------

        /// <summary>This start turned into a setup: close the small box, so the window can open.</summary>
        public void UseWindow()
        {
            SetupForm box;
            lock (_lock)
            {
                box = _box;
                if (box == null)
                {
                    return;
                }
                _box = null;
                _windowWanted = true;
            }
            box.CloseSafe();
        }

        public void Progress(int percent, string status, string heading)
        {
            string json;
            lock (_lock)
            {
                json = SetupLogic.SetupEvent(
                    "progress",
                    "heading", _firstSetup ? "Getting things ready" : "Updating AutoClipper",
                    "status", status,
                    "percent", Math.Max(0, Math.Min(100, percent)),
                    "intro", _firstSetup && _intro == null);
            }
            Show(json, delegate(SetupForm box) { box.SetProgressSafe(percent, status, heading); });
        }

        public bool Ask(string question)
        {
            lock (_lock)
            {
                _answer = null;
            }
            Show(
                SetupLogic.SetupEvent("question", "heading", "Captions didn't install", "message", question),
                delegate { });
            SetupForm box;
            lock (_lock)
            {
                while (_box == null && _answer == null)
                {
                    Monitor.Wait(_lock);
                }
                if (_answer != null)
                {
                    return _answer.Value;
                }
                box = _box;
            }
            return box.AskYesNoSafe(question);
        }

        public void ShowError(
            string heading, string message, string details, string logPath, Action repair, string actionLabel)
        {
            _details = SetupForm.WindowsLines(details);
            _logFolder = string.IsNullOrEmpty(logPath) ? null : Path.GetDirectoryName(logPath);
            ShowingError = true;
            string action = repair == null ? null : actionLabel == "Repair" ? "repair" : "retry";
            Show(
                SetupLogic.SetupEvent(
                    "error", "heading", heading, "message", message, "action", action,
                    "details", details != null, "logs", _logFolder != null),
                delegate(SetupForm box) { box.ShowErrorSafe(heading, message, details, logPath, repair, actionLabel); });
        }

        /// <summary>
        /// Wait for Try again or Repair on the setup page. The small box starts AutoClipper again
        /// for that instead, and closing either ends the program, so this may never return.
        /// </summary>
        public void WaitForRetry()
        {
            _retry.WaitOne();
        }

        /// <summary>Everything runs: open the app in the window, or close the small box.</summary>
        public void Finish(Func<string> appUrl)
        {
            Show(SetupLogic.SetupEvent("ready"), delegate(SetupForm box) { box.CloseSafe(); });
            if (!_leftPage.WaitOne(LeavePageTimeoutMs))
            {
                _log("The setup page didn't finish; opening the app anyway.");
            }
            ISetupWindow window;
            lock (_lock)
            {
                _finished = true;
                window = _window;
            }
            if (window != null)
            {
                window.OpenApp(appUrl, Intro);
            }
        }

        private void Show(string json, Action<SetupForm> onBox)
        {
            ISetupWindow window;
            SetupForm box;
            lock (_lock)
            {
                _event = json;
                _onBox = onBox;
                window = _window;
                box = _box;
            }
            if (window != null)
            {
                window.Send(json);
            }
            if (box != null)
            {
                onBox(box);
            }
        }
    }
}
