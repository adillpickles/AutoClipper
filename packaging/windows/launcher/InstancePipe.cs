using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace AutoClipper.Launcher
{
    /// <summary>
    /// The single-instance channel: a second launch asks the running one to focus its window.
    /// The pipe only accepts local clients from the current logon session, carries one short
    /// line each way, and every read has a size and time limit.
    /// </summary>
    internal static class InstancePipe
    {
        public const string FocusCommand = "FOCUS";
        public const int MaxMessageBytes = 64;
        public const int ReadTimeoutMs = 2000;

        public static string PipeName(int sessionId, string instanceKey)
        {
            return "AutoClipper-IPC-" + sessionId.ToString(System.Globalization.CultureInfo.InvariantCulture) + "-" + instanceKey;
        }

        /// <summary>
        /// The SID every process of this sign-in carries (S-1-5-5-x-y), or the user's SID if the
        /// token has none.
        /// </summary>
        public static string CurrentLogonSid()
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                if (identity.Groups != null)
                {
                    foreach (IdentityReference group in identity.Groups)
                    {
                        SecurityIdentifier sid = group as SecurityIdentifier;
                        if (sid != null && sid.Value.StartsWith("S-1-5-5-", StringComparison.Ordinal))
                        {
                            return sid.Value;
                        }
                    }
                }
                return identity.User.Value;
            }
        }

        /// <summary>The pipe's DACL: network logons denied, the current logon session allowed.</summary>
        public static string PipeSddl(string logonSid)
        {
            return "D:P(D;;GA;;;NU)(A;;GRGW;;;" + logonSid + ")";
        }

        public static NamedPipeServerStream CreateServer(string pipeName)
        {
            IntPtr sd;
            if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PipeSddl(CurrentLogonSid()), 1, out sd, IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Couldn't build the pipe's security descriptor");
            }
            try
            {
                NativeMethods.SECURITY_ATTRIBUTES sa = new NativeMethods.SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(NativeMethods.SECURITY_ATTRIBUTES));
                sa.lpSecurityDescriptor = sd;
                sa.bInheritHandle = 0;
                IntPtr handle = NativeMethods.CreateNamedPipeW(
                    @"\\.\pipe\" + pipeName,
                    NativeMethods.PIPE_ACCESS_DUPLEX | NativeMethods.FILE_FLAG_OVERLAPPED | NativeMethods.FILE_FLAG_FIRST_PIPE_INSTANCE,
                    NativeMethods.PIPE_TYPE_BYTE | NativeMethods.PIPE_READMODE_BYTE | NativeMethods.PIPE_WAIT | NativeMethods.PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    256,
                    256,
                    0,
                    ref sa);
                if (handle == NativeMethods.INVALID_HANDLE_VALUE)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateNamedPipe failed");
                }
                return new NamedPipeServerStream(PipeDirection.InOut, true, false, new SafePipeHandle(handle, true));
            }
            finally
            {
                NativeMethods.LocalFree(sd);
            }
        }

        /// <summary>
        /// Read one line of at most <paramref name="maxBytes"/> bytes within <paramref name="timeoutMs"/>.
        /// Returns null on timeout, an over-long line, or the stream ending first.
        /// </summary>
        public static string ReadLineBounded(Stream stream, int maxBytes, int timeoutMs)
        {
            byte[] buffer = new byte[maxBytes + 1];
            int filled = 0;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (filled <= maxBytes)
            {
                int remaining = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (remaining <= 0)
                {
                    return null;
                }
                IAsyncResult pending = stream.BeginRead(buffer, filled, buffer.Length - filled, null, null);
                if (!pending.AsyncWaitHandle.WaitOne(remaining))
                {
                    return null;
                }
                int read = stream.EndRead(pending);
                if (read <= 0)
                {
                    return null;
                }
                for (int i = filled; i < filled + read; i++)
                {
                    if (buffer[i] == (byte)'\n')
                    {
                        if (i > maxBytes)
                        {
                            return null;
                        }
                        return Encoding.ASCII.GetString(buffer, 0, i).TrimEnd('\r');
                    }
                }
                filled += read;
            }
            return null;
        }

        public static bool WriteLineBounded(Stream stream, string line, int timeoutMs)
        {
            byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
            IAsyncResult pending = stream.BeginWrite(bytes, 0, bytes.Length, null, null);
            if (!pending.AsyncWaitHandle.WaitOne(timeoutMs))
            {
                return false;
            }
            stream.EndWrite(pending);
            stream.Flush();
            return true;
        }

        private static bool WaitForClientEof(Stream stream, int timeoutMs)
        {
            byte[] probe = new byte[1];
            IAsyncResult pending = stream.BeginRead(probe, 0, 1, null, null);
            if (!pending.AsyncWaitHandle.WaitOne(timeoutMs))
            {
                return false;
            }
            try
            {
                return stream.EndRead(pending) == 0;
            }
            catch
            {
                return true;
            }
        }

        /// <summary>Ask the running launcher to focus its window; false if it didn't answer in time.</summary>
        public static bool SignalFocus(string pipeName, int connectTimeoutMs)
        {
            try
            {
                using (NamedPipeClientStream client = new NamedPipeClientStream(
                    ".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous))
                {
                    client.Connect(connectTimeoutMs);
                    if (!WriteLineBounded(client, FocusCommand, ReadTimeoutMs))
                    {
                        return false;
                    }
                    string reply = ReadLineBounded(client, MaxMessageBytes, ReadTimeoutMs);
                    return string.Equals(reply, "OK", StringComparison.Ordinal);
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>Serve focus requests on a background thread until <paramref name="stopping"/> returns true.</summary>
        public static Thread StartServer(string pipeName, Func<bool> stopping, Action onFocus, Action<string> log)
        {
            Thread listener = new Thread(delegate()
            {
                int failures = 0;
                NamedPipeServerStream server = null;
                try
                {
                    while (!stopping())
                    {
                        bool keepServer = false;
                        try
                        {
                            if (server == null)
                            {
                                server = CreateServer(pipeName);
                            }
                            IAsyncResult wait = server.BeginWaitForConnection(null, null);
                            while (!wait.IsCompleted && !stopping())
                            {
                                wait.AsyncWaitHandle.WaitOne(150);
                            }
                            if (stopping())
                            {
                                break;
                            }
                            server.EndWaitForConnection(wait);
                            string command = ReadLineBounded(server, MaxMessageBytes, ReadTimeoutMs);
                            if (string.Equals(command, FocusCommand, StringComparison.Ordinal))
                            {
                                onFocus();
                                if (WriteLineBounded(server, "OK", ReadTimeoutMs)
                                    && WaitForClientEof(server, 500))
                                {
                                    server.Disconnect();
                                    keepServer = true;
                                }
                            }
                            else if (command != null)
                            {
                                server.Disconnect();
                                keepServer = true;
                            }
                            failures = 0;
                        }
                        catch (Exception ex)
                        {
                            failures++;
                            if (failures == 1 || failures % 50 == 0)
                            {
                                log("Focus pipe error: " + ex.Message);
                            }
                            if (!stopping())
                            {
                                Thread.Sleep(Math.Min(2000, 150 * failures));
                            }
                        }
                        finally
                        {
                            if (!keepServer && server != null)
                            {
                                try { server.Dispose(); } catch { }
                                server = null;
                            }
                        }
                    }
                }
                finally
                {
                    if (server != null)
                    {
                        try { server.Dispose(); } catch { }
                    }
                }
            });
            listener.IsBackground = true;
            listener.Name = "AutoClipper focus pipe";
            listener.Start();
            return listener;
        }
    }
}
