using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// A process started with CreateProcess. Server and setup processes start suspended, are
    /// assigned to the launcher's Job Object and verified there, and only then resume, so nothing
    /// they spawn can escape the job. Their stdout and stderr go to one pipe read line by line;
    /// only that pipe's handles are inherited.
    /// </summary>
    internal sealed class ChildProcess : IDisposable
    {
        private IntPtr _hProcess;
        private Thread _reader;
        private readonly int _id;
        private readonly string _name;

        private ChildProcess(IntPtr hProcess, int id, string name)
        {
            _hProcess = hProcess;
            _id = id;
            _name = name;
        }

        public int Id { get { return _id; } }

        public string Name { get { return _name; } }

        /// <summary>
        /// Start <paramref name="exe"/>. With a job it's created suspended, assigned, checked and
        /// resumed (a failure terminates it before it runs and throws). With <paramref name="onLine"/>
        /// its output is read on a background thread and no console window is created.
        /// </summary>
        public static ChildProcess Start(
            string name,
            string exe,
            string arguments,
            string workingDir,
            IDictionary<string, string> envOverrides,
            NativeMethods.ChildProcessJob job,
            Action<string> onLine,
            bool isolatePython = false)
        {
            Func<ChildProcess> start = delegate
            {
                return StartNow(name, exe, arguments, workingDir, envOverrides, job, onLine, isolatePython);
            };
            return job == null ? start() : job.Start(start);
        }

        private static ChildProcess StartNow(
            string name,
            string exe,
            string arguments,
            string workingDir,
            IDictionary<string, string> envOverrides,
            NativeMethods.ChildProcessJob job,
            Action<string> onLine,
            bool isolatePython)
        {
            StringBuilder commandLine = new StringBuilder(LauncherLogic.QuoteArg(exe));
            if (!string.IsNullOrEmpty(arguments))
            {
                commandLine.Append(' ').Append(arguments);
            }

            bool capture = onLine != null;
            IntPtr readPipe = IntPtr.Zero;
            IntPtr writePipe = IntPtr.Zero;
            IntPtr nulHandle = IntPtr.Zero;
            IntPtr attributeList = IntPtr.Zero;
            IntPtr handleArray = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            NativeMethods.PROCESS_INFORMATION pi = new NativeMethods.PROCESS_INFORMATION();
            bool created = false;

            try
            {
                NativeMethods.STARTUPINFOEX si = new NativeMethods.STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(NativeMethods.STARTUPINFO));
                uint flags = NativeMethods.CREATE_UNICODE_ENVIRONMENT;
                if (job != null)
                {
                    flags |= NativeMethods.CREATE_SUSPENDED;
                }

                if (capture)
                {
                    NativeMethods.SECURITY_ATTRIBUTES sa = new NativeMethods.SECURITY_ATTRIBUTES();
                    sa.nLength = Marshal.SizeOf(typeof(NativeMethods.SECURITY_ATTRIBUTES));
                    sa.bInheritHandle = 1;
                    if (!NativeMethods.CreatePipe(out readPipe, out writePipe, ref sa, 0))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe failed");
                    }
                    NativeMethods.SetHandleInformation(readPipe, NativeMethods.HANDLE_FLAG_INHERIT, 0);
                    nulHandle = NativeMethods.CreateFileW(
                        "NUL",
                        NativeMethods.GENERIC_READ,
                        NativeMethods.FILE_SHARE_READ | NativeMethods.FILE_SHARE_WRITE,
                        ref sa,
                        NativeMethods.OPEN_EXISTING,
                        0,
                        IntPtr.Zero);
                    if (nulHandle == NativeMethods.INVALID_HANDLE_VALUE)
                    {
                        nulHandle = IntPtr.Zero;
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Opening NUL failed");
                    }

                    si.StartupInfo.dwFlags = NativeMethods.STARTF_USESTDHANDLES;
                    si.StartupInfo.hStdInput = nulHandle;
                    si.StartupInfo.hStdOutput = writePipe;
                    si.StartupInfo.hStdError = writePipe;

                    // Inherit only these two handles, whatever else the launcher has open.
                    IntPtr size = IntPtr.Zero;
                    NativeMethods.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                    attributeList = Marshal.AllocHGlobal(size);
                    if (!NativeMethods.InitializeProcThreadAttributeList(attributeList, 1, 0, ref size))
                    {
                        Marshal.FreeHGlobal(attributeList);
                        attributeList = IntPtr.Zero;
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");
                    }
                    handleArray = Marshal.AllocHGlobal(IntPtr.Size * 2);
                    Marshal.WriteIntPtr(handleArray, 0, nulHandle);
                    Marshal.WriteIntPtr(handleArray, IntPtr.Size, writePipe);
                    if (!NativeMethods.UpdateProcThreadAttribute(
                        attributeList,
                        0,
                        NativeMethods.PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                        handleArray,
                        new IntPtr(IntPtr.Size * 2),
                        IntPtr.Zero,
                        IntPtr.Zero))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed");
                    }
                    si.lpAttributeList = attributeList;
                    si.StartupInfo.cb = Marshal.SizeOf(typeof(NativeMethods.STARTUPINFOEX));
                    flags |= NativeMethods.EXTENDED_STARTUPINFO_PRESENT | NativeMethods.CREATE_NO_WINDOW;
                }

                envBlock = BuildEnvironmentBlock(envOverrides, isolatePython);
                SetupLogic.RetryLocked(delegate
                {
                    if (!NativeMethods.CreateProcessW(
                        null,
                        commandLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        capture,
                        flags,
                        envBlock,
                        string.IsNullOrEmpty(workingDir) ? null : workingDir,
                        ref si,
                        out pi))
                    {
                        int error = Marshal.GetLastWin32Error();
                        throw new Win32Exception(error, "Couldn't start " + name + " (" + exe + "): " + new Win32Exception(error).Message);
                    }
                });
                created = true;
            }
            finally
            {
                // The child has its own copies now; the launcher's must close so the pipe ends with it.
                if (writePipe != IntPtr.Zero) NativeMethods.CloseHandle(writePipe);
                if (nulHandle != IntPtr.Zero) NativeMethods.CloseHandle(nulHandle);
                if (attributeList != IntPtr.Zero)
                {
                    NativeMethods.DeleteProcThreadAttributeList(attributeList);
                    Marshal.FreeHGlobal(attributeList);
                }
                if (handleArray != IntPtr.Zero) Marshal.FreeHGlobal(handleArray);
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
                if (!created && readPipe != IntPtr.Zero) NativeMethods.CloseHandle(readPipe);
            }

            if (job != null)
            {
                try
                {
                    job.AssignSuspended(pi.hProcess);
                }
                catch (Exception ex)
                {
                    NativeMethods.TerminateProcess(pi.hProcess, 1);
                    NativeMethods.CloseHandle(pi.hThread);
                    NativeMethods.CloseHandle(pi.hProcess);
                    if (readPipe != IntPtr.Zero) NativeMethods.CloseHandle(readPipe);
                    throw new InvalidOperationException(
                        "AutoClipper couldn't keep " + name + " under its process control, so it didn't start it: " + ex.Message,
                        ex);
                }
                if (NativeMethods.ResumeThread(pi.hThread) == 0xFFFFFFFF)
                {
                    int error = Marshal.GetLastWin32Error();
                    NativeMethods.TerminateProcess(pi.hProcess, 1);
                    NativeMethods.CloseHandle(pi.hThread);
                    NativeMethods.CloseHandle(pi.hProcess);
                    if (readPipe != IntPtr.Zero) NativeMethods.CloseHandle(readPipe);
                    throw new Win32Exception(error, "ResumeThread failed for " + name);
                }
            }
            NativeMethods.CloseHandle(pi.hThread);

            ChildProcess child = new ChildProcess(pi.hProcess, pi.dwProcessId, name);
            if (capture)
            {
                child.StartReader(readPipe, onLine);
            }
            return child;
        }

        private void StartReader(IntPtr readPipe, Action<string> onLine)
        {
            SafeFileHandle handle = new SafeFileHandle(readPipe, true);
            _reader = new Thread(delegate()
            {
                try
                {
                    using (FileStream fs = new FileStream(handle, FileAccess.Read, 4096, false))
                    using (StreamReader reader = new StreamReader(fs, new UTF8Encoding(false)))
                    {
                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            try { onLine(line); } catch { }
                        }
                    }
                }
                catch
                {
                    // The pipe breaks when the process ends; nothing more to read.
                }
            });
            _reader.IsBackground = true;
            _reader.Name = _name + " output";
            _reader.Start();
        }

        public static IntPtr BuildEnvironmentBlock(IDictionary<string, string> overrides, bool isolatePython = false)
        {
            SortedDictionary<string, string> env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                string key = entry.Key as string;
                if (!string.IsNullOrEmpty(key) && key.IndexOf('=') < 0)
                {
                    if (isolatePython && LauncherLogic.IsUserPythonEnvironmentVariable(key))
                    {
                        continue;
                    }
                    env[key] = entry.Value as string ?? string.Empty;
                }
            }
            if (overrides != null)
            {
                foreach (KeyValuePair<string, string> kv in overrides)
                {
                    if (kv.Value == null)
                    {
                        env.Remove(kv.Key);
                    }
                    else
                    {
                        env[kv.Key] = kv.Value;
                    }
                }
            }
            StringBuilder block = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in env)
            {
                block.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            block.Append('\0');
            return Marshal.StringToHGlobalUni(block.ToString());
        }

        public bool TryGetIdentity(out long creationFileTimeUtc, out string imagePath, out int sessionId)
        {
            creationFileTimeUtc = 0;
            imagePath = null;
            sessionId = -1;
            IntPtr h = _hProcess;
            if (h == IntPtr.Zero)
            {
                return false;
            }
            return NativeMethods.TryGetProcessIdentity(h, out creationFileTimeUtc, out imagePath)
                && NativeMethods.TryGetProcessSessionId(_id, out sessionId);
        }

        public bool HasExited
        {
            get
            {
                IntPtr h = _hProcess;
                return h == IntPtr.Zero || NativeMethods.WaitForSingleObject(h, 0) == NativeMethods.WAIT_OBJECT_0;
            }
        }

        public int ExitCode
        {
            get
            {
                uint code;
                if (_hProcess != IntPtr.Zero && NativeMethods.GetExitCodeProcess(_hProcess, out code))
                {
                    return unchecked((int)code);
                }
                return -1;
            }
        }

        public bool WaitForExit(int milliseconds)
        {
            IntPtr h = _hProcess;
            if (h == IntPtr.Zero)
            {
                return true;
            }
            uint wait = milliseconds < 0 ? NativeMethods.INFINITE : (uint)milliseconds;
            return NativeMethods.WaitForSingleObject(h, wait) == NativeMethods.WAIT_OBJECT_0;
        }

        /// <summary>Wait for the output reader to drain what the process wrote before it ended.</summary>
        public void WaitForOutput(int milliseconds)
        {
            Thread reader = _reader;
            if (reader != null)
            {
                reader.Join(milliseconds);
            }
        }

        public void Kill()
        {
            IntPtr h = _hProcess;
            if (h != IntPtr.Zero && !HasExited)
            {
                NativeMethods.TerminateProcess(h, 1);
                NativeMethods.WaitForSingleObject(h, 3000);
            }
        }

        public void Dispose()
        {
            IntPtr h = _hProcess;
            _hProcess = IntPtr.Zero;
            if (h != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(h);
            }
        }
    }
}
