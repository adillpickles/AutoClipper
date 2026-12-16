using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Management;
using System.Text;
using System.Threading;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// The browser process that shows AutoClipper in app mode, and the specific app window it
    /// opened. The launcher saves the browser's PID, start time, executable path and Windows
    /// session in a user-private state folder, verifies both the live process's effective
    /// <c>--user-data-dir</c> and its open-handle identity before terminating anything, and ties
    /// shutdown strictly to the tracked app HWND.
    /// </summary>
    internal sealed class BrowserSession
    {
        private readonly ChildProcess _process;
        private readonly string _exePath;
        private readonly BrowserProcessRecord _record;
        private IntPtr _hwnd;

        private BrowserSession(
            ChildProcess process,
            string exePath,
            BrowserProcessRecord record,
            IntPtr hwnd)
        {
            _process = process;
            _exePath = exePath;
            _record = record;
            _hwnd = hwnd;
        }

        public ChildProcess Process { get { return _process; } }

        public string ExePath { get { return _exePath; } }

        private static bool IsChromiumBinary(string exePath)
        {
            string name = Path.GetFileName(exePath ?? string.Empty);
            return string.Equals(name, "msedge.exe", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "chrome.exe", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Try each browser in turn until one opens an app window within <paramref name="windowTimeoutMs"/>.
        /// Returns null when none does.
        /// </summary>
        public static BrowserSession Open(
            IList<string> browsers,
            Func<string> writeHandoff,
            string profileDir,
            string statePath,
            int windowTimeoutMs,
            Func<bool> cancelled,
            Action<string> log)
        {
            foreach (string exe in browsers)
            {
                if (cancelled())
                {
                    return null;
                }
                EndStaleProfileBrowsers(profileDir, statePath, browsers, log);
                string handoffUrl = new Uri(writeHandoff()).AbsoluteUri;
                string arguments = LauncherLogic.BuildAppModeArguments(handoffUrl, profileDir);
                bool requireChromium = IsChromiumBinary(exe);
                ChildProcess proc;
                try
                {
                    proc = ChildProcess.Start("browser", exe, arguments, null, null, null, null);
                }
                catch (Exception ex)
                {
                    log("Browser " + exe + " failed to start: " + ex.Message);
                    continue;
                }

                BrowserProcessRecord record = CaptureAndSaveRecord(proc, exe, profileDir, statePath, log);
                log("Started browser pid=" + proc.Id + " exe=" + (record != null ? record.ExePath : exe));

                DateTime deadline = DateTime.UtcNow.AddMilliseconds(windowTimeoutMs);
                IntPtr hwnd = IntPtr.Zero;
                while (DateTime.UtcNow < deadline && !cancelled())
                {
                    hwnd = NativeMethods.FindAppWindowForProcess(proc.Id, requireChromium);
                    if (hwnd != IntPtr.Zero)
                    {
                        break;
                    }
                    if (proc.HasExited)
                    {
                        break;
                    }
                    Thread.Sleep(150);
                }

                if (hwnd != IntPtr.Zero)
                {
                    log("App window ready hwnd=" + hwnd.ToInt64() + " pid=" + proc.Id);
                    return new BrowserSession(proc, record != null ? record.ExePath : exe, record, hwnd);
                }
                if (proc.HasExited)
                {
                    log("Browser " + exe + " exited with code " + proc.ExitCode + " before opening a window; trying the next one.");
                }
                else
                {
                    log("Browser " + exe + " opened no window within " + (windowTimeoutMs / 1000) + "s; trying the next one.");
                }
                TerminateAndClear(proc, record, profileDir, statePath, browsers, log);
            }
            return null;
        }

        /// <summary>
        /// The tracked app window, following it through minimize, restore and hide. Zero once
        /// that tracked window is destroyed or the browser process exits (a secondary browser
        /// window opened in the same profile cannot keep the servers alive).
        /// </summary>
        public IntPtr CurrentWindow()
        {
            if (_process.HasExited)
            {
                _hwnd = IntPtr.Zero;
                return IntPtr.Zero;
            }
            IntPtr hwnd = _hwnd;
            if (hwnd != IntPtr.Zero && NativeMethods.IsWindow(hwnd))
            {
                return hwnd;
            }
            _hwnd = IntPtr.Zero;
            return IntPtr.Zero;
        }

        public void Close(string profileDir, string statePath, Action<string> log)
        {
            TerminateAndClear(_process, _record, profileDir, statePath, new string[] { _exePath }, log);
        }

        private static BrowserProcessRecord CaptureAndSaveRecord(
            ChildProcess proc,
            string fallbackExe,
            string profileDir,
            string statePath,
            Action<string> log)
        {
            long startTicks;
            string actualExe;
            int sessionId;
            if (!proc.TryGetIdentity(out startTicks, out actualExe, out sessionId))
            {
                return null;
            }
            BrowserProcessRecord record = new BrowserProcessRecord();
            record.Pid = proc.Id;
            record.StartTicks = startTicks;
            record.ExePath = string.IsNullOrEmpty(actualExe) ? fallbackExe : actualExe;
            record.SessionId = sessionId;
            record.ProfileDir = LauncherLogic.NormalizePathSafe(profileDir);
            if (!string.IsNullOrEmpty(statePath))
            {
                try
                {
                    string stateDir = Path.GetDirectoryName(Path.GetFullPath(statePath));
                    if (!string.IsNullOrEmpty(stateDir))
                    {
                        LauncherLogic.EnsureProtectedDirectory(stateDir);
                    }
                    LauncherLogic.WriteProtectedFileAtomic(statePath, LauncherLogic.FormatBrowserRecord(record));
                }
                catch (Exception ex)
                {
                    log("Couldn't write browser state record: " + ex.Message);
                }
            }
            return record;
        }

        private static void TerminateAndClear(
            ChildProcess proc,
            BrowserProcessRecord record,
            string profileDir,
            string statePath,
            IList<string> allowedBrowsers,
            Action<string> log)
        {
            try
            {
                if (record != null)
                {
                    NativeMethods.TryTerminateVerifiedProcess(
                        record.Pid,
                        record.StartTicks,
                        0,
                        record.ExePath,
                        record.SessionId,
                        5000,
                        log);
                }
                else
                {
                    proc.Kill();
                }
                proc.Dispose();
            }
            catch
            {
                // Already gone.
            }
            EndStaleProfileBrowsers(profileDir, statePath, allowedBrowsers, log);
            DeleteStateFile(statePath);
        }

        private static void DeleteStateFile(string statePath)
        {
            if (!string.IsNullOrEmpty(statePath) && File.Exists(statePath))
            {
                try { File.Delete(statePath); } catch { }
            }
        }

        private sealed class CandidateProcess
        {
            public int Pid;
            public string ExePath;
            public long CreationFileTimeUtc;
            public bool IsHelper;
        }

        /// <summary>
        /// Query the live command line of a single process in <paramref name="sessionId"/>.
        /// Returns null when the process is gone or its command line cannot be read.
        /// </summary>
        private static string TryReadProcessCommandLine(int pid, int sessionId)
        {
            try
            {
                string query = string.Format(
                    CultureInfo.InvariantCulture,
                    "SELECT CommandLine FROM Win32_Process WHERE ProcessId = {0} AND SessionId = {1}",
                    pid,
                    sessionId);
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(query))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementBaseObject item in results)
                    {
                        using (item)
                        {
                            return item["CommandLine"] as string;
                        }
                    }
                }
            }
            catch
            {
                // Treat unreadable command lines as unverified.
            }
            return null;
        }

        /// <summary>
        /// End stale browser processes left on AutoClipper's profile:
        /// 1. If a saved state record exists, verify its executable is in <paramref name="allowedBrowsers"/>,
        ///    confirm the live process's effective <c>--user-data-dir</c> matches <paramref name="profileDir"/>,
        ///    and terminate only after exact open-handle identity verification.
        /// 2. Scan <c>Win32_Process</c> in the current Windows session for remaining processes of
        ///    <paramref name="allowedBrowsers"/> whose effective <c>--user-data-dir</c> matches
        ///    <paramref name="profileDir"/>, converting WMI's offset-qualified timestamp to UTC
        ///    before verifying against the open kernel handle.
        /// </summary>
        public static void EndStaleProfileBrowsers(
            string profileDir,
            string statePath,
            IList<string> allowedBrowsers,
            Action<string> log)
        {
            int currentSession = System.Diagnostics.Process.GetCurrentProcess().SessionId;
            string normProfile = LauncherLogic.NormalizePathSafe(profileDir);
            HashSet<string> allowedExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (allowedBrowsers != null)
            {
                foreach (string b in allowedBrowsers)
                {
                    if (!string.IsNullOrEmpty(b))
                    {
                        allowedExes.Add(LauncherLogic.NormalizePathSafe(b));
                    }
                }
            }
            if (allowedExes.Count == 0)
            {
                return;
            }

            // 1. Terminate the previously recorded browser root first, ONLY if its exe is an allowed
            // browser, its live command line's effective profile matches profileDir, and its open
            // handle matches the exact recorded start time, executable, and session.
            if (!string.IsNullOrEmpty(statePath) && File.Exists(statePath))
            {
                try
                {
                    BrowserProcessRecord rec = LauncherLogic.ParseBrowserRecord(
                        File.ReadAllText(statePath, Encoding.UTF8));
                    if (rec != null
                        && rec.SessionId == currentSession
                        && string.Equals(LauncherLogic.NormalizePathSafe(rec.ProfileDir), normProfile, StringComparison.OrdinalIgnoreCase)
                        && allowedExes.Contains(LauncherLogic.NormalizePathSafe(rec.ExePath)))
                    {
                        string liveCmd = TryReadProcessCommandLine(rec.Pid, currentSession);
                        if (LauncherLogic.CommandLineUsesProfile(liveCmd, profileDir))
                        {
                            NativeMethods.TryTerminateVerifiedProcess(
                                rec.Pid,
                                rec.StartTicks,
                                0,
                                rec.ExePath,
                                rec.SessionId,
                                5000,
                                log);
                        }
                        else if (log != null)
                        {
                            log("Skipping recorded pid=" + rec.Pid + ": live effective profile does not match.");
                        }
                    }
                }
                catch (Exception ex)
                {
                    if (log != null) log("Couldn't read prior browser state record: " + ex.Message);
                }
            }

            // 2. Clean up any remaining browser/helper processes of those exact executables in this
            // session whose effective --user-data-dir matches AutoClipper's profile folder.
            List<CandidateProcess> mainProcs = new List<CandidateProcess>();
            List<CandidateProcess> helperProcs = new List<CandidateProcess>();
            int selfPid = System.Diagnostics.Process.GetCurrentProcess().Id;
            try
            {
                string query = string.Format(
                    CultureInfo.InvariantCulture,
                    "SELECT ProcessId, SessionId, ExecutablePath, CreationDate, CommandLine FROM Win32_Process WHERE SessionId = {0}",
                    currentSession);
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(query))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementBaseObject item in results)
                    {
                        using (item)
                        {
                            try
                            {
                                string exePath = item["ExecutablePath"] as string;
                                if (string.IsNullOrEmpty(exePath))
                                {
                                    continue;
                                }
                                string normExe = LauncherLogic.NormalizePathSafe(exePath);
                                if (!allowedExes.Contains(normExe))
                                {
                                    continue;
                                }
                                string commandLine = item["CommandLine"] as string;
                                if (!LauncherLogic.CommandLineUsesProfile(commandLine, profileDir))
                                {
                                    continue;
                                }
                                int pid = Convert.ToInt32(item["ProcessId"], CultureInfo.InvariantCulture);
                                if (pid == selfPid || pid <= 0)
                                {
                                    continue;
                                }
                                string creationRaw = item["CreationDate"] as string;
                                long creationTicks;
                                if (!LauncherLogic.TryParseWmiCreationDateToFileTimeUtc(creationRaw, out creationTicks))
                                {
                                    continue;
                                }
                                CandidateProcess proc = new CandidateProcess();
                                proc.Pid = pid;
                                proc.ExePath = exePath;
                                proc.CreationFileTimeUtc = creationTicks;
                                proc.IsHelper = LauncherLogic.CommandLineIsBrowserHelper(commandLine);
                                if (proc.IsHelper)
                                {
                                    helperProcs.Add(proc);
                                }
                                else
                                {
                                    mainProcs.Add(proc);
                                }
                            }
                            catch
                            {
                                // Skip any single process whose metadata or arguments are malformed
                                // so valid stale browser processes in the same scan are still found.
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                if (log != null) log("Couldn't list browser processes: " + ex.Message);
                return;
            }

            List<CandidateProcess> ordered = new List<CandidateProcess>(mainProcs.Count + helperProcs.Count);
            ordered.AddRange(mainProcs);
            ordered.AddRange(helperProcs);

            foreach (CandidateProcess target in ordered)
            {
                NativeMethods.TryTerminateVerifiedProcess(
                    target.Pid,
                    target.CreationFileTimeUtc,
                    TimeSpan.TicksPerSecond * 2,
                    target.ExePath,
                    currentSession,
                    5000,
                    log);
            }
        }
    }
}
