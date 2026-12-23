using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    /// <summary>One running server: its process, its log file and the end of what it wrote.</summary>
    internal sealed class ServerHandle : IDisposable
    {
        private readonly object _lock = new object();
        private readonly Queue<string> _tail = new Queue<string>();
        private StreamWriter _log;

        public readonly string Stage;
        public readonly string LogPath;
        public ChildProcess Process;

        public ServerHandle(string stage, string logPath, StreamWriter log)
        {
            Stage = stage;
            LogPath = logPath;
            _log = log;
        }

        public void OnLine(string line)
        {
            lock (_lock)
            {
                _tail.Enqueue(line);
                while (_tail.Count > 60)
                {
                    _tail.Dequeue();
                }
                try
                {
                    if (_log != null)
                    {
                        _log.WriteLine(line);
                        _log.Flush();
                    }
                }
                catch
                {
                    // Ignore log write errors during shutdown.
                }
            }
        }

        public string TailText()
        {
            lock (_lock)
            {
                return string.Join("\n", _tail.ToArray());
            }
        }

        public bool HasExited
        {
            get { return Process == null || Process.HasExited; }
        }

        public void Dispose()
        {
            if (Process != null)
            {
                try { Process.Kill(); } catch { }
                Process.Dispose();
            }
            lock (_lock)
            {
                if (_log != null)
                {
                    try { _log.Dispose(); } catch { }
                    _log = null;
                }
            }
        }
    }

    /// <summary>
    /// Drives the setup bar through one <see cref="SetupPhase"/>. Bytes and percentages only move
    /// forward: a retry inside the phase never pulls the bar back.
    /// </summary>
    internal sealed class DownloadProgress
    {
        private readonly object _lock = new object();
        private readonly Action<int, string, string> _setProgress;
        private readonly SetupPhase _phase;
        private long _doneBytes = -1;
        private int _percent = -1;
        private bool _installing;

        public readonly long TotalBytes;

        public DownloadProgress(SetupPhase phase, long totalBytes, Action<int, string, string> setProgress)
        {
            _phase = phase;
            TotalBytes = totalBytes;
            _setProgress = setProgress;
        }

        public void Report(long doneBytes)
        {
            lock (_lock)
            {
                long clamped = Math.Max(0, Math.Min(TotalBytes, doneBytes));
                if (_installing || clamped <= _doneBytes)
                {
                    return;
                }
                _doneBytes = clamped;
                Show(_phase.DownloadPercent(clamped, TotalBytes), _phase.DownloadStatus(clamped, TotalBytes));
            }
        }

        /// <summary>The connection dropped: say so until the download moves again.</summary>
        public void Reconnecting()
        {
            lock (_lock)
            {
                Show(_percent, "The connection dropped. Trying again...");
            }
        }

        /// <summary>Download from the start again; the bar waits where it is until this passes it.</summary>
        public void StartOver()
        {
            lock (_lock)
            {
                _installing = false;
                _doneBytes = -1;
            }
        }

        /// <summary>uv finished downloading this phase's packages.</summary>
        public void Prepared()
        {
            Installing(_phase.PreparedPercent);
        }

        /// <summary>uv finished installing this phase's packages.</summary>
        public void Installed()
        {
            Installing(_phase.InstalledPercent);
        }

        private void Installing(int percent)
        {
            lock (_lock)
            {
                _installing = true;
                Show(percent, _phase.InstallingStatus);
            }
        }

        private void Show(int percent, string status)
        {
            _percent = Math.Max(_percent, percent);
            _setProgress(_percent, status, null);
        }
    }

    internal static class Program
    {
        private const string LauncherVersion = "2";
        // A slow laptop can need minutes the first time; a server that crashed is noticed at once.
        private const int DefaultReadinessTimeoutSeconds = 300;
        private const int BrowserWindowTimeoutMs = 30000;
        private const int MaxStartAttempts = 3;
        // Next to AutoClipper.exe: what its window shows while setup downloads.
        private const string SetupPageFileName = "setup.html";
        private static readonly object LogLock = new object();

        private static string _launcherLogPath;
        private static string _dataDir;
        private static string _step = "opening AutoClipper";
        private static volatile bool _cancelRequested = false;
        private static volatile bool _shuttingDown = false;
        private static volatile bool _repairRequested = false;
        private static volatile bool _noBrowserMode = false;
        private static ChildProcess _activeSetupProcess = null;
        private static NativeMethods.ChildProcessJob _activeServerJob = null;
        private static BrowserSession _browser = null;
        private static WindowHost _windowHost = null;
        private static string _windowFolderProblem = null;
        private static Form _appWindow = null;
        private static SetupForm _setupForm = null;
        private static FallbackControlForm _fallbackForm = null;
        private static DesktopLaunchSession _desktopSession = null;

        private static int GetReadinessTimeoutSeconds()
        {
            string raw = Environment.GetEnvironmentVariable("AUTOCLIPPER_LAUNCHER_READINESS_TIMEOUT_S");
            int parsed;
            if (!string.IsNullOrEmpty(raw)
                && int.TryParse(raw.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed)
                && parsed >= 2 && parsed <= 600)
            {
                return parsed;
            }
            return DefaultReadinessTimeoutSeconds;
        }

        private static bool HasNoBrowserArg(string[] args)
        {
            if (args == null) return false;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], "--no-browser", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            try { NativeMethods.SetProcessDPIAware(); } catch { }
            bool headless = HasNoBrowserArg(args);
            if (!headless)
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
            }

            string installDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            string defaultLocalAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string envDataDir = Environment.GetEnvironmentVariable("AUTOCLIPPER_APP_DATA_DIR");

            LaunchOptions options;
            try
            {
                options = LauncherLogic.ParseArguments(args, defaultLocalAppData, envDataDir);
            }
            catch (Exception ex)
            {
                if (!headless)
                {
                    MessageBox.Show(ex.Message, "AutoClipper", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return 1;
            }

            string dataDir = options.DataDir;
            _dataDir = dataDir;
            string logsDir = Path.Combine(dataDir, "logs");
            try
            {
                Directory.CreateDirectory(dataDir);
                Directory.CreateDirectory(logsDir);
            }
            catch (Exception ex)
            {
                // No log yet (the logs live in that folder), so the detail goes to stderr for
                // anyone running it from a terminal and the window keeps to one plain sentence.
                try { Console.Error.WriteLine("AutoClipper couldn't create its data folder " + dataDir + ": " + ex); }
                catch { }
                if (!options.NoBrowser)
                {
                    ShowRuntimeError(
                        "Couldn't start AutoClipper",
                        LauncherLogic.DataFolderErrorMessage,
                        null,
                        LoadAppIcon(installDir),
                        false,
                        BuildDetails("creating the data folder", SetupLogic.DescribeError(ex)));
                }
                return 1;
            }

            _launcherLogPath = Path.Combine(logsDir, "launcher.log");
            string instanceKey = LauncherLogic.ComputeInstanceKey(dataDir);
            string mutexName = @"Local\AutoClipper-Instance-" + instanceKey;
            string pipeName = InstancePipe.PipeName(System.Diagnostics.Process.GetCurrentProcess().SessionId, instanceKey);

            int exitCode;
            bool createdNew;
            using (Mutex instanceMutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew && options.Repair)
                {
                    // A repair started from the error window waits for the old launcher to exit.
                    createdNew = WaitForMutex(instanceMutex, 20000);
                    if (!createdNew)
                    {
                        // Windows' Modify while AutoClipper is still open: say so instead of
                        // quietly bringing the open window forward without repairing anything.
                        Log("Repair blocked: AutoClipper is still open.");
                        if (!options.NoBrowser)
                        {
                            ShowRuntimeError(
                                LauncherLogic.RepairBlockedHeading,
                                LauncherLogic.RepairBlockedMessage,
                                _launcherLogPath,
                                LoadAppIcon(installDir),
                                false,
                                null);
                        }
                        return 1;
                    }
                }
                if (!createdNew)
                {
                    if (!LauncherLogic.Quiet)
                    {
                        try { NativeMethods.AllowSetForegroundWindow(NativeMethods.ASFW_ANY); } catch { }
                    }
                    bool answered = InstancePipe.SignalFocus(pipeName, 3000);
                    Log("Second launch: focus request " + (answered ? "answered" : "not answered") + ".");
                    return 0;
                }

                // Also hold an install-wide marker mutex so Inno Setup knows an installed copy is
                // running. An automated test isn't one, and would block a real install.
                using (LauncherLogic.Quiet ? null : new Mutex(false, LauncherLogic.AppRunningMutexName))
                {
                    exitCode = RunPrimaryInstance(installDir, dataDir, logsDir, defaultLocalAppData, instanceKey, options, pipeName);
                }
                try { instanceMutex.ReleaseMutex(); } catch { }
            }

            if (_repairRequested)
            {
                RelaunchForRepair(args);
            }
            return exitCode;
        }

        private static bool WaitForMutex(Mutex mutex, int timeoutMs)
        {
            try
            {
                return mutex.WaitOne(timeoutMs);
            }
            catch (AbandonedMutexException)
            {
                return true;
            }
        }

        private static void RelaunchForRepair(string[] args)
        {
            StringBuilder sb = new StringBuilder();
            bool hasRepair = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--repair", StringComparison.OrdinalIgnoreCase))
                {
                    hasRepair = true;
                }
                sb.Append(LauncherLogic.QuoteArg(arg)).Append(' ');
            }
            if (!hasRepair)
            {
                sb.Append("--repair");
            }
            try
            {
                Log("Relaunching to repair the Python environment.");
                ProcessStartInfo psi = new ProcessStartInfo(Application.ExecutablePath, sb.ToString().Trim());
                psi.UseShellExecute = false;
                System.Diagnostics.Process.Start(psi);
            }
            catch (Exception ex)
            {
                Log("Couldn't relaunch for repair: " + ex.Message);
            }
        }

        private static void FocusActiveWindow()
        {
            Log("Received focus request from second launch.");
            SetupForm sf = _setupForm;
            if (sf != null && !sf.IsDisposed && sf.Visible)
            {
                sf.BringToFrontSafe();
                return;
            }

            Form appWindow = _appWindow;
            if (appWindow != null && FocusForm(appWindow))
            {
                return;
            }

            BrowserSession browser = _browser;
            if (browser != null)
            {
                IntPtr hwnd = browser.CurrentWindow();
                if (hwnd != IntPtr.Zero && NativeMethods.FocusWindow(hwnd))
                {
                    return;
                }
            }

            FallbackControlForm ff = _fallbackForm;
            if (ff != null && !ff.IsDisposed)
            {
                ff.BringToFrontSafe();
                return;
            }

            if (!_noBrowserMode && _desktopSession != null)
            {
                try { OpenDefaultBrowser(); }
                catch { }
            }
        }

        private static void OpenDefaultBrowser()
        {
            string browser = NativeMethods.GetDefaultBrowserExecutable();
            string handoff = _desktopSession.WriteHandoff();
            using (Process.Start(LauncherLogic.BuildBrowserHandoffStartInfo(browser, handoff))) { }
        }

        private static int RunPrimaryInstance(
            string installDir,
            string dataDir,
            string logsDir,
            string defaultLocalAppData,
            string instanceKey,
            LaunchOptions options,
            string pipeName)
        {
            _noBrowserMode = options.NoBrowser;
            Log("Starting AutoClipper launcher " + LauncherVersion + ". installDir=" + installDir + " dataDir=" + dataDir);
            InstancePipe.StartServer(pipeName, delegate { return _shuttingDown; }, FocusActiveWindow, Log);

            Icon appIcon = options.NoBrowser ? null : LoadAppIcon(installDir);
            string appDir = Path.Combine(installDir, "app");
            string profileDir = Path.Combine(dataDir, "edge-profile");
            string browserStatePath = LauncherLogic.BrowserStatePath(defaultLocalAppData, instanceKey);

            NativeMethods.ChildProcessJob setupJob;
            try
            {
                setupJob = new NativeMethods.ChildProcessJob();
            }
            catch (Exception ex)
            {
                Log("Couldn't create the job object: " + ex);
                if (!options.NoBrowser)
                {
                    ShowRuntimeError(
                        "Couldn't start AutoClipper",
                        LauncherLogic.TranslateFriendlyError("job", ex.Message),
                        _launcherLogPath,
                        appIcon,
                        false,
                        BuildDetails(_step, ex.Message));
                }
                return 1;
            }

            EnvironmentStamp stamp;
            EnvironmentState envState = LauncherLogic.CheckEnvironment(installDir, appDir, LauncherVersion, out stamp);
            bool needsSetup = options.Repair || envState != EnvironmentState.Ready;
            Log("Python environment state=" + envState + (options.Repair ? " (repair requested)" : string.Empty));

            if (needsSetup)
            {
                // Setup and repair delete the stamp and hand .venv and runtime\ to uv. Touch nothing
                // unless the folder is Setup's and none of those paths lead somewhere else.
                string folderDetail;
                string folderProblem = LauncherLogic.CheckInstallFolder(installDir, out folderDetail);
                if (folderProblem != null)
                {
                    Log("Setup refused: " + folderDetail + ". Nothing was changed.");
                    setupJob.Dispose();
                    if (!options.NoBrowser)
                    {
                        ShowRuntimeError(
                            options.Repair ? "Couldn't repair AutoClipper" : "Couldn't set up AutoClipper",
                            folderProblem,
                            _launcherLogPath,
                            appIcon,
                            false,
                            BuildDetails("checking the install folder", folderDetail));
                    }
                    return LauncherLogic.UnsafeInstallFolderExitCode;
                }
            }

            NativeMethods.ChildProcessJob serverJob = null;
            using (setupJob)
            {
                ServerHandle backend = null;
                ServerHandle web = null;
                bool startupSucceeded = false;
                bool userCancelled = false;
                SetupScreen screen = null; // Where a start with a window shows itself.
                bool windowTried = false; // Setup used AutoClipper's own window, or wanted to.
                bool browserOpened = false;
                bool appWindowOpen = false; // The setup window went on to show the app.

                Action<Action<int, string, string>, Func<string, bool>, Action<string, string, string, string, Action, string>> runStartup =
                    delegate(
                        Action<int, string, string> setProgress,
                        Func<string, bool> askYesNo,
                        Action<string, string, string, string, Action, string> onError)
                    {
                        string activeStage = "startup";
                        string relevantLog = _launcherLogPath;
                        try
                        {
                            _step = "creating the settings file";
                            setProgress(5, "Preparing settings...", null);
                            string envFile = Path.Combine(dataDir, ".env");
                            LauncherLogic.EnsureUserEnvFile(envFile, LauncherLogic.DesktopEnvTemplate);

                            string setupLogPath = Path.Combine(logsDir, "setup.log");
                            if (!needsSetup && stamp != null && stamp.Extras == LauncherLogic.ExtrasNone)
                            {
                                Log("Captions aren't installed (setup finished without them). Use Modify in Windows' Installed apps to try again.");
                            }

                            if (needsSetup)
                            {
                                activeStage = "setup";
                                relevantLog = setupLogPath;
                                RequireSafeFolder(installDir);
                                RunSetup(installDir, appDir, setupLogPath, setupJob, setProgress, askYesNo);
                            }
                            ThrowIfCancelled();

                            activeStage = "ports";
                            _step = "starting AutoClipper";
                            relevantLog = _launcherLogPath;
                            ManualResetEvent windowChosen = null;
                            if (!options.NoBrowser && !windowTried)
                            {
                                windowChosen = PrepareAppWindow(installDir, dataDir, profileDir);
                            }
                            Action startServers = delegate
                            {
                                StartServers(
                                    installDir,
                                    appDir,
                                    dataDir,
                                    logsDir,
                                    LauncherLogic.DesktopHandoffPath(defaultLocalAppData, instanceKey),
                                    options,
                                    setProgress,
                                    needsSetup,
                                    out serverJob,
                                    out backend,
                                    out web);
                            };
                            try
                            {
                                startServers();
                            }
                            catch (ServerStartException ex)
                            {
                                if (needsSetup || !ex.MayBeBrokenComponents)
                                {
                                    throw;
                                }
                                ThrowIfCancelled();
                                // Checking the components takes as long as a good part of the start, and
                                // a backend that starts has already loaded them: only one that stops
                                // gets them checked, and repaired when they are broken.
                                Log("The backend didn't start (" + SetupLogic.DescribeError(ex) + "); checking the components.");
                                activeStage = "startup";
                                _step = "checking the components";
                                setProgress(20, "Checking AutoClipper...", null);
                                bool works;
                                using (StreamWriter setupLog = OpenLogWriter(setupLogPath, true))
                                {
                                    works = CheckPython(installDir, appDir, setupJob, setupLog, SetupLogic.QuickCheckImports) == null;
                                }
                                ThrowIfCancelled();
                                if (!works)
                                {
                                    RequireSafeFolder(installDir);
                                    Log("The Python environment failed its check; repairing it.");
                                    needsSetup = true;
                                    if (screen != null)
                                    {
                                        windowChosen.WaitOne();
                                        screen.UseWindow();
                                    }
                                    setProgress(8, "Repairing AutoClipper's components...", "Repairing AutoClipper...");
                                    activeStage = "setup";
                                    relevantLog = setupLogPath;
                                    RunSetup(installDir, appDir, setupLogPath, setupJob, setProgress, askYesNo);
                                    ThrowIfCancelled();
                                }
                                // Repaired, or a file something else held for a moment: start once more.
                                activeStage = "ports";
                                _step = "starting AutoClipper";
                                relevantLog = _launcherLogPath;
                                startServers();
                            }
                            ThrowIfCancelled();

                            activeStage = "browser";
                            _step = "opening the window";
                            setProgress(99, "Opening AutoClipper...", null);
                            if (!options.NoBrowser)
                            {
                                if (windowChosen != null)
                                {
                                    windowChosen.WaitOne();
                                }
                                if (_windowHost == null)
                                {
                                    browserOpened = true;
                                    OpenBrowserWindow(options, profileDir, browserStatePath);
                                }
                            }
                            ThrowIfCancelled();

                            startupSucceeded = true;
                            setProgress(100, "Ready.", null);
                        }
                        catch (OperationCanceledException)
                        {
                            userCancelled = true;
                        }
                        catch (Exception ex)
                        {
                            if (_cancelRequested)
                            {
                                userCancelled = true;
                                return;
                            }
                            ServerStartException serverError = ex as ServerStartException;
                            if (serverError != null)
                            {
                                activeStage = serverError.Stage;
                                relevantLog = serverError.LogPath;
                                _step = "starting AutoClipper (" + serverError.Stage + ")";
                            }
                            Log("Startup failed in stage=" + activeStage + " log=" + relevantLog + ": " + ex);
                            string error = SetupLogic.DescribeError(ex);
                            SetupException setupError = ex as SetupException;
                            string friendly = setupError != null && setupError.Friendly != null
                                ? setupError.Friendly
                                : LauncherLogic.TranslateFriendlyError(activeStage, error);
                            Action repair = null;
                            if (activeStage == "setup" || activeStage == "backend")
                            {
                                repair = delegate { _repairRequested = true; };
                            }
                            onError(
                                activeStage == "setup" ? "Couldn't set up AutoClipper" : "Couldn't start AutoClipper",
                                friendly,
                                BuildDetails(_step, error),
                                relevantLog,
                                repair,
                                LauncherLogic.ErrorActionLabel(activeStage));
                        }
                    };

                if (options.NoBrowser)
                {
                    runStartup(
                        delegate(int pct, string status, string head)
                        {
                            Log("Progress " + pct + "%: " + status);
                        },
                        delegate { return false; },
                        delegate(string head, string friendly, string details, string logPath, Action repair, string actionLabel)
                        {
                            Log(head + ": " + friendly.Replace("\n", " | "));
                            Log("Details:\n" + details);
                        });
                }
                else
                {
                    Action cancel = delegate
                    {
                        _cancelRequested = true;
                        ChildProcess setupProc = _activeSetupProcess;
                        if (setupProc != null)
                        {
                            try { setupProc.Kill(); } catch { }
                        }
                        setupJob.TerminateAll();
                        NativeMethods.ChildProcessJob runningServerJob = _activeServerJob;
                        if (runningServerJob != null)
                        {
                            runningServerJob.TerminateAll();
                        }
                    };
                    string windowDir = Path.Combine(dataDir, LauncherLogic.AppWindowFolderName);
                    screen = new SetupScreen(
                        envState == EnvironmentState.Missing && !options.Repair && !LauncherLogic.HasOpenedBefore(profileDir, windowDir),
                        Path.Combine(windowDir, LauncherLogic.IntroFileName),
                        Log);
                    Thread worker = new Thread(delegate()
                    {
                        for (;;)
                        {
                            bool showedError = false;
                            runStartup(
                                screen.Progress,
                                screen.Ask,
                                delegate(string head, string friendly, string details, string logPath, Action repair, string actionLabel)
                                {
                                    showedError = true;
                                    screen.ShowError(head, friendly, details, logPath, repair, actionLabel);
                                });
                            if (!showedError)
                            {
                                break;
                            }
                            screen.WaitForRetry();
                            Log("Setting up again from the window.");
                            needsSetup = true;
                        }
                        screen.Finish(NewHandoffUrl);
                    });
                    worker.IsBackground = true;
                    bool workerStarted = false;
                    Action startWorker = delegate
                    {
                        if (!workerStarted)
                        {
                            workerStarted = true;
                            worker.Start();
                        }
                    };

                    // A start that has to download shows AutoClipper's own window straight away. The
                    // small box is for every other start, and for when that window can't open.
                    bool wantWindow = needsSetup;
                    if (wantWindow)
                    {
                        screen.Progress(0, "Preparing setup...", null);
                        _windowHost = ChooseAppWindow(installDir);
                        if (_windowHost != null)
                        {
                            _windowFolderProblem = PrepareWindowFolder(windowDir, profileDir);
                        }
                    }
                    for (;;)
                    {
                        string setupPage = Path.Combine(installDir, SetupPageFileName);
                        if (wantWindow && _windowHost != null && _windowFolderProblem == null && File.Exists(setupPage))
                        {
                            windowTried = true;
                            startWorker();
                            string failure;
                            RunWindow(
                                delegate(Action<string> failed)
                                {
                                    Form window = _windowHost.CreateSetupWindow(
                                        new Uri(setupPage, UriKind.Absolute).AbsoluteUri,
                                        windowDir,
                                        Path.Combine(windowDir, LauncherLogic.AppWindowPlacementFileName),
                                        appIcon,
                                        delegate { return startupSucceeded && (backend.HasExited || web.HasExited); },
                                        Log,
                                        failed,
                                        screen.OnWord);
                                    screen.Attach((ISetupWindow)window);
                                    return window;
                                },
                                out failure);
                            if (failure == null)
                            {
                                if (startupSucceeded)
                                {
                                    appWindowOpen = true;
                                }
                                else if (!screen.ShowingError)
                                {
                                    Log("The window was closed during setup.");
                                    userCancelled = true;
                                    cancel();
                                }
                                break;
                            }
                            Log("AutoClipper's window failed (" + failure + "); using the browser instead.");
                            _windowHost = null;
                            if (screen.Finished)
                            {
                                break;
                            }
                        }
                        wantWindow = false;

                        SetupForm form = new SetupForm(
                            needsSetup
                                ? (options.Repair ? "Repairing AutoClipper..." : "Setting up AutoClipper...")
                                : "Starting AutoClipper...",
                            needsSetup ? "Preparing setup..." : "Checking AutoClipper...",
                            appIcon,
                            cancel);
                        _setupForm = form;
                        form.Shown += delegate
                        {
                            if (screen.Finished)
                            {
                                form.CloseSafe();
                                return;
                            }
                            screen.Attach(form);
                            startWorker();
                        };
                        Application.Run(form);
                        _setupForm = null;
                        if (!screen.WindowWanted)
                        {
                            break;
                        }
                        wantWindow = true;
                    }
                }

                if (!startupSucceeded || userCancelled)
                {
                    if (_windowHost != null)
                    {
                        _windowHost.StopEarly();
                        _windowHost = null;
                    }
                    ShutdownAll(setupJob, serverJob, backend, web, profileDir, browserStatePath);
                    return userCancelled ? 0 : 1;
                }

                int exitCode = 0;
                try
                {
                    if (options.NoBrowser)
                    {
                        while (!backend.HasExited && !web.HasExited)
                        {
                            Thread.Sleep(250);
                        }
                        Log("A server stopped (no-browser mode); shutting down.");
                        exitCode = 1;
                    }
                    else
                    {
                        if (!appWindowOpen && _windowHost != null)
                        {
                            string failure;
                            RunAppWindow(_windowHost, dataDir, backend, web, appIcon, out failure);
                            appWindowOpen = failure == null;
                            if (!appWindowOpen)
                            {
                                Log("AutoClipper's window couldn't show the app (" + failure + "); opening the browser's app window instead.");
                            }
                        }
                        _windowHost = null;
                        if (appWindowOpen)
                        {
                            exitCode = AfterAppWindow(backend, web, appIcon);
                        }
                        else
                        {
                            if (!browserOpened)
                            {
                                try
                                {
                                    OpenBrowserWindow(options, profileDir, browserStatePath);
                                }
                                catch (Exception ex)
                                {
                                    Log("Couldn't open the browser's app window: " + ex.Message);
                                }
                            }
                            exitCode = MonitorBrowserOrFallback(backend, web, appIcon);
                        }
                    }
                }
                finally
                {
                    ShutdownAll(setupJob, serverJob, backend, web, profileDir, browserStatePath);
                }
                return exitCode;
            }
        }

        /// <summary>The browser's app window, or the small control window when no browser opened one.</summary>
        private static int MonitorBrowserOrFallback(ServerHandle backend, ServerHandle web, Icon appIcon)
        {
            if (_browser != null)
            {
                return MonitorAppWindow(_browser, backend, web, appIcon);
            }
            ServerHandle b = backend;
            ServerHandle w = web;
            FallbackControlForm fallback = new FallbackControlForm(OpenDefaultBrowser, appIcon, delegate
            {
                if (b.HasExited) return "backend";
                if (w.HasExited) return "web";
                return null;
            });
            _fallbackForm = fallback;
            Application.Run(fallback);
            _fallbackForm = null;
            if (fallback.FailedServer != null)
            {
                return ReportServerStopped(fallback.FailedServer == "backend" ? backend : web, appIcon);
            }
            return 0;
        }

        // --- App window ----------------------------------------------------------------------------

        /// <summary>
        /// AutoClipper's own WebView2 window when it is installed, the WebView2 runtime is there
        /// and nothing asked for the browser instead; otherwise null (the browser's app window).
        /// </summary>
        private static WindowHost ChooseAppWindow(string installDir)
        {
            if (!LauncherLogic.PreferAppWindow(Environment.GetEnvironmentVariable(LauncherLogic.WindowSettingVariable)))
            {
                Log("Using the browser's app window (" + LauncherLogic.WindowSettingVariable + "=browser).");
                return null;
            }
            string version;
            string reason;
            WindowHost host = WindowHost.TryLoad(installDir, out version, out reason);
            if (host == null)
            {
                Log("Using the browser's app window: " + reason + ".");
                return null;
            }
            Log("Using AutoClipper's own window (WebView2 runtime " + version + ").");
            return host;
        }

        /// <summary>
        /// Edge or Chrome in app mode, or the default browser when neither opens a window. Each
        /// gets a fresh handoff file that signs it in (#364).
        /// </summary>
        private static void OpenBrowserWindow(LaunchOptions options, string profileDir, string browserStatePath)
        {
            LauncherLogic.EnsureProtectedDirectory(profileDir);
            List<string> browsers = LauncherLogic.FindAppModeBrowsers(options.BrowserPath, BrowserEnvironment.Current());
            Log("App-mode browsers to try: " + (browsers.Count == 0 ? "(none)" : string.Join(", ", browsers.ToArray())));
            _browser = BrowserSession.Open(
                browsers,
                _desktopSession.WriteHandoff,
                profileDir,
                browserStatePath,
                BrowserWindowTimeoutMs,
                delegate { return _cancelRequested; },
                Log);
            if (_browser == null && !_cancelRequested)
            {
                Log("No app-mode browser opened a window; using the default browser.");
                OpenDefaultBrowser();
            }
        }

        /// <summary>
        /// Get the app window ready while the servers start: choose it, prepare its profile folder
        /// and start WebView2, on a thread of its own. The returned event is set once
        /// <see cref="_windowHost"/> and <see cref="_windowFolderProblem"/> are known.
        /// </summary>
        private static ManualResetEvent PrepareAppWindow(string installDir, string dataDir, string browserProfileDir)
        {
            ManualResetEvent chosen = new ManualResetEvent(false);
            _windowHost = null;
            _windowFolderProblem = null;
            Thread thread = new Thread(delegate()
            {
                WindowHost host = null;
                string windowDir = Path.Combine(dataDir, LauncherLogic.AppWindowFolderName);
                try
                {
                    host = ChooseAppWindow(installDir);
                    if (host != null)
                    {
                        _windowFolderProblem = PrepareWindowFolder(windowDir, browserProfileDir);
                    }
                    _windowHost = host;
                }
                catch (Exception ex)
                {
                    Log("Couldn't prepare AutoClipper's window: " + ex);
                }
                finally
                {
                    chosen.Set();
                }
                if (_windowHost == null || _windowFolderProblem != null)
                {
                    return;
                }
                // The window is per-monitor DPI aware, and WebView2 only shares its browser process
                // between views with the same awareness.
                NativeMethods.TryEnterPerMonitorV2();
                try
                {
                    host.RunEarly(windowDir, Log);
                }
                catch (Exception ex)
                {
                    Log("WebView2 didn't start early: " + ex.GetType().Name + ": " + ex.Message);
                }
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            return chosen;
        }

        /// <summary>The window's profile folder, private and filled in; what went wrong, or null.</summary>
        private static string PrepareWindowFolder(string windowDir, string browserProfileDir)
        {
            try
            {
                // Its WebView2 profile holds the session cookie: current user only, like edge-profile.
                LauncherLogic.EnsureProtectedDirectory(windowDir);
            }
            catch (Exception ex)
            {
                return "its profile folder couldn't be made private: " + ex.GetType().Name + ": " + ex.Message;
            }
            try
            {
                if (LauncherLogic.CopyBrowserStorageOnce(browserProfileDir, windowDir))
                {
                    Log("Copied the browser window's saved page data into AutoClipper's window.");
                }
            }
            catch (Exception ex)
            {
                Log("Couldn't copy the browser window's saved page data: " + ex.Message);
            }
            return null;
        }

        /// <summary>
        /// Show the app in AutoClipper's own window until it is closed; when WebView2 couldn't show
        /// it, <paramref name="failure"/> says why and nothing else happened.
        /// </summary>
        private static void RunAppWindow(
            WindowHost host,
            string dataDir,
            ServerHandle backend,
            ServerHandle web,
            Icon appIcon,
            out string failure)
        {
            string windowDir = Path.Combine(dataDir, LauncherLogic.AppWindowFolderName);
            if (_windowFolderProblem != null)
            {
                failure = _windowFolderProblem;
                return;
            }
            RunWindow(
                delegate(Action<string> failed)
                {
                    // Like the browser window, the app window signs in by opening a fresh handoff
                    // file, which posts a one-time ticket for the session cookie (#364).
                    Form window = host.CreateWindow(
                        NewHandoffUrl(),
                        windowDir,
                        Path.Combine(windowDir, LauncherLogic.AppWindowPlacementFileName),
                        appIcon,
                        delegate { return backend.HasExited || web.HasExited; },
                        Log,
                        failed);
                    // Closed after setup and before the app showed: its welcome was still played.
                    ISetupWindow app = window as ISetupWindow;
                    if (app != null)
                    {
                        app.TellApp(LauncherLogic.IntroToTell(windowDir));
                    }
                    return window;
                },
                out failure);
        }

        private static string NewHandoffUrl()
        {
            return new Uri(_desktopSession.WriteHandoff(), UriKind.Absolute).AbsoluteUri;
        }

        /// <summary>
        /// Create one of <see cref="WindowHost"/>'s windows and run it until it closes.
        /// <paramref name="create"/> gets what the window calls when WebView2 lets it down, which
        /// ends up in <paramref name="failure"/>; null means it was closed normally.
        /// </summary>
        private static void RunWindow(Func<Action<string>, Form> create, out string failure)
        {
            string initFailure = null;
            Form window = null;
            // Only the app window is per-monitor DPI aware; everything else keeps the process's
            // system awareness. The scope covers creating the window (it measures the monitors)
            // and its whole message loop, where WebView2 creates its own child windows.
            IntPtr previousDpi = NativeMethods.TryEnterPerMonitorV2();
            Log(previousDpi != IntPtr.Zero
                ? "App window is per-monitor DPI aware."
                : "Per-monitor DPI awareness isn't available; the app window uses the system DPI.");
            try
            {
                window = create(delegate(string reason) { initFailure = reason; });
            }
            catch (Exception ex)
            {
                _windowHost.StopEarly();
                NativeMethods.RestoreThreadDpiAwareness(previousDpi);
                failure = "the window didn't open: " + ex.GetType().Name + ": " + ex.Message;
                return;
            }

            _appWindow = window;
            try
            {
                Application.Run(window);
            }
            finally
            {
                _appWindow = null;
                try { window.Dispose(); } catch { }
                NativeMethods.RestoreThreadDpiAwareness(previousDpi);
            }

            failure = initFailure;
        }

        /// <summary>The app window closed: by the person using it, or because a server stopped.</summary>
        private static int AfterAppWindow(ServerHandle backend, ServerHandle web, Icon appIcon)
        {
            if (backend.HasExited)
            {
                return ReportServerStopped(backend, appIcon);
            }
            if (web.HasExited)
            {
                return ReportServerStopped(web, appIcon);
            }
            Log("App window closed; stopping servers.");
            return 0;
        }

        /// <summary>Bring a window on the UI thread to the front (restoring it if minimized).</summary>
        private static bool FocusForm(Form form)
        {
            try
            {
                if (form.IsDisposed || !form.IsHandleCreated)
                {
                    return false;
                }
                form.BeginInvoke(new Action(delegate
                {
                    if (!form.IsDisposed)
                    {
                        NativeMethods.FocusWindow(form.Handle);
                    }
                }));
                return true;
            }
            catch
            {
                return false;
            }
        }

        // --- Python environment setup ------------------------------------------------------------

        private static Dictionary<string, string> UvEnvironment(string installDir)
        {
            Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            env["UV_PYTHON_INSTALL_DIR"] = Path.Combine(installDir, "runtime", "python");
            env["UV_PROJECT_ENVIRONMENT"] = Path.Combine(installDir, ".venv");
            env["UV_CACHE_DIR"] = Path.Combine(installDir, "runtime", "uv-cache");
            env["UV_PYTHON_PREFERENCE"] = "only-managed";
            env["UV_PYTHON_DOWNLOADS"] = "automatic";
            env["UV_NO_CONFIG"] = "1";
            // School and work networks that inspect traffic add their certificate to Windows.
            env["UV_SYSTEM_CERTS"] = "1";
            env["NO_COLOR"] = "1";
            env["CLICOLOR"] = "0";
            return env;
        }

        /// <summary>
        /// Install Python and the locked dependencies with the bundled uv. Setup always starts
        /// from an empty .venv, because uv takes an interrupted or damaged one for a finished one;
        /// packages already downloaded come from uv's cache. If the result doesn't work, the
        /// second try downloads everything again. The stamp that lets later launches skip setup is
        /// written last, once the components load.
        /// </summary>
        private static void RunSetup(
            string installDir,
            string appDir,
            string setupLogPath,
            NativeMethods.ChildProcessJob childJob,
            Action<int, string, string> setProgress,
            Func<string, bool> askYesNo)
        {
            _step = "checking the installed files";
            string uvExe = Path.Combine(installDir, "runtime", "uv", "uv.exe");
            if (!File.Exists(uvExe))
            {
                throw new SetupException(
                    "Bundled uv.exe was not found at " + uvExe,
                    "Some of AutoClipper's files are missing. Your antivirus may have removed them. Run AutoClipper-Setup.exe again.");
            }

            Dictionary<string, string> env = UvEnvironment(installDir);
            string pythonDir = env["UV_PYTHON_INSTALL_DIR"];
            string uvCacheDir = env["UV_CACHE_DIR"];
            string venvDir = env["UV_PROJECT_ENVIRONMENT"];
            long downloadBytes = LauncherLogic.PythonDownloadBytes + LauncherLogic.ReadPackageDownloadBytes(appDir);

            _step = "checking free space";
            long needed = SetupLogic.BytesNeeded(downloadBytes, MeasureDirectoryBytes(pythonDir) + MeasureDirectoryBytes(uvCacheDir));
            string spaceMessage = SetupLogic.SpaceMessage(needed, SetupLogic.FreeBytes(installDir));
            if (spaceMessage != null)
            {
                throw new SetupException("Not enough free space: setup needs " + SetupLogic.FormatGigabytes(needed) + ".", spaceMessage);
            }

            DownloadProgress progress = new DownloadProgress(LauncherLogic.ComponentsPhase, downloadBytes, setProgress);
            progress.Report(0);
            string stampPath = LauncherLogic.StampPath(installDir);
            string extras;
            using (StreamWriter setupLog = OpenLogWriter(setupLogPath))
            {
                setupLog.WriteLine("=== AutoClipper setup (" + DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + ") ===");
                setupLog.Flush();
                for (int attempt = 1; ; attempt++)
                {
                    bool lastAttempt = attempt == 2;
                    _step = "clearing unfinished files";
                    // The stamp goes first, so a launch interrupted here still starts over.
                    if (File.Exists(stampPath))
                    {
                        SetupLogic.RetryLocked(delegate { File.Delete(stampPath); });
                    }
                    SetupLogic.DeleteFolder(venvDir);
                    if (lastAttempt)
                    {
                        SetupLogic.DeleteFolder(uvCacheDir);
                        SetupLogic.DeleteFolder(pythonDir);
                        progress.StartOver();
                    }
                    Directory.CreateDirectory(pythonDir);
                    Directory.CreateDirectory(uvCacheDir);
                    try
                    {
                        extras = InstallComponents(uvExe, appDir, env, setupLog, childJob, progress, setProgress, askYesNo, lastAttempt);
                        setProgress(87, "Checking the components. This can take a few minutes...", null);
                        _step = "checking the components";
                        // Side by side: the first import of a new package waits for antivirus.
                        string captionsProblem = null;
                        Thread captionsCheck = null;
                        if (extras == LauncherLogic.ExtrasCaptions)
                        {
                            captionsCheck = new Thread(delegate()
                            {
                                captionsProblem = CheckPython(installDir, appDir, childJob, setupLog, SetupLogic.CaptionsCheckImports);
                            });
                            captionsCheck.Start();
                        }
                        string problem = CheckPython(installDir, appDir, childJob, setupLog, SetupLogic.FullCheckImports);
                        if (captionsCheck != null)
                        {
                            captionsCheck.Join();
                        }
                        if (problem != null)
                        {
                            throw new SetupException("The components didn't load: " + problem, null);
                        }
                        if (captionsProblem != null)
                        {
                            // Downloading again doesn't help when antivirus blocks the file.
                            if (!lastAttempt && SetupLogic.ClassifyFailure(captionsProblem) != SetupFailure.Locked)
                            {
                                throw new SetupException("Captions didn't load: " + captionsProblem, null);
                            }
                            // Everything else works, so open without them.
                            Log("Captions don't load on this PC: " + captionsProblem);
                        }
                        break;
                    }
                    catch (SetupException ex)
                    {
                        ThrowIfCancelled();
                        if (lastAttempt || SetupLogic.ClassifyFailure(ex.Message) != SetupFailure.Other)
                        {
                            throw;
                        }
                        Log("Setup failed (" + ex.Message + "); downloading the components again.");
                    }
                }
            }
            ThrowIfCancelled();

            WriteFileAtomic(stampPath, LauncherLogic.FormatStamp(LauncherLogic.ComputeEnvironmentStamp(appDir, LauncherVersion), extras));
            Log("Setup finished extras=" + extras);
            setProgress(88, "AutoClipper is ready.", null);
        }

        /// <summary>
        /// Download and install Python and the packages; returns the extras that installed. Only
        /// the last attempt settles for an install without captions.
        /// </summary>
        private static string InstallComponents(
            string uvExe,
            string appDir,
            Dictionary<string, string> env,
            StreamWriter setupLog,
            NativeMethods.ChildProcessJob childJob,
            DownloadProgress progress,
            Action<int, string, string> setProgress,
            Func<string, bool> askYesNo,
            bool lastAttempt)
        {
            string pythonDir = env["UV_PYTHON_INSTALL_DIR"];
            string uvCacheDir = env["UV_CACHE_DIR"];
            string error;

            _step = "downloading Python";
            if (RunUvStep(uvExe, LauncherLogic.UvPythonInstallArguments, appDir, env, pythonDir,
                setupLog, childJob, progress, 0, LauncherLogic.PythonDownloadBytes, out error) != 0)
            {
                throw new SetupException("uv python install failed: " + error, null);
            }
            progress.Report(LauncherLogic.PythonDownloadBytes);

            _step = "downloading the components";
            if (RunUvStep(uvExe, LauncherLogic.UvSyncArguments, appDir, env, uvCacheDir,
                setupLog, childJob, progress, LauncherLogic.PythonDownloadBytes, progress.TotalBytes, out error) == 0)
            {
                return LauncherLogic.ExtrasCaptions;
            }
            if (!lastAttempt || SetupLogic.ClassifyFailure(error) != SetupFailure.Other)
            {
                throw new SetupException("uv sync failed: " + error, null);
            }

            Log("uv sync --extra captions failed; retrying without captions.");
            setupLog.WriteLine("=== Retrying uv sync without the captions extra ===");
            setupLog.Flush();
            if (RunUvStep(uvExe, LauncherLogic.UvSyncCoreArguments, appDir, env, uvCacheDir,
                setupLog, childJob, progress, LauncherLogic.PythonDownloadBytes, progress.TotalBytes, out error) != 0)
            {
                throw new SetupException("uv sync failed: " + error, null);
            }
            if (askYesNo(LauncherLogic.CaptionsRetryQuestion))
            {
                // A fresh stretch of the bar that counts only the captions download.
                DownloadProgress captions = new DownloadProgress(
                    LauncherLogic.CaptionsPhase, LauncherLogic.ReadCaptionsDownloadBytes(appDir), setProgress);
                captions.Report(0);
                if (RunUvStep(uvExe, LauncherLogic.UvSyncArguments, appDir, env, uvCacheDir,
                    setupLog, childJob, captions, 0, captions.TotalBytes, out error) == 0)
                {
                    return LauncherLogic.ExtrasCaptions;
                }
            }
            return LauncherLogic.ExtrasNone;
        }

        /// <summary>Setup and repair delete folders: refuse unless this one is Setup's own.</summary>
        private static void RequireSafeFolder(string installDir)
        {
            string detail;
            string problem = LauncherLogic.CheckInstallFolder(installDir, out detail);
            if (problem != null)
            {
                throw new SetupException("Setup refused: " + detail + ". Nothing was changed.", problem);
            }
        }

        private static void ThrowIfCancelled()
        {
            if (_cancelRequested)
            {
                throw new OperationCanceledException();
            }
        }

        /// <summary>Give antivirus or the network a moment before trying again; cancelling ends the wait.</summary>
        private static void WaitBeforeRetry()
        {
            for (int waited = 0; waited < SetupLogic.StepRetryDelayMs && !_cancelRequested; waited += 250)
            {
                Thread.Sleep(250);
            }
        }

        /// <summary>
        /// Import <paramref name="modules"/> with the installed Python. Returns null when they
        /// load, or what went wrong. A failure counts only when it happens twice: antivirus can
        /// hold a file just as it's opened.
        /// </summary>
        private static string CheckPython(
            string installDir,
            string appDir,
            NativeMethods.ChildProcessJob childJob,
            StreamWriter setupLog,
            string modules)
        {
            if (ImportWithPython(installDir, appDir, childJob, setupLog, modules) == null)
            {
                return null;
            }
            WaitBeforeRetry();
            return ImportWithPython(installDir, appDir, childJob, setupLog, modules);
        }

        /// <summary>One try of <see cref="CheckPython"/>. A PC too slow to finish isn't a broken install.</summary>
        private static string ImportWithPython(
            string installDir,
            string appDir,
            NativeMethods.ChildProcessJob childJob,
            StreamWriter setupLog,
            string modules)
        {
            string python = Path.Combine(installDir, ".venv", "Scripts", "python.exe");
            if (!File.Exists(python))
            {
                return "python.exe is missing";
            }
            Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            env["PYTHONUTF8"] = "1";
            List<string> output = new List<string>();
            string result;
            try
            {
                using (ChildProcess check = ChildProcess.Start("the Python check", python, "-c \"import " + modules + "\"",
                    appDir, env, childJob, delegate(string line) { lock (output) { output.Add(line); } }, true))
                {
                    if (!check.WaitForExit(180000))
                    {
                        check.Kill();
                        Log("The Python check was still loading after 3 minutes; carrying on.");
                        return null;
                    }
                    check.WaitForOutput(2000);
                    if (check.ExitCode == 0)
                    {
                        return null;
                    }
                    result = "exit " + check.ExitCode.ToString(CultureInfo.InvariantCulture);
                }
            }
            catch (Exception ex)
            {
                return SetupLogic.DescribeError(ex);
            }
            lock (setupLog)
            lock (output)
            {
                setupLog.WriteLine("=== Python environment check failed (" + result + ") ===");
                foreach (string line in output)
                {
                    setupLog.WriteLine(line);
                }
                setupLog.Flush();
                // A traceback's last line names the error.
                return output.Count == 0 ? result : result + ": " + output[output.Count - 1];
            }
        }

        /// <summary>
        /// Run one uv command. While it runs, the bytes uv has unpacked into <paramref name="watchDir"/>
        /// move the download line from <paramref name="stepStartBytes"/> towards
        /// <paramref name="stepEndBytes"/>; uv's "Prepared"/"Installed" lines end the download. A
        /// dropped connection or a file antivirus holds is tried again: uv keeps what it finished.
        /// </summary>
        private static int RunUvStep(
            string uvExe,
            string arguments,
            string workingDir,
            Dictionary<string, string> extraEnv,
            string watchDir,
            StreamWriter setupLog,
            NativeMethods.ChildProcessJob childJob,
            DownloadProgress progress,
            long stepStartBytes,
            long stepEndBytes,
            out string errorTail)
        {
            long baselineBytes = MeasureDirectoryBytes(watchDir);
            Stopwatch watch = Stopwatch.StartNew();
            for (int attempt = 1; ; attempt++)
            {
                long mostBytes;
                int exitCode = RunUv(uvExe, arguments, workingDir, extraEnv, watchDir, baselineBytes,
                    setupLog, childJob, progress, stepStartBytes, stepEndBytes, out errorTail, out mostBytes);
                ThrowIfCancelled();
                SetupFailure failure = SetupLogic.ClassifyFailure(errorTail);
                if (exitCode == 0
                    || attempt == 2
                    || !SetupLogic.WorthAnotherRun(failure, watch.ElapsedMilliseconds, mostBytes))
                {
                    return exitCode;
                }
                Log("uv failed (" + failure + "); trying again.");
                if (failure == SetupFailure.Network)
                {
                    progress.Reconnecting();
                }
                WaitBeforeRetry();
                ThrowIfCancelled();
            }
        }

        private static int RunUv(
            string uvExe,
            string arguments,
            string workingDir,
            Dictionary<string, string> extraEnv,
            string watchDir,
            long baselineBytes,
            StreamWriter setupLog,
            NativeMethods.ChildProcessJob childJob,
            DownloadProgress progress,
            long stepStartBytes,
            long stepEndBytes,
            out string errorTail,
            out long mostBytes)
        {
            // The most it held at any time: uv deletes a half-finished download when it fails.
            mostBytes = 0;
            List<string> tail = new List<string>();
            object stateLock = new object();
            bool downloadsDone = false;

            setupLog.WriteLine("> " + uvExe + " " + arguments);
            setupLog.Flush();

            Action<string> onLine = delegate(string line)
            {
                lock (stateLock)
                {
                    setupLog.WriteLine(line);
                    setupLog.Flush();
                    if (line.Trim().Length > 0)
                    {
                        tail.Add(line.Trim());
                        if (tail.Count > 15)
                        {
                            tail.RemoveAt(0);
                        }
                    }
                    UvLineKind kind = LauncherLogic.ClassifyUvLine(line);
                    if (kind == UvLineKind.PackagesDownloaded)
                    {
                        downloadsDone = true;
                        progress.Report(stepEndBytes);
                        progress.Prepared();
                    }
                    else if (kind == UvLineKind.PackagesInstalled)
                    {
                        downloadsDone = true;
                        progress.Report(stepEndBytes);
                        progress.Installed();
                    }
                }
            };

            ChildProcess proc = ChildProcess.Start("uv", uvExe, arguments, workingDir, extraEnv, childJob, onLine, true);
            _activeSetupProcess = proc;
            try
            {
                while (!proc.WaitForExit(1000))
                {
                    if (_cancelRequested)
                    {
                        proc.Kill();
                        break;
                    }
                    long grown = MeasureDirectoryBytes(watchDir) - baselineBytes;
                    mostBytes = Math.Max(mostBytes, grown);
                    lock (stateLock)
                    {
                        if (!downloadsDone)
                        {
                            // Hold the last 1% back until uv says the downloads finished.
                            long cap = stepEndBytes - Math.Max(1, (stepEndBytes - stepStartBytes) / 100);
                            long estimate = stepStartBytes + LauncherLogic.EstimateDownloadedBytes(grown);
                            progress.Report(Math.Min(cap, estimate));
                        }
                    }
                }
                proc.WaitForExit(-1);
                proc.WaitForOutput(5000);
            }
            finally
            {
                _activeSetupProcess = null;
            }

            lock (stateLock)
            {
                errorTail = string.Join("\n", tail.ToArray());
            }
            int exitCode = proc.ExitCode;
            proc.Dispose();
            return exitCode;
        }

        private static long MeasureDirectoryBytes(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
            {
                return 0;
            }
            long total = 0;
            Stack<DirectoryInfo> pending = new Stack<DirectoryInfo>();
            pending.Push(new DirectoryInfo(dir));
            while (pending.Count > 0)
            {
                DirectoryInfo current = pending.Pop();
                try
                {
                    // FileInfo from the enumeration already carries its size: no extra disk call.
                    foreach (FileSystemInfo entry in current.EnumerateFileSystemInfos())
                    {
                        FileInfo file = entry as FileInfo;
                        if (file != null)
                        {
                            total += file.Length;
                        }
                        else if ((entry.Attributes & FileAttributes.ReparsePoint) == 0)
                        {
                            pending.Push((DirectoryInfo)entry);
                        }
                    }
                }
                catch
                {
                    // Ignore folders uv is renaming or removing right now.
                }
            }
            return total;
        }

        // --- Servers -----------------------------------------------------------------------------

        /// <summary>
        /// Start both servers in a dedicated per-attempt Job Object on the preferred ports (or
        /// free ones when those are taken) and wait until each answers with this launch's marker.
        /// On a port conflict, the entire attempt's Job Object (roots and every descendant, such
        /// as the real Python API listener) is terminated and waited to zero active processes
        /// before choosing new ports, up to MaxStartAttempts times.
        /// </summary>
        private static void StartServers(
            string installDir,
            string appDir,
            string dataDir,
            string logsDir,
            string handoffPath,
            LaunchOptions options,
            Action<int, string, string> setProgress,
            bool afterSetup,
            out NativeMethods.ChildProcessJob serverJob,
            out ServerHandle backend,
            out ServerHandle web)
        {
            HashSet<int> avoid = new HashSet<int>();
            serverJob = null;
            backend = null;
            web = null;
            for (int attempt = 1; ; attempt++)
            {
                ThrowIfCancelled();
                int webPort = LauncherLogic.PickAvailablePort(options.WebPort, avoid, options.StrictPorts);
                avoid.Add(webPort);
                int apiPort = LauncherLogic.PickAvailablePort(options.ApiPort, avoid, options.StrictPorts);
                avoid.Add(apiPort);
                if (webPort != options.WebPort)
                {
                    Log("Web port " + options.WebPort + " is in use; using " + webPort + " for this launch "
                        + "(browser storage is per port, so the app's browser-side state starts fresh here).");
                }
                if (apiPort != options.ApiPort)
                {
                    Log("API port " + options.ApiPort + " is in use; using " + apiPort + " for this launch.");
                }
                string apiOrigin = string.Format(CultureInfo.InvariantCulture, "http://127.0.0.1:{0}", apiPort);
                string webUrl = string.Format(CultureInfo.InvariantCulture, "http://127.0.0.1:{0}", webPort);
                string instanceId = LauncherLogic.GenerateInstanceId();
                DesktopLaunchSession session = new DesktopLaunchSession(apiOrigin, webUrl, handoffPath);
                Log("Selected ports web=" + webPort + " api=" + apiPort + " attempt=" + attempt);

                NativeMethods.ChildProcessJob attemptJob;
                try
                {
                    attemptJob = new NativeMethods.ChildProcessJob();
                }
                catch (Exception ex)
                {
                    throw new ServerStartException("job", ex.Message, _launcherLogPath, false);
                }
                _activeServerJob = attemptJob;

                bool keepAttempt = false;
                try
                {
                    setProgress(afterSetup ? 90 : 55, "Starting AutoClipper...", "Starting AutoClipper...");
                    backend = StartBackend(installDir, appDir, dataDir, logsDir, options, webUrl, apiPort, instanceId, session, attemptJob);
                    setProgress(afterSetup ? 92 : 70, "Starting AutoClipper...", null);
                    web = StartWeb(installDir, appDir, logsDir, webPort, apiOrigin, instanceId, attemptJob);

                    setProgress(afterSetup ? 94 : 82, "Almost ready...", null);
                    WaitForServersReady(backend, web, apiOrigin, webUrl, instanceId, session, setProgress, afterSetup ? 94 : 82);
                    _desktopSession = session;
                    serverJob = attemptJob;
                    keepAttempt = true;
                    Log("Servers ready web=" + webUrl + " api=" + apiOrigin);
                    return;
                }
                catch (ServerStartException ex)
                {
                    bool exited = TeardownAttempt(attemptJob, ref backend, ref web);
                    if (!ex.PortConflict || options.StrictPorts || attempt >= MaxStartAttempts)
                    {
                        throw;
                    }
                    if (!exited)
                    {
                        throw new ServerStartException(
                            "job",
                            "AutoClipper couldn't finish stopping the previous server attempt before retrying.",
                            _launcherLogPath,
                            false);
                    }
                    Log("Port conflict while starting (" + ex.Message + "); stopped attempt " + attempt + " process tree and retrying on new ports.");
                }
                finally
                {
                    if (!keepAttempt)
                    {
                        TeardownAttempt(attemptJob, ref backend, ref web);
                    }
                }
            }
        }

        private static bool TeardownAttempt(
            NativeMethods.ChildProcessJob attemptJob,
            ref ServerHandle backend,
            ref ServerHandle web)
        {
            if (_activeServerJob == attemptJob)
            {
                _activeServerJob = null;
            }
            bool exited = true;
            if (attemptJob != null)
            {
                exited = attemptJob.TerminateAndWait(5000);
                attemptJob.Dispose();
            }
            if (backend != null)
            {
                backend.Dispose();
                backend = null;
            }
            if (web != null)
            {
                web.Dispose();
                web = null;
            }
            return exited;
        }

        private static ServerHandle StartBackend(
            string installDir,
            string appDir,
            string dataDir,
            string logsDir,
            LaunchOptions options,
            string webOrigin,
            int apiPort,
            string instanceId,
            DesktopLaunchSession session,
            NativeMethods.ChildProcessJob childJob)
        {
            string logPath = Path.Combine(logsDir, "backend.log");
            string cliExe = Path.Combine(installDir, ".venv", "Scripts", "autoclipper.exe");
            if (!File.Exists(cliExe))
            {
                throw new ServerStartException("backend", "AutoClipper backend executable not found at " + cliExe, _launcherLogPath, false);
            }

            string configsDir = Path.Combine(appDir, "configs");
            string args = LauncherLogic.BuildBackendServeArguments(apiPort, options.Mock, configsDir, instanceId);

            // A Python process: drop the user's Python and uv settings so it only sees the bundle.
            Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            env["AUTOCLIPPER_CORS_ORIGINS"] = webOrigin;
            env[DesktopLaunchSession.TokenVariable] = session.Token;
            env["PYTHONUTF8"] = "1";
            env["PYTHONUNBUFFERED"] = "1";
            // Isolate managed tools inside custom --data-dir runs while respecting the user's .env.
            if (options.CustomDataDir
                && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AUTOCLIPPER_TOOLS_DIR"))
                && string.IsNullOrEmpty(LauncherLogic.GetEnvValue(Path.Combine(dataDir, ".env"), "AUTOCLIPPER_TOOLS_DIR")))
            {
                env["AUTOCLIPPER_TOOLS_DIR"] = Path.Combine(dataDir, "tools");
            }

            ServerHandle handle = new ServerHandle("backend", logPath, OpenLogWriter(logPath));
            try
            {
                handle.Process = ChildProcess.Start("the backend server", cliExe, args, dataDir, env, childJob, handle.OnLine, true);
            }
            catch (InvalidOperationException ex)
            {
                handle.Dispose();
                throw new ServerStartException("job", ex.Message, _launcherLogPath, false);
            }
            catch (Exception ex)
            {
                handle.Dispose();
                throw new ServerStartException("backend", ex.Message, logPath, false);
            }
            Log("Backend pid=" + handle.Process.Id);
            return handle;
        }

        private static ServerHandle StartWeb(
            string installDir,
            string appDir,
            string logsDir,
            int webPort,
            string apiOrigin,
            string instanceId,
            NativeMethods.ChildProcessJob childJob)
        {
            string logPath = Path.Combine(logsDir, "web.log");
            string nodeExe = Path.Combine(installDir, "runtime", "node", "node.exe");
            string webDir = Path.Combine(appDir, "web");
            if (!File.Exists(nodeExe))
            {
                throw new ServerStartException("web", "Bundled Node.js runtime not found at " + nodeExe, _launcherLogPath, false);
            }
            if (!File.Exists(Path.Combine(webDir, "server.js")))
            {
                throw new ServerStartException("web", "Prebuilt web server not found at " + Path.Combine(webDir, "server.js"), _launcherLogPath, false);
            }

            Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            env["HOSTNAME"] = "127.0.0.1";
            env["PORT"] = webPort.ToString(CultureInfo.InvariantCulture);
            env["NODE_ENV"] = "production";
            // Options meant for the user's own Node.js can stop this one from starting.
            env["NODE_OPTIONS"] = null;
            env["NEXT_TELEMETRY_DISABLED"] = "1";
            env["AUTOCLIPPER_RUNTIME_API_ORIGIN"] = apiOrigin;
            env["AUTOCLIPPER_RUNTIME_API_MODE"] = "http";
            env["AUTOCLIPPER_RUNTIME_INSTANCE_ID"] = instanceId;
            env["AUTOCLIPPER_RUNTIME_DESKTOP_SESSION"] = "1";
            env[DesktopLaunchSession.TokenVariable] = null;

            ServerHandle handle = new ServerHandle("web", logPath, OpenLogWriter(logPath));
            try
            {
                handle.Process = ChildProcess.Start("the web server", nodeExe, "server.js", webDir, env, childJob, handle.OnLine);
            }
            catch (InvalidOperationException ex)
            {
                handle.Dispose();
                throw new ServerStartException("job", ex.Message, _launcherLogPath, false);
            }
            catch (Exception ex)
            {
                handle.Dispose();
                throw new ServerStartException("web", ex.Message, logPath, false);
            }
            Log("Web server pid=" + handle.Process.Id);
            return handle;
        }

        private enum ProbeResult
        {
            NoAnswer,
            Ours,
            SomeoneElse
        }

        private static void WaitForServersReady(
            ServerHandle backend,
            ServerHandle web,
            string apiOrigin,
            string webUrl,
            string instanceId,
            DesktopLaunchSession session,
            Action<int, string, string> setProgress,
            int basePercent)
        {
            int timeoutSeconds = GetReadinessTimeoutSeconds();
            DateTime deadline = DateTime.UtcNow.AddSeconds(timeoutSeconds);
            bool apiReady = false;
            bool webReady = false;
            int apiPort = new Uri(apiOrigin).Port;
            int webPort = new Uri(webUrl).Port;

            while (DateTime.UtcNow < deadline)
            {
                ThrowIfCancelled();
                CheckServerRunning(backend, "The backend server");
                CheckServerRunning(web, "The web server");

                // Ask a server only once it listens: Windows takes 2 seconds to refuse a connection
                // to a closed port, and the app would wait those out after the server was up.
                if (!apiReady && LauncherLogic.IsPortListening(apiPort) != false)
                {
                    ProbeResult api = ProbeBackend(apiOrigin + "/api/v1/health", instanceId, session);
                    if (api == ProbeResult.SomeoneElse)
                    {
                        throw new ServerStartException("backend", "Another program answered on the backend's port.", backend.LogPath, true);
                    }
                    if (api == ProbeResult.Ours)
                    {
                        apiReady = true;
                        setProgress(Math.Max(basePercent + 2, 96), "Almost ready...", null);
                    }
                }
                if (!webReady && LauncherLogic.IsPortListening(webPort) != false)
                {
                    ProbeResult page = ProbeWeb(webUrl + "/runtime-config.js", instanceId);
                    if (page == ProbeResult.SomeoneElse)
                    {
                        throw new ServerStartException("web", "Another program answered on the web server's port.", web.LogPath, true);
                    }
                    if (page == ProbeResult.Ours)
                    {
                        webReady = true;
                        // Load the first page once so the window opens on a warm server. The web
                        // server is up first, so this happens while the backend still starts.
                        int ignored;
                        ProbeBody(webUrl + "/", 15000, out ignored);
                    }
                }
                if (apiReady && webReady)
                {
                    return;
                }
                Thread.Sleep(25);
            }
            ServerHandle late = apiReady ? web : backend;
            throw new ServerStartException(
                late.Stage,
                (late == backend ? "The backend server" : "The web server") + " did not respond within "
                    + timeoutSeconds + " seconds.\n" + late.TailText(),
                late.LogPath,
                false,
                true);
        }

        private static void CheckServerRunning(ServerHandle server, string label)
        {
            if (!server.HasExited)
            {
                return;
            }
            server.Process.WaitForOutput(1500);
            throw new ServerStartException(
                server.Stage,
                label + " exited with code " + server.Process.ExitCode + ".\n" + server.TailText(),
                server.LogPath,
                LauncherLogic.IsBindConflict(server.TailText()));
        }

        private static ProbeResult ProbeBackend(string url, string instanceId, DesktopLaunchSession session)
        {
            string challenge = LauncherLogic.GenerateHexSalt(16);
            try
            {
                HttpWebRequest req = NewRequest(url, 2000);
                req.Headers[DesktopLaunchSession.ChallengeHeader] = challenge;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return ProbeResult.SomeoneElse;
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp == null) return ProbeResult.NoAnswer;
                using (resp)
                {
                    // The expected 401 proves who's listening without sending them the token.
                    bool ours = resp.StatusCode == HttpStatusCode.Unauthorized
                        && string.Equals(resp.Headers["X-AutoClipper-Instance"], instanceId, StringComparison.Ordinal)
                        && string.Equals(resp.Headers[DesktopLaunchSession.ProofHeader], session.ReadinessProof(challenge), StringComparison.Ordinal);
                    return ours ? ProbeResult.Ours : ProbeResult.SomeoneElse;
                }
            }
            catch
            {
                return ProbeResult.NoAnswer;
            }
        }

        private static ProbeResult ProbeWeb(string url, string instanceId)
        {
            try
            {
                HttpWebRequest req = NewRequest(url, 4000);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    string marker = resp.Headers["X-AutoClipper-Instance"];
                    if (resp.StatusCode == HttpStatusCode.OK
                        && string.Equals(marker, instanceId, StringComparison.Ordinal))
                    {
                        return ProbeResult.Ours;
                    }
                    return ProbeResult.SomeoneElse;
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp)
                    {
                        int status = (int)resp.StatusCode;
                        if (string.Equals(resp.Headers["X-AutoClipper-Instance"], instanceId, StringComparison.Ordinal)
                            || status >= 500)
                        {
                            return ProbeResult.NoAnswer;
                        }
                        return ProbeResult.SomeoneElse;
                    }
                }
                return ProbeResult.NoAnswer;
            }
            catch
            {
                return ProbeResult.NoAnswer;
            }
        }

        private static string ProbeBody(string url, int timeoutMs, out int status)
        {
            status = 0;
            try
            {
                HttpWebRequest req = NewRequest(url, timeoutMs);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    status = (int)resp.StatusCode;
                    char[] buffer = new char[8192];
                    int read = reader.Read(buffer, 0, buffer.Length);
                    return new string(buffer, 0, Math.Max(0, read));
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp != null)
                {
                    status = (int)resp.StatusCode;
                    resp.Close();
                }
                return null;
            }
            catch
            {
                return null;
            }
        }

        private static HttpWebRequest NewRequest(string url, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            return req;
        }

        // --- Running app -------------------------------------------------------------------------

        /// <summary>
        /// Keep the servers running while the app window exists. Minimizing, restoring or hiding it
        /// changes nothing; the session ends when the browser has destroyed its app window.
        /// </summary>
        private static int MonitorAppWindow(BrowserSession browser, ServerHandle backend, ServerHandle web, Icon appIcon)
        {
            while (true)
            {
                if (backend.HasExited)
                {
                    return ReportServerStopped(backend, appIcon);
                }
                if (web.HasExited)
                {
                    return ReportServerStopped(web, appIcon);
                }
                if (browser.CurrentWindow() == IntPtr.Zero)
                {
                    Log("App window closed; stopping servers.");
                    return 0;
                }
                Thread.Sleep(250);
            }
        }

        private static int ReportServerStopped(ServerHandle server, Icon appIcon)
        {
            Log((server.Stage == "backend" ? "Backend" : "Web") + " server exited unexpectedly with code " + server.Process.ExitCode);
            string detail = server.Stage == "backend"
                ? "AutoClipper's server stopped. Choose Repair to set it up again."
                : "AutoClipper's window stopped working. Open AutoClipper again.";
            BrowserSession browser = _browser;
            if (browser != null)
            {
                IntPtr hwnd = browser.CurrentWindow();
                if (hwnd != IntPtr.Zero)
                {
                    NativeMethods.ShowWindow(hwnd, 6); // SW_MINIMIZE: the error dialog comes first
                }
            }
            ShowRuntimeError(
                "AutoClipper stopped unexpectedly",
                detail,
                server.LogPath,
                appIcon,
                server.Stage == "backend",
                BuildDetails("running (" + server.Stage + ")", "Exited with code " + server.Process.ExitCode + ".\n" + server.TailText()));
            return 1;
        }

        /// <summary>
        /// The text behind <b>Copy details</b>: what someone helping needs to know, without the
        /// user's folder name, keys or tokens.
        /// </summary>
        private static string BuildDetails(string step, string error)
        {
            string installDir = AppDomain.CurrentDomain.BaseDirectory;
            return SetupLogic.FormatDetails(
                SetupLogic.ReadAppVersion(Path.Combine(installDir, "app")),
                NativeMethods.WindowsVersion(),
                step,
                SetupLogic.HidePrivateText(
                    error,
                    Environment.GetEnvironmentVariable("USERPROFILE"),
                    Path.Combine(_dataDir, ".env")),
                SetupLogic.FreeBytes(installDir));
        }

        private static void ShowRuntimeError(
            string heading, string message, string logPath, Icon appIcon, bool offerRepair, string details)
        {
            SetupForm err = new SetupForm(heading, string.Empty, appIcon, null);
            Action repair = null;
            if (offerRepair)
            {
                repair = delegate { _repairRequested = true; };
            }
            err.ShowErrorSafe(heading, message, details, logPath, repair, "Repair");
            Application.Run(err);
        }

        private static void ShutdownAll(
            NativeMethods.ChildProcessJob setupJob,
            NativeMethods.ChildProcessJob serverJob,
            ServerHandle backend,
            ServerHandle web,
            string profileDir,
            string browserStatePath)
        {
            _shuttingDown = true;
            _activeServerJob = null;
            DesktopLaunchSession session = _desktopSession;
            _desktopSession = null;
            if (session != null) session.DeleteHandoff();
            Log("Shutting down AutoClipper.");
            if (setupJob != null) setupJob.Close();
            if (serverJob != null) serverJob.Close();
            BrowserSession browser = _browser;
            _browser = null;
            if (browser != null)
            {
                browser.Close(profileDir, browserStatePath, Log);
            }
            if (serverJob != null)
            {
                try { serverJob.TerminateAndWait(5000); } catch { }
                try { serverJob.Dispose(); } catch { }
            }
            if (setupJob != null)
            {
                try { setupJob.TerminateAndWait(3000); } catch { }
            }
            if (backend != null) backend.Dispose();
            if (web != null) web.Dispose();
        }

        // --- Helpers -----------------------------------------------------------------------------

        private static void WriteFileAtomic(string path, string text)
        {
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, text, new UTF8Encoding(false));
                SetupLogic.RetryLocked(delegate
                {
                    if (File.Exists(path))
                    {
                        File.Replace(temp, path, null, true);
                    }
                    else
                    {
                        File.Move(temp, path);
                    }
                });
            }
            finally
            {
                if (File.Exists(temp))
                {
                    try { File.Delete(temp); } catch { }
                }
            }
        }

        private static Icon LoadAppIcon(string installDir)
        {
            try
            {
                string icoPath = Path.Combine(installDir, "AutoClipper.ico");
                if (File.Exists(icoPath))
                {
                    return new Icon(icoPath);
                }
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return null;
            }
        }

        private static StreamWriter OpenLogWriter(string path)
        {
            return OpenLogWriter(path, false);
        }

        private static StreamWriter OpenLogWriter(string path, bool append)
        {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }
            FileStream fs = new FileStream(path, append ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
            return new StreamWriter(fs, new UTF8Encoding(false));
        }

        internal static void Log(string message)
        {
            if (string.IsNullOrEmpty(_launcherLogPath))
            {
                return;
            }
            lock (LogLock)
            {
                try
                {
                    string line = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture)
                        + " " + message + "\r\n";
                    File.AppendAllText(_launcherLogPath, line, new UTF8Encoding(false));
                }
                catch
                {
                    // Never fail startup because of logging.
                }
            }
        }
    }
}
