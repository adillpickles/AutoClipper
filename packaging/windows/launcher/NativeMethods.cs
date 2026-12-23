using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace AutoClipper.Launcher
{
    internal static class NativeMethods
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct OSVERSIONINFO
        {
            public int Size;
            public int Major;
            public int Minor;
            public int Build;
            public int Platform;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string ServicePack;
        }

        [DllImport("ntdll.dll")]
        private static extern int RtlGetVersion(ref OSVERSIONINFO info);

        /// <summary>
        /// Windows' real version, such as 10.0.22631. Environment.OSVersion reports 6.2 to a
        /// program without a compatibility manifest.
        /// </summary>
        public static string WindowsVersion()
        {
            OSVERSIONINFO info = new OSVERSIONINFO();
            info.Size = Marshal.SizeOf(typeof(OSVERSIONINFO));
            RtlGetVersion(ref info);
            return info.Major + "." + info.Minor + "." + info.Build;
        }

        public const uint ASFW_ANY = 0xFFFFFFFF;
        public const int SW_SHOW = 5;
        public const int SW_RESTORE = 9;

        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        public const int STARTF_USESTDHANDLES = 0x00000100;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;
        public const uint WAIT_OBJECT_0 = 0;
        public const uint INFINITE = 0xFFFFFFFF;
        public static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);

        public const uint GENERIC_READ = 0x80000000;
        public const uint FILE_SHARE_READ = 0x00000001;
        public const uint FILE_SHARE_WRITE = 0x00000002;
        public const uint OPEN_EXISTING = 3;
        public static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        public const uint PIPE_ACCESS_DUPLEX = 0x00000003;
        public const uint FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000;
        public const uint FILE_FLAG_OVERLAPPED = 0x40000000;
        public const uint PIPE_TYPE_BYTE = 0x00000000;
        public const uint PIPE_READMODE_BYTE = 0x00000000;
        public const uint PIPE_WAIT = 0x00000000;
        public const uint PIPE_REJECT_REMOTE_CLIENTS = 0x00000008;

        private const int JobObjectBasicAccountingInformation = 1;
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        public const uint PROCESS_TERMINATE = 0x0001;
        public const uint SYNCHRONIZE = 0x00100000;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern int AssocQueryStringW(
            uint flags, uint kind, string association, string verb, StringBuilder value, ref uint length);

        /// <summary>Resolve the current user's browser for HTTP URLs.</summary>
        public static string GetDefaultBrowserExecutable()
        {
            const uint notTruncate = 0x20; // ASSOCF_NOTRUNCATE
            const uint isProtocol = 0x1000; // ASSOCF_IS_PROTOCOL
            const uint executable = 2; // ASSOCSTR_EXECUTABLE
            const int bufferSizeReturned = 1; // S_FALSE
            uint length = 0;
            int result = AssocQueryStringW(isProtocol, executable, "http", null, null, ref length);
            if (result == bufferSizeReturned && length > 1)
            {
                StringBuilder path = new StringBuilder((int)length);
                result = AssocQueryStringW(isProtocol | notTruncate, executable, "http", null, path, ref length);
                if (result == 0 && path.Length > 0)
                {
                    return path.ToString();
                }
            }
            throw new InvalidOperationException("Couldn't find the default browser for HTTP URLs.");
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(
            IntPtr hwnd,
            int attr,
            ref int attrValue,
            int attrSize);

        // COLORREFs (0x00BBGGRR) of the web app's tokens: --surface-canvas #0e0e10 (its top bar),
        // --surface-control #232327 and --ink-primary #fafafa.
        public const int CaptionColor = 0x00100E0E;
        public const int BorderColor = 0x00272323;
        public const int CaptionTextColor = 0x00FAFAFA;

        /// <summary>
        /// Make a window's native title bar part of the app: dark mode everywhere, and on
        /// Windows 11 the caption in the app's background colour (no lighter strip above the
        /// window's content), a subtle border and light title text.
        /// </summary>
        public static void TryEnableDarkTitleBar(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero)
            {
                return;
            }
            try
            {
                int enabled = 1;
                // 20 = DWMWA_USE_IMMERSIVE_DARK_MODE (Windows 10 20H1+ / Windows 11); 19 on older Win10.
                if (DwmSetWindowAttribute(hWnd, 20, ref enabled, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hWnd, 19, ref enabled, sizeof(int));
                }
                // 34/35/36 = DWMWA_BORDER_COLOR / CAPTION_COLOR / TEXT_COLOR (Windows 11 only;
                // older Windows ignores them and keeps the dark title bar above).
                int border = BorderColor;
                int caption = CaptionColor;
                int text = CaptionTextColor;
                DwmSetWindowAttribute(hWnd, 34, ref border, sizeof(int));
                DwmSetWindowAttribute(hWnd, 35, ref caption, sizeof(int));
                DwmSetWindowAttribute(hWnd, 36, ref text, sizeof(int));
            }
            catch
            {
                // Harmless on systems without DWM dark-mode support.
            }
        }

        [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)]
        private static extern int SetWindowTheme(IntPtr hWnd, string pszSubAppName, string pszSubIdList);

        /// <summary>Give a control Windows' dark scrollbars (Windows 10 1809+); harmless elsewhere.</summary>
        public static void TryUseDarkScrollbars(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero)
            {
                return;
            }
            try
            {
                SetWindowTheme(hWnd, "DarkMode_Explorer", null);
            }
            catch
            {
                // Older Windows keeps the default scrollbars.
            }
        }

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        /// <summary>DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 (Windows 10 1703+).</summary>
        public static readonly IntPtr DpiAwarenessContextPerMonitorV2 = new IntPtr(-4);

        [DllImport("user32.dll")]
        private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll")]
        private static extern IntPtr GetThreadDpiAwarenessContext();

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);

        /// <summary>
        /// Make windows this thread creates from now on per-monitor (v2) DPI aware, so they render
        /// sharply at each monitor's scale and Windows scales their title bar. The process stays
        /// system aware, so the launcher's fixed-size setup, error and control windows don't change.
        /// Returns the previous context to restore, or zero when Windows can't (before 10 1703).
        /// </summary>
        public static IntPtr TryEnterPerMonitorV2()
        {
            try
            {
                return SetThreadDpiAwarenessContext(DpiAwarenessContextPerMonitorV2);
            }
            catch (EntryPointNotFoundException)
            {
                return IntPtr.Zero;
            }
        }

        public static void RestoreThreadDpiAwareness(IntPtr previous)
        {
            if (previous == IntPtr.Zero)
            {
                return;
            }
            try { SetThreadDpiAwarenessContext(previous); }
            catch (EntryPointNotFoundException) { }
        }

        /// <summary>Whether a window was created per-monitor (v2) DPI aware.</summary>
        public static bool IsPerMonitorV2Window(IntPtr hwnd)
        {
            try
            {
                return AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(hwnd), DpiAwarenessContextPerMonitorV2);
            }
            catch (EntryPointNotFoundException)
            {
                return false;
            }
        }

        /// <summary>Whether the calling thread's DPI awareness equals <paramref name="context"/>.</summary>
        public static bool ThreadDpiAwarenessIs(IntPtr context)
        {
            try
            {
                return AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), context);
            }
            catch (EntryPointNotFoundException)
            {
                return false;
            }
        }

        [DllImport("user32.dll")]
        public static extern bool AllowSetForegroundWindow(uint dwProcessId);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength,
            IntPtr lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(
            IntPtr hProcess,
            out long lpCreationTime,
            out long lpExitTime,
            out long lpKernelTime,
            out long lpUserTime);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(
            IntPtr hProcess,
            uint dwFlags,
            StringBuilder lpExeName,
            ref uint lpdwSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(
            IntPtr lpAttributeList,
            int dwAttributeCount,
            int dwFlags,
            ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll")]
        public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CreatePipe(
            out IntPtr hReadPipe,
            out IntPtr hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            int nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateNamedPipeW(
            string lpName,
            uint dwOpenMode,
            uint dwPipeMode,
            uint nMaxInstances,
            uint nOutBufferSize,
            uint nInBufferSize,
            uint nDefaultTimeOut,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string StringSecurityDescriptor,
            uint StringSDRevision,
            out IntPtr SecurityDescriptor,
            IntPtr SecurityDescriptorSize);

        [DllImport("kernel32.dll")]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        {
            public long TotalUserTime;
            public long TotalKernelTime;
            public long ThisPeriodUserTime;
            public long ThisPeriodKernelTime;
            public uint TotalPageFaultCount;
            public uint TotalProcesses;
            public uint ActiveProcesses;
            public uint TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const uint GW_OWNER = 4;

        /// <summary>
        /// The browser's top-level app window for <paramref name="processId"/>: a visible,
        /// unowned frame window with a title. When <paramref name="requireChromiumClass"/> is
        /// true (Edge/Chrome), only Chromium's <c>Chrome_WidgetWin_1</c> frame matches. Minimized
        /// windows count, so a minimized app is never mistaken for a closed one.
        /// </summary>
        public static IntPtr FindAppWindowForProcess(int processId)
        {
            return FindAppWindowForProcess(processId, true);
        }

        public static IntPtr FindAppWindowForProcess(int processId, bool requireChromiumClass)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if ((int)pid != processId || !IsWindowVisible(hWnd))
                {
                    return true;
                }
                IntPtr owner = GetWindow(hWnd, GW_OWNER);
                if (owner != IntPtr.Zero && (!LauncherLogic.Quiet || IsWindowVisible(owner)))
                {
                    return true;
                }
                StringBuilder cls = new StringBuilder(64);
                GetClassName(hWnd, cls, cls.Capacity);
                string className = cls.ToString();
                if (requireChromiumClass)
                {
                    if (!string.Equals(className, "Chrome_WidgetWin_1", StringComparison.Ordinal))
                    {
                        return true;
                    }
                }
                else if (string.Equals(className, "IME", StringComparison.Ordinal)
                    || string.Equals(className, "MSCTFIME UI", StringComparison.Ordinal)
                    || string.Equals(className, "tooltips_class32", StringComparison.Ordinal))
                {
                    return true;
                }
                StringBuilder title = new StringBuilder(256);
                GetWindowText(hWnd, title, title.Capacity);
                if (title.Length == 0)
                {
                    return true;
                }
                if (!IsIconic(hWnd))
                {
                    RECT rect;
                    if (!GetWindowRect(hWnd, out rect)
                        || rect.Right - rect.Left < 200
                        || rect.Bottom - rect.Top < 150)
                    {
                        return true;
                    }
                }
                found = hWnd;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        public static bool FocusWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd))
            {
                return false;
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
            }
            else
            {
                ShowWindow(hWnd, SW_SHOW);
            }
            if (LauncherLogic.Quiet)
            {
                return true;
            }
            BringWindowToTop(hWnd);
            return SetForegroundWindow(hWnd);
        }

        public static bool TryGetProcessIdentity(
            IntPtr hProcess,
            out long creationFileTimeUtc,
            out string imagePath)
        {
            creationFileTimeUtc = 0;
            imagePath = null;
            if (hProcess == IntPtr.Zero)
            {
                return false;
            }
            long exitTime;
            long kernelTime;
            long userTime;
            if (!GetProcessTimes(hProcess, out creationFileTimeUtc, out exitTime, out kernelTime, out userTime))
            {
                return false;
            }
            StringBuilder sb = new StringBuilder(1024);
            uint size = (uint)sb.Capacity;
            if (!QueryFullProcessImageNameW(hProcess, 0, sb, ref size) || size == 0)
            {
                return false;
            }
            imagePath = sb.ToString(0, (int)size);
            return true;
        }

        public static bool TryGetProcessSessionId(int pid, out int sessionId)
        {
            sessionId = -1;
            uint raw;
            if (pid <= 0 || !ProcessIdToSessionId((uint)pid, out raw))
            {
                return false;
            }
            sessionId = unchecked((int)raw);
            return true;
        }

        /// <summary>
        /// Open a handle to <paramref name="pid"/> and terminate it ONLY if its open-handle
        /// session ID, full executable path, and UTC creation FILETIME match expectations.
        /// Prevents killing an unrelated process if Windows reused the PID.
        /// </summary>
        public static bool TryTerminateVerifiedProcess(
            int pid,
            long expectedCreationFileTimeUtc,
            long maxCreationSkewTicks,
            string expectedExePath,
            int expectedSessionId,
            int waitMs,
            Action<string> log)
        {
            if (pid <= 0 || string.IsNullOrEmpty(expectedExePath))
            {
                return false;
            }
            IntPtr hProcess = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                false,
                pid);
            if (hProcess == IntPtr.Zero)
            {
                return false;
            }
            try
            {
                if (WaitForSingleObject(hProcess, 0) == WAIT_OBJECT_0)
                {
                    return false;
                }
                int actualSession;
                if (!TryGetProcessSessionId(pid, out actualSession) || actualSession != expectedSessionId)
                {
                    if (log != null) log("Skipping pid=" + pid + ": session mismatch.");
                    return false;
                }
                long actualCreation;
                string actualExe;
                if (!TryGetProcessIdentity(hProcess, out actualCreation, out actualExe))
                {
                    return false;
                }
                string normActual = LauncherLogic.NormalizePathSafe(actualExe);
                string normExpected = LauncherLogic.NormalizePathSafe(expectedExePath);
                if (!string.Equals(normActual, normExpected, StringComparison.OrdinalIgnoreCase))
                {
                    if (log != null) log("Skipping pid=" + pid + ": executable mismatch.");
                    return false;
                }
                if (Math.Abs(actualCreation - expectedCreationFileTimeUtc) > maxCreationSkewTicks)
                {
                    if (log != null) log("Skipping pid=" + pid + ": start time mismatch (PID reused).");
                    return false;
                }
                if (log != null) log("Ending verified browser process pid=" + pid + " exe=" + actualExe);
                if (!TerminateProcess(hProcess, 1))
                {
                    return WaitForSingleObject(hProcess, (uint)Math.Max(0, waitMs)) == WAIT_OBJECT_0;
                }
                WaitForSingleObject(hProcess, (uint)Math.Max(0, waitMs));
                return true;
            }
            finally
            {
                CloseHandle(hProcess);
            }
        }

        /// <summary>
        /// A Windows Job Object with KILL_ON_JOB_CLOSE that owns every server and setup process
        /// (and their children), so closing or killing the launcher never leaves them running.
        /// Creation fails loudly: without the job, cleanup can't be guaranteed.
        /// </summary>
        public sealed class ChildProcessJob : IDisposable
        {
            private IntPtr _handle;
            private bool _disposed;
            private readonly object _startLock = new object();
            private bool _closed;

            /// <summary>
            /// Start a process and tie it to this job, unless the job is closed. Closing waits for
            /// it, so the launcher never exits in between and leaves a process that isn't tied.
            /// </summary>
            public T Start<T>(Func<T> start)
            {
                lock (_startLock)
                {
                    if (_closed)
                    {
                        throw new OperationCanceledException("AutoClipper is closing.");
                    }
                    return start();
                }
            }

            /// <summary>Start nothing more: AutoClipper is closing.</summary>
            public void Close()
            {
                lock (_startLock)
                {
                    _closed = true;
                }
            }

            public ChildProcessJob()
            {
                _handle = CreateJobObject(IntPtr.Zero, null);
                if (_handle == IntPtr.Zero)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed");
                }

                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

                int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, ptr, false);
                    if (!SetInformationJobObject(_handle, JobObjectExtendedLimitInformation, ptr, (uint)size))
                    {
                        int error = Marshal.GetLastWin32Error();
                        CloseHandle(_handle);
                        _handle = IntPtr.Zero;
                        throw new Win32Exception(error, "SetInformationJobObject failed");
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(ptr);
                }
            }

            /// <summary>
            /// Assign a still-suspended process and confirm it's in the job. Throws on failure,
            /// leaving the caller to terminate the process before it ever runs.
            /// </summary>
            public void AssignSuspended(IntPtr hProcess)
            {
                if (_disposed || _handle == IntPtr.Zero)
                {
                    throw new ObjectDisposedException("ChildProcessJob");
                }
                if (!AssignProcessToJobObject(_handle, hProcess))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");
                }
                bool inJob;
                if (!IsProcessInJob(hProcess, _handle, out inJob))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "IsProcessInJob failed");
                }
                if (!inJob)
                {
                    throw new InvalidOperationException("The process is not in the AutoClipper job after assignment.");
                }
            }

            public uint QueryActiveProcessCount()
            {
                IntPtr h = _handle;
                if (h == IntPtr.Zero)
                {
                    return 0;
                }
                int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(size);
                try
                {
                    if (!QueryInformationJobObject(h, JobObjectBasicAccountingInformation, ptr, (uint)size, IntPtr.Zero))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed");
                    }
                    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info =
                        (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(ptr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                    return info.ActiveProcesses;
                }
                finally
                {
                    Marshal.FreeHGlobal(ptr);
                }
            }

            public void TerminateAll()
            {
                if (_handle != IntPtr.Zero)
                {
                    try { TerminateJobObject(_handle, 0); } catch { }
                }
            }

            /// <summary>
            /// Terminate every process in this job (roots and all descendants) and wait until the
            /// kernel reports zero active processes remain in the job.
            /// </summary>
            public bool TerminateAndWait(int timeoutMs)
            {
                IntPtr h = _handle;
                if (h == IntPtr.Zero)
                {
                    return true;
                }
                try { TerminateJobObject(h, 0); } catch { }
                DateTime deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(0, timeoutMs));
                while (true)
                {
                    try
                    {
                        if (QueryActiveProcessCount() == 0)
                        {
                            return true;
                        }
                    }
                    catch
                    {
                        return false;
                    }
                    if (DateTime.UtcNow >= deadline)
                    {
                        return false;
                    }
                    System.Threading.Thread.Sleep(25);
                }
            }

            public void Dispose()
            {
                if (_disposed)
                {
                    return;
                }
                _disposed = true;
                if (_handle != IntPtr.Zero)
                {
                    try { TerminateAndWait(5000); } catch { }
                    try { CloseHandle(_handle); } catch { }
                    _handle = IntPtr.Zero;
                }
            }
        }
    }
}
