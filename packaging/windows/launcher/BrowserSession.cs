using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Management;
using System.Threading;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// The browser process that shows AutoClipper in app mode, and the window it opened. The
    /// launcher owns the browser profile folder, so any browser still running on it (left behind
    /// by a crash) is ended first: the browser started here is then always a fresh process that
    /// opens its own window instead of handing the URL to an old one and exiting.
    /// </summary>
    internal sealed class BrowserSession
    {
        private readonly ChildProcess _process;
        private readonly string _exePath;
        private readonly bool _requireChromiumClass;
        private IntPtr _hwnd;

        private BrowserSession(ChildProcess process, string exePath, bool requireChromiumClass, IntPtr hwnd)
        {
            _process = process;
            _exePath = exePath;
            _requireChromiumClass = requireChromiumClass;
            _hwnd = hwnd;
        }

        public ChildProcess Process { get { return _process; } }

        public string ExePath { get { return _exePath; } }

        private static bool IsChromiumBinary(string exePath)
        {
            string name = System.IO.Path.GetFileName(exePath ?? string.Empty);
            return string.Equals(name, "msedge.exe", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "chrome.exe", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>
        /// Try each browser in turn until one opens an app window within <paramref name="windowTimeoutMs"/>.
        /// Returns null when none does.
        /// </summary>
        public static BrowserSession Open(
            IList<string> browsers,
            string webUrl,
            string profileDir,
            int windowTimeoutMs,
            Func<bool> cancelled,
            Action<string> log)
        {
            string arguments = LauncherLogic.BuildAppModeArguments(webUrl, profileDir);
            foreach (string exe in browsers)
            {
                if (cancelled())
                {
                    return null;
                }
                EndProfileProcesses(profileDir, log);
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
                log("Started browser pid=" + proc.Id + " exe=" + exe);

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
                    return new BrowserSession(proc, exe, requireChromium, hwnd);
                }
                if (proc.HasExited)
                {
                    log("Browser " + exe + " exited with code " + proc.ExitCode + " before opening a window; trying the next one.");
                }
                else
                {
                    log("Browser " + exe + " opened no window within " + (windowTimeoutMs / 1000) + "s; trying the next one.");
                }
                proc.Kill();
                proc.Dispose();
                EndProfileProcesses(profileDir, log);
            }
            return null;
        }

        /// <summary>
        /// The app window, following it through minimize, restore and hide. Zero once the browser
        /// has exited or destroyed its app window (the user closed it).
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
            // The tracked window is gone; the same browser may still show another app window.
            _hwnd = NativeMethods.FindAppWindowForProcess(_process.Id, _requireChromiumClass);
            return _hwnd;
        }

        public void Close(string profileDir, Action<string> log)
        {
            try
            {
                _process.Kill();
                _process.Dispose();
            }
            catch
            {
                // Already gone.
            }
            EndProfileProcesses(profileDir, log);
        }

        /// <summary>End every process whose command line uses AutoClipper's browser profile.</summary>
        public static void EndProfileProcesses(string profileDir, Action<string> log)
        {
            List<int> mainPids = new List<int>();
            List<int> helperPids = new List<int>();
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE CommandLine LIKE '%user-data-dir%'"))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementBaseObject item in results)
                    {
                        using (item)
                        {
                            string commandLine = item["CommandLine"] as string;
                            if (LauncherLogic.CommandLineUsesProfile(commandLine, profileDir))
                            {
                                int pid = Convert.ToInt32(item["ProcessId"], System.Globalization.CultureInfo.InvariantCulture);
                                if (commandLine.IndexOf("--type=", StringComparison.OrdinalIgnoreCase) >= 0)
                                {
                                    helperPids.Add(pid);
                                }
                                else
                                {
                                    mainPids.Add(pid);
                                }
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                log("Couldn't list browser processes: " + ex.Message);
                return;
            }

            List<int> ordered = new List<int>(mainPids.Count + helperPids.Count);
            ordered.AddRange(mainPids);
            ordered.AddRange(helperPids);
            int selfPid = System.Diagnostics.Process.GetCurrentProcess().Id;

            foreach (int pid in ordered)
            {
                if (pid == selfPid)
                {
                    continue;
                }
                try
                {
                    using (Process stale = System.Diagnostics.Process.GetProcessById(pid))
                    {
                        log("Ending browser process pid=" + pid + " left on AutoClipper's profile.");
                        stale.Kill();
                        stale.WaitForExit(5000);
                    }
                }
                catch
                {
                    // Exited on its own meanwhile.
                }
            }
        }
    }
}
