using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AutoClipper.Launcher
{
    internal static class Program
    {
        private const string LauncherVersion = "1";
        private static readonly object LogLock = new object();

        private static string _launcherLogPath;
        private static volatile bool _cancelRequested = false;
        private static volatile bool _shuttingDown = false;
        private static Process _activeSetupProcess = null;
        private static Process _browserProcess = null;
        private static IntPtr _browserHwnd = IntPtr.Zero;
        private static SetupForm _setupForm = null;
        private static FallbackControlForm _fallbackForm = null;
        private static string _activeWebUrl = null;

        [STAThread]
        public static int Main(string[] args)
        {
            try { NativeMethods.SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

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
                MessageBox.Show(ex.Message, "AutoClipper", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            string dataDir = options.DataDir;
            string logsDir = Path.Combine(dataDir, "logs");
            try
            {
                Directory.CreateDirectory(dataDir);
                Directory.CreateDirectory(logsDir);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "AutoClipper couldn't create its data folder at:\n" + dataDir + "\n\n" + ex.Message,
                    "AutoClipper",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return 1;
            }

            _launcherLogPath = Path.Combine(logsDir, "launcher.log");
            string instanceKey = LauncherLogic.ComputeInstanceKey(dataDir);
            string mutexName = @"Local\AutoClipper-Instance-" + instanceKey;
            string pipeName = "AutoClipper-IPC-" + instanceKey;

            bool createdNew;
            using (Mutex instanceMutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    SignalRunningInstance(pipeName);
                    return 0;
                }

                // Also hold an install-wide marker mutex so Inno Setup knows an installed copy is running.
                bool unused;
                using (Mutex appRunningMutex = new Mutex(false, @"Local\AutoClipper-Running", out unused))
                {
                    GC.KeepAlive(appRunningMutex);
                    return RunPrimaryInstance(installDir, dataDir, logsDir, options, pipeName);
                }
            }
        }

        private static void SignalRunningInstance(string pipeName)
        {
            // Grant foreground activation permission so the running AutoClipper window can come to front.
            try { NativeMethods.AllowSetForegroundWindow(NativeMethods.ASFW_ANY); } catch { }
            try
            {
                using (NamedPipeClientStream client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut))
                {
                    client.Connect(2500);
                    using (StreamWriter writer = new StreamWriter(client, Encoding.UTF8, 256, true))
                    {
                        writer.WriteLine("FOCUS");
                        writer.Flush();
                    }
                    using (StreamReader reader = new StreamReader(client, Encoding.UTF8, false, 256, true))
                    {
                        reader.ReadLine();
                    }
                }
            }
            catch
            {
                // First instance may be starting up or shutting down; exit quietly rather than spawning a duplicate.
            }
        }

        private static void StartFocusPipeServer(string pipeName)
        {
            Thread listener = new Thread(delegate()
            {
                while (!_shuttingDown)
                {
                    NamedPipeServerStream server = null;
                    try
                    {
                        server = new NamedPipeServerStream(
                            pipeName,
                            PipeDirection.InOut,
                            1,
                            PipeTransmissionMode.Byte,
                            PipeOptions.Asynchronous);

                        IAsyncResult wait = server.BeginWaitForConnection(null, null);
                        while (!wait.IsCompleted && !_shuttingDown)
                        {
                            wait.AsyncWaitHandle.WaitOne(200);
                        }
                        if (_shuttingDown)
                        {
                            break;
                        }
                        server.EndWaitForConnection(wait);
                        using (StreamReader reader = new StreamReader(server, Encoding.UTF8, false, 256, true))
                        {
                            string cmd = reader.ReadLine();
                            if (string.Equals(cmd, "FOCUS", StringComparison.OrdinalIgnoreCase))
                            {
                                FocusActiveWindow();
                            }
                        }
                        using (StreamWriter writer = new StreamWriter(server, Encoding.UTF8, 256, true))
                        {
                            writer.WriteLine("OK");
                            writer.Flush();
                        }
                    }
                    catch
                    {
                        if (!_shuttingDown)
                        {
                            Thread.Sleep(150);
                        }
                    }
                    finally
                    {
                        if (server != null)
                        {
                            try { server.Dispose(); } catch { }
                        }
                    }
                }
            });
            listener.IsBackground = true;
            listener.Start();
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

            Process browser = _browserProcess;
            if (browser != null)
            {
                try
                {
                    if (!browser.HasExited)
                    {
                        IntPtr hwnd = _browserHwnd;
                        if (hwnd == IntPtr.Zero || !NativeMethods.IsWindow(hwnd))
                        {
                            hwnd = NativeMethods.FindVisibleWindowForProcess(browser.Id);
                            _browserHwnd = hwnd;
                        }
                        if (hwnd != IntPtr.Zero && NativeMethods.FocusWindow(hwnd))
                        {
                            return;
                        }
                    }
                }
                catch
                {
                    // Fall through to fallback window or URL.
                }
            }

            FallbackControlForm ff = _fallbackForm;
            if (ff != null && !ff.IsDisposed)
            {
                ff.BringToFrontSafe();
                return;
            }

            if (!string.IsNullOrEmpty(_activeWebUrl))
            {
                try { Process.Start(new ProcessStartInfo(_activeWebUrl) { UseShellExecute = true }); }
                catch { }
            }
        }

        private static int RunPrimaryInstance(
            string installDir,
            string dataDir,
            string logsDir,
            LaunchOptions options,
            string pipeName)
        {
            Log("Starting AutoClipper. installDir=" + installDir + " dataDir=" + dataDir);
            StartFocusPipeServer(pipeName);

            Icon appIcon = LoadAppIcon(installDir);
            string appDir = Path.Combine(installDir, "app");
            bool needsSetup = !LauncherLogic.IsEnvironmentReady(installDir, appDir, LauncherVersion);

            using (NativeMethods.ChildProcessJob childJob = new NativeMethods.ChildProcessJob())
            {
                Process backendProc = null;
                Process webProc = null;
                StreamWriter backendLog = null;
                StreamWriter webLog = null;
                bool startupSucceeded = false;
                bool userCancelled = false;
                BrowserLaunch browserLaunch = null;

                string heading = needsSetup ? "Setting up AutoClipper..." : "Starting AutoClipper...";
                string initialStatus = needsSetup ? "Preparing first-time setup..." : "Starting local servers...";

                SetupForm form = new SetupForm(heading, initialStatus, appIcon, delegate
                {
                    _cancelRequested = true;
                    Process setupProc = _activeSetupProcess;
                    if (setupProc != null)
                    {
                        try { if (!setupProc.HasExited) setupProc.Kill(); } catch { }
                    }
                    childJob.TerminateAll();
                });
                _setupForm = form;

                form.Shown += delegate
                {
                    Thread worker = new Thread(delegate()
                    {
                        string activeStage = "startup";
                        string relevantLog = _launcherLogPath;
                        try
                        {
                            // Step 1: Prepare user data folder and .env
                            form.SetProgressSafe(5, "Preparing settings...", null);
                            string envFile = Path.Combine(dataDir, ".env");
                            string envTemplate = Path.Combine(appDir, ".env.example");
                            LauncherLogic.EnsureUserEnvFile(envFile, envTemplate);

                            // Step 2: First-launch Python environment setup via bundled uv.exe
                            if (needsSetup)
                            {
                                activeStage = "setup";
                                relevantLog = Path.Combine(logsDir, "setup.log");
                                RunFirstLaunchSetup(installDir, appDir, relevantLog, childJob, form);
                                if (_cancelRequested)
                                {
                                    userCancelled = true;
                                    form.CloseSafe();
                                    return;
                                }
                            }
                            else
                            {
                                form.SetProgressSafe(40, "Checking local ports...", null);
                            }

                            // Step 3: Pick free local ports
                            activeStage = "ports";
                            int webPort = LauncherLogic.PickAvailablePort(options.WebPort, -1, options.StrictPorts);
                            int apiPort = LauncherLogic.PickAvailablePort(options.ApiPort, webPort, options.StrictPorts);
                            string apiOrigin = string.Format(CultureInfo.InvariantCulture, "http://127.0.0.1:{0}", apiPort);
                            string webUrl = string.Format(CultureInfo.InvariantCulture, "http://127.0.0.1:{0}", webPort);
                            _activeWebUrl = webUrl;
                            Log("Selected ports web=" + webPort + " api=" + apiPort);

                            // Step 4: Start backend server (no console window)
                            activeStage = "backend";
                            relevantLog = Path.Combine(logsDir, "backend.log");
                            form.SetProgressSafe(needsSetup ? 88 : 55, "Starting AutoClipper backend...", "Starting AutoClipper...");
                            backendLog = OpenLogWriter(relevantLog);
                            backendProc = StartBackendProcess(installDir, appDir, dataDir, options, webPort, apiPort, backendLog);
                            childJob.Assign(backendProc);

                            // Step 5: Start prebuilt Next.js standalone web server (no console window)
                            activeStage = "web";
                            string webLogPath = Path.Combine(logsDir, "web.log");
                            form.SetProgressSafe(needsSetup ? 91 : 70, "Starting AutoClipper interface...", null);
                            webLog = OpenLogWriter(webLogPath);
                            webProc = StartWebProcess(installDir, appDir, webPort, apiOrigin, webLog);
                            childJob.Assign(webProc);

                            // Step 6: Wait for both servers to become healthy
                            form.SetProgressSafe(needsSetup ? 94 : 82, "Waiting for AutoClipper to respond...", null);
                            WaitForServersReady(
                                apiOrigin + "/api/v1/health",
                                webUrl,
                                backendProc,
                                webProc,
                                relevantLog,
                                webLogPath,
                                form,
                                needsSetup ? 94 : 82);

                            if (_cancelRequested)
                            {
                                userCancelled = true;
                                form.CloseSafe();
                                return;
                            }

                            // Step 7: Open the app in its own Edge/Chrome app window (or default browser fallback)
                            activeStage = "browser";
                            relevantLog = _launcherLogPath;
                            form.SetProgressSafe(99, "Opening AutoClipper...", null);

                            if (!options.NoBrowser)
                            {
                                string profileDir = Path.Combine(dataDir, "edge-profile");
                                Directory.CreateDirectory(profileDir);
                                browserLaunch = LauncherLogic.BuildBrowserLaunch(webUrl, profileDir, options.BrowserPath);
                                Log("Launching browser appMode=" + browserLaunch.IsAppMode + " exe=" + browserLaunch.ExecutablePath);

                                if (browserLaunch.IsAppMode)
                                {
                                    ProcessStartInfo bsi = new ProcessStartInfo();
                                    bsi.FileName = browserLaunch.ExecutablePath;
                                    bsi.Arguments = browserLaunch.Arguments;
                                    bsi.UseShellExecute = false;
                                    bsi.CreateNoWindow = true;
                                    _browserProcess = Process.Start(bsi);
                                    WaitForBrowserWindow(_browserProcess, 15000);
                                }
                                else
                                {
                                    Process.Start(new ProcessStartInfo(webUrl) { UseShellExecute = true });
                                }
                            }

                            startupSucceeded = true;
                            form.SetProgressSafe(100, "Ready.", null);
                            form.CloseSafe();
                        }
                        catch (OperationCanceledException)
                        {
                            userCancelled = true;
                            form.CloseSafe();
                        }
                        catch (Exception ex)
                        {
                            if (_cancelRequested)
                            {
                                userCancelled = true;
                                form.CloseSafe();
                                return;
                            }
                            Log("Startup failed in stage=" + activeStage + ": " + ex.ToString());
                            string friendly = LauncherLogic.TranslateFriendlyError(activeStage, ex.Message, relevantLog);
                            form.ShowErrorSafe("Couldn't start AutoClipper", friendly, relevantLog);
                        }
                    });
                    worker.IsBackground = true;
                    worker.Start();
                };

                Application.Run(form);
                _setupForm = null;

                if (!startupSucceeded || userCancelled)
                {
                    ShutdownAll(childJob, backendProc, webProc, backendLog, webLog);
                    return userCancelled ? 0 : 1;
                }

                // Keep servers running until the app window closes (or fallback window closes).
                int exitCode = 0;
                try
                {
                    if (options.NoBrowser)
                    {
                        WaitWhileServersHealthy(backendProc, webProc);
                    }
                    else if (browserLaunch != null && browserLaunch.IsAppMode && _browserProcess != null)
                    {
                        exitCode = MonitorAppWindow(_browserProcess, backendProc, webProc, logsDir, appIcon);
                    }
                    else
                    {
                        FallbackControlForm fallback = new FallbackControlForm(_activeWebUrl, appIcon);
                        _fallbackForm = fallback;
                        Application.Run(fallback);
                        _fallbackForm = null;
                    }
                }
                finally
                {
                    ShutdownAll(childJob, backendProc, webProc, backendLog, webLog);
                }
                return exitCode;
            }
        }

        private static void RunFirstLaunchSetup(
            string installDir,
            string appDir,
            string setupLogPath,
            NativeMethods.ChildProcessJob childJob,
            SetupForm form)
        {
            string uvExe = Path.Combine(installDir, "runtime", "uv", "uv.exe");
            if (!File.Exists(uvExe))
            {
                throw new FileNotFoundException("Bundled uv.exe was not found at " + uvExe);
            }

            string pythonDir = Path.Combine(installDir, "runtime", "python");
            string uvCacheDir = Path.Combine(installDir, "runtime", "uv-cache");
            string venvDir = Path.Combine(installDir, ".venv");
            Directory.CreateDirectory(pythonDir);
            Directory.CreateDirectory(uvCacheDir);

            int currentPercent = 8;
            form.SetProgressSafe(currentPercent, "Installing Python 3.12...", "Setting up AutoClipper...");

            using (StreamWriter setupLog = OpenLogWriter(setupLogPath))
            {
                setupLog.WriteLine("=== AutoClipper first-launch setup (" + DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + ") ===");
                setupLog.Flush();

                Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                env["UV_PYTHON_INSTALL_DIR"] = pythonDir;
                env["UV_PROJECT_ENVIRONMENT"] = venvDir;
                env["UV_CACHE_DIR"] = uvCacheDir;
                env["UV_PYTHON_PREFERENCE"] = "only-managed";
                env["UV_PYTHON_DOWNLOADS"] = "automatic";
                env["UV_NO_CONFIG"] = "1";
                env["NO_COLOR"] = "1";
                env["CLICOLOR"] = "0";

                // Step 2a: Ensure CPython 3.12 is installed inside installDir\runtime\python
                string pyError;
                int pyExit = RunUvStep(
                    uvExe,
                    "python install 3.12",
                    appDir,
                    env,
                    new string[] { pythonDir },
                    setupLog,
                    childJob,
                    form,
                    ref currentPercent,
                    22,
                    "Downloading Python 3.12...",
                    out pyError);
                if (_cancelRequested)
                {
                    throw new OperationCanceledException();
                }
                if (pyExit != 0)
                {
                    throw new InvalidOperationException("uv python install failed: " + pyError);
                }

                // Step 2b: Sync locked dependencies with captions extra; fall back without captions if needed.
                currentPercent = Math.Max(currentPercent, 24);
                form.SetProgressSafe(currentPercent, "Downloading and installing Python packages...", null);

                string syncError;
                int syncExit = RunUvStep(
                    uvExe,
                    "sync --locked --no-dev --extra captions",
                    appDir,
                    env,
                    new string[] { uvCacheDir, venvDir },
                    setupLog,
                    childJob,
                    form,
                    ref currentPercent,
                    84,
                    "Downloading Python packages...",
                    out syncError);
                if (_cancelRequested)
                {
                    throw new OperationCanceledException();
                }
                if (syncExit != 0)
                {
                    Log("uv sync --extra captions failed (exit " + syncExit + "); retrying without captions extra.");
                    setupLog.WriteLine("=== Retrying uv sync without captions extra ===");
                    setupLog.Flush();
                    form.SetProgressSafe(Math.Max(currentPercent, 35), "Retrying setup without optional captions...", null);

                    syncExit = RunUvStep(
                        uvExe,
                        "sync --locked --no-dev",
                        appDir,
                        env,
                        new string[] { uvCacheDir, venvDir },
                        setupLog,
                        childJob,
                        form,
                        ref currentPercent,
                        84,
                        "Installing core Python packages...",
                        out syncError);
                    if (_cancelRequested)
                    {
                        throw new OperationCanceledException();
                    }
                    if (syncExit != 0)
                    {
                        throw new InvalidOperationException("uv sync failed: " + syncError);
                    }
                }

                string cliExe = Path.Combine(venvDir, "Scripts", "autoclipper.exe");
                if (!File.Exists(cliExe))
                {
                    throw new FileNotFoundException("Expected autoclipper.exe was not created in " + cliExe);
                }

                string stamp = LauncherLogic.ComputeEnvironmentStamp(appDir, LauncherVersion);
                File.WriteAllText(Path.Combine(venvDir, ".autoclipper-stamp"), stamp + "\n", new UTF8Encoding(false));
                form.SetProgressSafe(86, "Python environment ready.", null);
            }
        }

        private static int RunUvStep(
            string uvExe,
            string arguments,
            string workingDir,
            Dictionary<string, string> extraEnv,
            string[] watchDirs,
            StreamWriter setupLog,
            NativeMethods.ChildProcessJob childJob,
            SetupForm form,
            ref int currentPercent,
            int maxStepPercent,
            string baseStatus,
            out string errorTail)
        {
            List<string> tail = new List<string>();
            object stateLock = new object();
            int localPercent = currentPercent;
            long baselineBytes = MeasureDirectoryBytes(watchDirs);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = uvExe;
            psi.Arguments = arguments;
            psi.WorkingDirectory = workingDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            foreach (KeyValuePair<string, string> kv in extraEnv)
            {
                psi.EnvironmentVariables[kv.Key] = kv.Value;
            }

            setupLog.WriteLine("> " + uvExe + " " + arguments);
            setupLog.Flush();

            using (Process proc = new Process())
            {
                proc.StartInfo = psi;
                DataReceivedEventHandler onLine = delegate(object sender, DataReceivedEventArgs e)
                {
                    if (e.Data == null)
                    {
                        return;
                    }
                    lock (stateLock)
                    {
                        setupLog.WriteLine(e.Data);
                        setupLog.Flush();
                        if (e.Data.Trim().Length > 0)
                        {
                            tail.Add(e.Data.Trim());
                            if (tail.Count > 15)
                            {
                                tail.RemoveAt(0);
                            }
                        }
                        SetupProgressUpdate update = LauncherLogic.ParseUvOutputLine(e.Data, localPercent);
                        if (update != null)
                        {
                            localPercent = Math.Min(maxStepPercent, Math.Max(localPercent, update.Percent));
                            form.SetProgressSafe(localPercent, update.StatusText, null);
                        }
                    }
                };
                proc.OutputDataReceived += onLine;
                proc.ErrorDataReceived += onLine;

                proc.Start();
                _activeSetupProcess = proc;
                childJob.Assign(proc);
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                try
                {
                    while (!proc.WaitForExit(750))
                    {
                        if (_cancelRequested)
                        {
                            try { proc.Kill(); } catch { }
                            break;
                        }
                        long grownBytes = Math.Max(0, MeasureDirectoryBytes(watchDirs) - baselineBytes);
                        if (grownBytes > 2 * 1024 * 1024)
                        {
                            double mb = grownBytes / (1024.0 * 1024.0);
                            lock (stateLock)
                            {
                                // Smoothly nudge progress based on real bytes downloaded/extracted while uv works.
                                int byteBump = (int)Math.Min(maxStepPercent - 2, localPercent + 1);
                                if (mb >= 10 && localPercent < maxStepPercent - 2)
                                {
                                    localPercent = Math.Max(localPercent, Math.Min(maxStepPercent - 2, (int)(24 + Math.Min(56, mb / 6.0))));
                                }
                                else if (byteBump > localPercent)
                                {
                                    localPercent = byteBump;
                                }
                                form.SetProgressSafe(
                                    localPercent,
                                    string.Format(CultureInfo.InvariantCulture, "{0} ({1:0} MB)", baseStatus, mb),
                                    null);
                            }
                        }
                    }
                    proc.WaitForExit();
                }
                finally
                {
                    _activeSetupProcess = null;
                }

                lock (stateLock)
                {
                    currentPercent = localPercent;
                    errorTail = string.Join(" | ", tail.ToArray());
                }
                return proc.ExitCode;
            }
        }

        private static long MeasureDirectoryBytes(string[] dirs)
        {
            long total = 0;
            for (int i = 0; i < dirs.Length; i++)
            {
                total += SumDirBytes(dirs[i], 0);
            }
            return total;
        }

        private static long SumDirBytes(string path, int depth)
        {
            if (depth > 4 || string.IsNullOrEmpty(path) || !Directory.Exists(path))
            {
                return 0;
            }
            long total = 0;
            try
            {
                string[] files = Directory.GetFiles(path);
                for (int i = 0; i < files.Length; i++)
                {
                    try { total += new FileInfo(files[i]).Length; } catch { }
                }
                string[] subdirs = Directory.GetDirectories(path);
                for (int i = 0; i < subdirs.Length; i++)
                {
                    total += SumDirBytes(subdirs[i], depth + 1);
                }
            }
            catch
            {
                // Ignore transient files being renamed by uv.
            }
            return total;
        }

        private static Process StartBackendProcess(
            string installDir,
            string appDir,
            string dataDir,
            LaunchOptions options,
            int webPort,
            int apiPort,
            StreamWriter logWriter)
        {
            string cliExe = Path.Combine(installDir, ".venv", "Scripts", "autoclipper.exe");
            if (!File.Exists(cliExe))
            {
                throw new FileNotFoundException("AutoClipper backend executable not found at " + cliExe);
            }

            string configsDir = Path.Combine(appDir, "configs");
            string jobsMode = options.Mock ? "mock" : "pipeline";
            string args = string.Format(
                CultureInfo.InvariantCulture,
                "serve --host 127.0.0.1 --port {0} --jobs {1} --lexicon {2} --ranking-rules {3} --channels {4}",
                apiPort,
                jobsMode,
                LauncherLogic.QuoteArg(Path.Combine(configsDir, "lexicon.yaml")),
                LauncherLogic.QuoteArg(Path.Combine(configsDir, "ranking.yaml")),
                LauncherLogic.QuoteArg(Path.Combine(configsDir, "channels.yaml")));

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = cliExe;
            psi.Arguments = args;
            psi.WorkingDirectory = dataDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.EnvironmentVariables["AUTOCLIPPER_CORS_ORIGINS"] = string.Format(
                CultureInfo.InvariantCulture,
                "http://127.0.0.1:{0},http://localhost:{0}",
                webPort);
            psi.EnvironmentVariables["PYTHONUTF8"] = "1";
            psi.EnvironmentVariables["PYTHONUNBUFFERED"] = "1";

            // Isolate managed tools inside custom --data-dir test runs while respecting user .env in normal installs.
            if (options.CustomDataDir
                && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AUTOCLIPPER_TOOLS_DIR"))
                && string.IsNullOrEmpty(LauncherLogic.GetEnvValue(Path.Combine(dataDir, ".env"), "AUTOCLIPPER_TOOLS_DIR")))
            {
                psi.EnvironmentVariables["AUTOCLIPPER_TOOLS_DIR"] = Path.Combine(dataDir, "tools");
            }

            return StartLoggedProcess(psi, logWriter);
        }

        private static Process StartWebProcess(
            string installDir,
            string appDir,
            int webPort,
            string apiOrigin,
            StreamWriter logWriter)
        {
            string nodeExe = Path.Combine(installDir, "runtime", "node", "node.exe");
            string webDir = Path.Combine(appDir, "web");
            string serverJs = Path.Combine(webDir, "server.js");
            if (!File.Exists(nodeExe))
            {
                throw new FileNotFoundException("Bundled Node.js runtime not found at " + nodeExe);
            }
            if (!File.Exists(serverJs))
            {
                throw new FileNotFoundException("Prebuilt web server not found at " + serverJs);
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "server.js";
            psi.WorkingDirectory = webDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.EnvironmentVariables["HOSTNAME"] = "127.0.0.1";
            psi.EnvironmentVariables["PORT"] = webPort.ToString(CultureInfo.InvariantCulture);
            psi.EnvironmentVariables["NODE_ENV"] = "production";
            psi.EnvironmentVariables["NEXT_TELEMETRY_DISABLED"] = "1";
            psi.EnvironmentVariables["AUTOCLIPPER_RUNTIME_API_ORIGIN"] = apiOrigin;
            psi.EnvironmentVariables["AUTOCLIPPER_RUNTIME_API_MODE"] = "http";

            return StartLoggedProcess(psi, logWriter);
        }

        private static Process StartLoggedProcess(ProcessStartInfo psi, StreamWriter logWriter)
        {
            object writeLock = new object();
            Process proc = new Process();
            proc.StartInfo = psi;
            DataReceivedEventHandler handler = delegate(object sender, DataReceivedEventArgs e)
            {
                if (e.Data == null)
                {
                    return;
                }
                lock (writeLock)
                {
                    try
                    {
                        logWriter.WriteLine(e.Data);
                        logWriter.Flush();
                    }
                    catch
                    {
                        // Ignore log write errors during shutdown.
                    }
                }
            };
            proc.OutputDataReceived += handler;
            proc.ErrorDataReceived += handler;
            proc.Start();
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            return proc;
        }

        private static void WaitForServersReady(
            string apiHealthUrl,
            string webUrl,
            Process backendProc,
            Process webProc,
            string backendLogPath,
            string webLogPath,
            SetupForm form,
            int basePercent)
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(90);
            bool apiReady = false;
            bool webReady = false;

            while (DateTime.UtcNow < deadline)
            {
                if (_cancelRequested)
                {
                    throw new OperationCanceledException();
                }
                if (backendProc.HasExited)
                {
                    throw new InvalidOperationException(
                        "Backend exited with code " + backendProc.ExitCode + ". See " + backendLogPath);
                }
                if (webProc.HasExited)
                {
                    throw new InvalidOperationException(
                        "Web server exited with code " + webProc.ExitCode + ". See " + webLogPath);
                }

                if (!apiReady && ProbeHttpOk(apiHealthUrl, 2000))
                {
                    apiReady = true;
                    form.SetProgressSafe(Math.Max(basePercent + 2, 96), "Backend ready, warming interface...", null);
                }
                if (!webReady && ProbeHttpOk(webUrl, 4000))
                {
                    webReady = true;
                }
                if (apiReady && webReady)
                {
                    return;
                }
                Thread.Sleep(250);
            }
            throw new TimeoutException("AutoClipper servers did not respond within 90 seconds.");
        }

        private static bool ProbeHttpOk(string url, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 400;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void WaitForBrowserWindow(Process browserProc, int timeoutMs)
        {
            if (browserProc == null)
            {
                return;
            }
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                if (browserProc.HasExited)
                {
                    return;
                }
                IntPtr hwnd = NativeMethods.FindVisibleWindowForProcess(browserProc.Id);
                if (hwnd != IntPtr.Zero)
                {
                    _browserHwnd = hwnd;
                    return;
                }
                Thread.Sleep(150);
            }
        }

        private static int MonitorAppWindow(
            Process browserProc,
            Process backendProc,
            Process webProc,
            string logsDir,
            Icon appIcon)
        {
            bool sawWindow = _browserHwnd != IntPtr.Zero;
            int noWindowTicks = 0;

            while (true)
            {
                if (browserProc.HasExited)
                {
                    Log("App window process exited; stopping servers.");
                    return 0;
                }

                IntPtr hwnd = NativeMethods.FindVisibleWindowForProcess(browserProc.Id);
                if (hwnd != IntPtr.Zero)
                {
                    _browserHwnd = hwnd;
                    sawWindow = true;
                    noWindowTicks = 0;
                }
                else if (sawWindow)
                {
                    noWindowTicks++;
                    if (noWindowTicks >= 5)
                    {
                        Log("App window closed (no visible windows remain); stopping servers.");
                        try { if (!browserProc.HasExited) browserProc.Kill(); } catch { }
                        return 0;
                    }
                }

                if (backendProc.HasExited)
                {
                    string logPath = Path.Combine(logsDir, "backend.log");
                    Log("Backend server exited unexpectedly with code " + backendProc.ExitCode);
                    ShowRuntimeError(
                        "AutoClipper stopped unexpectedly",
                        LauncherLogic.TranslateFriendlyError("backend", "Backend exited", logPath),
                        logPath,
                        appIcon);
                    return 1;
                }
                if (webProc.HasExited)
                {
                    string logPath = Path.Combine(logsDir, "web.log");
                    Log("Web server exited unexpectedly with code " + webProc.ExitCode);
                    ShowRuntimeError(
                        "AutoClipper stopped unexpectedly",
                        LauncherLogic.TranslateFriendlyError("web", "Web server exited", logPath),
                        logPath,
                        appIcon);
                    return 1;
                }

                Thread.Sleep(250);
            }
        }

        private static void WaitWhileServersHealthy(Process backendProc, Process webProc)
        {
            while (!backendProc.HasExited && !webProc.HasExited)
            {
                Thread.Sleep(250);
            }
        }

        private static void ShowRuntimeError(string heading, string message, string logPath, Icon appIcon)
        {
            SetupForm err = new SetupForm(heading, string.Empty, appIcon, null);
            err.ShowErrorSafe(heading, message, logPath);
            Application.Run(err);
        }

        private static void ShutdownAll(
            NativeMethods.ChildProcessJob childJob,
            Process backendProc,
            Process webProc,
            StreamWriter backendLog,
            StreamWriter webLog)
        {
            _shuttingDown = true;
            Log("Shutting down AutoClipper servers.");
            try { childJob.TerminateAll(); } catch { }
            KillSafe(backendProc);
            KillSafe(webProc);
            DisposeSafe(backendProc);
            DisposeSafe(webProc);
            DisposeSafe(backendLog);
            DisposeSafe(webLog);
        }

        private static void KillSafe(Process proc)
        {
            if (proc == null)
            {
                return;
            }
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill();
                    proc.WaitForExit(3000);
                }
            }
            catch
            {
                // Already exited.
            }
        }

        private static void DisposeSafe(IDisposable item)
        {
            if (item != null)
            {
                try { item.Dispose(); } catch { }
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
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }
            FileStream fs = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
            return new StreamWriter(fs, new UTF8Encoding(false));
        }

        private static void Log(string message)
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
